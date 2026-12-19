import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PARSE_NAMES, bareCallIndexes } from "./bare-calls.ts";
import type { Clock } from "./clock.ts";
import { diff, worktreePath } from "./git.ts";
import type { CommandRunner } from "./proc.ts";
import type { Job } from "./state.ts";

/** What a Fixer reports. `rawDiff` is the whitespace-insensitive diff against `baseSha`, taken before prettier. */
export type FixOutcome = { status: "done" | "failed"; rawDiff: string; detail?: string };

/** The port the job workflow calls. The stub and (from M6) Tirion both fit it. */
export type Fixer = (job: Job, attempt: number, feedback?: string) => Promise<FixOutcome>;

/** The run was interrupted (Ctrl+C or SIGTERM) while the Fixer worked; the job keeps its state. */
export class FixerAbortedError extends Error {
  constructor() {
    super("the Fixer was interrupted");
    this.name = "FixerAbortedError";
  }
}

/** What `ProviderUnavailableError.message` starts with; the job loop looks for it in a failed step's error. */
export const PROVIDER_UNAVAILABLE_TEXT = "ollama unreachable after";

/**
 * Tirion kept exiting 75 (the provider is unreachable) until the back-off ran out. The job loop treats it
 * like an abort for that job: state, attempt and lease are kept, and the job is resumed later.
 */
export class ProviderUnavailableError extends Error {
  readonly tries: number;

  constructor(tries: number) {
    super(`${PROVIDER_UNAVAILABLE_TEXT} ${tries} tries`);
    this.name = "ProviderUnavailableError";
    this.tries = tries;
  }
}

export type StubOptions = {
  delayMs: number;
  signal: AbortSignal;
  clock: Clock;
  worktreeDir: string;
  run: CommandRunner;
};

function failed(detail: string): FixOutcome {
  return { status: "failed", rawDiff: "", detail };
}

/** Puts `Number.` in front of the first bare `parseInt(`/`parseFloat(` on `line` (1-based); undefined when there is none. */
export function applyParseFix(text: string, line: number): string | undefined {
  const lines = text.split("\n");
  const current = lines[line - 1];
  if (current === undefined) return undefined;
  const [first] = bareCallIndexes(current, PARSE_NAMES);
  if (first === undefined) return undefined;
  lines[line - 1] = `${current.slice(0, first)}Number.${current.slice(first)}`;
  return lines.join("\n");
}

/**
 * A Fixer that makes no model call. It waits `delayMs` (so a kill can land mid-fix), then applies the
 * textbook S7773 fix to the job's line. Any other rule, or a line with no bare call, is `failed`.
 * Config validation allows it only in `local` mode (amendment 5), so its patch can never be pushed.
 */
export function stubFixer(options: StubOptions): Fixer {
  const { delayMs, signal, clock, worktreeDir, run } = options;
  return async (job) => {
    await clock.sleep(delayMs, signal);
    if (signal.aborted) throw new FixerAbortedError();
    if (job.rule !== "typescript:S7773") return failed(`the stub only fixes typescript:S7773, not ${job.rule}`);
    if (job.baseSha === undefined) throw new Error(`job ${job.key} has no baseSha`);
    const wt = worktreePath(worktreeDir, job.number);
    const path = join(wt, job.file);
    const edited = applyParseFix(readFileSync(path, "utf8"), job.line);
    if (edited === undefined) return failed(`line ${job.line} of ${job.file} has no bare parseInt/parseFloat call`);
    writeFileSync(path, edited);
    const rawDiff = await diff(run, wt, { baseSha: job.baseSha, ignoreWhitespace: true, file: job.file });
    return { status: "done", rawDiff };
  };
}
