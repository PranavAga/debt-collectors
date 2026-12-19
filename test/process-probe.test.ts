import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { processStartTime, selfStartedAt, systemIsAlive } from "../src/process-probe.ts";

describe("process probe", () => {
  it("reads this process's start time, or admits it cannot", () => {
    const start = processStartTime(process.pid);
    if (start !== undefined) expect(Math.abs(start - (Date.now() - process.uptime() * 1000))).toBeLessThan(60_000);
    expect(Math.abs(selfStartedAt() - (Date.now() - process.uptime() * 1000))).toBeLessThan(60_000);
  });

  it("rejects pids that cannot exist", () => {
    expect(processStartTime(0)).toBeUndefined();
    expect(processStartTime(-4)).toBeUndefined();
    expect(processStartTime(1.5)).toBeUndefined();
  });

  it("sees this process as alive", () => {
    expect(systemIsAlive(process.pid, selfStartedAt())).toBe(true);
  });

  it("sees a PID with a different start time as dead (PID reuse)", () => {
    if (processStartTime(process.pid) === undefined) return;
    expect(systemIsAlive(process.pid, selfStartedAt() - 3_600_000)).toBe(false);
  });

  it("sees an exited process as dead", () => {
    const child = spawnSync(process.execPath, ["-e", "0"]);
    expect(child.pid).toBeGreaterThan(0);
    expect(systemIsAlive(child.pid, Date.now())).toBe(false);
  });
});
