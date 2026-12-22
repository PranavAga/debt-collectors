import type { CrewContext } from "./crew.ts";
import { PROVIDER_UNAVAILABLE_TEXT } from "./fixer-stub.ts";
import type { AgentWorkflowRunOutput } from "@future-agi/omega-core";
import type { Lease } from "./ledger.ts";
import type { OwnedLock } from "./mutex.ts";
import { prsTonight } from "./publish.ts";
import type { JobRunner } from "./runner.ts";
import { isIndeterminate } from "./runner.ts";
import { stopRequested, timeIsUp } from "./safety.ts";
import { JOB_STATES, isTerminal } from "./state.ts";
import type { Job } from "./state.ts";

export const WORKER_ID = "crew";

export type JobLoopPorts = {
  runner: JobRunner;
  /** The Fixer lock, shared with the workflow's tools; the loop frees it when a job's run ends. */
  lock: OwnedLock;
  /** Ends a job ABANDONED through the workflow's own cleanup (diff saved, worktree removed, event logged). */
  abandon: (key: string, reason: string) => Promise<Job>;
  /**
   * Settles a job whose resume was refused because a non-idempotent step (the merge) was killed mid-run:
   * it looks at the real state and ends the job. `undefined` means it is not that kind of job.
   */
  resolveIndeterminate?: (key: string) => Promise<Job | undefined>;
};

/** The job loop: `tick` fills the free slots and returns at once; `drain` waits for every job in flight. */
export type JobLoop = {
  tick: (ctx: CrewContext) => Promise<void>;
  drain: () => Promise<void>;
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

/** A run that did not end the job: the provider was unreachable (the job is kept), or the run failed (the job is abandoned). */
async function settleFailedRun(ctx: CrewContext, ports: JobLoopPorts, result: AgentWorkflowRunOutput, after: Job): Promise<Job | undefined> {
  const unreachable = unreachableText(result);
  if (unreachable !== undefined) {
    // Not the job's fault: it keeps its state, attempt and lease for a later start, and the breaker hears of one failure.
    ctx.logger.event("crew", after.key, "incident", unreachable);
    ctx.jobEnded(after.key, "ABANDONED");
    return undefined;
  }
  if (isIndeterminate(result) && ports.resolveIndeterminate !== undefined) {
    const resolved = await ports.resolveIndeterminate(after.key);
    if (resolved !== undefined) return resolved;
  }
  const why = isIndeterminate(result) ? "a step's external effect is indeterminate" : (result.statusReason ?? "the workflow failed");
  const detail = result.steps.find((step) => step.error !== undefined)?.error;
  return abandonStranded(ctx, ports, after, `${why}${detail === undefined ? "" : `: ${detail}`}`);
}

/**
 * Runs the job's workflow until it ends. A run that ends in `RETRY` (SonarQube rejected attempt 1) is
 * not an ending: the next attempt is a new run (`job-<key>-a2`), never a resume of the first.
 */
async function runRounds(ctx: CrewContext, ports: JobLoopPorts, first: Job): Promise<Job | undefined> {
  let job = first;
  for (;;) {
    const result = await ports.runner.runOrResume(job, ctx.signal);
    // An interrupted run keeps its state and its queue lease: the next start resumes it, as after a crash.
    if (ctx.signal.aborted) return undefined;
    const after = ctx.store.get(job.key) ?? job;
    if (isTerminal(after.state)) return after;
    if (after.state !== "RETRY" || result.status !== "succeeded") return settleFailedRun(ctx, ports, result, after);
    ctx.logger.event("crew", after.key, "retry", `attempt ${after.attempt} was rejected; starting a new run for attempt ${after.attempt + 1}`);
    job = after;
  }
}

async function drive(ctx: CrewContext, ports: JobLoopPorts, job: Job): Promise<Job | undefined> {
  const { key } = job;
  if (isResume(job)) ctx.logger.event("crew", key, "resume", `resume ${key} at ${job.state}`);
  else ctx.store.setState(key, "CLAIMED");
  try {
    return await runRounds(ctx, ports, job);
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
  const ended = isTerminal(job.state) ? job : await drive(ctx, ports, job);
  if (ended === undefined) {
    ctx.logger.event("crew", lease.key, "interrupted", `interrupted at ${ctx.store.get(lease.key)?.state ?? "?"}; the job and its lease are kept for the next start`);
    return;
  }
  settleQueue(ctx, lease, ended);
  ctx.jobEnded(ended.key, ended.state);
}

/**
 * The job loop. It keeps up to `maxConcurrentJobs` jobs in flight and leases a new one the moment one
 * ends, so a job waiting minutes for SonarQube never holds up the next fix. `tick` fills the free slots
 * and returns; it never waits for a job. `drain` is what the crew awaits before it closes its stores
 * (once the loop stops: STOP, abort or `--once`), so every job in flight ends or is interrupted first.
 *
 * PR cap: a PR needs a slot, and a slot is held from the lease. The night's PRs plus the jobs in flight
 * that have no PR yet may not pass `maxPrsPerNight`, or no new job is leased (`pr-cap reached`, logged once).
 * Jobs in flight keep their slot, so they finish; a job that already has its PR is never blocked.
 */
export function createJobLoop(ports: JobLoopPorts): JobLoop {
  const inFlight = new Map<string, Promise<void>>();
  let capLogged = false;

  function withoutPr(ctx: CrewContext): number {
    return [...inFlight.keys()].filter((key) => ctx.store.get(key)?.prNumber === undefined).length;
  }

  /** In `local` mode no PR is ever made, so there is no cap. */
  function capReached(ctx: CrewContext): boolean {
    if (ctx.config.mode === "local") return false;
    const reached = prsTonight(ctx.store, ctx.config.nightDir) + withoutPr(ctx) >= ctx.config.maxPrsPerNight;
    if (reached && !capLogged) {
      capLogged = true;
      ctx.logger.event("crew", undefined, "pr-cap", `pr-cap reached (${ctx.config.maxPrsPerNight} PRs a night): no new jobs; jobs in flight finish`);
    }
    return reached;
  }

  function mayLease(ctx: CrewContext): boolean {
    if (ctx.signal.aborted || stopRequested(ctx.config.nightDir) || timeIsUp(ctx.deadline, ctx.clock.now())) return false;
    return ctx.breaker.pausedUntil() === undefined;
  }

  /**
   * The next queue item. Under the PR cap only a job that already has its PR may be leased (a resume
   * after a restart): it is leased by key, ahead of older items that would open a new PR.
   */
  function nextLease(ctx: CrewContext): Lease | undefined {
    if (!capReached(ctx)) return ctx.ledger.lease(WORKER_ID);
    const owner = ctx.ledger.items("queued").find((item) => ctx.store.get(item.key)?.prNumber !== undefined);
    return owner === undefined ? undefined : ctx.ledger.lease(WORKER_ID, owner.key);
  }

  function start(ctx: CrewContext, lease: Lease): void {
    const flight = runLease(ctx, ports, lease)
      .catch((error: unknown) => {
        ctx.logger.event("crew", lease.key, "incident", `the job loop failed: ${describeError(error)}`);
      })
      .finally(() => {
        inFlight.delete(lease.key);
        // `--once` is one pass of the loop: a slot freed by a job that ends is not refilled.
        if (!ctx.config.once) fill(ctx);
      });
    inFlight.set(lease.key, flight);
  }

  function fill(ctx: CrewContext): void {
    try {
      while (inFlight.size < ctx.config.maxConcurrentJobs && mayLease(ctx)) {
        const lease = nextLease(ctx);
        if (lease === undefined) return;
        start(ctx, lease);
      }
    } catch (error) {
      ctx.logger.event("crew", undefined, "incident", `could not lease a job: ${describeError(error)}`);
    }
  }

  return {
    tick: (ctx) => {
      fill(ctx);
      return Promise.resolve();
    },
    async drain() {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight.values()]);
    },
  };
}
