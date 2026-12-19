import type { JsonObject, OrganHook } from "@future-agi/omega-core";
import type { Clock } from "./clock.ts";
import type { NightConfig } from "./config.ts";
import { diff, worktreePath } from "./git.ts";
import type { Logger } from "./log.ts";
import type { AskJson, JsonAgent } from "./models.ts";
import type { CommandRunner } from "./proc.ts";
import { fillTemplate, templateFor } from "./prompt.ts";
import type { Job, SkepticRecord } from "./state.ts";

/** The Skeptic's id, and the only entry of its lineage: it differs from the Fixer's, or the tree fails closed. */
export const SKEPTIC_ID = "skeptic";
export const SKEPTIC_PRODUCER = { id: SKEPTIC_ID, lineage: [SKEPTIC_ID] } as const;
/** The diff the model sees is cut to this many lines. */
export const MAX_DIFF_LINES = 80;
export const MAX_REASON_CHARS = 200;

const FIX_MARKER = "The fix:";

const INSTRUCTIONS = [
  "You review one small automated code fix.",
  "You get the SonarQube rule, its message, a description of the fix that was asked for, and the diff that was made.",
  "Does this diff change the program's behaviour beyond what the described fix does?",
  "A diff that only makes the described fix does not.",
  "Answer with JSON only: changes_behaviour is true when the diff does anything else, and reason says why in one short sentence.",
].join(" ");

const SCHEMA: JsonObject = {
  type: "object",
  properties: {
    changes_behaviour: { type: "boolean" },
    reason: { type: "string", maxLength: MAX_REASON_CHARS },
  },
  required: ["changes_behaviour", "reason"],
  additionalProperties: false,
};

type Answer = { changes_behaviour: boolean; reason: string };

function validate(raw: unknown): Answer | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const { changes_behaviour: changes, reason } = record;
  if (Object.keys(record).length !== 2) return undefined;
  if (typeof changes !== "boolean") return undefined;
  if (typeof reason !== "string" || reason.length > MAX_REASON_CHARS) return undefined;
  return { changes_behaviour: changes, reason };
}

/** The "The fix:" paragraph of a rule template: from that line to the next blank line. */
export function fixParagraph(template: string): string {
  const lines = template.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith(FIX_MARKER));
  if (start < 0) throw new Error(`the rule template has no "${FIX_MARKER}" paragraph`);
  const rest = lines.slice(start);
  const end = rest.findIndex((line) => line.trim() === "");
  return (end < 0 ? rest : rest.slice(0, end)).join("\n");
}

function cutDiff(text: string): string {
  const lines = text.trimEnd().split(/\r?\n/);
  if (lines.length <= MAX_DIFF_LINES) return lines.join("\n");
  return `${lines.slice(0, MAX_DIFF_LINES).join("\n")}\n... (${lines.length - MAX_DIFF_LINES} more line(s) not shown)`;
}

export type SkepticDeps = {
  config: Pick<NightConfig, "worktreeDir">;
  logger: Logger;
  run: CommandRunner;
  /** The model port (`createModelPort`): the model lock is already applied. */
  ask: AskJson;
  clock: Clock;
  /** Where the rule templates are; defaults to `prompts/rules/`. */
  rulesDir?: string;
};

/** What the Skeptic knows of one fix attempt: the hook for the task tree and, afterwards, what it decided. */
export type Skeptic = {
  hook: OrganHook;
  /** The last verdict, or `undefined` when the Skeptic was never asked (the checks rejected the attempt). */
  outcome(): SkepticRecord | undefined;
};

export type SkepticFactory = (job: Job) => Skeptic;

function modelInput(deps: SkepticDeps, job: Job, patch: string): string {
  const template = templateFor(job.rule, deps.rulesDir);
  const fix = fillTemplate(fixParagraph(template), { file: job.file, line: job.line, message: job.message, snippet: "" });
  return [`Rule: ${job.rule}`, `SonarQube message: ${job.message}`, `File: ${job.file}`, fix, "The diff:", patch].join("\n");
}

async function readDiff(deps: SkepticDeps, job: Job): Promise<string> {
  if (job.baseSha === undefined) throw new Error(`job ${job.key} has no baseSha`);
  const wt = worktreePath(deps.config.worktreeDir, job.number);
  return cutDiff(await diff(deps.run, wt, { baseSha: job.baseSha, file: job.file }));
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Asks the model. Everything but a clear "no behaviour change" is a deny. */
async function judge(deps: SkepticDeps, job: Job): Promise<SkepticRecord> {
  const started = deps.clock.now();
  const took = (): number => Math.max(0, deps.clock.now() - started);
  let input: string;
  try {
    input = modelInput(deps, job, await readDiff(deps, job));
  } catch (error) {
    return { verdict: "deny", reason: `no diff to judge: ${describeError(error)}`.slice(0, MAX_REASON_CHARS), ms: took() };
  }
  const agent: JsonAgent = { name: SKEPTIC_ID, instructions: INSTRUCTIONS, schema: SCHEMA };
  const answer = await deps.ask(agent, input, validate);
  if (!answer.ok) {
    const reason = answer.kind === "invalid" ? "invalid answer" : answer.kind;
    return { verdict: "deny", reason, ms: took() };
  }
  const { changes_behaviour: changes, reason } = answer.value;
  return { verdict: changes ? "deny" : "allow", reason, ms: answer.ms };
}

function logVerdict(deps: SkepticDeps, job: Job, record: SkepticRecord): void {
  const text = `${record.verdict}: ${record.reason} (${record.ms} ms)`;
  deps.logger.event("skeptic", job.key, record.verdict, text, { ...record });
}

/**
 * The Skeptic as a deny-only `gate` hook on the fix's task tree (amendments 4 and 10). It runs at the
 * `verdict` point, after `certify`, and judges only a diff the local checks passed: for a failed
 * certificate it does nothing, so it can never approve what the checks rejected. A deny, a model that
 * cannot answer, an invalid answer and a timeout all deny, and a deny abandons the job with no retry.
 */
export function createSkeptic(deps: SkepticDeps, job: Job): Skeptic {
  let record: SkepticRecord | undefined;
  const hook: OrganHook = {
    version: "omega-organ-hook/v1",
    id: SKEPTIC_ID,
    mode: "gate",
    points: ["verdict"],
    producer: SKEPTIC_PRODUCER,
    invoke: async (context) => {
      // A gate must answer; here "allow" only means "nothing to deny": the tree still needs the checks' own pass.
      if (context.certificate?.verdict !== "pass") {
        return { effects: [{ kind: "gate", decision: "allow", evidence: "the checks rejected this attempt; the Skeptic did not judge it" }] };
      }
      record = await judge(deps, job);
      logVerdict(deps, job, record);
      const decision = record.verdict === "allow" ? "allow" : "deny";
      return { effects: [{ kind: "gate", decision, evidence: `skeptic: ${record.reason}` }] };
    },
  };
  return { hook, outcome: () => record };
}

/** The factory the workflow calls once per fix. */
export function skepticFactory(deps: SkepticDeps): SkepticFactory {
  return (job) => createSkeptic(deps, job);
}

/** The record of a job whose Fixer is the stub: its patch is textbook and can never be pushed (amendment 5). */
export function skippedRecord(): SkepticRecord {
  return { verdict: "skipped", reason: "stub fixer", ms: 0 };
}
