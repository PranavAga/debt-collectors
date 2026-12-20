import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runVerifiedTaskTree } from "@future-agi/omega-core";
import type { CertifyResult, OrganHook, SolveResult } from "@future-agi/omega-core";
import type { Clock } from "./clock.ts";
import type { NightConfig } from "./config.ts";
import { FixerAbortedError, ProviderUnavailableError } from "./fixer-stub.ts";
import type { FixOutcome, Fixer } from "./fixer-stub.ts";
import { errorLines, localChecks } from "./gatekeeper.ts";
import type { Certificate } from "./gatekeeper.ts";
import { diff, resetTo, worktreePath } from "./git.ts";
import type { Logger } from "./log.ts";
import type { CommandRunner } from "./proc.ts";
import { fillTemplate, retryPrompt, templateFor, writeJobPrompt } from "./prompt.ts";
import { snippet } from "./scout.ts";
import type { Job, JobPatch, JobState, JobStore } from "./state.ts";
import { classifyExit } from "./tirion.ts";
import type { TirionRunInput, TirionRunResult } from "./tirion.ts";

/** The Fixer's whitespace-insensitive diff, taken before prettier, in `<nightDir>/checks/<key>-a<N>/`. The Gatekeeper compares against it. */
export const RAW_DIFF_FILE = "raw.diff";
/** The error lines that rejected an attempt: the durable copy of the next attempt's feedback. */
export const ERRORS_FILE = "errors.txt";

/** Who made the diff, so the tree can refuse a gate that shares its lineage (the Skeptic's is `skeptic`). */
export const FIXER_PRODUCER = { id: "fixer", lineage: ["fixer"] } as const;

const NODE = "node";
const PRETTIER_BIN = "node_modules/prettier/bin/prettier.cjs";
const PRETTIER_TIMEOUT_MS = 120_000;

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `<nightDir>/checks/<key>-a<N>/`, made when it is missing. Reports go here, never inside the worktree. */
export function checksDirFor(nightDir: string, key: string, attempt: number): string {
  const dir = join(nightDir, "checks", `${key}-a${Math.max(attempt, 1)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// ---- the real Fixer ---------------------------------------------------------------------------

export type FixerDeps = {
  config: Pick<NightConfig, "nightDir" | "worktreeDir" | "snippetRadius"> & { tirion: Pick<NightConfig["tirion"], "backoffMs" | "maxBackoffs" | "timeoutSec"> };
  logger: Logger;
  run: CommandRunner;
  /** The crew's abort signal. */
  signal: AbortSignal;
  clock: Clock;
  /** One launch of Tirion (`runTirion` in production). */
  tirion: (input: TirionRunInput) => Promise<TirionRunResult>;
  /** Where the rule templates are; defaults to `prompts/rules/`. */
  rulesDir?: string;
};

type Settled = { status: "done" } | { status: "failed"; detail: string };

function failureDetail(deps: FixerDeps, result: TirionRunResult, session: string): string {
  if (result.held) return `tirion session ${session} still held after a kill`;
  if (result.exitCode === 130 || result.exitCode === 143) return `tirion timed out after ${deps.config.tirion.timeoutSec} s`;
  return `tirion exited with code ${result.exitCode}`;
}

/**
 * Runs Tirion until it settles. Exit 75 (the provider is unreachable) waits `backoffMs` and reruns the
 * same session; it is not an attempt. After `maxBackoffs` in a row it gives up with
 * `ProviderUnavailableError`. An interrupted run throws `FixerAbortedError`.
 */
async function tirionUntilSettled(deps: FixerDeps, job: Job, attempt: number, wt: string, promptFile: string): Promise<Settled> {
  const { backoffMs, maxBackoffs } = deps.config.tirion;
  const session = `fix-${job.key}-a${attempt}`;
  for (let unreachable = 1; ; unreachable += 1) {
    const result = await deps.tirion({ key: job.key, attempt, wt, promptFile, signal: deps.signal });
    const exit = classifyExit(result.exitCode, deps.signal.aborted);
    if (exit === "resume" || (deps.signal.aborted && exit !== "done")) throw new FixerAbortedError();
    if (exit === "done") return { status: "done" };
    if (exit === "failed") {
      if (result.held) deps.logger.event("fixer", job.key, "incident", `tirion session ${session} still held after a kill`);
      return { status: "failed", detail: failureDetail(deps, result, session) };
    }
    if (unreachable >= maxBackoffs) throw new ProviderUnavailableError(unreachable);
    deps.logger.event("fixer", job.key, "backoff", `ollama unreachable (try ${unreachable} of ${maxBackoffs}); waiting ${backoffMs} ms, then the same session ${session}`);
    await deps.clock.sleep(backoffMs, deps.signal);
    if (deps.signal.aborted) throw new FixerAbortedError();
  }
}

function buildPrompt(deps: FixerDeps, job: Job, wt: string, attempt: number, feedback: string | undefined): string {
  const template = templateFor(job.rule, deps.rulesDir);
  const lines = snippet(readFileSync(join(wt, job.file), "utf8"), job.line, deps.config.snippetRadius);
  const filled = fillTemplate(template, { file: job.file, line: job.line, message: job.message, snippet: lines });
  const text = feedback === undefined ? filled : retryPrompt(filled, feedback.split("\n"), job.line);
  return writeJobPrompt(deps.config.nightDir, job.key, attempt, text);
}

/** Prettier on the one file; a failure is logged, and the Gatekeeper's own checks then judge the file. */
async function runPrettier(deps: FixerDeps, job: Job, wt: string): Promise<void> {
  const result = await deps.run(NODE, [PRETTIER_BIN, "--write", job.file], { cwd: wt, timeoutMs: PRETTIER_TIMEOUT_MS });
  if (result.status === "exited" && result.code === 0) return;
  const why = result.status === "exited" ? `exit ${result.code}: ${result.stderr.trim().split("\n")[0] ?? ""}` : result.status;
  deps.logger.event("fixer", job.key, "prettier", `prettier did not finish cleanly (${why})`);
}

/**
 * The real Fixer: the rule's prompt (with the checks' error lines on a retry), Tirion with its exit-75
 * loop, then the raw diff, then prettier. The raw diff comes first, so the Gatekeeper's whitespace check
 * can tell prettier's edits from Tirion's. The worktree must already be reset to `baseSha`.
 */
export function createFixer(deps: FixerDeps): Fixer {
  return async (job, attempt, feedback) => {
    if (job.baseSha === undefined) throw new Error(`job ${job.key} has no baseSha`);
    const wt = worktreePath(deps.config.worktreeDir, job.number);
    const promptFile = buildPrompt(deps, job, wt, attempt, feedback);
    const settled = await tirionUntilSettled(deps, job, attempt, wt, promptFile);
    if (settled.status === "failed") return { status: "failed", rawDiff: "", detail: settled.detail };
    const rawDiff = await diff(deps.run, wt, { baseSha: job.baseSha, ignoreWhitespace: true, file: job.file });
    await runPrettier(deps, job, wt);
    return { status: "done", rawDiff };
  };
}

// ---- the retry tree ---------------------------------------------------------------------------

export type RetryDeps = {
  config: Pick<NightConfig, "nightDir" | "worktreeDir" | "maxFixAttempts" | "maxAddedLines" | "allowlist">;
  store: JobStore;
  logger: Logger;
  run: CommandRunner;
  /** The Fixer: Tirion in the crew, the stub in local mode with `--fixer stub`. */
  fixer: Fixer;
  signal: AbortSignal;
  /** Sets the job's state once and logs it (the workflow's `enter`; a repeat is a no-op). */
  enter: (state: JobState, msg: string, patch?: JobPatch) => Job;
};

export type RetryResult = {
  verified: boolean;
  /** Why the fix was not verified; empty when it was. */
  reason: string;
  /** The checks' timings of the last certificate, as `name N ms, ...`. */
  timings: string;
};

type Start = { kind: "resume" | "recertify" | "new"; firstAttempt: number };

/**
 * Where this run of the tree starts, from the job store (plan problem 5): a job in FIXING resumes that
 * attempt; a job in FIXED crashed during the checks, so they run again; anything else is a new attempt.
 */
function startOf(job: Job): Start {
  if (job.attempt >= 1 && job.state === "FIXING") return { kind: "resume", firstAttempt: job.attempt };
  if (job.attempt >= 1 && job.state === "FIXED") return { kind: "recertify", firstAttempt: job.attempt };
  return { kind: "new", firstAttempt: job.attempt + 1 };
}

export function describeTimings(cert: Certificate): string {
  return Object.entries(cert.timings)
    .map(([name, ms]) => `${name} ${ms} ms`)
    .join(", ");
}

type Current = { attempt: number; outcome: FixOutcome };

type Round = {
  deps: RetryDeps;
  key: string;
  kind: Start["kind"];
  /** True until the first `solve` of this run. */
  first: boolean;
  current?: Current;
  lastFailure?: string;
  lastPassed: boolean;
  timings: string;
};

function mustGet(deps: RetryDeps, key: string): Job {
  const job = deps.store.get(key);
  if (job === undefined) throw new Error(`unknown job ${key}`);
  return job;
}

function worktreeOf(deps: RetryDeps, job: Job): string {
  return worktreePath(deps.config.worktreeDir, job.number);
}

/** The attempt's number goes into the store (state FIXING) before anything else happens. */
function beginAttempt(round: Round, job: Job): number {
  const { deps } = round;
  const next = job.attempt + 1;
  if (job.state === "FIXING" || job.state === "FIXED") {
    deps.store.setState(job.key, "RETRY");
    deps.logger.event("job", job.key, "RETRY", `attempt ${job.attempt} was rejected; trying attempt ${next}`);
  }
  deps.enter("FIXING", `fix attempt ${next} started`, { attempt: next });
  return next;
}

/** A killed Fixer may have left a half-made edit, and a rejected attempt left its own: every attempt starts from the base. */
async function resetToBase(round: Round, job: Job): Promise<void> {
  const { deps } = round;
  if (job.baseSha === undefined) throw new Error(`job ${job.key} has no baseSha`);
  const staleLock = await resetTo(deps.run, worktreeOf(deps, job), job.baseSha);
  if (staleLock !== undefined) deps.logger.event("job", job.key, "incident", `stale git lock removed: ${staleLock}`);
}

/** SonarQube's complaint about attempt 1, one line per issue or failed condition (a remote retry's feedback). */
function remoteFeedbackOf(job: Job, attempt: number): string | undefined {
  const lines = job.remoteFeedback ?? [];
  return attempt >= 2 && lines.length > 0 ? lines.join("\n") : undefined;
}

function savedFeedback(deps: RetryDeps, key: string, attempt: number): string | undefined {
  if (attempt < 2) return undefined;
  const path = join(checksDirFor(deps.config.nightDir, key, attempt - 1), ERRORS_FILE);
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

async function runFixer(round: Round, job: Job, attempt: number, feedback: string | undefined): Promise<FixOutcome> {
  const { deps } = round;
  try {
    return await deps.fixer(job, attempt, feedback);
  } catch (error) {
    if (deps.signal.aborted || error instanceof FixerAbortedError || error instanceof ProviderUnavailableError) throw error;
    return { status: "failed", rawDiff: "", detail: `the Fixer crashed: ${describeError(error)}` };
  }
}

function finishAttempt(round: Round, attempt: number, outcome: FixOutcome): SolveResult {
  const { deps, key } = round;
  round.current = { attempt, outcome };
  if (outcome.status === "failed") {
    return { output: { status: "failed", attempt, detail: outcome.detail ?? "the Fixer reported failure" }, producer: FIXER_PRODUCER };
  }
  writeFileSync(join(checksDirFor(deps.config.nightDir, key, attempt), RAW_DIFF_FILE), outcome.rawDiff);
  deps.enter("FIXED", `fix attempt ${attempt} finished`);
  return { output: { status: "done", attempt }, producer: FIXER_PRODUCER };
}

/** The crash came during `certify`: no Tirion, no reset; the saved raw diff goes back to the checks. */
function recertify(round: Round, job: Job): SolveResult {
  const { deps } = round;
  const path = join(checksDirFor(deps.config.nightDir, job.key, job.attempt), RAW_DIFF_FILE);
  const rawDiff = existsSync(path) ? readFileSync(path, "utf8") : "";
  round.current = { attempt: job.attempt, outcome: { status: "done", rawDiff } };
  deps.logger.event("job", job.key, "recertify", `attempt ${job.attempt} was fixed before the restart; running its checks again`);
  return { output: { status: "done", attempt: job.attempt }, producer: FIXER_PRODUCER };
}

async function solve(round: Round, feedback: string | undefined): Promise<SolveResult> {
  const { deps, key } = round;
  const job = mustGet(deps, key);
  const kind = round.first ? round.kind : "new";
  round.first = false;
  round.lastFailure = undefined;
  round.lastPassed = false;
  if (kind === "recertify") return recertify(round, job);
  const attempt = kind === "resume" ? job.attempt : beginAttempt(round, job);
  const started = mustGet(deps, key);
  await resetToBase(round, started);
  const outcome = await runFixer(round, started, attempt, feedback ?? remoteFeedbackOf(started, attempt) ?? savedFeedback(deps, key, attempt));
  return finishAttempt(round, attempt, outcome);
}

function describeLines(lines: readonly string[], failedCheck: string | undefined): string {
  return `${failedCheck ?? "the checks"} failed: ${lines.join(" | ")}`;
}

function mergeCertificate(deps: RetryDeps, job: Job, cert: Certificate): void {
  const flakySuites = [...new Set([...job.flakySuites, ...cert.flakySuites])];
  deps.store.patch(job.key, { timings: { ...job.timings, ...cert.timings }, flakySuites });
}

function rejected(round: Round, attempt: number, reason: string, evidence: string): CertifyResult {
  const { deps, key } = round;
  round.lastFailure = reason;
  round.lastPassed = false;
  writeFileSync(join(checksDirFor(deps.config.nightDir, key, attempt), ERRORS_FILE), evidence);
  return { verdict: "fail", evidence, certificateKind: "execute" };
}

async function certify(round: Round): Promise<CertifyResult> {
  const { deps, key } = round;
  const { current } = round;
  if (current === undefined) throw new Error(`job ${key}: certify ran before any attempt`);
  const { attempt, outcome } = current;
  const job = mustGet(deps, key);
  if (outcome.status === "failed") {
    const reason = outcome.detail ?? "the Fixer reported failure";
    deps.logger.event("gatekeeper", key, "check", `attempt ${attempt} not checked: ${reason}`, { attempt, lines: [reason] });
    return rejected(round, attempt, reason, reason);
  }
  if (job.baseSha === undefined) throw new Error(`job ${key} has no baseSha`);
  const dir = checksDirFor(deps.config.nightDir, key, attempt);
  const input = { wt: worktreeOf(deps, job), job, baseSha: job.baseSha, rawDiff: outcome.rawDiff, run: deps.run, checksDir: dir, config: deps.config };
  const cert = await localChecks(input);
  mergeCertificate(deps, job, cert);
  round.timings = describeTimings(cert);
  if (cert.verdict === "pass") {
    deps.logger.event("gatekeeper", key, "check", `attempt ${attempt}: every check passed after ${round.timings}`, {
      attempt,
      ...(cert.addedLines === undefined ? {} : { addedLines: cert.addedLines }),
    });
    round.lastPassed = true;
    return { verdict: "pass", evidence: "every local check passed", certificateKind: "execute" };
  }
  const lines = errorLines(cert);
  deps.logger.event("gatekeeper", key, "check", `${cert.failedCheck ?? "a check"} failed after ${round.timings}`, { attempt, lines });
  return rejected(round, attempt, describeLines(lines, cert.failedCheck), lines.join("\n") || `${cert.failedCheck ?? "a check"} failed`);
}

/**
 * The fix and its one retry, as a `runVerifiedTaskTree` (recipe 50): `solve` is the Fixer, `certify` is
 * the Gatekeeper's local checks. The attempt counter lives in the job store, never in the tree: a fresh
 * job gets `maxFixAttempts` tries, a job resumed in attempt N gets what is left. Attempt 2 runs on a
 * worktree reset to `baseSha` and is told only the error lines, never the old diff.
 * `hooks` go to the tree as they are: M8's Skeptic is a deny-only `gate` hook here.
 */
export async function fixWithRetry(job: Job, deps: RetryDeps, hooks?: readonly OrganHook[]): Promise<RetryResult> {
  const start = startOf(job);
  const maxAttempts = Math.max(1, deps.config.maxFixAttempts - start.firstAttempt + 1);
  const round: Round = { deps, key: job.key, kind: start.kind, first: true, lastPassed: false, timings: "" };
  const tree = await runVerifiedTaskTree(`Fix ${job.rule} at ${job.file}:${job.line} (${job.key})`, {
    solve: (_node, ctx) => solve(round, ctx.feedback),
    certify: () => certify(round),
    // A fix is not split into parts: a node that cannot be verified is abandoned.
    decompose: () => Promise.resolve({ subgoals: [] }),
    maxAttemptsPerNode: maxAttempts,
    deadRouteThreshold: maxAttempts,
    concurrency: 1,
    signal: deps.signal,
    ...(hooks === undefined ? {} : { hooks }),
  });
  if (tree.verified) return { verified: true, reason: "", timings: round.timings };
  // The checks' own words when they rejected the last attempt; else the tree's (an organ gate's denial).
  const checked = round.lastPassed ? undefined : round.lastFailure;
  return { verified: false, reason: checked ?? tree.root.evidence ?? tree.reason ?? "the fix was not verified", timings: round.timings };
}

/** Where the checks of an attempt keep their files (the workflow reads it for the base report). */
export function checksPath(nightDir: string, key: string, attempt: number): string {
  return resolve(checksDirFor(nightDir, key, attempt));
}
