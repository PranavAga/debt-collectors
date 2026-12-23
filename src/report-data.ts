import type { Measures, Night } from "./night.ts";
import { JOB_STATES, TERMINAL_STATES } from "./state.ts";
import type { Closure, Job, JobState } from "./state.ts";

const QUEUED_STATES: readonly JobState[] = ["DISCOVERED", "TRIAGED"];

// ---- the log ---------------------------------------------------------------------------------

/** One line of `run.jsonl` (see `log.ts`). */
export type LogEvent = {
  time: string;
  agent: string;
  job: string;
  step: string;
  msg: string;
  data?: Readonly<Record<string, unknown>>;
};

export type ParsedLog = { events: LogEvent[]; skipped: number };

const COMPLAINT_MAX = 300;
const TRIAGE_TEXT_MAX = 120;
const TRIAGE_TEXTS_SHOWN = 5;
const TRIAGE_PREFIX = "triage:";
const TRIAGE_SKIP = "triage-skip";
const TIRION_EXIT_PREFIX = "tirion exited with code ";
const CHECKS = ["scope", "size", "whitespace", "eslint", "tsc", "jest", "counts", "line"];
const NO_JOB = "-";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toEvent(value: unknown): LogEvent | undefined {
  if (!isRecord(value)) return undefined;
  const { time, agent, job, step, msg, data } = value;
  if (typeof time !== "string" || Number.isNaN(Date.parse(time))) return undefined;
  if (typeof agent !== "string" || typeof job !== "string" || typeof step !== "string" || typeof msg !== "string") return undefined;
  return { time, agent, job, step, msg, ...(isRecord(data) ? { data } : {}) };
}

function parseLine(line: string): LogEvent | undefined {
  try {
    return toEvent(JSON.parse(line));
  } catch {
    return undefined;
  }
}

/** Reads `run.jsonl`. A line that is not JSON, or not an event, is skipped and counted: it is never fatal. */
export function parseRunLog(text: string): ParsedLog {
  const events: LogEvent[] = [];
  let skipped = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const event = parseLine(line.trim());
    if (event === undefined) skipped += 1;
    else events.push(event);
  }
  return { events, skipped };
}

// ---- the data --------------------------------------------------------------------------------

/** A measure before and after; `change` is after minus before (to two decimals), present only when both are. */
export type Pair = { before?: number; after?: number; change?: number };

export type Headline = {
  date: string;
  mode?: string;
  startedAt: string;
  endedAt?: string;
  /** False when the night has no `endedAt` (a crash, or the crew is still running): the end is then the last log line. */
  endedCleanly: boolean;
  durationMinutes?: number;
  durationText?: string;
  debt: {
    before?: number;
    after?: number;
    beforeText?: string;
    afterText?: string;
    /** `sqale_index` before minus after; negative when the debt grew. Absent when either side is unavailable. */
    recoveredMinutes?: number;
    recoveredText?: string;
    direction?: "recovered" | "grew" | "unchanged";
  };
  codeSmells: Pair;
  coverage: Pair;
  issuesClosed: number;
  mergedPrs: number;
  jobsByState: Array<{ state: string; count: number }>;
  /** Jobs still `DISCOVERED` or `TRIAGED`: queued (for example after the PR cap), never started. */
  jobsQueued: number;
  /** Jobs in any other non-terminal state when the crew stopped. */
  jobsInFlight: number;
  masterGate: "green" | "red" | "unknown";
  lastGreenSha?: string;
  heartbeats: number;
};

export type SettledRow = {
  key: string;
  state: "MERGED" | "LABELLED";
  rule: string;
  file: string;
  pr?: number;
  prUrl?: string;
  addedLines?: number;
  attempts: number;
  verifiedOnMaster: boolean;
  closure?: Closure;
  skeptic?: string;
};

export type DefaultRow = {
  key: string;
  rule: string;
  file: string;
  pr?: number;
  prUrl?: string;
  attempts: number;
  reason: string;
  reasonClass: string;
  /** The real complaint: what SonarQube, the tests or the Skeptic said, cut to 300 characters. */
  complaint?: string;
};

export type Tally = { reason: string; count: number };

/** The texts of the jobs the triage skipped: the first few, each cut, and how many more there are. */
export type TriageTexts = { shown: string[]; more: number };

export type IncidentRow = { time: string; agent: string; job: string; message: string };

export type FailingRun = { runId?: number; url?: string; headSha?: string; message: string };

export type SuspectRow = { key: string; rule: string; file: string; pr?: number; prUrl?: string; mergeSha?: string };

export type NeedCode = "red-master" | "label-only-lock" | "open-pr" | "unverified-merge" | "pending-closure" | "queued-carry-over";

/** A thing a human has to do, as a code: the report words it. */
export type Need = { code: NeedCode; job?: string; pr?: number; prUrl?: string; detail?: string; runUrl?: string; count?: number };

export type Counts = {
  settled: number;
  inDefault: number;
  /** Issues the Scout refused, summed over every scan. */
  scoutSkipped: number;
  skippedJobs: number;
  incidents: number;
  breakerTrips: number;
  crashes: number;
  resumes: number;
  suspects: number;
  needs: number;
};

export type ReportData = {
  repo: string;
  /** Log lines that were not events and were left out. */
  skippedLogLines: number;
  /** The night's `modeOverride` is set: master was red and the crew stayed in `label-only`. */
  labelOnlyLock: boolean;
  /** Every count the prose may quote, so a sentence never has to add anything up. */
  counts: Counts;
  headline: Headline;
  settled: SettledRow[];
  inDefault: { rows: DefaultRow[]; byClass: Array<{ reasonClass: string; count: number }> };
  refused: { scans: number; scoutSkipped: Tally[]; skippedJobs: Tally[]; triage: TriageTexts };
  incidents: {
    items: IncidentRow[];
    breakerTrips: IncidentRow[];
    crashes: IncidentRow[];
    resumes: IncidentRow[];
    restarts: number;
    /** Each suite once, repo-relative, with the jobs it was flaky in. */
    flakySuites: Array<{ suite: string; jobs: string[] }>;
  };
  /** Present only after a red `master` (or in `label-only` mode set by the watch). */
  suspects?: { failingRuns: FailingRun[]; lastGreenSha?: string; jobs: SuspectRow[] };
  needs: Need[];
};

export type ReportInput = {
  /** `owner/name`: builds the PR links. */
  repo: string;
  jobs: readonly Job[];
  log: ParsedLog;
  night: Night;
  measuresBefore?: Measures;
  measuresAfter?: Measures;
  /** The config's `worktreeDir`: flaky suites recorded with absolute worktree paths are shown relative to it. */
  worktreeDir?: string;
};

// ---- small helpers ---------------------------------------------------------------------------

/** 125 minutes is `2 h 5 min`; under an hour it is `5 min`. */
export function formatMinutes(total: number): string {
  const minutes = Math.round(Math.abs(total));
  const hours = Math.floor(minutes / 60);
  return hours === 0 ? `${minutes} min` : `${hours} h ${minutes % 60} min`;
}

function stamp(ms: number): string {
  return new Date(ms).toISOString();
}

function prUrlOf(repo: string, pr: number | undefined): string | undefined {
  return pr === undefined ? undefined : `https://github.com/${repo}/pull/${pr}`;
}

function cut(text: string, max = COMPLAINT_MAX): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function isSlug(text: string): boolean {
  if (text === "" || text.length > 40) return false;
  for (const ch of text) {
    const ok = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "-";
    if (!ok) return false;
  }
  return true;
}

function isDigits(text: string): boolean {
  if (text === "") return false;
  for (const ch of text) if (ch < "0" || ch > "9") return false;
  return true;
}

/** `tirion-exit-1` for `tirion exited with code 1`; `undefined` for any other text. */
function tirionExitClass(text: string): string | undefined {
  if (!text.startsWith(TIRION_EXIT_PREFIX)) return undefined;
  const code = text.slice(TIRION_EXIT_PREFIX.length).split(/\s/, 1)[0] ?? "";
  return isDigits(code) ? `tirion-exit-${code}` : undefined;
}

/** `no-change` for a failed scope check that saw nothing change, `eslint-failed` for any other `<check> failed...`. */
function failedCheckClass(text: string): string | undefined {
  const [check = "", verb = ""] = text.split(" ", 2);
  if (!CHECKS.includes(check) || verb.replace(/:$/, "") !== "failed") return undefined;
  return check === "scope" && text.includes("nothing changed") ? "no-change" : `${check}-failed`;
}

/**
 * `merge-conflict`, `skeptic`, `sonar-timeout` ...: the reason up to its first colon, when that is a plain word;
 * else `tirion-exit-<code>`, `no-change` or `<check>-failed`; anything else is `other`.
 */
export function reasonClassOf(reason: string | undefined): string {
  if (reason === undefined || reason.trim() === "") return "unknown";
  const text = reason.trim();
  const head = (text.split(":")[0] ?? "").trim();
  if (isSlug(head)) return head;
  return tirionExitClass(text) ?? failedCheckClass(text) ?? "other";
}

function tally<T>(items: readonly T[], key: (item: T) => string): Tally[] {
  const found = new Map<string, number>();
  for (const item of items) found.set(key(item), (found.get(key(item)) ?? 0) + 1);
  return [...found].map(([reason, n]) => ({ reason, count: n })).sort(byCountThenName);
}

function byCountThenName(a: Tally, b: Tally): number {
  return b.count - a.count || a.reason.localeCompare(b.reason);
}

function numberOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function isRedMaster(event: LogEvent): boolean {
  return event.agent === "master" && event.step === "incident" && numberOf(event.data?.["runId"]) !== undefined;
}

function toIncident(event: LogEvent): IncidentRow {
  return { time: event.time, agent: event.agent, job: event.job, message: event.msg };
}

/** Events in time order; two at the same instant keep the order of the file. */
function inTimeOrder(events: readonly LogEvent[]): LogEvent[] {
  return events
    .map((event, index) => ({ event, index, at: Date.parse(event.time) }))
    .sort((a, b) => a.at - b.at || a.index - b.index)
    .map((entry) => entry.event);
}

/** The measures the crew logged when the night began, for a night whose `night.json` is gone. */
export function measuresFromLog(events: readonly LogEvent[]): Measures | undefined {
  const entry = events.filter((event) => event.agent === "crew" && event.step === "measures" && isRecord(event.data?.["measures"])).at(-1);
  const raw = entry?.data?.["measures"];
  if (!isRecord(raw)) return undefined;
  const measures: Record<string, number> = {};
  for (const [name, value] of Object.entries(raw)) {
    const n = numberOf(value);
    if (n !== undefined) measures[name] = n;
  }
  return measures;
}

/**
 * The night to report on. `night.json` holds only the newest night: for another date the night is
 * rebuilt from its own log (start, clean stop or last line, a red `master`).
 */
export function resolveNight(date: string, stored: Night | undefined, events: readonly LogEvent[]): Night {
  if (stored?.date === date) return stored;
  const first = events[0];
  const last = events.at(-1);
  const stop = events.filter((event) => event.agent === "crew" && event.step === "stop").at(-1);
  const green = events.filter((event) => event.agent === "master" && event.step === "green").at(-1);
  const lastGreenSha = stringOf(green?.data?.["headSha"]);
  const endEvent = stop ?? last;
  return {
    date,
    startedAt: first === undefined ? new Date(`${date}T00:00:00`).getTime() : Date.parse(first.time),
    ...(endEvent === undefined ? {} : { endedAt: Date.parse(endEvent.time) }),
    ...(events.some(isRedMaster) ? { modeOverride: "label-only" as const } : {}),
    ...(lastGreenSha === undefined ? {} : { lastGreenSha }),
  };
}

function isJobState(step: string): step is JobState {
  return (JOB_STATES as readonly string[]).includes(step);
}

/** A job made before the night is the night's only if the night logged it, and not just the `master` watch. */
function workedOnInNight(job: Job, night: Night, events: readonly LogEvent[]): boolean {
  if (job.createdAt >= night.startedAt) return true;
  return events.some((event) => event.job === job.key && event.agent !== "master");
}

/** The state the night's log last gave the job; `TRIAGED` when the night only triaged it. */
function stateAtEnd(job: Job, events: readonly LogEvent[]): JobState {
  const steps = events.filter((event) => event.agent === "job" && event.job === job.key && isJobState(event.step));
  const last = steps.at(-1)?.step;
  return last !== undefined && isJobState(last) ? last : "TRIAGED";
}

/** The job as it stood at the night's end: its restated state, without what only a later night could set. */
function asAtEnd(job: Job, events: readonly LogEvent[]): Job {
  const state = stateAtEnd(job, events);
  if (state === job.state) return job;
  const { mergeSha: _mergeSha, verifiedOnMaster: _verifiedOnMaster, closure: _closure, ...kept } = job;
  return { ...kept, state };
}

/**
 * The jobs that belong to the night: made, or still being worked on, while it ran, and (for a job
 * made earlier) logged by the night beyond the `master` watch. A job that changed after the night's
 * end is shown as it stood at the end.
 */
export function jobsOfNight(jobs: readonly Job[], night: Night, events: readonly LogEvent[]): Job[] {
  const end = night.endedAt;
  const inWindow = jobs.filter((job) => job.createdAt <= (end ?? Number.POSITIVE_INFINITY) && job.updatedAt >= night.startedAt);
  return inWindow
    .filter((job) => workedOnInNight(job, night, events))
    .map((job) => (end !== undefined && job.updatedAt > end ? asAtEnd(job, events) : job));
}

// ---- headline --------------------------------------------------------------------------------

function pair(before: Measures | undefined, after: Measures | undefined, metric: string): Pair {
  const b = before?.[metric];
  const a = after?.[metric];
  const change = b === undefined || a === undefined ? undefined : Math.round((a - b) * 100) / 100;
  return { ...(b === undefined ? {} : { before: b }), ...(a === undefined ? {} : { after: a }), ...(change === undefined ? {} : { change }) };
}

function directionOf(recovered: number): "recovered" | "grew" | "unchanged" {
  if (recovered > 0) return "recovered";
  return recovered < 0 ? "grew" : "unchanged";
}

function debtOf(before: Measures | undefined, after: Measures | undefined): Headline["debt"] {
  const { before: b, after: a } = pair(before, after, "sqale_index");
  const debt: Headline["debt"] = {
    ...(b === undefined ? {} : { before: b, beforeText: formatMinutes(b) }),
    ...(a === undefined ? {} : { after: a, afterText: formatMinutes(a) }),
  };
  if (b === undefined || a === undefined) return debt;
  const recovered = b - a;
  return { ...debt, recoveredMinutes: recovered, recoveredText: formatMinutes(recovered), direction: directionOf(recovered) };
}

function masterGateOf(events: readonly LogEvent[], night: Night): Headline["masterGate"] {
  const last = events.filter((event) => event.agent === "master" && (event.step === "green" || isRedMaster(event))).at(-1);
  if (last !== undefined) return last.step === "green" ? "green" : "red";
  return night.modeOverride === undefined ? "unknown" : "red";
}

function modeOf(events: readonly LogEvent[]): string | undefined {
  return stringOf(events.filter((event) => event.agent === "crew" && event.step === "start").at(-1)?.data?.["mode"]);
}

function headlineOf(input: ReportInput, events: readonly LogEvent[], before: Measures | undefined): Headline {
  const { jobs, night, measuresAfter } = input;
  const lastLine = events.at(-1);
  const endMs = night.endedAt ?? (lastLine === undefined ? undefined : Date.parse(lastLine.time));
  const mode = modeOf(events);
  const durationMinutes = endMs === undefined ? undefined : Math.max(0, Math.round((endMs - night.startedAt) / 60_000));
  return {
    date: night.date,
    ...(mode === undefined ? {} : { mode }),
    startedAt: stamp(night.startedAt),
    ...(endMs === undefined ? {} : { endedAt: stamp(endMs) }),
    endedCleanly: night.endedAt !== undefined,
    ...(durationMinutes === undefined ? {} : { durationMinutes, durationText: formatMinutes(durationMinutes) }),
    debt: debtOf(before, measuresAfter),
    codeSmells: pair(before, measuresAfter, "code_smells"),
    coverage: pair(before, measuresAfter, "coverage"),
    issuesClosed: jobs.filter((job) => job.state === "MERGED" && job.closure === "closed").length,
    mergedPrs: jobs.filter((job) => job.state === "MERGED").length,
    jobsByState: TERMINAL_STATES.map((state) => ({ state, count: jobs.filter((job) => job.state === state).length })),
    jobsQueued: jobs.filter((job) => QUEUED_STATES.includes(job.state)).length,
    jobsInFlight: jobs.filter((job) => !TERMINAL_STATES.includes(job.state) && !QUEUED_STATES.includes(job.state)).length,
    masterGate: masterGateOf(events, night),
    ...(night.lastGreenSha === undefined ? {} : { lastGreenSha: night.lastGreenSha }),
    heartbeats: events.filter((event) => event.step === "heartbeat").length,
  };
}

// ---- accounts settled and in default -----------------------------------------------------------

/** The size check's count, from the Gatekeeper's passing `check` event (the last one wins). */
function addedLinesByJob(events: readonly LogEvent[]): Map<string, number> {
  const found = new Map<string, number>();
  for (const event of events) {
    const added = numberOf(event.data?.["addedLines"]);
    if (event.agent === "gatekeeper" && event.step === "check" && added !== undefined) found.set(event.job, added);
  }
  return found;
}

function settledRow(job: Job, repo: string, added: Map<string, number>): SettledRow {
  const prUrl = prUrlOf(repo, job.prNumber);
  const addedLines = added.get(job.key);
  return {
    key: job.key,
    state: job.state === "MERGED" ? "MERGED" : "LABELLED",
    rule: job.rule,
    file: job.file,
    ...(job.prNumber === undefined ? {} : { pr: job.prNumber }),
    ...(prUrl === undefined ? {} : { prUrl }),
    ...(addedLines === undefined ? {} : { addedLines }),
    attempts: job.attempt,
    verifiedOnMaster: job.verifiedOnMaster === true,
    ...(job.closure === undefined ? {} : { closure: job.closure }),
    ...(job.skeptic === undefined ? {} : { skeptic: job.skeptic.verdict }),
  };
}

/** What a log line of this job says when it names a failure, newest last; `undefined` for any other line. */
function complaintOfEvent(event: LogEvent): string | undefined {
  if (event.agent === "skeptic" && event.step === "deny") return stringOf(event.data?.["reason"]) ?? event.msg;
  if (event.agent === "gatekeeper" && event.step === "check") {
    const lines = event.data?.["lines"];
    const text = Array.isArray(lines) ? lines.filter((line): line is string => typeof line === "string").join(" | ") : "";
    return text === "" ? undefined : text;
  }
  return event.step === "RETRY" || event.step === "incident" ? event.msg : undefined;
}

function complaintOf(job: Job, events: readonly LogEvent[]): string | undefined {
  const own = events.filter((event) => event.job === job.key).map(complaintOfEvent).filter((text): text is string => text !== undefined);
  const found = own.at(-1) ?? ((job.remoteFeedback ?? []).join(" | ") || job.skeptic?.reason);
  return found === undefined || found === "" ? undefined : cut(found);
}

function defaultRow(job: Job, repo: string, events: readonly LogEvent[]): DefaultRow {
  const prUrl = prUrlOf(repo, job.prNumber);
  const complaint = complaintOf(job, events);
  const reason = job.reason ?? "";
  return {
    key: job.key,
    rule: job.rule,
    file: job.file,
    ...(job.prNumber === undefined ? {} : { pr: job.prNumber }),
    ...(prUrl === undefined ? {} : { prUrl }),
    attempts: job.attempt,
    reason: cut(reason === "" ? "no reason recorded" : reason),
    reasonClass: reasonClassOf(job.reason),
    ...(complaint === undefined ? {} : { complaint }),
  };
}

// ---- refused, incidents, suspects, needs -------------------------------------------------------

/** The Scout's `skipped` tallies, summed over every scan of the night. */
function scoutSkips(events: readonly LogEvent[]): { scans: number; skipped: Tally[] } {
  const sums = new Map<string, number>();
  let scans = 0;
  for (const event of events) {
    const skipped = event.data?.["skipped"];
    if (event.agent !== "scout" || event.step !== "scan" || !isRecord(skipped)) continue;
    scans += 1;
    for (const [reason, n] of Object.entries(skipped)) sums.set(reason, (sums.get(reason) ?? 0) + (numberOf(n) ?? 0));
  }
  return { scans, skipped: [...sums].map(([reason, n]) => ({ reason, count: n })).sort(byCountThenName) };
}

function slashes(path: string): string {
  return path.split("\\").join("/");
}

/**
 * A suite as the repo knows it: `src/a.test.ts`. An old record holds the absolute worktree path
 * (`<worktreeDir>/<n>/src/a.test.ts`, either slash); everything up to and including `<n>/` is cut.
 */
export function repoRelativeSuite(name: string, worktreeDir: string | undefined): string {
  const path = slashes(name);
  if (worktreeDir === undefined) return path;
  let base = slashes(worktreeDir);
  while (base.endsWith("/")) base = base.slice(0, -1);
  const prefix = `${base}/`;
  if (!path.toLowerCase().startsWith(prefix.toLowerCase())) return path;
  const rest = path.slice(prefix.length);
  const slash = rest.indexOf("/");
  return slash > 0 && isDigits(rest.slice(0, slash)) ? rest.slice(slash + 1) : path;
}

function bySuiteThenJobs(a: { suite: string; jobs: string[] }, b: { suite: string; jobs: string[] }): number {
  return b.jobs.length - a.jobs.length || a.suite.localeCompare(b.suite);
}

/** Each flaky suite once, repo-relative, with the jobs it was flaky in. */
function flakySuitesOf(jobs: readonly Job[], worktreeDir: string | undefined): ReportData["incidents"]["flakySuites"] {
  const bySuite = new Map<string, string[]>();
  for (const job of jobs) {
    for (const name of job.flakySuites) {
      const suite = repoRelativeSuite(name, worktreeDir);
      const owners = bySuite.get(suite) ?? [];
      if (!owners.includes(job.key)) owners.push(job.key);
      bySuite.set(suite, owners);
    }
  }
  return [...bySuite].map(([suite, owners]) => ({ suite, jobs: owners })).sort(bySuiteThenJobs);
}

function incidentsOf(jobs: readonly Job[], events: readonly LogEvent[], worktreeDir: string | undefined): ReportData["incidents"] {
  const ordered = inTimeOrder(events);
  const pick = (agent: string, step: string, jobId?: string) => ordered.filter((e) => e.agent === agent && e.step === step && (jobId === undefined || e.job === jobId)).map(toIncident);
  return {
    items: ordered.filter((event) => event.step === "incident").map(toIncident),
    breakerTrips: pick("breaker", "trip"),
    crashes: pick("crew", "crash"),
    resumes: pick("crew", "resume", NO_JOB),
    restarts: Math.max(0, events.filter((event) => event.agent === "crew" && event.step === "start").length - 1),
    flakySuites: flakySuitesOf(jobs, worktreeDir),
  };
}

function failingRunOf(event: LogEvent): FailingRun {
  const runId = numberOf(event.data?.["runId"]);
  const url = stringOf(event.data?.["url"]);
  const headSha = stringOf(event.data?.["headSha"]);
  return { ...(runId === undefined ? {} : { runId }), ...(url === undefined ? {} : { url }), ...(headSha === undefined ? {} : { headSha }), message: event.msg };
}

function suspectRow(job: Job, repo: string): SuspectRow {
  const prUrl = prUrlOf(repo, job.prNumber);
  return {
    key: job.key,
    rule: job.rule,
    file: job.file,
    ...(job.prNumber === undefined ? {} : { pr: job.prNumber }),
    ...(prUrl === undefined ? {} : { prUrl }),
    ...(job.mergeSha === undefined ? {} : { mergeSha: job.mergeSha }),
  };
}

function unverifiedMerges(jobs: readonly Job[]): Job[] {
  return jobs.filter((job) => job.state === "MERGED" && job.verifiedOnMaster !== true);
}

function suspectsOf(input: ReportInput, events: readonly LogEvent[]): ReportData["suspects"] {
  const red = events.filter(isRedMaster);
  if (input.night.modeOverride !== "label-only" && red.length === 0) return undefined;
  const { lastGreenSha } = input.night;
  return {
    failingRuns: red.map(failingRunOf),
    ...(lastGreenSha === undefined ? {} : { lastGreenSha }),
    jobs: unverifiedMerges(input.jobs).map((job) => suspectRow(job, input.repo)),
  };
}

const OPEN_PR_CLASSES: readonly string[] = ["merge-conflict", "head-changed", "gate-coverage-only", "pr-closed", "sonar-timeout", "pr-ci-failed"];

function withPr(job: Job, repo: string): Pick<Need, "job" | "pr" | "prUrl"> {
  const prUrl = prUrlOf(repo, job.prNumber);
  return { job: job.key, ...(job.prNumber === undefined ? {} : { pr: job.prNumber }), ...(prUrl === undefined ? {} : { prUrl }) };
}

function openPrNeeds(jobs: readonly Job[], repo: string): Need[] {
  const needs: Need[] = [];
  for (const job of jobs) {
    const reasonClass = reasonClassOf(job.reason);
    if (job.state === "LABELLED") needs.push({ code: "open-pr", ...withPr(job, repo), detail: "labelled" });
    if (job.state === "ABANDONED" && OPEN_PR_CLASSES.includes(reasonClass)) needs.push({ code: "open-pr", ...withPr(job, repo), detail: reasonClass });
  }
  return needs;
}

function needsOf(input: ReportInput, events: readonly LogEvent[]): Need[] {
  const { jobs, repo, night } = input;
  const red = events.filter(isRedMaster);
  const runUrl = stringOf(red.at(-1)?.data?.["url"]);
  const needs: Need[] = [];
  if (red.length > 0 || night.modeOverride !== undefined) needs.push({ code: "red-master", ...(runUrl === undefined ? {} : { runUrl }) });
  if (night.modeOverride !== undefined) needs.push({ code: "label-only-lock" });
  needs.push(...openPrNeeds(jobs, repo));
  for (const job of unverifiedMerges(jobs)) needs.push({ code: "unverified-merge", ...withPr(job, repo) });
  for (const job of jobs.filter((j) => j.state === "MERGED" && j.verifiedOnMaster === true && j.closure !== "closed")) {
    needs.push({ code: "pending-closure", ...withPr(job, repo) });
  }
  const queued = jobs.filter((job) => QUEUED_STATES.includes(job.state)).length;
  if (queued > 0) needs.push({ code: "queued-carry-over", count: queued });
  return needs;
}

// ---- the whole report ------------------------------------------------------------------------

function skipReasonOf(job: Job): string {
  const reason = job.reason ?? "no reason recorded";
  return reason.startsWith(TRIAGE_PREFIX) ? TRIAGE_SKIP : reason;
}

/** The texts behind the `triage-skip` row: at most five, each cut to 120 characters, and how many more. */
function triageTextsOf(jobs: readonly Job[]): TriageTexts {
  const texts = jobs.filter((job) => job.state === "SKIPPED" && skipReasonOf(job) === TRIAGE_SKIP).map((job) => cut((job.reason ?? "").slice(TRIAGE_PREFIX.length), TRIAGE_TEXT_MAX));
  return { shown: texts.slice(0, TRIAGE_TEXTS_SHOWN), more: Math.max(0, texts.length - TRIAGE_TEXTS_SHOWN) };
}

function sumOf(rows: readonly Tally[]): number {
  return rows.reduce((sum, row) => sum + row.count, 0);
}

function countsOf(data: Omit<ReportData, "counts">): Counts {
  return {
    settled: data.settled.length,
    inDefault: data.inDefault.rows.length,
    scoutSkipped: sumOf(data.refused.scoutSkipped),
    skippedJobs: sumOf(data.refused.skippedJobs),
    incidents: data.incidents.items.length,
    breakerTrips: data.incidents.breakerTrips.length,
    crashes: data.incidents.crashes.length,
    resumes: data.incidents.resumes.length,
    suspects: data.suspects?.jobs.length ?? 0,
    needs: data.needs.length,
  };
}

/** Every number of the Morning Report, as plain data: no prose, no markdown. A pure function. */
export function buildReportData(input: ReportInput): ReportData {
  const events = input.log.events;
  const jobs = [...input.jobs].sort((a, b) => a.number - b.number);
  const sorted: ReportInput = { ...input, jobs };
  const before = input.measuresBefore ?? measuresFromLog(events);
  const added = addedLinesByJob(events);
  const abandoned = jobs.filter((job) => job.state === "ABANDONED");
  const rows = abandoned.map((job) => defaultRow(job, input.repo, events));
  const scout = scoutSkips(events);
  const suspects = suspectsOf(sorted, events);
  const data: Omit<ReportData, "counts"> = {
    repo: input.repo,
    skippedLogLines: input.log.skipped,
    labelOnlyLock: input.night.modeOverride !== undefined,
    headline: headlineOf(sorted, events, before),
    settled: jobs.filter((job) => job.state === "MERGED" || job.state === "LABELLED").map((job) => settledRow(job, input.repo, added)),
    inDefault: { rows, byClass: tally(rows, (row) => row.reasonClass).map(({ reason, count: n }) => ({ reasonClass: reason, count: n })) },
    refused: {
      scans: scout.scans,
      scoutSkipped: scout.skipped,
      skippedJobs: tally(jobs.filter((job) => job.state === "SKIPPED"), skipReasonOf),
      triage: triageTextsOf(jobs),
    },
    incidents: incidentsOf(jobs, events, input.worktreeDir),
    ...(suspects === undefined ? {} : { suspects }),
    needs: needsOf(sorted, events),
  };
  return { ...data, counts: countsOf(data) };
}
