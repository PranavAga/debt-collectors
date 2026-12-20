import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { OrganHook } from "@future-agi/omega-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Clock } from "../src/clock.ts";
import { createFixer, describeTimings, fixWithRetry, checksDirFor, checksPath } from "../src/fixer.ts";
import type { RetryDeps } from "../src/fixer.ts";
import { FixerAbortedError, ProviderUnavailableError } from "../src/fixer-stub.ts";
import type { Fixer } from "../src/fixer-stub.ts";
import { localChecks } from "../src/gatekeeper.ts";
import type { Certificate, LocalChecksInput } from "../src/gatekeeper.ts";
import { worktreePath } from "../src/git.ts";
import { createLogger } from "../src/log.ts";
import type { Job, JobState } from "../src/state.ts";
import type { TirionRunInput, TirionRunResult } from "../src/tirion.ts";
import { createFakeClock } from "./helpers/fakeClock.ts";
import { createFakeRunner } from "./helpers/fakeRunner.ts";
import type { Call, FakeRunner, Reply } from "./helpers/fakeRunner.ts";
import { newStore } from "./helpers/ledgerKit.ts";
import { tempConfig, tempDir } from "./helpers/project.ts";
import { instantClock } from "./helpers/scoutKit.ts";

vi.mock("../src/gatekeeper.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/gatekeeper.ts")>();
  return { ...actual, localChecks: vi.fn() };
});

const FILE = "src/a.ts";
const TEXT = "const a = parseFloat(y);\nconst b = parseInt(x);\n";
const RAW = "RAW DIFF (before prettier)";
const KEY = "K1";

const PASS: Certificate = { verdict: "pass", evidence: [], flakySuites: [], timings: { scope: 1, eslint: 2 } };

function failing(...lines: string[]): Certificate {
  return {
    verdict: "fail",
    failedCheck: "eslint",
    evidence: [{ check: "eslint", ok: false, ms: 5, lines }],
    flakySuites: ["suite A"],
    timings: { eslint: 5 },
  };
}

type Rig = ReturnType<typeof rig>;

function rig(options: { attempt?: number; state?: JobState; maxFixAttempts?: number } = {}) {
  const root = tempDir();
  const base = tempConfig({}, root);
  const config = { ...base, worktreeDir: join(root, "wt"), targetDir: join(root, "target"), maxFixAttempts: options.maxFixAttempts ?? 2 };
  const clock = createFakeClock();
  const store = newStore(config.nightDir, clock);
  const logger = createLogger({ dir: join(config.runsDir, "2026-12-19"), clock });
  const log: string[] = [];
  const answers: Array<(line: string, call: Call) => Reply | undefined> = [];
  const run: FakeRunner = createFakeRunner((line, call) => {
    log.push(line);
    for (const answer of answers) {
      const reply = answer(line, call);
      if (reply !== undefined) return reply;
    }
    if (line === "git rev-parse --git-path index.lock") return { stdout: `${join(root, "no-such-lock")}\n` };
    return undefined;
  });
  store.upsert({ key: KEY, rule: "typescript:S7773", file: FILE, line: 2, message: "Prefer Number.parseInt" });
  for (const state of ["TRIAGED", "CLAIMED", "WORKTREE_READY"] as const) store.setState(KEY, state, state === "WORKTREE_READY" ? { baseSha: "base1" } : {});
  const wt = worktreePath(config.worktreeDir, store.get(KEY)?.number ?? 1);
  mkdirSync(dirname(join(wt, FILE)), { recursive: true });
  writeFileSync(join(wt, FILE), TEXT);
  const attempt = options.attempt ?? 0;
  if (options.state !== undefined) {
    store.setState(KEY, "FIXING", { attempt });
    if (options.state === "FIXED") store.setState(KEY, "FIXED");
  }
  const abort = new AbortController();
  const entered: string[] = [];
  const deps = (fixer: Fixer): RetryDeps => ({
    config,
    store,
    logger,
    run,
    fixer,
    signal: abort.signal,
    enter: (state, msg, patch) => {
      entered.push(`${state}:${msg}`);
      return store.setState(KEY, state, patch);
    },
  });
  const events = () =>
    existsSync(join(logger.dir, "run.jsonl"))
      ? readFileSync(join(logger.dir, "run.jsonl"), "utf8")
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line) as { agent: string; job: string; step: string; msg: string; data?: Record<string, unknown> })
      : [];
  const job = (): Job => {
    const found = store.get(KEY);
    if (found === undefined) throw new Error("job vanished");
    return found;
  };
  return { root, config, store, logger, log, answers, run, wt, abort, entered, deps, events, job, clock };
}

type FixerCall = { attempt: number; feedback: string | undefined; stored: { attempt: number; state: JobState }; resets: number };

/** A fake Fixer that records what the store said when it started, and how often the worktree had been reset. */
function recordingFixer(t: Rig, outcomes: Array<Awaited<ReturnType<Fixer>>>): { fixer: Fixer; calls: FixerCall[] } {
  const calls: FixerCall[] = [];
  const fixer: Fixer = (job, attempt, feedback) => {
    const stored = t.job();
    calls.push({
      attempt,
      feedback,
      stored: { attempt: stored.attempt, state: stored.state },
      resets: t.log.filter((line) => line.startsWith("git reset --hard base1")).length,
    });
    const outcome = outcomes[calls.length - 1] ?? outcomes.at(-1);
    if (outcome === undefined || job.key !== KEY) throw new Error("no outcome");
    return Promise.resolve(outcome);
  };
  return { fixer, calls };
}

const DONE = { status: "done" as const, rawDiff: RAW };

const checks = vi.mocked(localChecks);

beforeEach(() => {
  checks.mockReset();
});

describe("fixWithRetry: a fresh job", () => {
  it("passes on the first try: one attempt, stored before the Fixer starts, the raw diff saved, timings reported", async () => {
    const t = rig();
    checks.mockResolvedValue({ ...PASS, addedLines: 7 });
    const { fixer, calls } = recordingFixer(t, [DONE]);
    const result = await fixWithRetry(t.job(), t.deps(fixer));
    expect(result).toEqual({ verified: true, reason: "", timings: "scope 1 ms, eslint 2 ms" });
    expect(t.events().find((e) => e.agent === "gatekeeper")?.data).toEqual({ attempt: 1, addedLines: 7 });
    expect(calls).toEqual([{ attempt: 1, feedback: undefined, stored: { attempt: 1, state: "FIXING" }, resets: 1 }]);
    expect(t.job()).toMatchObject({ state: "FIXED", attempt: 1, timings: { scope: 1, eslint: 2 } });
    expect(readFileSync(join(t.config.nightDir, "checks", "K1-a1", "raw.diff"), "utf8")).toBe(RAW);
    const input = checks.mock.calls[0]?.[0] as LocalChecksInput;
    expect(input).toMatchObject({ wt: t.wt, baseSha: "base1", rawDiff: RAW });
    expect(input.checksDir).toBe(join(t.config.nightDir, "checks", "K1-a1"));
    expect(t.events().find((e) => e.agent === "gatekeeper")?.msg).toBe("attempt 1: every check passed after scope 1 ms, eslint 2 ms");
  });

  it("gets two tries: attempt 2 runs on a worktree reset to the base and is told only the error lines, never the old diff", async () => {
    const t = rig();
    checks.mockResolvedValueOnce(failing("  3:7  error  Replace `x`", "  4:1  error  y")).mockResolvedValueOnce(PASS);
    const { fixer, calls } = recordingFixer(t, [{ status: "done", rawDiff: "OLD DIFF" }, DONE]);
    const result = await fixWithRetry(t.job(), t.deps(fixer));
    expect(result.verified).toBe(true);
    expect(calls.map((c) => [c.attempt, c.stored])).toEqual([
      [1, { attempt: 1, state: "FIXING" }],
      [2, { attempt: 2, state: "FIXING" }],
    ]);
    expect(calls[0]?.feedback).toBeUndefined();
    expect(calls[1]?.feedback).toBe("  3:7  error  Replace `x`\n  4:1  error  y");
    expect(calls[1]?.feedback).not.toContain("OLD DIFF");
    expect(calls.map((c) => c.resets)).toEqual([1, 2]);
    expect(t.entered.map((e) => e.split(":")[0])).toEqual(["FIXING", "FIXED", "FIXING", "FIXED"]);
    expect(t.events().some((e) => e.step === "RETRY")).toBe(true);
    expect(t.job()).toMatchObject({ attempt: 2, flakySuites: ["suite A"] });
    expect(readFileSync(join(t.config.nightDir, "checks", "K1-a1", "errors.txt"), "utf8")).toContain("3:7");
  });

  it("gives up after the second rejection with the last check's error lines as the reason", async () => {
    const t = rig();
    checks.mockResolvedValueOnce(failing("first")).mockResolvedValueOnce(failing("second", "third"));
    const { fixer, calls } = recordingFixer(t, [DONE]);
    const result = await fixWithRetry(t.job(), t.deps(fixer));
    expect(calls).toHaveLength(2);
    expect(result).toMatchObject({ verified: false, reason: "eslint failed: second | third", timings: "eslint 5 ms" });
    expect(t.events().filter((e) => e.agent === "gatekeeper").map((e) => e.msg)).toEqual(["eslint failed after eslint 5 ms", "eslint failed after eslint 5 ms"]);
  });

  it("fails certify at once with the Fixer's reason when its run failed (exit 1), runs no check, and retries", async () => {
    const t = rig();
    checks.mockResolvedValueOnce(PASS);
    const { fixer, calls } = recordingFixer(t, [{ status: "failed", rawDiff: "", detail: "tirion exited with code 1" }, DONE]);
    const result = await fixWithRetry(t.job(), t.deps(fixer));
    expect(result.verified).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.feedback).toBe("tirion exited with code 1");
    expect(checks).toHaveBeenCalledTimes(1);
    expect(t.events().find((e) => e.agent === "gatekeeper")?.msg).toBe("attempt 1 not checked: tirion exited with code 1");
  });

  it("abandons with the Fixer's reason when both runs fail, and words a silent failure", async () => {
    const t = rig();
    const { fixer } = recordingFixer(t, [{ status: "failed", rawDiff: "" }]);
    const result = await fixWithRetry(t.job(), t.deps(fixer));
    expect(result).toEqual({ verified: false, reason: "the Fixer reported failure", timings: "" });
    expect(checks).not.toHaveBeenCalled();
  });

  it("turns a crashing Fixer into a failed attempt, but lets an abort, a stop and an unreachable provider through", async () => {
    const crash = rig();
    const crashed = await fixWithRetry(crash.job(), crash.deps(() => Promise.reject(new Error("boom"))));
    expect(crashed.reason).toBe("the Fixer crashed: boom");
    const text = rig();
    expect((await fixWithRetry(text.job(), text.deps(() => Promise.reject("odd")))).reason).toBe("the Fixer crashed: odd");

    const aborted = rig();
    await expect(fixWithRetry(aborted.job(), aborted.deps(() => Promise.reject(new FixerAbortedError())))).rejects.toBeInstanceOf(FixerAbortedError);
    const down = rig();
    await expect(fixWithRetry(down.job(), down.deps(() => Promise.reject(new ProviderUnavailableError(15))))).rejects.toThrow("ollama unreachable after 15 tries");
    // The attempt and the state stay in the store for the resume.
    expect(down.job()).toMatchObject({ state: "FIXING", attempt: 1 });
  });

  it("writes an empty evidence line as the check's own name", async () => {
    const t = rig();
    checks.mockResolvedValue({ verdict: "fail", evidence: [], flakySuites: [], timings: {} });
    const { fixer } = recordingFixer(t, [DONE]);
    const result = await fixWithRetry(t.job(), t.deps(fixer));
    expect(result.reason).toBe("the checks failed: ");
    expect(readFileSync(join(t.config.nightDir, "checks", "K1-a1", "errors.txt"), "utf8")).toBe("a check failed");
  });
});

describe("fixWithRetry: a resumed job", () => {
  it("resumed in FIXING at attempt 2 gets one try, reuses attempt 2 (no new attempt), and finds the feedback saved by attempt 1", async () => {
    const t = rig({ attempt: 2, state: "FIXING" });
    writeFileSync(join(checksDirFor(t.config.nightDir, KEY, 1), "errors.txt"), "saved error line");
    checks.mockResolvedValue(failing("still wrong"));
    const { fixer, calls } = recordingFixer(t, [DONE]);
    const result = await fixWithRetry(t.job(), t.deps(fixer));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ attempt: 2, feedback: "saved error line", resets: 1 });
    expect(t.entered.some((e) => e.startsWith("FIXING:"))).toBe(false); // a resume does not start a new attempt
    expect(result).toMatchObject({ verified: false, reason: "eslint failed: still wrong" });
    expect(t.job().attempt).toBe(2);
  });

  it("resumed in FIXING at attempt 1 gets both tries: attempt 1 again, then attempt 2", async () => {
    const t = rig({ attempt: 1, state: "FIXING" });
    checks.mockResolvedValueOnce(failing("x")).mockResolvedValueOnce(PASS);
    const { fixer, calls } = recordingFixer(t, [DONE]);
    expect((await fixWithRetry(t.job(), t.deps(fixer))).verified).toBe(true);
    expect(calls.map((c) => [c.attempt, c.feedback])).toEqual([
      [1, undefined],
      [2, "x"],
    ]);
  });

  it("resumed in FIXED re-certifies the saved raw diff without running the Fixer or resetting anything", async () => {
    const t = rig({ attempt: 1, state: "FIXED" });
    writeFileSync(join(checksDirFor(t.config.nightDir, KEY, 1), "raw.diff"), "SAVED RAW");
    checks.mockResolvedValue(PASS);
    const { fixer, calls } = recordingFixer(t, [DONE]);
    const result = await fixWithRetry(t.job(), t.deps(fixer));
    expect(result.verified).toBe(true);
    expect(calls).toEqual([]);
    expect(t.log.some((line) => line.startsWith("git reset") || line.startsWith("git clean"))).toBe(false);
    expect((checks.mock.calls[0]?.[0] as LocalChecksInput).rawDiff).toBe("SAVED RAW");
    expect(t.events().some((e) => e.step === "recertify")).toBe(true);
  });

  it("resumed in FIXED with no saved diff certifies an empty one, and a rejection there starts attempt 2", async () => {
    const t = rig({ attempt: 1, state: "FIXED" });
    checks.mockResolvedValueOnce(failing("empty")).mockResolvedValueOnce(PASS);
    const { fixer, calls } = recordingFixer(t, [DONE]);
    expect((await fixWithRetry(t.job(), t.deps(fixer))).verified).toBe(true);
    expect((checks.mock.calls[0]?.[0] as LocalChecksInput).rawDiff).toBe("");
    expect(calls.map((c) => c.attempt)).toEqual([2]);
    expect(t.events().some((e) => e.step === "RETRY")).toBe(true);
  });

  it("a job already on its last attempt and rejected again is not given a third", async () => {
    const t = rig({ attempt: 2, state: "FIXED", maxFixAttempts: 2 });
    checks.mockResolvedValue(failing("no"));
    const { fixer, calls } = recordingFixer(t, [DONE]);
    const result = await fixWithRetry(t.job(), t.deps(fixer));
    expect(calls).toEqual([]);
    expect(result.verified).toBe(false);
  });

  it("reports a missing baseSha instead of resetting nothing", async () => {
    const t = rig();
    const bare = { ...t.job(), baseSha: undefined } as unknown as Job;
    t.store.patch(KEY, {});
    const deps = t.deps(() => Promise.resolve(DONE));
    deps.store = { ...t.store, get: () => bare, setState: t.store.setState, patch: t.store.patch } as RetryDeps["store"];
    await expect(fixWithRetry(bare, deps)).rejects.toThrow("has no baseSha");
  });
});

describe("fixWithRetry: hooks", () => {
  it("hands the hooks to the tree: an observe hook sees the certify points", async () => {
    const t = rig();
    checks.mockResolvedValue(PASS);
    const seen: string[] = [];
    const hook: OrganHook = {
      version: "omega-organ-hook/v1",
      id: "watcher",
      mode: "observe",
      points: ["certify", "complete"],
      producer: { id: "watcher", lineage: [] },
      invoke: (context) => {
        seen.push(context.point);
      },
    };
    const { fixer } = recordingFixer(t, [DONE]);
    expect((await fixWithRetry(t.job(), t.deps(fixer), [hook])).verified).toBe(true);
    expect(seen).toEqual(["certify", "complete"]);
  });

  it("a deny-only gate hook can refuse a fix the checks passed; the reason is its evidence", async () => {
    const t = rig({ maxFixAttempts: 1 });
    checks.mockResolvedValue(PASS);
    const hook: OrganHook = {
      version: "omega-organ-hook/v1",
      id: "skeptic",
      mode: "gate",
      points: ["certify"],
      producer: { id: "skeptic", lineage: [] },
      invoke: () => ({ effects: [{ kind: "gate", decision: "deny", evidence: "the Skeptic does not buy it" }] }),
    };
    const { fixer } = recordingFixer(t, [DONE]);
    const result = await fixWithRetry(t.job(), t.deps(fixer), [hook]);
    expect(result.verified).toBe(false);
    expect(result.reason).toContain("the Skeptic does not buy it");
  });
});

describe("helpers", () => {
  it("checksDirFor makes the folder and counts attempt 0 as attempt 1; checksPath is absolute", () => {
    const dir = tempDir();
    expect(checksDirFor(dir, "K", 0)).toBe(join(dir, "checks", "K-a1"));
    expect(existsSync(join(dir, "checks", "K-a1"))).toBe(true);
    expect(isAbsolute(checksPath(dir, "K", 2))).toBe(true);
  });

  it("describeTimings lists each check with its time", () => {
    expect(describeTimings(PASS)).toBe("scope 1 ms, eslint 2 ms");
    expect(describeTimings({ ...PASS, timings: {} })).toBe("");
  });
});

// ---- the real Fixer ---------------------------------------------------------------------------------

type TirionScript = Array<number | { exitCode: number; held?: boolean; onRun?: () => void }>;

function fixerRig(script: TirionScript, over: { maxBackoffs?: number; prettier?: Reply; clock?: Clock } = {}) {
  const t = rig();
  const inputs: TirionRunInput[] = [];
  const sleeps: number[] = [];
  const clock: Clock = over.clock ?? { ...instantClock, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); } };
  t.answers.push((line) => {
    if (line.startsWith("git diff --no-color -w")) return { stdout: RAW };
    if (line.includes("prettier.cjs")) return over.prettier ?? {};
    return undefined;
  });
  const tirion = (input: TirionRunInput): Promise<TirionRunResult> => {
    inputs.push(input);
    const step = script[Math.min(inputs.length - 1, script.length - 1)] ?? 0;
    const spec = typeof step === "number" ? { exitCode: step } : step;
    spec.onRun?.();
    return Promise.resolve({ exitCode: spec.exitCode, held: spec.held ?? false, reopened: inputs.length > 1, resultFile: "r.json", durationMs: 1 });
  };
  const fixer = createFixer({
    config: { ...t.config, tirion: { ...t.config.tirion, backoffMs: 120000, maxBackoffs: over.maxBackoffs ?? 3 } },
    logger: t.logger,
    run: t.run,
    signal: t.abort.signal,
    clock,
    tirion,
  });
  return { t, fixer, inputs, sleeps };
}

describe("createFixer", () => {
  it("writes the prompt from the rule's template and the file's snippet, runs Tirion, takes the raw diff, then runs prettier", async () => {
    const { t, fixer, inputs } = fixerRig([0]);
    const outcome = await fixer(t.job(), 1);
    expect(outcome).toEqual({ status: "done", rawDiff: RAW });
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({ key: KEY, attempt: 1, wt: t.wt, signal: t.abort.signal });
    expect(isAbsolute(inputs[0]?.promptFile ?? "")).toBe(true);
    const prompt = readFileSync(inputs[0]?.promptFile ?? "", "utf8");
    expect(prompt).toContain(FILE);
    expect(prompt).toContain("const b = parseInt(x);");
    expect(prompt).not.toContain("{{");
    const diffAt = t.log.findIndex((line) => line.startsWith("git diff --no-color -w --ignore-blank-lines base1 -- src/a.ts"));
    const prettierAt = t.log.findIndex((line) => line === `node node_modules/prettier/bin/prettier.cjs --write ${FILE}`);
    expect(diffAt).toBeGreaterThanOrEqual(0);
    expect(prettierAt).toBeGreaterThan(diffAt);
    expect(t.run.calls[prettierAt]?.options.cwd).toBe(t.wt);
  });

  it("a retry's prompt has the error lines and no diff", async () => {
    const { t, fixer, inputs } = fixerRig([0]);
    await fixer(t.job(), 2, "  3:7  error  Replace `x`");
    const prompt = readFileSync(inputs[0]?.promptFile ?? "", "utf8");
    expect(prompt).toContain("Your previous attempt was rejected.");
    expect(prompt).toContain("  3:7  error  Replace `x`");
    expect(prompt).toContain("Fix line 2 again");
    expect(prompt).not.toContain("diff --git");
    expect(inputs[0]?.promptFile.replaceAll("\\", "/")).toMatch(/prompts\/K1-a2\.md$/);
  });

  it("exit 75 waits backoffMs and reruns the same session; it is not an attempt", async () => {
    const { t, fixer, inputs, sleeps } = fixerRig([75, 75, 0]);
    const outcome = await fixer(t.job(), 1);
    expect(outcome.status).toBe("done");
    expect(inputs.map((i) => [i.key, i.attempt, i.promptFile])).toEqual([
      [KEY, 1, inputs[0]?.promptFile],
      [KEY, 1, inputs[0]?.promptFile],
      [KEY, 1, inputs[0]?.promptFile],
    ]);
    expect(sleeps).toEqual([120000, 120000]);
    expect(t.job().attempt).toBe(0);
    expect(t.events().filter((e) => e.step === "backoff").map((e) => e.msg)).toEqual([
      "ollama unreachable (try 1 of 3); waiting 120000 ms, then the same session fix-K1-a1",
      "ollama unreachable (try 2 of 3); waiting 120000 ms, then the same session fix-K1-a1",
    ]);
  });

  it("gives up with ProviderUnavailableError after maxBackoffs exits of 75 in a row", async () => {
    const { t, fixer, inputs, sleeps } = fixerRig([75], { maxBackoffs: 3 });
    const error = await fixer(t.job(), 1).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect((error as ProviderUnavailableError).tries).toBe(3);
    expect((error as Error).message).toBe("ollama unreachable after 3 tries");
    expect(inputs).toHaveLength(3);
    expect(sleeps).toHaveLength(2);
    expect(t.log.some((line) => line.includes("prettier"))).toBe(false);
  });

  it("an abort while it waits to retry stops with FixerAbortedError", async () => {
    const abort = new AbortController();
    const { t, fixer, inputs } = fixerRig([75], {
      clock: { ...instantClock, sleep: () => { t.abort.abort(); abort.abort(); return Promise.resolve(); } },
    });
    await expect(fixer(t.job(), 1)).rejects.toBeInstanceOf(FixerAbortedError);
    expect(inputs).toHaveLength(1);
  });

  it("an interrupted run (130 or 143 with the crew's signal aborted) is a FixerAbortedError, not a failed attempt", async () => {
    for (const code of [130, 143, 1]) {
      const { t, fixer } = fixerRig([{ exitCode: code, onRun: () => undefined }]);
      t.abort.abort();
      await expect(fixer(t.job(), 1), String(code)).rejects.toBeInstanceOf(FixerAbortedError);
    }
  });

  it("exit 1, an unknown code, a timeout without an abort, and a held session are failed attempts with a reason", async () => {
    const one = fixerRig([1]);
    expect(await one.fixer(one.t.job(), 1)).toEqual({ status: "failed", rawDiff: "", detail: "tirion exited with code 1" });
    const odd = fixerRig([7]);
    expect((await odd.fixer(odd.t.job(), 1)).detail).toBe("tirion exited with code 7");
    const slow = fixerRig([143]);
    expect((await slow.fixer(slow.t.job(), 1)).detail).toBe("tirion timed out after 900 s");
    const held = fixerRig([{ exitCode: 1, held: true }]);
    expect((await held.fixer(held.t.job(), 1)).detail).toBe("tirion session fix-K1-a1 still held after a kill");
    expect(held.t.events().some((e) => e.step === "incident" && e.msg === "tirion session fix-K1-a1 still held after a kill")).toBe(true);
    expect(one.t.log.some((line) => line.includes("prettier"))).toBe(false);
  });

  it("logs a prettier that failed or timed out and carries on: the Gatekeeper judges the file", async () => {
    const failed = fixerRig([0], { prettier: { code: 2, stderr: "[error] bad syntax\nmore" } });
    expect((await failed.fixer(failed.t.job(), 1)).status).toBe("done");
    expect(failed.t.events().find((e) => e.step === "prettier")?.msg).toBe("prettier did not finish cleanly (exit 2: [error] bad syntax)");
    const timeout = fixerRig([0], { prettier: { status: "timeout" } });
    expect((await timeout.fixer(timeout.t.job(), 1)).status).toBe("done");
    expect(timeout.t.events().find((e) => e.step === "prettier")?.msg).toBe("prettier did not finish cleanly (timeout)");
  });

  it("needs a baseSha", async () => {
    const { t, fixer } = fixerRig([0]);
    await expect(fixer({ ...t.job(), baseSha: undefined } as unknown as Job, 1)).rejects.toThrow("has no baseSha");
  });

  it("a rule with no template throws, so the job is abandoned", async () => {
    const { t, fixer } = fixerRig([0]);
    await expect(fixer({ ...t.job(), rule: "typescript:S0000" }, 1)).rejects.toThrow("no prompt template for rule typescript:S0000");
  });
});
