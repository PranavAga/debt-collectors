import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Clock } from "./clock.ts";
import type { JobState } from "./state.ts";

export const STOP_FILE = "STOP";
export const LOCK_FILE = "crew.lock";

/** True once `deadline` (the `--max-hours` limit, as epoch ms) has passed; never without one. */
export function timeIsUp(deadline: number | undefined, now: number): boolean {
  return deadline !== undefined && now >= deadline;
}

/** True when `.night/STOP` exists: finish the current step, then park. */
export function stopRequested(nightDir: string): boolean {
  return existsSync(join(nightDir, STOP_FILE));
}

export type Breaker = {
  /** Records one outcome. Returns true when this failure tripped the breaker. */
  record(ok: boolean): boolean;
  /** The instant the pause ends, or undefined when not paused. */
  pausedUntil(): number | undefined;
};

export type BreakerOptions = { threshold: number; pauseMs: number; clock: Clock };

/** Trips after `threshold` failures in a row, then pauses for `pauseMs`. */
export function createBreaker({ threshold, pauseMs, clock }: BreakerOptions): Breaker {
  let failures = 0;
  let until: number | undefined;
  return {
    record(ok) {
      if (ok) {
        failures = 0;
        return false;
      }
      failures += 1;
      if (failures < threshold) return false;
      failures = 0;
      until = clock.now() + pauseMs;
      return true;
    },
    pausedUntil() {
      if (until !== undefined && clock.now() >= until) until = undefined;
      return until;
    },
  };
}

/**
 * Feeds the breaker from a job's end state. A failure is a job ending ABANDONED. SKIPPED jobs
 * and anything not terminal do not count either way.
 */
export function recordJobEnd(breaker: Breaker, state: JobState): boolean {
  if (state === "ABANDONED") return breaker.record(false);
  if (state === "MERGED" || state === "LOCAL_DONE" || state === "LABELLED") breaker.record(true);
  return false;
}

export type LockRecord = { pid: number; startedAt: number; token: string };
export type IsAlive = (pid: number, startedAt: number) => boolean;

export type CrewLock = {
  /** The previous holder left a lock behind and is no longer running (a crash). */
  previousDied: boolean;
  previous?: LockRecord;
  token: string;
  /** Removes the lock if it is still ours. */
  release(): void;
};

export type LockOptions = {
  nightDir: string;
  pid: number;
  /** This process's start time, so a reused PID is told apart from us. */
  startedAt: number;
  isAlive: IsAlive;
  token?: string;
};

export class CrewLockedError extends Error {
  readonly holder: LockRecord;

  constructor(holder: LockRecord) {
    super(`another crew is running (pid ${holder.pid}, started ${new Date(holder.startedAt).toISOString()})`);
    this.name = "CrewLockedError";
    this.holder = holder;
  }
}

function isLockRecord(value: unknown): value is LockRecord {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v["pid"] === "number" && typeof v["startedAt"] === "number" && typeof v["token"] === "string";
}

function readLock(path: string): LockRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isLockRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Takes `.night/crew.lock`. A lock whose holder is gone (PID not running, or running with another
 * start time) is replaced and reported as `previousDied`. A live holder throws CrewLockedError.
 */
export function acquireCrewLock(options: LockOptions): CrewLock {
  const { nightDir, pid, startedAt, isAlive } = options;
  const path = join(nightDir, LOCK_FILE);
  const token = options.token ?? randomUUID();
  mkdirSync(nightDir, { recursive: true });
  const existed = existsSync(path);
  const previous = existed ? readLock(path) : undefined;
  if (previous !== undefined && isAlive(previous.pid, previous.startedAt)) {
    throw new CrewLockedError(previous);
  }
  rmSync(path, { force: true });
  const record: LockRecord = { pid, startedAt, token };
  writeFileSync(path, JSON.stringify(record), { flag: "wx" });
  return {
    previousDied: existed,
    ...(previous === undefined ? {} : { previous }),
    token,
    release() {
      if (readLock(path)?.token === token) rmSync(path, { force: true });
    },
  };
}
