import { join } from "node:path";
import type { Clock } from "./clock.ts";
import type { NightConfig } from "./config.ts";
import { openLedger } from "./ledger.ts";
import type { Ledger } from "./ledger.ts";
import { createLogger } from "./log.ts";
import type { Logger } from "./log.ts";
import { beginNight, endNight, recordMeasuresBefore } from "./night.ts";
import type { Measures, Night, NightStart } from "./night.ts";
import { reconcile } from "./reconcile.ts";
import { acquireCrewLock, createBreaker, recordJobEnd, stopRequested, timeIsUp } from "./safety.ts";
import type { Breaker, CrewLock, IsAlive } from "./safety.ts";
import { openJobStore } from "./state.ts";
import type { JobState, JobStore } from "./state.ts";

export type StopReason = "once" | "scout-only" | "scan-failed" | "stop-file" | "time-limit" | "signal" | "crash";
export type CrewResult = { exitCode: 0 | 1; reason: StopReason; night: Night };

/** What the loop hands to its hooks. */
export type CrewContext = {
  readonly config: NightConfig;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly store: JobStore;
  readonly ledger: Ledger;
  readonly breaker: Breaker;
  /** Aborts on Ctrl+C or SIGTERM. It reaches the job loop, so a running Fixer can stop at once (amendment 12). */
  readonly signal: AbortSignal;
  /** When this start's `maxRunMs` runs out (epoch ms): from then on it acts as a STOP file. Unset: no limit. */
  readonly deadline?: number;
  /** Reports how a job ended, for the circuit breaker; logs a trip. */
  jobEnded(key: string, state: JobState): void;
};

/** What the job loop gives the crew once the context is open. */
export type JobHooks = {
  /** One pass of the job loop per crew turn: fills the free job slots and returns. */
  tick?: (ctx: CrewContext) => Promise<void>;
  /** Waits for the jobs the loop has in flight; awaited once the loop stops, while the lease-renew and heartbeat timers still run. */
  drain?: () => Promise<void>;
  /** Where the tool journal came from (`toolJournalSource`); written on the start line. */
  journalSource?: string;
  /** Logged right after the start line. */
  notice?: string;
  close?: () => void;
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
  /** One look at the base branch's CI and gate, on the `masterWatchMs` timer. Only in `merge` mode. */
  masterWatch?: (ctx: CrewContext) => Promise<void>;
  /** Reads the base branch's measures once, at the start of a new night (not a resume), for the Morning Report. */
  measures?: () => Promise<Measures>;
  /** Builds the job loop once the logger, the job store and the queue are open. Not called for `--scout-only`. */
  jobs?: (ctx: CrewContext) => Promise<JobHooks | undefined>;
};

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function openContext(deps: CrewDeps, logger: Logger, signal: AbortSignal, disposers: Array<() => void>): CrewContext {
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
  const deadline = config.maxRunMs === undefined ? undefined : clock.now() + config.maxRunMs;
  return {
    config,
    clock,
    logger,
    store,
    ledger,
    breaker,
    signal,
    ...(deadline === undefined ? {} : { deadline }),
    jobEnded(key, state) {
      if (!recordJobEnd(breaker, state)) return;
      const until = new Date(breaker.pausedUntil() ?? clock.now()).toISOString();
      logger.event("breaker", key, "trip", `${config.breaker.threshold} failures in a row; paused until ${until}`);
    },
  };
}

function logStart(deps: CrewDeps, ctx: CrewContext, start: NightStart, lock: CrewLock, journalSource?: string): void {
  const { night, resumed, expired } = start;
  const { config } = deps;
  const journal = journalSource === undefined ? "" : `, tool journal ${journalSource}`;
  ctx.logger.event("crew", undefined, "start", `crew started (mode ${config.mode}, fixer ${config.fixer}${journal})`, {
    mode: config.mode,
    fixer: config.fixer,
    once: config.once,
    pid: deps.pid,
    night: night.date,
    ...(journalSource === undefined ? {} : { toolJournalSource: journalSource }),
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
  if (ctx.deadline !== undefined && config.maxRunMs !== undefined) {
    const hours = Math.round((config.maxRunMs / 3_600_000) * 1000) / 1000;
    const at = new Date(ctx.deadline).toISOString();
    ctx.logger.event("crew", undefined, "time-limit", `stops by itself at ${at} (${hours} h after this start); the jobs in flight finish first`, { deadline: at, maxRunMs: config.maxRunMs });
  }
}

/** The "before" numbers of a new night. Best effort: SonarQube trouble is logged and the night goes on. */
async function takeMeasuresBefore(deps: CrewDeps, ctx: CrewContext, start: NightStart): Promise<void> {
  if (start.resumed || deps.measures === undefined) return;
  try {
    const measures = await deps.measures();
    recordMeasuresBefore(deps.config.nightDir, measures);
    ctx.logger.event("crew", undefined, "measures", `measures before: ${JSON.stringify(measures)}`, { measures });
  } catch (error) {
    ctx.logger.event("crew", undefined, "measures", `could not read the measures before the night: ${describeError(error)}`);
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

/**
 * The scan at boot, after the queue is repaired. A failure is logged and the crew carries on (only
 * `--scout-only` turns it into an exit 1). Returns whether the scan worked.
 */
async function bootScan(deps: CrewDeps, ctx: CrewContext): Promise<boolean> {
  if (deps.rescan === undefined) return true;
  ctx.logger.event("scout", undefined, "boot-scan", "scan at boot");
  try {
    await deps.rescan(ctx);
    return true;
  } catch (error) {
    ctx.logger.event("scout", undefined, "boot-scan", `failed: ${describeError(error)}`);
    return false;
  }
}

function stopReason(ctx: CrewContext): StopReason | undefined {
  if (ctx.signal.aborted) return "signal";
  if (stopRequested(ctx.config.nightDir)) return "stop-file";
  return timeIsUp(ctx.deadline, ctx.clock.now()) ? "time-limit" : undefined;
}

type Tick = ((ctx: CrewContext) => Promise<void>) | undefined;
type Drain = (() => Promise<void>) | undefined;

async function runLoop(deps: CrewDeps, ctx: CrewContext, tick: Tick): Promise<StopReason> {
  const { config, clock } = deps;
  const { signal } = ctx;
  let paused = false;
  for (;;) {
    const stop = stopReason(ctx);
    if (stop === "time-limit") ctx.logger.event("crew", undefined, "time-limit", "time limit reached: no new jobs; the jobs in flight finish");
    if (stop !== undefined) return stop;
    const until = ctx.breaker.pausedUntil();
    if (until !== undefined) {
      paused = true;
      await clock.sleep(Math.min(config.pollMs, Math.max(until - clock.now(), 1)), signal);
      continue;
    }
    if (paused) ctx.logger.event("breaker", undefined, "resume", "pause is over; carrying on");
    paused = false;
    await tick?.(ctx);
    if (config.once) return "once";
    // A STOP that arrived during the step parks the crew now, not after the next sleep.
    if (stopReason(ctx) === undefined) await clock.sleep(config.pollMs, signal);
  }
}

function startTimers(deps: CrewDeps, ctx: CrewContext): Array<() => void> {
  const { config, clock } = deps;
  const stops = [
    clock.every(config.leaseRenewMs, guarded(ctx, "lease-renew", () => { renewLeases(ctx); })),
    clock.every(config.heartbeatMs, guarded(ctx, "heartbeat", () => { heartbeat(ctx); })),
    clock.every(config.rescanMs, guarded(ctx, "rescan", () => rescan(deps, ctx))),
  ];
  const watch = deps.masterWatch;
  if (config.mode === "merge" && watch !== undefined) {
    stops.push(clock.every(config.masterWatchMs, guarded(ctx, "master-watch", () => watch(ctx))));
  }
  return stops;
}

/**
 * The loop, then the jobs still in flight: they are drained here, before the timers stop. Since the
 * tick no longer waits for jobs, `--once` and a STOP file reach this point with jobs running, and they
 * need their lease renewals and the heartbeat until they end.
 */
async function runWithTimers(deps: CrewDeps, ctx: CrewContext, tick: Tick, drain: Drain): Promise<StopReason> {
  const stops = startTimers(deps, ctx);
  try {
    const reason = await runLoop(deps, ctx, tick);
    await drain?.();
    return reason;
  } finally {
    for (const stop of stops) stop();
  }
}

/** `--scout-only` stops after the boot scan, and exits 1 (`scan-failed`) when that scan failed. */
async function finalReason(deps: CrewDeps, ctx: CrewContext, scanned: boolean, hooks: JobHooks | undefined): Promise<StopReason> {
  if (deps.config.scoutOnly) return scanned ? "scout-only" : "scan-failed";
  return runWithTimers(deps, ctx, deps.tick ?? hooks?.tick, hooks?.drain);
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
    const ctx = openContext(deps, logger, deps.signal ?? new AbortController().signal, disposers);
    const hooks = config.scoutOnly ? undefined : await deps.jobs?.(ctx);
    if (hooks?.close !== undefined) disposers.push(hooks.close);
    logStart(deps, ctx, start, lock, hooks?.journalSource);
    if (hooks?.notice !== undefined) logger.event("crew", undefined, "notice", hooks.notice);
    await takeMeasuresBefore(deps, ctx, start);
    recoverQueue(ctx);
    const scanned = await bootScan(deps, ctx);
    const reason = await finalReason(deps, ctx, scanned, hooks);
    logger.event("crew", undefined, "stop", `crew stopped (${reason})`, { reason });
    const night = endNight({ nightDir: config.nightDir, clock });
    return { exitCode: reason === "scan-failed" ? 1 : 0, reason, night };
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
