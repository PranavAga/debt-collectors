import { join } from "node:path";
import type { Clock } from "./clock.ts";
import type { NightConfig } from "./config.ts";
import { openLedger } from "./ledger.ts";
import type { Ledger } from "./ledger.ts";
import { createLogger } from "./log.ts";
import type { Logger } from "./log.ts";
import { beginNight, endNight } from "./night.ts";
import type { Night, NightStart } from "./night.ts";
import { reconcile } from "./reconcile.ts";
import { acquireCrewLock, createBreaker, recordJobEnd, stopRequested } from "./safety.ts";
import type { Breaker, CrewLock, IsAlive } from "./safety.ts";
import { openJobStore } from "./state.ts";
import type { JobState, JobStore } from "./state.ts";

export type StopReason = "once" | "scout-only" | "stop-file" | "signal" | "crash";
export type CrewResult = { exitCode: 0 | 1; reason: StopReason; night: Night };

/** What the loop hands to its hooks. */
export type CrewContext = {
  readonly config: NightConfig;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly store: JobStore;
  readonly ledger: Ledger;
  readonly breaker: Breaker;
  /** Reports how a job ended, for the circuit breaker; logs a trip. */
  jobEnded(key: string, state: JobState): void;
};

export type CrewDeps = {
  config: NightConfig;
  clock: Clock;
  pid: number;
  /** This process's start time, written to the crew lock. */
  startedAt: number;
  isAlive: IsAlive;
  /** Aborting it stops the crew cleanly after the current step. */
  signal?: AbortSignal;
  /** One pass of work per loop turn. M1 has none; later milestones add the job loop here. */
  tick?: (ctx: CrewContext) => Promise<void>;
  /** One Scout scan: run once at boot, then on the 30-minute timer. */
  rescan?: (ctx: CrewContext) => Promise<void>;
};

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function openContext(deps: CrewDeps, logger: Logger, disposers: Array<() => void>): CrewContext {
  const { config, clock } = deps;
  const store = openJobStore(join(config.nightDir, "jobs.sqlite"), () => clock.now());
  disposers.push(() => {
    store.close();
  });
  const ledger = openLedger({
    dir: config.nightDir,
    clock,
    leaseMs: config.leaseVisibilityMs,
    maxAttempts: config.queueMaxAttempts,
  });
  disposers.push(() => {
    ledger.close();
  });
  const breaker = createBreaker({ ...config.breaker, clock });
  return {
    config,
    clock,
    logger,
    store,
    ledger,
    breaker,
    jobEnded(key, state) {
      if (!recordJobEnd(breaker, state)) return;
      const until = new Date(breaker.pausedUntil() ?? clock.now()).toISOString();
      logger.event("breaker", key, "trip", `${config.breaker.threshold} failures in a row; paused until ${until}`);
    },
  };
}

function logStart(deps: CrewDeps, ctx: CrewContext, start: NightStart, lock: CrewLock): void {
  const { night, resumed, expired } = start;
  const { config } = deps;
  ctx.logger.event("crew", undefined, "start", `crew started (mode ${config.mode}, fixer ${config.fixer})`, {
    mode: config.mode,
    fixer: config.fixer,
    once: config.once,
    pid: deps.pid,
    night: night.date,
  });
  if (lock.previousDied) {
    const pid = lock.previous?.pid;
    ctx.logger.event("crew", undefined, "crash", `previous crew${pid === undefined ? "" : ` (pid ${pid})`} died without a clean stop`);
  }
  if (expired !== undefined) {
    const since = new Date(expired.startedAt).toISOString();
    ctx.logger.event("crew", undefined, "expired", `previous night ${expired.date} never stopped cleanly (started ${since})`);
  }
  if (resumed) {
    const since = new Date(night.startedAt).toISOString();
    ctx.logger.event("crew", undefined, "resume", `continuing the unfinished night ${night.date} (started ${since})`);
  }
}

function recoverQueue(ctx: CrewContext): void {
  const stale = ctx.ledger.reclaimStale();
  if (stale.length > 0) {
    ctx.logger.event("ledger", undefined, "reclaim", `${stale.length} stale lease(s) returned to the queue`, {
      items: stale,
    });
  }
  const report = reconcile(ctx);
  const touched = report.completed.length + report.failed.length + report.unsettled.length + report.anomalies.length;
  if (touched > 0) ctx.logger.event("ledger", undefined, "reconcile", "job store and queue brought back in line", report);
}

/** Wraps a timer callback so a throw or a rejection is logged, never unhandled. */
function guarded(ctx: CrewContext, step: string, action: () => void | Promise<void>): () => void {
  return () => {
    Promise.resolve()
      .then(action)
      .catch((error: unknown) => {
        ctx.logger.event("crew", undefined, step, `failed: ${describeError(error)}`);
      });
  };
}

function renewLeases(ctx: CrewContext): void {
  const { lost } = ctx.ledger.renewHeld();
  if (lost.length > 0) ctx.logger.event("ledger", undefined, "lease-lost", `lost lease(s): ${lost.join(", ")}`);
}

function heartbeat(ctx: CrewContext): void {
  ctx.logger.heartbeat({ held: ctx.ledger.heldCount(), queued: ctx.ledger.items("queued").length });
}

async function rescan(deps: CrewDeps, ctx: CrewContext): Promise<void> {
  ctx.logger.event("scout", undefined, "rescan", "rescan due");
  await deps.rescan?.(ctx);
}

/** The scan at boot, after the queue is repaired. A failure is logged and never stops the crew. */
async function bootScan(deps: CrewDeps, ctx: CrewContext): Promise<void> {
  if (deps.rescan === undefined) return;
  ctx.logger.event("scout", undefined, "boot-scan", "scan at boot");
  try {
    await deps.rescan(ctx);
  } catch (error) {
    ctx.logger.event("scout", undefined, "boot-scan", `failed: ${describeError(error)}`);
  }
}

function stopReason(config: NightConfig, signal: AbortSignal): StopReason | undefined {
  if (signal.aborted) return "signal";
  return stopRequested(config.nightDir) ? "stop-file" : undefined;
}

async function runLoop(deps: CrewDeps, ctx: CrewContext, signal: AbortSignal): Promise<StopReason> {
  const { config, clock } = deps;
  let paused = false;
  for (;;) {
    const stop = stopReason(config, signal);
    if (stop !== undefined) return stop;
    const until = ctx.breaker.pausedUntil();
    if (until !== undefined) {
      paused = true;
      await clock.sleep(Math.min(config.pollMs, Math.max(until - clock.now(), 1)), signal);
      continue;
    }
    if (paused) ctx.logger.event("breaker", undefined, "resume", "pause is over; carrying on");
    paused = false;
    await deps.tick?.(ctx);
    if (config.once) return "once";
    // A STOP that arrived during the step parks the crew now, not after the next sleep.
    if (stopReason(config, signal) === undefined) await clock.sleep(config.pollMs, signal);
  }
}

async function runWithTimers(deps: CrewDeps, ctx: CrewContext, signal: AbortSignal): Promise<StopReason> {
  const { config, clock } = deps;
  const stops = [
    clock.every(config.leaseRenewMs, guarded(ctx, "lease-renew", () => { renewLeases(ctx); })),
    clock.every(config.heartbeatMs, guarded(ctx, "heartbeat", () => { heartbeat(ctx); })),
    clock.every(config.rescanMs, guarded(ctx, "rescan", () => rescan(deps, ctx))),
  ];
  try {
    return await runLoop(deps, ctx, signal);
  } finally {
    for (const stop of stops) stop();
  }
}

async function runLocked(deps: CrewDeps, lock: CrewLock): Promise<CrewResult> {
  const { config, clock } = deps;
  const start = beginNight({ nightDir: config.nightDir, clock, maxMs: config.nightMaxMs });
  const { night } = start;
  const logger = createLogger({ dir: join(config.runsDir, night.date), clock });
  const disposers: Array<() => void> = [
    () => {
      logger.close();
    },
  ];
  try {
    const ctx = openContext(deps, logger, disposers);
    logStart(deps, ctx, start, lock);
    recoverQueue(ctx);
    await bootScan(deps, ctx);
    const signal = deps.signal ?? new AbortController().signal;
    const reason: StopReason = config.scoutOnly ? "scout-only" : await runWithTimers(deps, ctx, signal);
    logger.event("crew", undefined, "stop", `crew stopped (${reason})`, { reason });
    return { exitCode: 0, reason, night: endNight({ nightDir: config.nightDir, clock }) };
  } catch (error) {
    const stack = error instanceof Error ? error.stack : undefined;
    logger.event("crew", undefined, "crash", `crew crashed: ${describeError(error)}`, { stack });
    return { exitCode: 1, reason: "crash", night };
  } finally {
    for (const dispose of disposers.reverse()) dispose();
  }
}

/**
 * Runs the crew until STOP, `--once`, the abort signal or a crash. Takes the single-instance lock,
 * continues the unfinished night, repairs the queue, then loops. A crash is logged and leaves the
 * night open, so the next start resumes it.
 */
export async function startCrew(deps: CrewDeps): Promise<CrewResult> {
  const { config } = deps;
  const lock = acquireCrewLock({
    nightDir: config.nightDir,
    pid: deps.pid,
    startedAt: deps.startedAt,
    isAlive: deps.isAlive,
  });
  try {
    return await runLocked(deps, lock);
  } finally {
    lock.release();
  }
}
