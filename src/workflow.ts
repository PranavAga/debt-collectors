import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineWorkflow, inputStep, outputStep, tool, toolStep } from "@future-agi/omega-core";
import type { AgentWorkflow, JsonObject, ToolDefinition } from "@future-agi/omega-core";
import type { Mode, NightConfig } from "./config.ts";
import { FixerAbortedError } from "./fixer-stub.ts";
import type { Fixer } from "./fixer-stub.ts";
import { fixWithRetry, checksDirFor, RAW_DIFF_FILE } from "./fixer.ts";
import { countRules } from "./gatekeeper.ts";
import { branchFor, commitFiles, deleteLocalBranch, diff, ensureJunction, ensureWorktree, removeWorktree, worktreePath } from "./git.ts";
import type { Logger } from "./log.ts";
import type { OwnedLock } from "./mutex.ts";
import type { CommandRunner } from "./proc.ts";
import { skippedRecord } from "./skeptic.ts";
import type { Skeptic, SkepticFactory } from "./skeptic.ts";
import { isTerminal } from "./state.ts";
import type { Job, JobPatch, JobState, JobStore, SkepticRecord } from "./state.ts";

export type { Fixer, FixOutcome } from "./fixer-stub.ts";

export const TOOL_NAMES = {
  worktree: "job_worktree",
  fix: "job_fix",
  finish: "job_finish",
  push: "job_push",
  pr: "job_pr",
  sonar: "job_sonar",
  label: "job_label",
  merge: "job_merge",
} as const;
export { RAW_DIFF_FILE };

/** Everything the job tools reach for. Tests hand in fakes; the crew hands in the real ports. */
export type WorkflowDeps = {
  config: Pick<
    NightConfig,
    "targetDir" | "worktreeDir" | "nightDir" | "baseBranch" | "branchPrefix" | "maxAddedLines" | "allowlist" | "maxFixAttempts" | "commitAuthor" | "fixer"
  >;
  store: JobStore;
  logger: Logger;
  run: CommandRunner;
  fixer: Fixer;
  /** The Fixer lock: one job in `fix` (all its attempts and their checks) at a time. */
  lock: OwnedLock;
  /** The crew's abort signal (Ctrl+C, SIGTERM). */
  signal: AbortSignal;
  /**
   * Builds the Skeptic for one fix (a deny-only `gate` hook on the fix's task tree). Every Fixer but the
   * stub needs it: a fix with no Skeptic wired is refused, never pushed unreviewed (amendment 10).
   */
  skeptic?: SkepticFactory;
};

/** The steps after `fix`, by mode: `local` stops before any push; `label-only` publishes and labels; `merge` publishes and merges. */
const TAIL_STEPS = {
  local: ["finish"],
  "label-only": ["push", "pr", "sonar", "label"],
  merge: ["push", "pr", "sonar", "merge"],
} as const;

/**
 * The job's step graph. `local` ends at `LOCAL_DONE` (worktree, fix, finish); `label-only` ends at
 * `LABELLED` (worktree, fix, push, pr, sonar, label); `merge` ends at `MERGED` (worktree, fix, push, pr,
 * sonar, merge). The Skeptic is not a step: it is a hook inside `fix`, before anything is pushed.
 */
export function buildJobWorkflow(mode: Mode): AgentWorkflow {
  const key = { arguments: { key: "{{input.key}}" } };
  const tail = TAIL_STEPS[mode];
  return defineWorkflow({
    id: "fix-job",
    name: "Fix job",
    steps: [
      inputStep(),
      toolStep("worktree", TOOL_NAMES.worktree, key),
      toolStep("fix", TOOL_NAMES.fix, key),
      ...tail.map((name) => toolStep(name, TOOL_NAMES[name], key)),
      outputStep("final", { inputFrom: `nodes.${tail[tail.length - 1]}.content` }),
    ],
  }).workflow;
}

// ---- helpers ---------------------------------------------------------------------------------

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function mustGet(deps: Pick<WorkflowDeps, "store">, key: string): Job {
  const job = deps.store.get(key);
  if (job === undefined) throw new Error(`unknown job ${key}`);
  return job;
}

/**
 * The main path, in order. `RETRY`, `ABANDONED`, `SKIPPED` and `LOCAL_DONE` are not on it: they come
 * after `MERGED` in `JOB_STATES`, so an index comparison would count a job in `RETRY` as past every step.
 */
export const MAIN_PATH: readonly JobState[] = [
  "CLAIMED",
  "WORKTREE_READY",
  "FIXING",
  "FIXED",
  "TESTED",
  "REVIEWED",
  "PUSHED",
  "PR_OPEN",
  "SONAR_PENDING",
  "GATE_PASSED",
  "MERGED",
];

/** True when `job` is on the main path at `state` or beyond it. A state off the path (such as `RETRY`) has reached nothing. */
export function reached(job: Pick<Job, "state">, state: JobState): boolean {
  const at = MAIN_PATH.indexOf(job.state);
  const wanted = MAIN_PATH.indexOf(state);
  return at >= 0 && wanted >= 0 && at >= wanted;
}

function attemptOf(job: Job): number {
  return Math.max(job.attempt, 1);
}

function checksDirOf(deps: WorkflowDeps, job: Job): string {
  return checksDirFor(deps.config.nightDir, job.key, attemptOf(job));
}

export function worktreeOf(deps: Pick<WorkflowDeps, "config">, job: Job): string {
  return worktreePath(deps.config.worktreeDir, job.number);
}

/** Sets the job's state on a step (a repeat is a no-op) and logs the change as an event named after the state. */
export function enter(deps: WorkflowDeps, key: string, state: JobState, msg: string, patch: JobPatch = {}): Job {
  const job = mustGet(deps, key);
  if (reached(job, state)) return Object.keys(patch).length === 0 ? job : deps.store.patch(key, patch);
  const next = deps.store.setState(key, state, patch);
  deps.logger.event("job", key, state, msg);
  return next;
}

export function finished(job: Job): JsonObject {
  return { status: job.state, ...(job.reason === undefined ? {} : { reason: job.reason }) };
}

// ---- abandon ---------------------------------------------------------------------------------

/** Keeps what the Fixer left, for a judge: `runs/<date>/diffs/<key>-a<N>.diff`. Never overwrites, so a repeat is harmless. */
async function saveDiff(deps: WorkflowDeps, job: Job): Promise<void> {
  const file = join(deps.logger.dir, "diffs", `${job.key}-a${attemptOf(job)}.diff`);
  const wt = worktreeOf(deps, job);
  if (existsSync(file) || job.baseSha === undefined || !existsSync(wt)) return;
  try {
    const text = await diff(deps.run, wt, { baseSha: job.baseSha });
    mkdirSync(join(deps.logger.dir, "diffs"), { recursive: true });
    writeFileSync(file, text);
    deps.logger.event("job", job.key, "diff", `saved the diff to ${file}`);
  } catch (error) {
    deps.logger.event("job", job.key, "diff", `could not save the diff: ${describeError(error)}`);
  }
}

/** Says in a log line that the job's PR, if it has one, stays open for a human (the Morning Report lists these). */
function withPrNote(job: Job, reason: string): string {
  return job.prNumber === undefined ? reason : `${reason} (PR #${job.prNumber} stays open)`;
}

/**
 * Deletes the job's local branch once its worktree is gone. Only for a job that ends MERGED or ABANDONED:
 * a LOCAL_DONE or LABELLED branch is the only copy of its fix, or is kept for a human. A failure is logged, never fatal.
 */
export async function dropLocalBranch(deps: WorkflowDeps, job: Job): Promise<void> {
  if (job.branch === undefined) return;
  try {
    if (await deleteLocalBranch(deps.run, deps.config.targetDir, job.branch)) {
      deps.logger.event("job", job.key, "cleanup", `deleted the local branch ${job.branch}`);
    }
  } catch (error) {
    deps.logger.event("job", job.key, "cleanup", `could not delete the local branch ${job.branch}: ${describeError(error)}`);
  }
}

/** Ends the job ABANDONED: diff saved, worktree removed (junction first), local branch deleted, then the state. */
export async function abandon(deps: WorkflowDeps, job: Job, reason: string): Promise<JsonObject> {
  await saveDiff(deps, job);
  try {
    await removeWorktree(deps.run, { targetDir: deps.config.targetDir, worktreeDir: deps.config.worktreeDir, jobNumber: job.number });
  } catch (error) {
    deps.logger.event("job", job.key, "cleanup", `could not remove the worktree: ${describeError(error)}`);
  }
  await dropLocalBranch(deps, job);
  const ended = deps.store.setState(job.key, "ABANDONED", { reason });
  deps.logger.event("job", job.key, "ABANDONED", withPrNote(job, reason));
  deps.lock.release(job.key);
  return finished(ended);
}

/**
 * Abandons a job from outside the workflow (a step threw, or a resume was refused), through the same
 * path the steps use: diff saved, worktree removed with the junction first, local branch deleted, the state
 * written, an `ABANDONED` event logged. A job that already ended is returned as it is.
 */
export async function abandonJob(deps: WorkflowDeps, key: string, reason: string): Promise<Job> {
  const job = mustGet(deps, key);
  if (isTerminal(job.state)) return job;
  await abandon(deps, job, reason);
  return mustGet(deps, key);
}

// ---- the steps -------------------------------------------------------------------------------

async function beforeCounts(deps: WorkflowDeps, job: Job, wt: string): Promise<Record<string, number>> {
  const report = await countRules({
    wt,
    file: job.file,
    allowlist: deps.config.allowlist,
    run: deps.run,
    outFile: join(checksDirOf(deps, job), "report-base.json"),
  });
  return report.counts;
}

/** A kill left git's lock in the job's worktree; it was removed, and that is an incident worth a line. */
function logStaleLock(deps: WorkflowDeps, key: string, path: string): void {
  deps.logger.event("job", key, "incident", `stale git lock removed: ${path}`);
}

async function worktreeStep(deps: WorkflowDeps, key: string): Promise<JsonObject> {
  const job = mustGet(deps, key);
  if (isTerminal(job.state)) return finished(job);
  const { config, run } = deps;
  const branch = branchFor(key, config.branchPrefix);
  const info = await ensureWorktree(run, {
    targetDir: config.targetDir,
    worktreeDir: config.worktreeDir,
    jobNumber: job.number,
    branch,
    baseRef: `origin/${config.baseBranch}`,
  });
  if (info.staleLock !== undefined) logStaleLock(deps, key, info.staleLock);
  await ensureJunction(run, info.path, join(config.targetDir, "node_modules"));
  const baseSha = job.baseSha ?? info.baseSha;
  // The "before" counts are taken once, on the untouched worktree.
  const baseCounts = job.baseCounts ?? (await beforeCounts(deps, job, info.path));
  const patch: JobPatch = { baseSha, branch, baseCounts };
  // A remote retry reuses the worktree and keeps its state (RETRY): the fix step moves it on to FIXING.
  if (job.state === "RETRY") deps.store.patch(key, patch);
  else enter(deps, key, "WORKTREE_READY", `worktree ready at ${info.path} on ${branch}, base ${baseSha.slice(0, 10)}`, patch);
  return { status: job.state === "RETRY" ? "RETRY" : "WORKTREE_READY", path: info.path, branch, baseSha };
}

async function fixStep(deps: WorkflowDeps, key: string): Promise<JsonObject> {
  const job = mustGet(deps, key);
  if (isTerminal(job.state)) return finished(job);
  // Killed between TESTED and REVIEWED: the verdict was stored with TESTED, so the review is finished from it.
  if (job.state === "TESTED") return review(deps, job);
  if (reached(job, "REVIEWED")) return { status: job.state, resumed: true };
  if (job.baseSha === undefined) throw new Error(`job ${key} has no baseSha`);
  if (!(await deps.lock.acquire(key, deps.signal))) throw new FixerAbortedError();
  try {
    return await fixAndCommit(deps, job);
  } finally {
    deps.lock.release(key);
  }
}

function commitMessage(job: Job): string {
  return `Fix ${job.rule} in ${job.file} (SonarQube ${job.key})`;
}

/** The stub Fixer skips the Skeptic (its patch is textbook and can never be pushed); every other Fixer needs one. */
function skepticFor(deps: WorkflowDeps, job: Job): Skeptic | undefined {
  if (deps.config.fixer === "stub") {
    deps.logger.event("skeptic", job.key, "skipped", "skeptic skipped: stub fixer");
    return undefined;
  }
  if (deps.skeptic === undefined) throw new Error(`job ${job.key}: no Skeptic is wired for the ${deps.config.fixer} Fixer; refusing to fix unreviewed`);
  return deps.skeptic(job);
}

/** A fix that was not verified ends the job; the Skeptic's own words are the reason when it was the one that said no. */
async function abandonUnverified(deps: WorkflowDeps, key: string, reason: string, skeptic: Skeptic | undefined): Promise<JsonObject> {
  const verdict = skeptic?.outcome();
  if (verdict?.verdict === "deny") deps.store.patch(key, { skeptic: verdict });
  const why = verdict?.verdict === "deny" ? `skeptic: ${verdict.reason}` : reason;
  return abandon(deps, mustGet(deps, key), why);
}

/** The record the Skeptic left, or a fail-closed refusal: a verified tree without an `allow` is never trusted. */
function allowedRecord(skeptic: Skeptic | undefined): SkepticRecord | undefined {
  if (skeptic === undefined) return skippedRecord();
  const record = skeptic.outcome();
  return record?.verdict === "allow" ? record : undefined;
}

/** TESTED to REVIEWED, from the verdict stored on the job. No verdict, or a deny, ends the job. */
async function review(deps: WorkflowDeps, job: Job): Promise<JsonObject> {
  const record = job.skeptic;
  if (record === undefined || record.verdict === "deny") {
    return abandon(deps, job, `skeptic: ${record?.reason ?? "no verdict recorded"}`);
  }
  const note = record.verdict === "skipped" ? "the Skeptic was skipped (stub fixer)" : `the Skeptic found no behaviour change (${record.reason})`;
  enter(deps, job.key, "REVIEWED", note);
  return { status: "REVIEWED", attempt: job.attempt, skeptic: record.verdict };
}

/** Both attempts and their checks, under the Fixer lock; a verified, reviewed fix is committed, anything else abandons the job. */
async function fixAndCommit(deps: WorkflowDeps, job: Job): Promise<JsonObject> {
  const { key } = job;
  const skeptic = skepticFor(deps, job);
  const result = await fixWithRetry(job, {
    config: deps.config,
    store: deps.store,
    logger: deps.logger,
    run: deps.run,
    fixer: deps.fixer,
    signal: deps.signal,
    enter: (state, msg, patch) => enter(deps, key, state, msg, patch),
  }, skeptic === undefined ? undefined : [skeptic.hook]);
  if (!result.verified) return abandonUnverified(deps, key, result.reason, skeptic);
  const record = allowedRecord(skeptic);
  if (record === undefined) return abandonUnverified(deps, key, "skeptic: no verdict", undefined);
  const checked = mustGet(deps, key);
  const commit = await commitFiles(deps.run, worktreeOf(deps, checked), [checked.file], commitMessage(checked), deps.config.commitAuthor);
  enter(deps, key, "TESTED", `local checks passed (${result.timings}); committed ${commit.sha.slice(0, 10)}`, { skeptic: record });
  return { ...(await review(deps, mustGet(deps, key))), sha: commit.sha };
}

function finishStep(deps: WorkflowDeps, key: string): JsonObject {
  const job = mustGet(deps, key);
  if (isTerminal(job.state)) return finished(job);
  if (!reached(job, "REVIEWED")) throw new Error(`job ${key} has not been reviewed by the Skeptic (state ${job.state})`);
  const wt = worktreeOf(deps, job);
  enter(deps, key, "LOCAL_DONE", `local mode: stopped before any push; worktree ${wt} and branch ${job.branch ?? "?"} are kept`);
  return { status: "LOCAL_DONE", path: wt, branch: job.branch ?? "" };
}

type KeyInput = { key: string };

/**
 * A job tool. It is idempotent unless `options.idempotent` is false: every tool checks before it acts, so a
 * killed one may run again on resume. The merge is the exception: a killed merge is never rerun blindly.
 */
export function jobTool(
  name: string,
  description: string,
  execute: (key: string) => Promise<JsonObject> | JsonObject,
  options: { idempotent?: boolean } = {},
): ToolDefinition {
  return tool<KeyInput, JsonObject>({
    name,
    description,
    inputSchema: { key: "string" },
    annotations: { idempotent: options.idempotent ?? true },
    execute: ({ key }) => execute(key),
  }) as unknown as ToolDefinition;
}

/** The three tools of the job workflow, ready for a `ToolRegistry`. All are idempotent. */
export function createJobTools(deps: WorkflowDeps): ToolDefinition[] {
  return [
    jobTool(TOOL_NAMES.worktree, "Make or reuse the job's worktree and branch; store baseSha and the before counts.", (key) => worktreeStep(deps, key)),
    jobTool(TOOL_NAMES.fix, "Run the Fixer and the Gatekeeper's local checks (one retry), then commit a verified fix.", (key) => fixStep(deps, key)),
    jobTool(TOOL_NAMES.finish, "End the job in local mode, keeping the worktree and branch.", (key) => finishStep(deps, key)),
  ];
}
