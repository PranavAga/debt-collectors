import type { CrewContext } from "./crew.ts";
import { PROVIDER_UNAVAILABLE_TEXT } from "./fixer-stub.ts";
import type { AgentWorkflowRunOutput } from "@future-agi/omega-core";
import type { Lease } from "./ledger.ts";
import type { OwnedLock } from "./mutex.ts";
import type { JobRunner } from "./runner.ts";
import { isIndeterminate } from "./runner.ts";
import { stopRequested } from "./safety.ts";
import { JOB_STATES, isTerminal } from "./state.ts";
import type { Job } from "./state.ts";

export const WORKER_ID = "crew";

export type JobLoopPorts = {
  runner: JobRunner;
  /** The Fixer lock, shared with the workflow's tools; the loop frees it when a job's run ends. */
  lock: OwnedLock;
  /** Ends a job ABANDONED through the workflow's own cleanup (diff saved, worktree removed, event logged). */
  abandon: (key: string, reason: string) => Promise<Job>;
};

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A job that got past CLAIMED before the crew died: its run is continued, not started. */
function isResume(job: Job): boolean {
  return JOB_STATES.indexOf(job.state) > JOB_STATES.indexOf("CLAIMED");
}

/** Ends the queue item to match the job store's terminal state (the store was written first: amendment 7). */
function settleQueue(ctx: CrewContext, lease: Lease, job: Job): void {
  const result =
    job.state === "ABANDONED"
      ? ctx.ledger.abandon(lease.leaseId, job.reason ?? "abandoned")
      : ctx.ledger.complete(lease.leaseId);
  if (!result.ok) ctx.logger.event("ledger", job.key, "settle", `the queue refused the ${job.state} settlement: ${result.code}`);
}

/**
 * A run that ended without a terminal state (a failed step, a refused resume): the job is abandoned
 * with the failure as its reason, through the same cleanup as any abandon, and the incident is logged.
 */
async function abandonStranded(ctx: CrewContext, ports: JobLoopPorts, job: Job, why: string): Promise<Job> {
  ctx.logger.event("crew", job.key, "incident", why);
  try {
    return await ports.abandon(job.key, why);
  } catch (error) {
    // The cleanup itself failed: still end the job, so the queue item is not left leased forever.
    ctx.logger.event("crew", job.key, "incident", `cleanup failed: ${describeError(error)}`);
    return ctx.store.setState(job.key, "ABANDONED", { reason: why });
  }
}

/** The text of a step error that says the model provider stayed unreachable (`ollama unreachable after <n> tries`), if there is one. */
function unreachableText(result: Pick<AgentWorkflowRunOutput, "steps">): string | undefined {
  for (const step of result.steps) {
    const at = step.error?.indexOf(PROVIDER_UNAVAILABLE_TEXT) ?? -1;
    if (at >= 0) return step.error?.slice(at);
  }
  return undefined;
}

async function drive(ctx: CrewContext, ports: JobLoopPorts, lease: Lease, job: Job): Promise<Job | undefined> {
  const { key } = job;
  if (isResume(job)) ctx.logger.event("crew", key, "resume", `resume ${key} at ${job.state}`);
  else ctx.store.setState(key, "CLAIMED");
  try {
    const result = await ports.runner.runOrResume(job, ctx.signal);
    // An interrupted run keeps its state and its queue lease: the next start resumes it, as after a crash.
    if (ctx.signal.aborted) return undefined;
    const after = ctx.store.get(key) ?? job;
    if (isTerminal(after.state)) return after;
    const unreachable = unreachableText(result);
    if (unreachable !== undefined) {
      // Not the job's fault: it keeps its state, attempt and lease for a later start, and the breaker hears of one failure.
      ctx.logger.event("crew", key, "incident", unreachable);
      ctx.jobEnded(key, "ABANDONED");
      return undefined;
    }
    const why = isIndeterminate(result) ? "a step's external effect is indeterminate" : (result.statusReason ?? "the workflow failed");
    const detail = result.steps.find((step) => step.error !== undefined)?.error;
    return await abandonStranded(ctx, ports, after, `${why}${detail === undefined ? "" : `: ${detail}`}`);
  } catch (error) {
    if (ctx.signal.aborted) return undefined;
    return await abandonStranded(ctx, ports, ctx.store.get(key) ?? job, `the workflow crashed: ${describeError(error)}`);
  } finally {
    ports.lock.release(key);
  }
}

async function runLease(ctx: CrewContext, ports: JobLoopPorts, lease: Lease): Promise<void> {
  const job = ctx.store.get(lease.key);
  if (job === undefined) {
    ctx.ledger.abandon(lease.leaseId, "no such job in the job store");
    ctx.logger.event("crew", lease.key, "incident", "a queue item has no job in the job store; abandoned in the queue");
    return;
  }
  const ended = isTerminal(job.state) ? job : await drive(ctx, ports, lease, job);
  if (ended === undefined) {
    ctx.logger.event("crew", lease.key, "interrupted", `interrupted at ${ctx.store.get(lease.key)?.state ?? "?"}; the job and its lease are kept for the next start`);
    return;
  }
  settleQueue(ctx, lease, ended);
  ctx.jobEnded(ended.key, ended.state);
}

function leaseUpTo(ctx: CrewContext, count: number): Lease[] {
  const leases: Lease[] = [];
  while (leases.length < count) {
    const lease = ctx.ledger.lease(WORKER_ID);
    if (lease === undefined) break;
    leases.push(lease);
  }
  return leases;
}

/**
 * The crew's job loop: one call leases up to `maxConcurrentJobs` queue items, runs each as a
 * workflow (a resume when it was already under way), and returns when they have all ended. STOP and
 * abort stop it from leasing; a STOP that arrives mid-job lets the running jobs finish.
 */
export function createJobTick(ports: JobLoopPorts): (ctx: CrewContext) => Promise<void> {
  return async (ctx) => {
    if (ctx.signal.aborted || stopRequested(ctx.config.nightDir)) return;
    const leases = leaseUpTo(ctx, ctx.config.maxConcurrentJobs);
    await Promise.all(leases.map((lease) => runLease(ctx, ports, lease)));
  };
}
