import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CrewLockedError,
  acquireCrewLock,
  createBreaker,
  recordJobEnd,
  stopRequested,
} from "../src/safety.ts";
import { createFakeClock } from "./helpers/fakeClock.ts";
import { tempDir } from "./helpers/project.ts";

const MIN = 60_000;

describe("stopRequested", () => {
  it("is true only while .night/STOP exists", () => {
    const dir = tempDir();
    expect(stopRequested(dir)).toBe(false);
    writeFileSync(join(dir, "STOP"), "");
    expect(stopRequested(dir)).toBe(true);
  });
});

describe("circuit breaker", () => {
  function newBreaker() {
    const clock = createFakeClock();
    return { clock, breaker: createBreaker({ threshold: 3, pauseMs: 30 * MIN, clock }) };
  }

  it("trips after 3 failures in a row and pauses for the pause time", () => {
    const { clock, breaker } = newBreaker();
    expect(breaker.record(false)).toBe(false);
    expect(breaker.record(false)).toBe(false);
    expect(breaker.pausedUntil()).toBeUndefined();
    expect(breaker.record(false)).toBe(true);
    expect(breaker.pausedUntil()).toBe(clock.now() + 30 * MIN);
  });

  it("resets after the pause", async () => {
    const { clock, breaker } = newBreaker();
    for (let i = 0; i < 3; i++) breaker.record(false);
    await clock.advance(30 * MIN - 1);
    expect(breaker.pausedUntil()).toBeDefined();
    await clock.advance(1);
    expect(breaker.pausedUntil()).toBeUndefined();
    // The count started again from zero: two more failures do not trip it.
    breaker.record(false);
    expect(breaker.record(false)).toBe(false);
    expect(breaker.pausedUntil()).toBeUndefined();
  });

  it("counts only failures in a row", () => {
    const { breaker } = newBreaker();
    breaker.record(false);
    breaker.record(false);
    breaker.record(true);
    breaker.record(false);
    expect(breaker.record(false)).toBe(false);
    expect(breaker.pausedUntil()).toBeUndefined();
  });

  it("counts a job ending ABANDONED as a failure, a finished job as success, and ignores the rest", () => {
    const { breaker } = newBreaker();
    expect(recordJobEnd(breaker, "ABANDONED")).toBe(false);
    expect(recordJobEnd(breaker, "SKIPPED")).toBe(false);
    expect(recordJobEnd(breaker, "FIXING")).toBe(false);
    expect(recordJobEnd(breaker, "ABANDONED")).toBe(false);
    expect(recordJobEnd(breaker, "ABANDONED")).toBe(true);
    expect(breaker.pausedUntil()).toBeDefined();
  });

  it("a MERGED, LABELLED or LOCAL_DONE job breaks the run of failures", () => {
    const { breaker } = newBreaker();
    for (const done of ["MERGED", "LABELLED", "LOCAL_DONE"] as const) {
      recordJobEnd(breaker, "ABANDONED");
      recordJobEnd(breaker, "ABANDONED");
      recordJobEnd(breaker, done);
      expect(recordJobEnd(breaker, "ABANDONED")).toBe(false);
      recordJobEnd(breaker, "LOCAL_DONE");
    }
    expect(breaker.pausedUntil()).toBeUndefined();
  });
});

describe("crew lock", () => {
  /** A fake process table: pid → start time of the process running with that pid. */
  function processes(running: Record<number, number>) {
    return (pid: number, startedAt: number): boolean => running[pid] === startedAt;
  }

  const lockPath = (dir: string): string => join(dir, "crew.lock");

  it("writes { pid, startedAt, token } and reports no previous crash", () => {
    const dir = tempDir();
    const lock = acquireCrewLock({ nightDir: dir, pid: 100, startedAt: 5000, isAlive: processes({}), token: "t1" });
    expect(lock).toMatchObject({ previousDied: false, token: "t1" });
    expect(JSON.parse(readFileSync(lockPath(dir), "utf8"))).toEqual({ pid: 100, startedAt: 5000, token: "t1" });
  });

  it("creates the night folder if it is missing", () => {
    const dir = join(tempDir(), "deep", ".night");
    acquireCrewLock({ nightDir: dir, pid: 1, startedAt: 1, isAlive: processes({}) });
    expect(existsSync(lockPath(dir))).toBe(true);
  });

  it("refuses to start while the holder is alive", () => {
    const dir = tempDir();
    acquireCrewLock({ nightDir: dir, pid: 100, startedAt: 5000, isAlive: processes({}) });
    const alive = processes({ 100: 5000 });
    expect(() => acquireCrewLock({ nightDir: dir, pid: 200, startedAt: 9000, isAlive: alive })).toThrow(CrewLockedError);
    try {
      acquireCrewLock({ nightDir: dir, pid: 200, startedAt: 9000, isAlive: alive });
    } catch (error) {
      expect((error as CrewLockedError).holder.pid).toBe(100);
      expect((error as Error).message).toContain("pid 100");
    }
    expect(JSON.parse(readFileSync(lockPath(dir), "utf8")).pid).toBe(100);
  });

  it("takes over from a holder whose PID is gone", () => {
    const dir = tempDir();
    acquireCrewLock({ nightDir: dir, pid: 100, startedAt: 5000, isAlive: processes({}), token: "old" });
    const lock = acquireCrewLock({ nightDir: dir, pid: 200, startedAt: 9000, isAlive: processes({}), token: "new" });
    expect(lock.previousDied).toBe(true);
    expect(lock.previous).toEqual({ pid: 100, startedAt: 5000, token: "old" });
    expect(JSON.parse(readFileSync(lockPath(dir), "utf8")).token).toBe("new");
  });

  it("survives PID reuse: same PID, different start time, counts as dead (amendment 8)", () => {
    const dir = tempDir();
    acquireCrewLock({ nightDir: dir, pid: 100, startedAt: 5000, isAlive: processes({}) });
    // PID 100 is running again, but it is a different process that started later.
    const reused = processes({ 100: 777_000 });
    const lock = acquireCrewLock({ nightDir: dir, pid: 300, startedAt: 9000, isAlive: reused });
    expect(lock.previousDied).toBe(true);
    expect(lock.previous?.pid).toBe(100);
  });

  it("treats an unreadable lock as a dead holder", () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(lockPath(dir), "{ half a wr");
    const lock = acquireCrewLock({ nightDir: dir, pid: 1, startedAt: 1, isAlive: () => true });
    expect(lock.previousDied).toBe(true);
    expect(lock.previous).toBeUndefined();
    writeFileSync(lockPath(dir), JSON.stringify({ pid: "x" }));
    expect(acquireCrewLock({ nightDir: dir, pid: 1, startedAt: 1, isAlive: () => true }).previousDied).toBe(true);
    writeFileSync(lockPath(dir), "null");
    expect(acquireCrewLock({ nightDir: dir, pid: 1, startedAt: 1, isAlive: () => true }).previousDied).toBe(true);
  });

  it("release removes only the lock it owns", () => {
    const dir = tempDir();
    const first = acquireCrewLock({ nightDir: dir, pid: 1, startedAt: 1, isAlive: processes({}), token: "a" });
    first.release();
    expect(existsSync(lockPath(dir))).toBe(false);
    const second = acquireCrewLock({ nightDir: dir, pid: 2, startedAt: 2, isAlive: processes({}), token: "b" });
    first.release();
    expect(existsSync(lockPath(dir))).toBe(true);
    second.release();
    expect(existsSync(lockPath(dir))).toBe(false);
  });
});
