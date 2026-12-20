import type { JsonObject, ToolDefinition } from "@future-agi/omega-core";
import type { NightConfig } from "./config.ts";
import { FixerAbortedError } from "./fixer-stub.ts";
import { headSha } from "./git.ts";
import { GhError } from "./github.ts";
import type { MergeResult, PrView } from "./github.ts";
import type { OwnedLock } from "./mutex.ts";
import { effectiveMode } from "./night.ts";
import { dropWorktree, labelStep } from "./publish.ts";
import type { PublishDeps } from "./publish.ts";
import { isTerminal } from "./state.ts";
import type { Job } from "./state.ts";
import { TOOL_NAMES, abandon, describeError, dropLocalBranch, finished, jobTool, mustGet, reached, worktreeOf } from "./workflow.ts";

/** What `gh pr merge` says when GitHub cannot make the merge commit (the PR conflicts with the base). */
const CONFLICT_PATTERN = /not mergeable|cannot be cleanly|merge conflict/i;
const SHORT_SHA = 10;

export type MergeDeps = PublishDeps & {
  config: PublishDeps["config"] & Pick<NightConfig, "mode">;
  /** One merge at a time: every `merge` step, and every resolution of an indeterminate one, holds it. */
  mergeLock: OwnedLock;
};

function isConflict(error: unknown): boolean {
  return error instanceof GhError && CONFLICT_PATTERN.test(`${error.stderr} ${error.message}`);
}

async function withMergeLock<T>(deps: MergeDeps, key: string, fn: () => Promise<T>): Promise<T> {
  if (!(await deps.mergeLock.acquire(key, deps.signal))) throw new FixerAbortedError();
  try {
    return await fn();
  } finally {
    deps.mergeLock.release(key);
  }
}

/** A refusal that is an incident: logged, the job abandoned with `reason`, the PR left as it is for a human. */
function refuse(deps: MergeDeps, job: Job, reason: string): Promise<JsonObject> {
  deps.logger.event("job", job.key, "incident", `merge refused (${reason}); PR #${job.prNumber ?? "?"} is left as it is for a human`);
  return abandon(deps, job, reason);
}

/** Deletes the merged branch on the remote, removes the worktree, then deletes the local branch. None of it can undo the merge, so a failure is only logged. */
async function cleanUp(deps: MergeDeps, job: Job): Promise<void> {
  if (job.branch !== undefined) {
    try {
      const deleted = await deps.github.deleteRemoteBranch(job.branch);
      deps.logger.event("job", job.key, "cleanup", deleted ? `deleted ${job.branch} on origin` : `${job.branch} was already gone from origin`);
    } catch (error) {
      deps.logger.event("job", job.key, "cleanup", `could not delete ${job.branch} on origin: ${describeError(error)}`);
    }
  }
  await dropWorktree(deps, job);
  await dropLocalBranch(deps, job);
}

/** The PR is merged: the job is `MERGED` (the merge SHA stored) first, then the cleanup. */
async function recordMerged(deps: MergeDeps, job: Job, view: PrView, mergeSha: string | undefined, how: string): Promise<JsonObject> {
  const done = deps.store.setState(job.key, "MERGED", mergeSha === undefined ? {} : { mergeSha });
  deps.logger.event("job", job.key, "MERGED", `PR #${view.number} ${view.url} ${how}; merge commit ${mergeSha === undefined ? "unknown" : mergeSha.slice(0, SHORT_SHA)}`);
  if (mergeSha === undefined) {
    deps.logger.event("job", job.key, "incident", `PR #${view.number} is merged but GitHub shows no merge commit: the master watch cannot verify this job`);
  }
  await cleanUp(deps, job);
  return { ...finished(done), ...(mergeSha === undefined ? {} : { mergeSha }) };
}

async function mergeAfterMerge(deps: MergeDeps, job: Job, view: PrView, result: Extract<MergeResult, { merged: true }>): Promise<JsonObject> {
  const mergeSha = result.mergeSha ?? (await deps.github.prState(view.number)).mergeSha;
  return recordMerged(deps, job, view, mergeSha, result.already ? "was already merged" : "merged (squash)");
}

const REFUSALS = { "not-ours": "not-our-pr", "not-open": "pr-closed", "head-changed": "head-changed" } as const;

/** Squash-merges the commit whose gate passed: the worktree's `HEAD`, which `--match-head-commit` pins on GitHub's side. */
async function mergeNow(deps: MergeDeps, job: Job, view: PrView): Promise<JsonObject> {
  const head = await headSha(deps.run, worktreeOf(deps, job));
  let result: MergeResult;
  try {
    result = await deps.github.merge(view.number, head);
  } catch (error) {
    if (isConflict(error)) return refuse(deps, job, "merge-conflict");
    throw error;
  }
  return result.merged ? mergeAfterMerge(deps, job, view, result) : refuse(deps, job, REFUSALS[result.reason]);
}

/**
 * The merge, checking before it acts (the step is journaled and not idempotent). The caller holds the
 * merge lock. Already merged: recorded, nothing more. Not our PR, or closed: abandoned. A crew switched
 * to `label-only` by the master watch labels instead. Otherwise it merges, pinned to the gated commit.
 */
async function mergeLocked(deps: MergeDeps, key: string): Promise<JsonObject> {
  const job = mustGet(deps, key);
  if (isTerminal(job.state)) return finished(job);
  if (job.prNumber === undefined) throw new Error(`job ${key} has no PR to merge`);
  const view = await deps.github.prState(job.prNumber);
  if (!deps.github.isOurPr(view)) return refuse(deps, job, "not-our-pr");
  if (view.state === "MERGED") return recordMerged(deps, job, view, view.mergeSha, "was already merged");
  if (view.state === "CLOSED") return refuse(deps, job, "pr-closed");
  if (effectiveMode({ mode: deps.config.mode, nightDir: deps.config.nightDir }) === "label-only") {
    deps.logger.event("job", key, "label", `the crew is in label-only mode now (master is red): labelling PR #${view.number} instead of merging`);
    return labelStep(deps, key);
  }
  return mergeNow(deps, job, view);
}

async function mergeStep(deps: MergeDeps, key: string): Promise<JsonObject> {
  const job = mustGet(deps, key);
  if (isTerminal(job.state)) return finished(job);
  if (job.state === "RETRY") return { status: "RETRY", outcome: "retry" };
  if (!reached(job, "GATE_PASSED") || job.prNumber === undefined) throw new Error(`job ${key} has not passed the gate (state ${job.state})`);
  return withMergeLock(deps, key, () => mergeLocked(deps, key));
}

function outcomeOf(job: Job): string {
  return job.reason === undefined ? job.state : `${job.state} (${job.reason})`;
}

/**
 * A resume was refused because the crew died while the merge ran: what GitHub did is unknown. This
 * looks at the PR (it is merged, or still open at our head, or neither) and ends the job, under the
 * merge lock, whichever way it went. `undefined` when the job never got as far as a merge.
 */
export async function resolveIndeterminateMerge(deps: MergeDeps, key: string): Promise<Job | undefined> {
  const job = mustGet(deps, key);
  if (isTerminal(job.state)) return job;
  const pr = job.prNumber;
  if (pr === undefined || !reached(job, "GATE_PASSED")) return undefined;
  const ended = await withMergeLock(deps, key, async () => {
    await mergeLocked(deps, key);
    return mustGet(deps, key);
  });
  deps.logger.event("job", key, "resolve", `resolved an indeterminate merge for PR #${pr}: ${outcomeOf(ended)}`);
  return ended;
}

/** The `merge` tool: journaled and NOT idempotent, so a killed merge is resolved by looking at the PR, never rerun blindly. */
export function createMergeTools(deps: MergeDeps): ToolDefinition[] {
  return [
    jobTool(TOOL_NAMES.merge, "Squash-merge the job's PR at the commit whose gate passed (or label it, in label-only mode); delete the branch.", (key) => mergeStep(deps, key), {
      idempotent: false,
    }),
  ];
}
