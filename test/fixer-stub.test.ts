import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { FixerAbortedError, applyParseFix, stubFixer } from "../src/fixer-stub.ts";
import type { Job } from "../src/state.ts";
import { worktreePath } from "../src/git.ts";
import { createFakeClock } from "./helpers/fakeClock.ts";
import { createFakeRunner } from "./helpers/fakeRunner.ts";
import { tempDir } from "./helpers/project.ts";

const FILE = "src/main/a.ts";

function job(overrides: Partial<Job> = {}): Job {
  return {
    key: "K1",
    number: 3,
    state: "FIXING",
    rule: "typescript:S7773",
    file: FILE,
    line: 2,
    message: "m",
    attempt: 1,
    baseSha: "base1",
    flakySuites: [],
    timings: {},
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

function setup(text: string, delayMs = 1000) {
  const worktreeDir = tempDir();
  const path = join(worktreePath(worktreeDir, 3), FILE);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  const clock = createFakeClock();
  const abort = new AbortController();
  const run = createFakeRunner(() => ({ stdout: "RAW DIFF" }));
  const fix = stubFixer({ delayMs, signal: abort.signal, clock, worktreeDir, run });
  return { path, clock, abort, run, fix };
}

/** Lets the stub's delay pass on the fake clock, then waits for its answer. */
async function after<T>(s: ReturnType<typeof setup>, pending: Promise<T>): Promise<T> {
  const settled = pending.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  await s.clock.advance(60_000);
  const result = await settled;
  if ("error" in result) throw result.error;
  return result.value;
}

describe("applyParseFix", () => {
  it("prefixes the first bare call on the line and leaves the rest alone", () => {
    expect(applyParseFix("a\nx = parseInt(a) + parseInt(b);\nc", 2)).toBe("a\nx = Number.parseInt(a) + parseInt(b);\nc");
    expect(applyParseFix("parseFloat(1)\r\nx\r\n", 1)).toBe("Number.parseFloat(1)\r\nx\r\n");
  });

  it("returns undefined for a line with no bare call, and for a line past the end", () => {
    expect(applyParseFix("Number.parseInt(a)\nx.parseInt(b)", 1)).toBeUndefined();
    expect(applyParseFix("Number.parseInt(a)", 9)).toBeUndefined();
  });
});

describe("stubFixer", () => {
  it("waits, applies the textbook fix, and returns the whitespace-insensitive diff", async () => {
    const s = setup("const a = 1;\nconst b = parseInt(x, 10);\n");
    const done = s.fix(job(), 1);
    await s.clock.advance(999);
    expect(readFileSync(s.path, "utf8")).toContain("= parseInt(");
    await s.clock.advance(1);
    expect(await done).toEqual({ status: "done", rawDiff: "RAW DIFF" });
    expect(readFileSync(s.path, "utf8")).toBe("const a = 1;\nconst b = Number.parseInt(x, 10);\n");
    expect(s.run.lines()).toEqual([`git diff --no-color -w --ignore-blank-lines base1 -- ${FILE}`]);
  });

  it("fails for any rule but S7773, and touches nothing", async () => {
    const s = setup("const b = parseInt(x);\n");
    const outcome = await after(s, s.fix(job({ rule: "external_eslint_repo:prefer-template" }), 1));
    expect(outcome).toMatchObject({ status: "failed", detail: expect.stringContaining("only fixes typescript:S7773") });
    expect(readFileSync(s.path, "utf8")).toBe("const b = parseInt(x);\n");
    expect(s.run.calls).toEqual([]);
  });

  it("fails when the line has no bare call", async () => {
    const s = setup("a\nconst b = Number.parseInt(x);\n", 0);
    expect(await after(s, s.fix(job(), 1))).toMatchObject({ status: "failed", detail: `line 2 of ${FILE} has no bare parseInt/parseFloat call` });
  });

  it("stops at once when aborted, instead of finishing the delay", async () => {
    const s = setup("a\nconst b = parseInt(x);\n", 60_000);
    const done = s.fix(job(), 1);
    const caught = expect(done).rejects.toBeInstanceOf(FixerAbortedError);
    await s.clock.advance(10);
    s.abort.abort();
    await caught;
    expect(readFileSync(s.path, "utf8")).toBe("a\nconst b = parseInt(x);\n");
  });

  it("needs a baseSha", async () => {
    const s = setup("a\nconst b = parseInt(x);\n", 0);
    const { baseSha: _unused, ...withoutBase } = job();
    await expect(after(s, s.fix(withoutBase as Job, 1))).rejects.toThrow("has no baseSha");
  });
});
