import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { localDate } from "../src/clock.ts";
import { beginNight, effectiveMode, endNight, readNight, recordWatch } from "../src/night.ts";
import { EVENING, createFakeClock } from "./helpers/fakeClock.ts";
import { tempDir } from "./helpers/project.ts";

const HOUR = 3_600_000;
const MAX = 16 * HOUR;

describe("night continuity (amendment 6)", () => {
  it("starts a night dated by its start, written to night.json", () => {
    const dir = tempDir();
    const clock = createFakeClock();
    const { night, resumed } = beginNight({ nightDir: dir, clock, maxMs: MAX });
    expect(resumed).toBe(false);
    expect(night).toEqual({ date: "2026-12-19", startedAt: EVENING });
    expect(JSON.parse(readFileSync(join(dir, "night.json"), "utf8"))).toEqual(night);
  });

  it("continues an unfinished night after a crash, past midnight, keeping its date", async () => {
    const dir = tempDir();
    const clock = createFakeClock();
    const first = beginNight({ nightDir: dir, clock, maxMs: MAX });
    await clock.advance(5 * HOUR);
    expect(localDate(clock.now())).toBe("2026-12-20");
    const second = beginNight({ nightDir: dir, clock, maxMs: MAX });
    expect(second.resumed).toBe(true);
    expect(second.night).toEqual(first.night);
    expect(second.night.date).toBe("2026-12-19");
  });

  it("does not continue an unfinished night older than maxMs (amendment 9)", async () => {
    const dir = tempDir();
    const clock = createFakeClock();
    const first = beginNight({ nightDir: dir, clock, maxMs: MAX });
    await clock.advance(MAX);
    const atLimit = beginNight({ nightDir: dir, clock, maxMs: MAX });
    expect(atLimit.resumed).toBe(true);
    expect(atLimit.expired).toBeUndefined();
    await clock.advance(1);
    const next = beginNight({ nightDir: dir, clock, maxMs: MAX });
    expect(next.resumed).toBe(false);
    expect(next.expired).toEqual(first.night);
    expect(next.night).toEqual({ date: "2026-12-20", startedAt: clock.now() });
    expect(readNight(dir)).toEqual(next.night);
  });

  it("a night that ended cleanly is not reported as expired", async () => {
    const dir = tempDir();
    const clock = createFakeClock();
    beginNight({ nightDir: dir, clock, maxMs: MAX });
    endNight({ nightDir: dir, clock });
    await clock.advance(MAX * 2);
    expect(beginNight({ nightDir: dir, clock, maxMs: MAX }).expired).toBeUndefined();
  });

  it("starts a new night after a clean stop", async () => {
    const dir = tempDir();
    const clock = createFakeClock();
    beginNight({ nightDir: dir, clock, maxMs: MAX });
    await clock.advance(8 * HOUR);
    const ended = endNight({ nightDir: dir, clock });
    expect(ended.endedAt).toBe(clock.now());
    await clock.advance(10 * HOUR);
    const next = beginNight({ nightDir: dir, clock, maxMs: MAX });
    expect(next.resumed).toBe(false);
    expect(next.night.date).toBe("2026-12-20");
    expect(next.night.endedAt).toBeUndefined();
  });

  it("starts a new night when night.json is unreadable or malformed", () => {
    const dir = tempDir();
    const clock = createFakeClock();
    expect(readNight(dir)).toBeUndefined();
    writeFileSync(join(dir, "night.json"), "{ nope");
    expect(beginNight({ nightDir: dir, clock, maxMs: MAX }).resumed).toBe(false);
    writeFileSync(join(dir, "night.json"), '{"date": 5}');
    expect(readNight(dir)).toBeUndefined();
    writeFileSync(join(dir, "night.json"), "null");
    expect(readNight(dir)).toBeUndefined();
  });

  it("cannot end a night that never began", () => {
    expect(() => endNight({ nightDir: tempDir(), clock: createFakeClock() })).toThrow("no night to end");
  });
});

describe("the master watch's state in the night file (M8)", () => {
  it("keeps the mode override, the last green SHA and the handled runs, across a restart and an end", () => {
    const dir = tempDir();
    const clock = createFakeClock();
    beginNight({ nightDir: dir, clock, maxMs: MAX });
    expect(effectiveMode({ mode: "merge", nightDir: dir })).toBe("merge");
    recordWatch(dir, { lastGreenSha: "green1", handledRun: 1 });
    recordWatch(dir, { modeOverride: "label-only", handledRun: 2 });
    recordWatch(dir, {});
    const expected = { modeOverride: "label-only", lastGreenSha: "green1", handledRuns: [1, 2] };
    expect(readNight(dir)).toMatchObject(expected);
    expect(beginNight({ nightDir: dir, clock, maxMs: MAX }).night).toMatchObject(expected);
    expect(endNight({ nightDir: dir, clock })).toMatchObject(expected);
  });

  it("only a merge-mode crew is overridden: the other modes are what the config says", () => {
    const dir = tempDir();
    beginNight({ nightDir: dir, clock: createFakeClock(), maxMs: MAX });
    recordWatch(dir, { modeOverride: "label-only" });
    expect(effectiveMode({ mode: "merge", nightDir: dir })).toBe("label-only");
    expect(effectiveMode({ mode: "label-only", nightDir: dir })).toBe("label-only");
    expect(effectiveMode({ mode: "local", nightDir: dir })).toBe("local");
    expect(effectiveMode({ mode: "merge", nightDir: tempDir() })).toBe("merge"); // no night file at all
  });

  it("remembers only the last 50 handled runs, and a new night starts clean", async () => {
    const dir = tempDir();
    const clock = createFakeClock();
    beginNight({ nightDir: dir, clock, maxMs: MAX });
    for (let id = 1; id <= 60; id += 1) recordWatch(dir, { handledRun: id });
    const handled = readNight(dir)?.handledRuns ?? [];
    expect([handled.length, handled[0], handled.at(-1)]).toEqual([50, 11, 60]);
    endNight({ nightDir: dir, clock });
    await clock.advance(HOUR);
    const next = beginNight({ nightDir: dir, clock, maxMs: MAX });
    expect(next.night.handledRuns).toBeUndefined();
    expect(next.night.modeOverride).toBeUndefined();
  });

  it("has nowhere to record when no night began", () => {
    expect(() => recordWatch(tempDir(), { handledRun: 1 })).toThrow("no night to record the master watch in");
  });
});
