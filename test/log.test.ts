import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createLogger } from "../src/log.ts";
import { createFakeClock } from "./helpers/fakeClock.ts";
import { tempDir } from "./helpers/project.ts";

function read(dir: string, name: string): string[] {
  return readFileSync(join(dir, name), "utf8").trimEnd().split("\n");
}

describe("createLogger", () => {
  it("writes run.log as time · agent · job · step · message", () => {
    const clock = createFakeClock(Date.UTC(2026, 11, 19, 22, 0, 0));
    const dir = join(tempDir(), "runs", "2026-12-19");
    const log = createLogger({ dir, clock });
    log.event("fixer", "AaKJ1", "FIXING", "attempt 1");
    expect(read(dir, "run.log")).toEqual(["2026-12-19T22:00:00.000Z · fixer · AaKJ1 · FIXING · attempt 1"]);
  });

  it("writes the same event to run.jsonl, with data", () => {
    const clock = createFakeClock(Date.UTC(2026, 11, 19, 22, 0, 0));
    const dir = tempDir();
    const log = createLogger({ dir, clock });
    log.event("crew", undefined, "start", "hello", { mode: "local" });
    log.event("crew", "J", "step", "no data");
    const [first, second] = read(dir, "run.jsonl").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(first).toEqual({
      time: "2026-12-19T22:00:00.000Z",
      agent: "crew",
      job: "-",
      step: "start",
      msg: "hello",
      data: { mode: "local" },
    });
    expect(second).not.toHaveProperty("data");
    expect(read(dir, "run.log")[0]).toContain(" · crew · - · start · hello");
  });

  it("keeps a multi-line message on one line in run.log only", () => {
    const dir = tempDir();
    const log = createLogger({ dir, clock: createFakeClock() });
    log.event("crew", undefined, "crash", "boom\r\n  at here\nand there");
    expect(read(dir, "run.log")).toHaveLength(1);
    expect(read(dir, "run.log")[0]).toContain("boom at here and there");
    expect(JSON.parse(read(dir, "run.jsonl")[0] ?? "{}").msg).toBe("boom\r\n  at here\nand there");
  });

  it.each([
    ['a\nb', 'a b'],
    ['a\r\nb', 'a b'],
    ['a  \n  b', 'a b'],
    ['a \n \n b', 'a b'],
    ['\nfoo', ' foo'],
    ['foo\n\n\tbar', 'foo bar'],
    ['a  b\tc', 'a  b\tc'],
    ['no break', 'no break'],
  ])("collapses line breaks and their surrounding blanks: %j", (message, expected) => {
    const dir = tempDir();
    createLogger({ dir, clock: createFakeClock() }).event("crew", undefined, "s", message);
    expect(read(dir, "run.log")[0]?.endsWith(` · s · ${expected}`)).toBe(true);
  });

  it("stays fast on a long run of blanks around a break", () => {
    const dir = tempDir();
    const message = `x${" ".repeat(200_000)}\n${" ".repeat(200_000)}y`;
    const start = Date.now();
    createLogger({ dir, clock: createFakeClock() }).event("crew", undefined, "s", message);
    expect(Date.now() - start).toBeLessThan(2000);
    expect(read(dir, "run.log")[0]?.endsWith(" · s · x y")).toBe(true);
  });

  it("writes a heartbeat event", () => {
    const dir = tempDir();
    const log = createLogger({ dir, clock: createFakeClock() });
    log.heartbeat({ held: 1 });
    expect(read(dir, "run.log")[0]).toContain(" · crew · - · heartbeat · alive");
    expect(JSON.parse(read(dir, "run.jsonl")[0] ?? "{}").data).toEqual({ held: 1 });
  });

  it("appends to an existing log and ignores events after close", () => {
    const dir = tempDir();
    const clock = createFakeClock();
    createLogger({ dir, clock }).event("a", undefined, "s", "one");
    const again = createLogger({ dir, clock });
    again.event("a", undefined, "s", "two");
    again.close();
    again.event("a", undefined, "s", "three");
    expect(read(dir, "run.log")).toHaveLength(2);
  });
});
