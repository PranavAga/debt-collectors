import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineWorkflow, inputStep, outputStep, tool, toolStep } from "@future-agi/omega-core";
import type { AgentWorkflow, JsonObject, ToolDefinition } from "@future-agi/omega-core";
import type { Mode, NightConfig } from "./config.ts";
import { FixerAbortedError } from "./fixer-stub.ts";
import type { Fixer } from "./fixer-stub.ts";
import { countRules, errorLines, localChecks } from "./gatekeeper.ts";
import { branchFor, commitFiles, diff, ensureJunction, ensureWorktree, removeWorktree, resetTo, worktreePath } from "./git.ts";
import type { Logger } from "./log.ts";
import type { OwnedLock } from "./mutex.ts";
import type { CommandRunner } from "./proc.ts";
import { isTerminal } from "./state.ts";
import type { Job, JobPatch, JobState, JobStore } from "./state.ts";

export type { Fixer, FixOutcome } from "./fixer-stub.ts";

export const TOOL_NAMES = { worktree: "job_worktree", fix: "job_fix", check: "job_check", finish: "job_finish" } as const;
export const RAW_DIFF_FILE = "raw.diff";

/** Everything the job tools reach for. Tests hand in fakes; the crew hands in the real ports. */
export type WorkflowDeps = {
  config: Pick<
    NightConfig,
    "targetDir" | "worktreeDir" | "nightDir" | "baseBranch" | "branchPrefix" | "maxAddedLines" | "allowlist"
  >;
  store: JobStore;
  logger: Logger;
  run: CommandRunner;
  fixer: Fixer;
  /** The Fixer lock: one job in `fix` + `check` at a time. */
  lock: OwnedLock;
  /** The crew's abort signal (Ctrl+C, SIGTERM). */
  signal: AbortSignal;
};

/**
 * The job's step graph. In `local` mode it ends at `LOCAL_DONE`; the push, PR, SonarQube and merge
 * steps of the other modes arrive in later milestones.
 */
export function buildJobWorkflow(mode: Mode): AgentWorkflow {
  if (mode !== "local") throw new Error(`mode ${mode} has no job workflow yet: its push, PR and merge steps are not built`);
  const key = { arguments: { key: "{{input.key}}" } };
  return defineWorkflow({
    id: "fix-job",
    name: "Fix job",
    steps: [
      inputStep(),
      toolStep("worktree", TOOL_NAMES.worktree, key),
      toolStep("fix", TOOL_NAMES.fix, key),
      toolStep("check", TOOL_NAMES.check, key),
      toolStep("finish", TOOL_NAMES.finish, key),
      outputStep("final", { inputFrom: "nodes.finish.content" }),
    ],
  }).workflow;
}

// ---- helpers ---------------------------------------------------------------------------------

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function mustGet(deps: WorkflowDeps, key: string): Job {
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
  "PUSHED",
  "PR_OPEN",
  "SONAR_PENDING",
  "GATE_PASSED",
  "REVIEWED",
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
  const dir = join(deps.config.nightDir, "checks", `${job.key}-a${attemptOf(job)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function worktreeOf(deps: WorkflowDeps, job: Job): string {
  return worktreePath(deps.config.worktreeDir, job.number);
}

/** Sets the job's state on a step (a repeat is a no-op) and logs the change as an event named after the state. */
function enter(deps: WorkflowDeps, key: string, state: JobState, msg: string, patch: JobPatch = {}): Job {
  const job = mustGet(deps, key);
  if (reached(job, state)) return Object.keys(patch).length === 0 ? job : deps.store.patch(key, patch);
  const next = deps.store.setState(key, state, patch);
  deps.logger.event("job", key, state, msg);
  return next;
}

function finished(job: Job): JsonObject {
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

/** Ends the job ABANDONED: diff saved, worktree removed (junction first, branch kept), then the state. */
async function abandon(deps: WorkflowDeps, job: Job, reason: string): Promise<JsonObject> {
  await saveDiff(deps, job);
  try {
    await removeWorktree(deps.run, { targetDir: deps.config.targetDir, worktreeDir: deps.config.worktreeDir, jobNumber: job.number });
  } catch (error) {
    deps.logger.event("job", job.key, "cleanup", `could not remove the worktree: ${describeError(error)}`);
  }
  const ended = deps.store.setState(job.key, "ABANDONED", { reason });
  deps.logger.event("job", job.key, "ABANDONED", reason);
  deps.lock.release(job.key);
  return finished(ended);
}

/**
 * Abandons a job from outside the workflow (a step threw, or a resume was refused), through the same
 * path the steps use: diff saved, worktree removed with the junction first, branch kept, the state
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
  enter(deps, key, "WORKTREE_READY", `worktree ready at ${info.path} on ${branch}, base ${baseSha.slice(0, 10)}`, patch);
  return { status: "WORKTREE_READY", path: info.path, branch, baseSha };
}

async function fixStep(deps: WorkflowDeps, key: string): Promise<JsonObject> {
  const job = mustGet(deps, key);
  if (isTerminal(job.state)) return finished(job);
  if (reached(job, "FIXED")) return { status: job.state, resumed: true };
  if (!(await deps.lock.acquire(key, deps.signal))) throw new FixerAbortedError();
  const attempt = attemptOf(job);
  // The attempt number is stored before the Fixer starts, so a restart resumes aN, not a1 (plan problem 5).
  const fixing = enter(deps, key, "FIXING", `fix attempt ${attempt} started`, { attempt });
  if (fixing.baseSha === undefined) throw new Error(`job ${key} has no baseSha`);
  // A killed Fixer may have left a half-made edit; the stub starts from the base again.
  const staleLock = await resetTo(deps.run, worktreeOf(deps, fixing), fixing.baseSha);
  if (staleLock !== undefined) logStaleLock(deps, key, staleLock);
  const outcome = await deps.fixer(fixing, attempt).catch((error: unknown) => {
    if (deps.signal.aborted) throw error;
    return { status: "failed" as const, rawDiff: "", detail: `the Fixer crashed: ${describeError(error)}` };
  });
  if (outcome.status === "failed") return abandon(deps, fixing, outcome.detail ?? "the Fixer reported failure");
  writeFileSync(join(checksDirOf(deps, fixing), RAW_DIFF_FILE), outcome.rawDiff);
  enter(deps, key, "FIXED", `fix attempt ${attempt} finished`);
  return { status: "FIXED", attempt };
}

function commitMessage(job: Job): string {
  return `Fix ${job.rule} in ${job.file} (SonarQube ${job.key})`;
}

async function checkStep(deps: WorkflowDeps, key: string): Promise<JsonObject> {
  const job = mustGet(deps, key);
  if (isTerminal(job.state)) return finished(job);
  if (reached(job, "TESTED")) return { status: job.state, resumed: true };
  if (job.baseSha === undefined) throw new Error(`job ${key} has no baseSha`);
  if (!(await deps.lock.acquire(key, deps.signal))) throw new FixerAbortedError();
  try {
    const dir = checksDirOf(deps, job);
    const rawPath = join(dir, RAW_DIFF_FILE);
    const rawDiff = existsSync(rawPath) ? readFileSync(rawPath, "utf8") : "";
    const wt = worktreeOf(deps, job);
    const cert = await localChecks({ wt, job, baseSha: job.baseSha, rawDiff, run: deps.run, checksDir: dir, config: deps.config });
    const flakySuites = [...new Set([...job.flakySuites, ...cert.flakySuites])];
    const checked = deps.store.patch(key, { timings: { ...job.timings, ...cert.timings }, flakySuites });
    const timings = Object.entries(cert.timings).map(([name, ms]) => `${name} ${ms} ms`).join(", ");
    if (cert.verdict === "fail") {
      const lines = errorLines(cert);
      deps.logger.event("gatekeeper", key, "check", `${cert.failedCheck} failed after ${timings}`, { lines });
      return await abandon(deps, checked, `${cert.failedCheck} failed: ${lines.join(" | ")}`);
    }
    const commit = await commitFiles(deps.run, wt, [checked.file], commitMessage(checked));
    enter(deps, key, "TESTED", `local checks passed (${timings}); committed ${commit.sha.slice(0, 10)}`);
    return { status: "TESTED", sha: commit.sha };
  } finally {
    deps.lock.release(key);
  }
}

function finishStep(deps: WorkflowDeps, key: string): JsonObject {
  const job = mustGet(deps, key);
  if (isTerminal(job.state)) return finished(job);
  const wt = worktreeOf(deps, job);
  enter(deps, key, "LOCAL_DONE", `local mode: stopped before any push; worktree ${wt} and branch ${job.branch ?? "?"} are kept`);
  return { status: "LOCAL_DONE", path: wt, branch: job.branch ?? "" };
}

type KeyInput = { key: string };

function jobTool(name: string, description: string, execute: (key: string) => Promise<JsonObject> | JsonObject): ToolDefinition {
  // Every tool checks before it acts, so a killed one may run again on resume.
  return tool<KeyInput, JsonObject>({
    name,
    description,
    inputSchema: { key: "string" },
    annotations: { idempotent: true },
    execute: ({ key }) => execute(key),
  }) as unknown as ToolDefinition;
}

/** The four tools of the job workflow, ready for a `ToolRegistry`. All are idempotent. */
export function createJobTools(deps: WorkflowDeps): ToolDefinition[] {
  return [
    jobTool(TOOL_NAMES.worktree, "Make or reuse the job's worktree and branch; store baseSha and the before counts.", (key) => worktreeStep(deps, key)),
    jobTool(TOOL_NAMES.fix, "Run the Fixer on the job's worktree.", (key) => fixStep(deps, key)),
    jobTool(TOOL_NAMES.check, "Run the Gatekeeper's local checks and commit the fix.", (key) => checkStep(deps, key)),
    jobTool(TOOL_NAMES.finish, "End the job in local mode, keeping the worktree and branch.", (key) => finishStep(deps, key)),
  ];
}
