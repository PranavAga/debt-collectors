import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue, SQLOutputValue } from "node:sqlite";

export const JOB_STATES = [
  "DISCOVERED",
  "TRIAGED",
  "CLAIMED",
  "WORKTREE_READY",
  "FIXING",
  "FIXED",
  "TESTED",
  "PUSHED",
  "PR_OPEN",
  "SONAR_PENDING",
  "GATE_PASSED",
  "REVIEWED",
  "MERGED",
  "RETRY",
  "ABANDONED",
  "SKIPPED",
  "LOCAL_DONE",
  "LABELLED",
] as const;

export type JobState = (typeof JOB_STATES)[number];

/**
 * Terminal states. `LOCAL_DONE` is local mode's "passed the local checks, stopped before push";
 * `LABELLED` is label-only mode's "the PR passed the gate and carries the label" (amendment 11).
 */
export const TERMINAL_STATES: readonly JobState[] = ["MERGED", "ABANDONED", "SKIPPED", "LOCAL_DONE", "LABELLED"];

export type Job = {
  /** The SonarQube issue key; also the queue's idempotency key. */
  readonly key: string;
  /** Short number for the worktree path (Windows path limit). */
  readonly number: number;
  readonly state: JobState;
  readonly rule: string;
  readonly file: string;
  readonly line: number;
  readonly message: string;
  /** The fix attempt in progress (0 = none yet). Separate from the queue's crash budget. */
  readonly attempt: number;
  readonly baseSha?: string;
  readonly branch?: string;
  readonly prNumber?: number;
  /** Why the job was abandoned or skipped. */
  readonly reason?: string;
  readonly flakySuites: readonly string[];
  readonly timings: Readonly<Record<string, number>>;
  /** Rule counts of the target file at `baseSha`, taken once (the Gatekeeper's "before"). */
  readonly baseCounts?: Readonly<Record<string, number>>;
  /** What SonarQube said about attempt 1 (one line per new issue or failed condition): the retry's feedback. */
  readonly remoteFeedback?: readonly string[];
  readonly createdAt: number;
  readonly updatedAt: number;
};

export type NewJob = Pick<Job, "key" | "rule" | "file" | "line" | "message">;

export type JobPatch = Partial<
  Pick<
    Job,
    | "rule"
    | "file"
    | "line"
    | "message"
    | "attempt"
    | "baseSha"
    | "branch"
    | "prNumber"
    | "reason"
    | "flakySuites"
    | "timings"
    | "baseCounts"
    | "remoteFeedback"
  >
>;

export type JobStore = {
  /** Adds the job in DISCOVERED, or refreshes the issue fields of a job already there. */
  upsert(input: NewJob): Job;
  /** Changes fields other than the state. */
  patch(key: string, patch: JobPatch): Job;
  /** Moves the job to `state` (and applies `patch`); throws on a forbidden transition. */
  setState(key: string, state: JobState, patch?: JobPatch): Job;
  get(key: string): Job | undefined;
  list(filter?: { states?: readonly JobState[] }): Job[];
  byFile(file: string): Job[];
  /** Every issue key the crew has ever recorded: Scout must not pick these again. */
  attemptedKeys(): Set<string>;
  close(): void;
};

const FORWARD: Readonly<Record<JobState, readonly JobState[]>> = {
  DISCOVERED: ["TRIAGED", "SKIPPED"],
  TRIAGED: ["CLAIMED", "SKIPPED"],
  CLAIMED: ["WORKTREE_READY"],
  WORKTREE_READY: ["FIXING"],
  FIXING: ["FIXED", "RETRY"],
  FIXED: ["TESTED", "RETRY"],
  // The Skeptic gate runs before the push (amendment 4), so REVIEWED can follow TESTED.
  TESTED: ["PUSHED", "REVIEWED", "LOCAL_DONE", "RETRY"],
  REVIEWED: ["PUSHED", "MERGED", "RETRY"],
  PUSHED: ["PR_OPEN", "RETRY"],
  PR_OPEN: ["SONAR_PENDING", "RETRY"],
  SONAR_PENDING: ["GATE_PASSED", "RETRY"],
  GATE_PASSED: ["REVIEWED", "MERGED", "LABELLED", "RETRY"],
  RETRY: ["FIXING"],
  MERGED: [],
  ABANDONED: [],
  SKIPPED: [],
  LOCAL_DONE: [],
  LABELLED: [],
};

export function isTerminal(state: JobState): boolean {
  return TERMINAL_STATES.includes(state);
}

/**
 * Whether a job may move from `from` to `to`. Staying in the same state is allowed (a resumed
 * step repeats itself), and any live job may be ABANDONED.
 */
export function canTransition(from: JobState, to: JobState): boolean {
  if (isTerminal(from)) return false;
  if (from === to) return true;
  return to === "ABANDONED" || FORWARD[from].includes(to);
}

type Row = Record<string, SQLOutputValue>;

const PATCH_COLUMNS = {
  rule: "rule",
  file: "file",
  line: "line",
  message: "message",
  attempt: "attempt",
  baseSha: "base_sha",
  branch: "branch",
  prNumber: "pr_number",
  reason: "reason",
  flakySuites: "flaky_suites",
  timings: "timings",
  baseCounts: "base_counts",
  remoteFeedback: "remote_feedback",
} as const satisfies Record<keyof JobPatch, string>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  key TEXT PRIMARY KEY,
  number INTEGER NOT NULL UNIQUE,
  state TEXT NOT NULL,
  rule TEXT NOT NULL,
  file TEXT NOT NULL,
  line INTEGER NOT NULL,
  message TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0,
  base_sha TEXT,
  branch TEXT,
  pr_number INTEGER,
  reason TEXT,
  flaky_suites TEXT NOT NULL DEFAULT '[]',
  timings TEXT NOT NULL DEFAULT '{}',
  base_counts TEXT,
  remote_feedback TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_file ON jobs (file);
`;

function text(row: Row, column: string): string {
  const value = row[column];
  if (typeof value !== "string") throw new Error(`jobs.${column}: expected text`);
  return value;
}

function int(row: Row, column: string): number {
  const value = row[column];
  if (typeof value !== "number") throw new Error(`jobs.${column}: expected a number`);
  return value;
}

function optText(row: Row, column: string): string | undefined {
  const value = row[column];
  return typeof value === "string" ? value : undefined;
}

function optInt(row: Row, column: string): number | undefined {
  const value = row[column];
  return typeof value === "number" ? value : undefined;
}

function rowToJob(row: Row): Job {
  const baseSha = optText(row, "base_sha");
  const branch = optText(row, "branch");
  const prNumber = optInt(row, "pr_number");
  const reason = optText(row, "reason");
  const baseCounts = optText(row, "base_counts");
  const remoteFeedback = optText(row, "remote_feedback");
  return {
    key: text(row, "key"),
    number: int(row, "number"),
    state: text(row, "state") as JobState,
    rule: text(row, "rule"),
    file: text(row, "file"),
    line: int(row, "line"),
    message: text(row, "message"),
    attempt: int(row, "attempt"),
    ...(baseSha === undefined ? {} : { baseSha }),
    ...(branch === undefined ? {} : { branch }),
    ...(prNumber === undefined ? {} : { prNumber }),
    ...(reason === undefined ? {} : { reason }),
    flakySuites: JSON.parse(text(row, "flaky_suites")) as string[],
    timings: JSON.parse(text(row, "timings")) as Record<string, number>,
    ...(baseCounts === undefined ? {} : { baseCounts: JSON.parse(baseCounts) as Record<string, number> }),
    ...(remoteFeedback === undefined ? {} : { remoteFeedback: JSON.parse(remoteFeedback) as string[] }),
    createdAt: int(row, "created_at"),
    updatedAt: int(row, "updated_at"),
  };
}

function encode(value: unknown): SQLInputValue {
  if (typeof value === "object" && value !== null) return JSON.stringify(value);
  if (value === undefined) return null;
  return value as SQLInputValue;
}

/** The SET clause and its values for the fields present in `patch`. Column names come from a fixed map. */
function patchAssignments(patch: JobPatch): { sets: string[]; values: SQLInputValue[] } {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const field of Object.keys(PATCH_COLUMNS) as (keyof JobPatch)[]) {
    if (patch[field] === undefined) continue;
    sets.push(`${PATCH_COLUMNS[field]} = ?`);
    values.push(encode(patch[field]));
  }
  return { sets, values };
}

/** A store written by an older build lacks later columns; add them in place. */
function addMissingColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(jobs)").all().map((row) => text(row, "name"));
  if (!columns.includes("base_counts")) db.exec("ALTER TABLE jobs ADD COLUMN base_counts TEXT");
  if (!columns.includes("remote_feedback")) db.exec("ALTER TABLE jobs ADD COLUMN remote_feedback TEXT");
}

/** Opens (creating if needed) the job store on `node:sqlite`. */
export function openJobStore(path: string, now: () => number = Date.now): JobStore {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(SCHEMA);
  addMissingColumns(db);

  const selectOne = db.prepare("SELECT * FROM jobs WHERE key = ?");

  function get(key: string): Job | undefined {
    const row = selectOne.get(key);
    return row === undefined ? undefined : rowToJob(row);
  }

  function mustGet(key: string): Job {
    const job = get(key);
    if (job === undefined) throw new Error(`unknown job ${key}`);
    return job;
  }

  function update(key: string, state: JobState | undefined, patch: JobPatch): Job {
    const { sets, values } = patchAssignments(patch);
    if (state !== undefined) {
      sets.push("state = ?");
      values.push(state);
    }
    sets.push("updated_at = ?");
    values.push(now(), key);
    db.prepare(`UPDATE jobs SET ${sets.join(", ")} WHERE key = ?`).run(...values);
    return mustGet(key);
  }

  function list(filter: { states?: readonly JobState[] } = {}): Job[] {
    const states = filter.states ?? [];
    const where = states.length === 0 ? "" : ` WHERE state IN (${states.map(() => "?").join(", ")})`;
    const rows = db.prepare(`SELECT * FROM jobs${where} ORDER BY number`).all(...states);
    return rows.map(rowToJob);
  }

  return {
    upsert(input) {
      const time = now();
      db.prepare(
        `INSERT INTO jobs (key, number, state, rule, file, line, message, created_at, updated_at)
         VALUES (?, (SELECT COALESCE(MAX(number), 0) + 1 FROM jobs), 'DISCOVERED', ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET rule = excluded.rule, file = excluded.file,
           line = excluded.line, message = excluded.message, updated_at = excluded.updated_at`,
      ).run(input.key, input.rule, input.file, input.line, input.message, time, time);
      return mustGet(input.key);
    },
    patch(key, patch) {
      mustGet(key);
      return update(key, undefined, patch);
    },
    setState(key, state, patch = {}) {
      const current = mustGet(key);
      if (!canTransition(current.state, state)) {
        throw new Error(`job ${key}: cannot move from ${current.state} to ${state}`);
      }
      return update(key, state, patch);
    },
    get,
    list,
    byFile: (file) => db.prepare("SELECT * FROM jobs WHERE file = ? ORDER BY number").all(file).map(rowToJob),
    attemptedKeys: () => new Set(db.prepare("SELECT key FROM jobs").all().map((row) => text(row, "key"))),
    close() {
      if (db.isOpen) db.close();
    },
  };
}
