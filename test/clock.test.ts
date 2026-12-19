import { describe, expect, it } from "vitest";
import { localDate, systemClock } from "../src/clock.ts";

describe("systemClock", () => {
  it("reports the current time", () => {
    expect(Math.abs(systemClock.now() - Date.now())).toBeLessThan(1000);
  });

  it("sleeps for the given time", async () => {
    const before = Date.now();
    await systemClock.sleep(30);
    expect(Date.now() - before).toBeGreaterThanOrEqual(20);
  });

  it("wakes at once when the signal aborts, or is already aborted", async () => {
    const abort = new AbortController();
    const before = Date.now();
    const sleeping = systemClock.sleep(60_000, abort.signal);
    abort.abort();
    await expect(sleeping).resolves.toBeUndefined();
    await expect(systemClock.sleep(60_000, abort.signal)).resolves.toBeUndefined();
    expect(Date.now() - before).toBeLessThan(5000);
  });

  it("repeats until cancelled", async () => {
    let calls = 0;
    const cancel = systemClock.every(10, () => {
      calls += 1;
    });
    await systemClock.sleep(80);
    cancel();
    const seen = calls;
    expect(seen).toBeGreaterThanOrEqual(2);
    await systemClock.sleep(40);
    expect(calls).toBe(seen);
  });
});

describe("localDate", () => {
  it("formats the local calendar date with zero padding", () => {
    expect(localDate(new Date(2026, 0, 5, 23, 59).getTime())).toBe("2026-01-05");
    expect(localDate(new Date(2026, 11, 19, 0, 1).getTime())).toBe("2026-12-19");
  });
});
