import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  SqliteOmegaDurableTaskJournalStore,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
} from "@future-agi/omega-core";
import type { AgentWorkflow, JsonObject } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { openCheckpointStore } from "../src/checkpoints.ts";
import type { NightConfig } from "../src/config.ts";
import { FixerAbortedError, stubFixer } from "../src/fixer-stub.ts";
import type { Fixer } from "../src/fixer-stub.ts";
import { worktreePath } from "../src/git.ts";
import { createLogger } from "../src/log.ts";
import { createOwnedLock } from "../src/mutex.ts";
import type { OwnedLock } from "../src/mutex.ts";
import { createJobRunner, isIndeterminate, runIdFor } from "../src/runner.ts";
import type { JobRunner } from "../src/runner.ts";
import { MAIN_PATH, abandonJob, buildJobWorkflow, createJobTools, reached } from "../src/workflow.ts";
import type { WorkflowDeps } from "../src/workflow.ts";
import { skepticFactory } from "../src/skeptic.ts";
import type { SkepticFactory } from "../src/skeptic.ts";
import type { AskJson, AskResult } from "../src/models.ts";
import type { JobState } from "../src/state.ts";
import { createFakeClock } from "./helpers/fakeClock.ts";
import { createFakeRunner } from "./helpers/fakeRunner.ts";
import type { Call, FakeRunner, Reply } from "./helpers/fakeRunner.ts";
import { newStore } from "./helpers/ledgerKit.ts";
import { onCleanup, tempConfig, tempDir } from "./helpers/project.ts";
import { instantClock } from "./helpers/scoutKit.ts";

function waitFor(condition: () => boolean, what: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (condition()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > 15_000) {
        clearInterval(timer);
        reject(new Error(`timed out waiting for ${what}`));
      }
    }, 5);
  });
}

// ---- Omega itself: a real workflow, a kill, a resume in a new runner on the same files -------

type Counts = { a: number; slow: number; c: number };

/** One "process": its own stores, registry and runner, over the files in `dir`. */
async function process(dir: string, counts: Counts, behaviour: { hang: boolean }) {
  const journalStore = await SqliteOmegaDurableTaskJournalStore.open(join(dir, "journal.sqlite"));
  const checkpoints = openCheckpointStore(join(dir, "checkpoints.sqlite"));
  const tools = new ToolRegistry();
  const idem = { idempotent: true };
  tools.register(tool<{ key: string }, JsonObject>({ name: "t_a", description: "a", inputSchema: { key: "string" }, annotations: idem, execute: ({ key }) => ({ key, step: "a", n: ++counts.a }) }) as never);
  tools.register(
    tool<{ key: string }, JsonObject>({
      name: "t_slow",
      description: "slow",
      inputSchema: { key: "string" },
      annotations: idem,
      execute: async ({ key }, context) => {
        counts.slow += 1;
        if (behaviour.hang) {
          await new Promise<void>((_, reject) => context.signal?.addEventListener("abort", () => reject(new Error("killed"))));
        }
        return { key, step: "slow" };
      },
    }) as never,
  );
  tools.register(tool<{ key: string }, JsonObject>({ name: "t_c", description: "c", inputSchema: { key: "string" }, annotations: idem, execute: ({ key }) => ({ key, step: "c", n: ++counts.c }) }) as never);
  const workflow: AgentWorkflow = defineWorkflow({
    id: "probe",
    name: "Probe",
    steps: [
      inputStep(),
      toolStep("a", "t_a", { arguments: { key: "{{input.key}}" } }),
      toolStep("slow", "t_slow", { arguments: { key: "{{input.key}}" } }),
      toolStep("c", "t_c", { arguments: { key: "{{input.key}}" } }),
      outputStep("final", { inputFrom: "nodes.c.content" }),
    ],
  }).workflow;
  const logger = createLogger({ dir: join(dir, "logs"), clock: createFakeClock() });
  const runner = createJobRunner({ journalStore, checkpoints, tools, workflow, logger });
  const close = (): void => {
    checkpoints.close();
    journalStore.close();
  };
  return { runner, checkpoints, close, logger, logPath: join(dir, "logs", "run.log") };
}

describe("the job runner on a real Omega workflow", () => {
  it("resumes after a kill at the step that was running: a finished tool is not rerun, an idempotent one runs again", async () => {
    const dir = tempDir();
    const counts: Counts = { a: 0, slow: 0, c: 0 };
    const first = await process(dir, counts, { hang: true });
    expect(first.runner.journalSource).toBe("explicit");
    const kill = new AbortController();
    const running = first.runner.runOrResume({ key: "K1", attempt: 1 }, kill.signal);
    await waitFor(() => counts.slow === 1, "the slow tool to start");
    kill.abort();
    const killed = await running;
    expect(killed.status).toBe("failed");
    expect(counts).toEqual({ a: 1, slow: 1, c: 0 });
    const saved = first.checkpoints.load(runIdFor({ key: "K1", attempt: 1 }));
    expect(saved?.completedNodeIds).toContain("a");
    expect(saved?.completedNodeIds).not.toContain("slow");
    first.close();

    // A new process on the same files.
    const second = await process(dir, counts, { hang: false });
    const resumed = await second.runner.runOrResume({ key: "K1", attempt: 1 });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toMatchObject({ step: "c" });
    expect(counts).toEqual({ a: 1, slow: 2, c: 1 });
    expect(readFileSync(second.logPath, "utf8")).toContain("resuming job-K1-a1 from superstep");
    second.close();
  });

  it("gives attempt 2 a new run id, so attempt 1's journal is not replayed; attempt 0 is attempt 1", async () => {
    expect([runIdFor({ key: "K", attempt: 0 }), runIdFor({ key: "K", attempt: 1 }), runIdFor({ key: "K", attempt: 2 })]).toEqual([
      "job-K-a1",
      "job-K-a1",
      "job-K-a2",
    ]);
    const dir = tempDir();
    const counts: Counts = { a: 0, slow: 0, c: 0 };
    const p = await process(dir, counts, { hang: false });
    expect((await p.runner.runOrResume({ key: "K1", attempt: 1 })).status).toBe("succeeded");
    expect(counts.a).toBe(1);
    expect((await p.runner.runOrResume({ key: "K1", attempt: 2 })).status).toBe("succeeded");
    expect(counts).toEqual({ a: 2, slow: 2, c: 2 });
    expect(p.checkpoints.load("job-K1-a1")?.phase).toBe("finished");
    expect(p.checkpoints.load("job-K1-a2")?.phase).toBe("finished");
    p.close();
  });

  it("gives a job in RETRY the run id of the next attempt, so a remote retry is a new run", () => {
    expect(runIdFor({ key: "K", attempt: 1, state: "RETRY" })).toBe("job-K-a2");
    expect(runIdFor({ key: "K", attempt: 2, state: "FIXING" })).toBe("job-K-a2");
    expect(runIdFor({ key: "K", attempt: 1, state: "SONAR_PENDING" })).toBe("job-K-a1");
  });

  it("starts a fresh run when the attempt's checkpoint is already finished", async () => {
    const counts: Counts = { a: 0, slow: 0, c: 0 };
    const p = await process(tempDir(), counts, { hang: false });
    await p.runner.runOrResume({ key: "K1", attempt: 1 });
    await p.runner.runOrResume({ key: "K1", attempt: 1 });
    expect(counts.a).toBe(2);
    p.close();
  });
});

describe("isIndeterminate", () => {
  const refused = { status: "failed", steps: [{ error: "tool push is started; its external effect is indeterminate" }] } as unknown as Parameters<typeof isIndeterminate>[0];

  it("spots a step a resume refused because a non-idempotent tool was killed mid-run", () => {
    expect(isIndeterminate(refused)).toBe(true);
  });

  it("is false for other failures, for a success, and for no steps", () => {
    expect(isIndeterminate({ status: "failed", steps: [{ error: "ENOENT" }, {}] } as never)).toBe(false);
    expect(isIndeterminate({ status: "succeeded", steps: refused.steps } as never)).toBe(false);
    expect(isIndeterminate({ status: "failed", steps: [] } as never)).toBe(false);
  });
});

// ---- the job workflow, with fake git and a real Omega runner ---------------------------------

const FILE = "src/main/a.ts";
const TEXT = "const a = parseFloat(y);\nconst b = parseInt(x);\n";
const RAW_DIFF = "RAW DIFF (index lines dropped)";

type World = {
  added: boolean;
  calls: string[];
  text: string;
  eslint: Reply;
  wsDiff: string;
  failRemove: boolean;
  failDiff: boolean;
  /** The job's local branch exists (`rev-parse` finds it) until `git branch -D` runs. */
  branchExists: boolean;
  failBranchDelete: boolean;
  /** One answer per eslint run, in order; `eslint` answers when it is empty. */
  eslintQueue: Reply[];
};

function newWorld(): World {
  return { added: false, calls: [], text: TEXT, eslint: {}, wsDiff: RAW_DIFF, failRemove: false, failDiff: false, branchExists: false, failBranchDelete: false, eslintQueue: [] };
}

/** A fake git and target: the worktree comes into being on `git worktree add`, and every check passes unless told otherwise. */
function worldRunner(config: NightConfig, world: World): FakeRunner {
  const listing = (): Reply => {
    const wt = worktreePath(config.worktreeDir, 1).replaceAll("\\", "/");
    const main = `worktree ${config.targetDir.replaceAll("\\", "/")}\nHEAD a\nbranch refs/heads/master`;
    return { stdout: world.added ? `${main}\n\nworktree ${wt}\nHEAD b\nbranch refs/heads/night/K1\n` : `${main}\n` };
  };
  return createFakeRunner((line: string, call: Call) => {
    world.calls.push(line);
    if (line === "git worktree list --porcelain") return listing();
    if (line.startsWith("git rev-parse --verify --quiet")) return world.branchExists ? undefined : { code: 1 };
    if (line === "git branch -D night/K1") {
      if (world.failBranchDelete) return { code: 1, stderr: "checked out in a worktree" };
      world.branchExists = false;
      return undefined;
    }
    if (line.startsWith("git rev-parse --verify origin")) return { stdout: "base1\n" };
    if (line === "git merge-base HEAD origin/master") return { stdout: "base1\n" };
    if (line.startsWith("git worktree add")) {
      // The worktree path is the last-but-one argument in both `worktree add -b <branch> <path> <base>` and `worktree add <path> <branch>`.
      const path = call.args[call.args.length - 2];
      if (path === undefined) throw new Error(`fake git: no worktree path in ${line}`);
      mkdirSync(dirname(join(path, FILE)), { recursive: true });
      writeFileSync(join(path, FILE), world.text);
      world.added = true;
      if (call.args.includes("-b")) world.branchExists = true; // as real git: `-b` creates the branch
    }
    if (line.startsWith("git reset --hard")) writeFileSync(join(String(call.options.cwd), FILE), world.text);
    if (line.startsWith("git worktree remove")) {
      if (world.failRemove) return { code: 128, stderr: "locked" };
      world.added = false;
    }
    if (line.startsWith("git diff --name-only")) return { stdout: `${FILE}\0` };
    if (line.startsWith("git diff --numstat")) return { stdout: `1\t1\t${FILE}\n` };
    if (line.startsWith("git diff --no-color -w")) return { stdout: world.wsDiff };
    if (line.startsWith("git diff --no-color")) return world.failDiff ? { code: 128, stderr: "bad tree" } : { stdout: "ABANDON DIFF" };
    if (line === "git diff --cached --quiet") return { code: 1 };
    if (line === "git rev-parse HEAD") return { stdout: "c0ffee0000\n" };
    if (line.includes("eslint.js")) return world.eslintQueue.shift() ?? world.eslint;
    if (line.includes("sonar-eslint-report.js")) writeFileSync(call.args[1] ?? "", "[]");
    return undefined;
  });
}

type RigOptions = {
  dir?: string;
  world?: World;
  fixer?: (signal: AbortSignal, run: FakeRunner, config: NightConfig) => Fixer;
  lock?: OwnedLock;
  /** The Fixer kind in the config: the default stub skips the Skeptic; `tirion` needs `skeptic`. */
  fixerKind?: NightConfig["fixer"];
  skeptic?: (parts: { config: NightConfig; logger: ReturnType<typeof createLogger>; run: FakeRunner }) => SkepticFactory;
};

async function rig(options: RigOptions = {}) {
  const root = options.dir ?? tempDir();
  const config: NightConfig = { ...tempConfig({}, root), fixer: options.fixerKind ?? "stub", worktreeDir: join(root, "wt"), targetDir: join(root, "target") };
  const world = options.world ?? newWorld();
  const run = worldRunner(config, world);
  const clock = createFakeClock();
  const store = newStore(config.nightDir, clock);
  const logger = createLogger({ dir: join(config.runsDir, "2026-12-19"), clock });
  const abort = new AbortController();
  const lock = options.lock ?? createOwnedLock();
  const fixer = options.fixer?.(abort.signal, run, config) ?? stubFixer({ delayMs: 0, signal: abort.signal, clock: instantClock, worktreeDir: config.worktreeDir, run });
  const tools = new ToolRegistry();
  const deps: WorkflowDeps = { config, store, logger, run, fixer, lock, signal: abort.signal, ...(options.skeptic === undefined ? {} : { skeptic: options.skeptic({ config, logger, run }) }) };
  for (const t of createJobTools(deps)) tools.register(t);
  const journalStore = await SqliteOmegaDurableTaskJournalStore.open(join(config.nightDir, "journal.sqlite"));
  const checkpoints = openCheckpointStore(join(config.nightDir, "checkpoints.sqlite"));
  onCleanup(() => {
    checkpoints.close();
    journalStore.close();
  });
  const runner: JobRunner = createJobRunner({ journalStore, checkpoints, tools, workflow: buildJobWorkflow("local"), logger });
  if (store.get("K1") === undefined) {
    store.upsert({ key: "K1", rule: "typescript:S7773", file: FILE, line: 2, message: "Prefer Number.parseInt" });
    store.setState("K1", "TRIAGED");
    store.setState("K1", "CLAIMED");
  }
  const go = () => runner.runOrResume(store.get("K1") ?? { key: "K1", attempt: 0 }, abort.signal);
  const events = (): Array<{ agent: string; job: string; step: string; msg: string }> => {
    const path = join(config.runsDir, "2026-12-19", "run.jsonl");
    return existsSync(path) ? readFileSync(path, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line)) : [];
  };
  return { config, world, run, store, abort, lock, go, events, root, deps };
}

describe("reached", () => {
  const at = (state: JobState) => ({ state });

  it("orders only the main path: a job in FIXED has passed FIXING and not TESTED", () => {
    expect(MAIN_PATH[0]).toBe("CLAIMED");
    expect(MAIN_PATH.at(-1)).toBe("MERGED");
    expect(reached(at("FIXED"), "FIXING")).toBe(true);
    expect(reached(at("FIXED"), "FIXED")).toBe(true);
    expect(reached(at("FIXED"), "TESTED")).toBe(false);
    expect(reached(at("MERGED"), "FIXED")).toBe(true);
  });

  it("a job in RETRY (or any state off the path) has reached nothing, so attempt 2 runs its fix again", () => {
    for (const state of ["RETRY", "ABANDONED", "SKIPPED", "LOCAL_DONE", "DISCOVERED", "TRIAGED"] as const) {
      expect(reached(at(state), "FIXED"), state).toBe(false);
      expect(reached(at(state), "CLAIMED"), state).toBe(false);
    }
  });
});

describe("abandonJob", () => {
  it("ends a stranded job through the workflow's cleanup: diff saved, worktree removed, ABANDONED logged", async () => {
    const world = newWorld();
    const hanging = (signal: AbortSignal): Fixer => () =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new FixerAbortedError()));
      });
    const t = await rig({ world, fixer: (signal) => hanging(signal) });
    const running = t.go();
    await waitFor(() => t.store.get("K1")?.state === "FIXING", "the job to reach FIXING");
    t.abort.abort();
    await running;
    const ended = await abandonJob(t.deps, "K1", "the workflow failed: boom");
    expect(ended).toMatchObject({ state: "ABANDONED", reason: "the workflow failed: boom" });
    expect(readFileSync(join(t.config.runsDir, "2026-12-19", "diffs", "K1-a1.diff"), "utf8")).toBe("ABANDON DIFF");
    expect(world.calls.some((line) => line.startsWith("git worktree remove --force"))).toBe(true);
    expect(t.events().filter((e) => e.step === "ABANDONED").map((e) => e.msg)).toEqual(["the workflow failed: boom"]);
    expect(t.lock.holder()).toBeUndefined();
  });

  it("leaves a job that already ended alone", async () => {
    const t = await rig();
    await t.go();
    const before = t.world.calls.length;
    expect(await abandonJob(t.deps, "K1", "too late")).toMatchObject({ state: "LOCAL_DONE" });
    expect(t.world.calls).toHaveLength(before);
  });
});

describe("buildJobWorkflow", () => {
  it("knows local, label-only and merge", () => {
    expect(buildJobWorkflow("merge").nodes.map((n) => n.id)).toEqual(["input", "worktree", "fix", "push", "pr", "sonar", "merge", "final"]);
    expect(buildJobWorkflow("local").nodes.map((n) => n.id)).toEqual(["input", "worktree", "fix", "finish", "final"]);
    expect(buildJobWorkflow("label-only").nodes.map((n) => n.id)).toEqual(["input", "worktree", "fix", "push", "pr", "sonar", "label", "final"]);
  });
});

describe("the job workflow", () => {
  it("runs a job to LOCAL_DONE, logging each state, keeping the worktree and the branch", async () => {
    const t = await rig();
    const result = await t.go();
    expect(result.status).toBe("succeeded");
    const job = t.store.get("K1");
    expect(job).toMatchObject({ state: "LOCAL_DONE", attempt: 1, baseSha: "base1", branch: "night/K1", baseCounts: { "typescript:S7773": 2 } });
    expect(Object.keys(job?.timings ?? {})).toEqual(["scope", "size", "whitespace", "eslint", "tsc", "jest", "counts", "line"]);
    const states = t.events().filter((e) => e.agent === "job" && /^[A-Z_]+$/.test(e.step)).map((e) => e.step);
    expect(states).toEqual(["WORKTREE_READY", "FIXING", "FIXED", "TESTED", "REVIEWED", "LOCAL_DONE"]);
    expect(job?.skeptic).toMatchObject({ verdict: "skipped", reason: "stub fixer" });
    expect(t.events().find((e) => e.agent === "skeptic")?.msg).toBe("skeptic skipped: stub fixer");
    expect(t.events().find((e) => e.step === "LOCAL_DONE")?.msg).toContain("are kept");
    expect(readFileSync(join(worktreePath(t.config.worktreeDir, 1), FILE), "utf8")).toBe("const a = parseFloat(y);\nconst b = Number.parseInt(x);\n");
    expect(readFileSync(join(t.config.nightDir, "checks", "K1-a1", "raw.diff"), "utf8")).toBe(RAW_DIFF);
    expect(t.world.calls).toContain(
      "git -c user.name=Debt Collectors -c user.email=night-shift@debt-collectors.invalid commit -m Fix typescript:S7773 in src/main/a.ts (SonarQube K1)",
    );
    expect(t.world.calls.some((line) => line.includes("worktree remove") || line.includes("branch -D") || line.includes("push") || line.includes("ls-remote"))).toBe(false);
    expect(t.lock.holder()).toBeUndefined();
  });

  it("stores the before counts once, and the attempt before the Fixer starts", async () => {
    let attemptSeen: number | undefined;
    let storeRef: { get(key: string): { attempt: number } | undefined } | undefined;
    const t = await rig({
      fixer: (signal, run, config) => {
        const stub = stubFixer({ delayMs: 0, signal, clock: instantClock, worktreeDir: config.worktreeDir, run });
        return async (job, attempt) => {
          attemptSeen = storeRef?.get(job.key)?.attempt;
          return stub(job, attempt);
        };
      },
    });
    storeRef = t.store;
    await t.go();
    expect(attemptSeen).toBe(1);
    expect(t.world.calls.filter((line) => line.includes("sonar-eslint-report.js"))).toHaveLength(2); // before and after
  });

  it("abandons a job whose Fixer failed: diff saved, worktree removed, local branch deleted, later steps do nothing", async () => {
    const world = newWorld();
    world.text = "const a = 1;\nconst b = 2;\n";
    const t = await rig({ world });
    const result = await t.go();
    expect(result.status).toBe("succeeded"); // the workflow itself ran to its end
    expect(t.store.get("K1")).toMatchObject({ state: "ABANDONED", reason: `line 2 of ${FILE} has no bare parseInt/parseFloat call` });
    expect(readFileSync(join(t.config.runsDir, "2026-12-19", "diffs", "K1-a2.diff"), "utf8")).toBe("ABANDON DIFF"); // the retry was attempt 2
    const calls = t.world.calls;
    expect(calls.some((line) => line.startsWith("git worktree remove --force"))).toBe(true);
    expect(calls).toContain("git branch -D night/K1");
    expect(calls.some((line) => line.includes("eslint.js") || line.includes(" commit -m"))).toBe(false);
    expect(t.lock.holder()).toBeUndefined();
  });

  it("abandons a job that fails a local check, with the check's error lines as the reason", async () => {
    const world = newWorld();
    world.eslint = { code: 1, stdout: "  3:7  error  Replace `x`  prettier/prettier\n" };
    const t = await rig({ world });
    await t.go();
    expect(t.store.get("K1")).toMatchObject({ state: "ABANDONED", reason: "eslint failed:   3:7  error  Replace `x`  prettier/prettier" });
    expect(existsSync(join(t.config.runsDir, "2026-12-19", "diffs", "K1-a2.diff"))).toBe(true);
    expect(world.calls.some((line) => line.includes(" commit -m"))).toBe(false);
    expect(world.calls.some((line) => line.startsWith("git worktree remove"))).toBe(true);
    expect(t.events().find((e) => e.agent === "gatekeeper")?.msg).toContain("eslint failed after");
  });

  it("abandons with the Fixer's own words when it crashes, and when it says failed without a detail", async () => {
    const crashed = await rig({ fixer: () => () => Promise.reject(new Error("boom")) });
    await crashed.go();
    expect(crashed.store.get("K1")?.reason).toBe("the Fixer crashed: boom");
    const silent = await rig({ fixer: () => () => Promise.resolve({ status: "failed", rawDiff: "" }) });
    await silent.go();
    expect(silent.store.get("K1")?.reason).toBe("the Fixer reported failure");
  });

  it("keeps going when saving the diff or removing the worktree fails", async () => {
    const world = newWorld();
    world.text = "nothing here\n";
    world.failRemove = true;
    world.failDiff = true;
    const t = await rig({ world });
    await t.go();
    expect(t.store.get("K1")?.state).toBe("ABANDONED");
    const messages = t.events().map((e) => e.msg);
    expect(messages.some((m) => m.startsWith("could not save the diff: git diff"))).toBe(true);
    expect(messages.some((m) => m.startsWith("could not remove the worktree: git worktree remove"))).toBe(true);
    expect(existsSync(join(t.config.runsDir, "2026-12-19", "diffs", "K1-a2.diff"))).toBe(false);
  });

  it("keeps going when deleting the local branch fails: logged as cleanup, the job still ABANDONED", async () => {
    const world = newWorld();
    world.text = "nothing here\n";
    world.failBranchDelete = true;
    const t = await rig({ world });
    await t.go();
    expect(t.store.get("K1")?.state).toBe("ABANDONED");
    const cleanup = t.events().filter((e) => e.step === "cleanup").map((e) => e.msg);
    expect(cleanup).toContain("could not delete the local branch night/K1: git branch -D night/K1: exit 1: checked out in a worktree");
  });

  it("does nothing more for a job that already ended: a second run leaves LOCAL_DONE alone", async () => {
    const t = await rig();
    await t.go();
    const commits = () => t.world.calls.filter((line) => line.includes(" commit -m")).length;
    expect(commits()).toBe(1);
    await t.go();
    expect(commits()).toBe(1);
    expect(t.store.get("K1")?.state).toBe("LOCAL_DONE");
  });

  it("resumes a job killed in FIXING at that step, in a new process, without making the worktree again", async () => {
    const world = newWorld();
    const hanging = (signal: AbortSignal): Fixer => () =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new FixerAbortedError()));
      });
    const first = await rig({ world, fixer: (signal) => hanging(signal) });
    const running = first.go();
    await waitFor(() => first.store.get("K1")?.state === "FIXING", "the job to reach FIXING");
    first.abort.abort();
    expect((await running).status).toBe("failed");
    expect(first.store.get("K1")?.state).toBe("FIXING");
    expect(first.lock.holder()).toBeUndefined(); // the fix tool frees the Fixer lock when its run is interrupted
    expect(world.calls.filter((line) => line.startsWith("git worktree add"))).toHaveLength(1);

    const second = await rig({ dir: first.root, world });
    expect(second.store.get("K1")?.state).toBe("FIXING");
    const result = await second.go();
    expect(result.status).toBe("succeeded");
    expect(second.store.get("K1")?.state).toBe("LOCAL_DONE");
    expect(world.calls.filter((line) => line.startsWith("git worktree add"))).toHaveLength(1);
    expect(second.events().some((e) => e.agent === "runner" && e.step === "resume")).toBe(true);
  });

  it("a fresh job that fails a check gets a second attempt on a reset worktree, told only the error lines", async () => {
    const world = newWorld();
    world.eslintQueue = [{ code: 1, stdout: "  3:7  error  Replace `x`  prettier/prettier\n" }];
    const seen: Array<[number, string | undefined]> = [];
    const t = await rig({
      world,
      fixer: (signal, run, config) => {
        const stub = stubFixer({ delayMs: 0, signal, clock: instantClock, worktreeDir: config.worktreeDir, run });
        return (job, attempt, feedback) => {
          seen.push([attempt, feedback]);
          return stub(job, attempt);
        };
      },
    });
    await t.go();
    expect(t.store.get("K1")).toMatchObject({ state: "LOCAL_DONE", attempt: 2 });
    expect(seen).toEqual([
      [1, undefined],
      [2, "  3:7  error  Replace `x`  prettier/prettier"],
    ]);
    expect(world.calls.filter((line) => line.startsWith("git reset --hard base1"))).toHaveLength(2);
    const states = t.events().filter((e) => e.agent === "job" && /^[A-Z_]+$/.test(e.step)).map((e) => e.step);
    expect(states).toEqual(["WORKTREE_READY", "FIXING", "FIXED", "RETRY", "FIXING", "FIXED", "TESTED", "REVIEWED", "LOCAL_DONE"]);
    expect(t.events().filter((e) => e.agent === "gatekeeper").map((e) => e.msg)).toHaveLength(2);
    expect(world.calls.filter((line) => line.includes(" commit -m"))).toHaveLength(1);
    expect(t.lock.holder()).toBeUndefined();
  });

  it("abandons with the last attempt's error lines when both attempts fail the checks", async () => {
    const world = newWorld();
    world.eslintQueue = [
      { code: 1, stdout: "  3:7  error  First  rule-a\n" },
      { code: 1, stdout: "  5:1  error  Second  rule-b\n" },
    ];
    const t = await rig({ world });
    await t.go();
    expect(t.store.get("K1")).toMatchObject({ state: "ABANDONED", attempt: 2, reason: "eslint failed:   5:1  error  Second  rule-b" });
    expect(t.events().filter((e) => e.agent === "gatekeeper").map((e) => e.msg)).toHaveLength(2);
    expect(world.calls.some((line) => line.includes(" commit -m"))).toBe(false);
    expect(t.lock.holder()).toBeUndefined();
  });

  it("a crash during attempt 2 resumes as run a2: no checkpoint, a no-op worktree step, then attempt 2 alone", async () => {
    const world = newWorld();
    world.eslintQueue = [{ code: 1, stdout: "  3:7  error  Replace `x`  prettier/prettier\n" }];
    const seen: number[] = [];
    const fixed = "const a = parseFloat(y);\nconst b = Number.parseInt(x);\n";
    const fixerFor = (hang: boolean) => (signal: AbortSignal, _run: FakeRunner, config: NightConfig): Fixer =>
      async (job, attempt) => {
        seen.push(attempt);
        if (hang && attempt === 2) {
          await new Promise<void>((_, reject) => {
            signal.addEventListener("abort", () => reject(new FixerAbortedError()));
          });
        }
        writeFileSync(join(worktreePath(config.worktreeDir, job.number), FILE), fixed);
        return { status: "done", rawDiff: RAW_DIFF };
      };
    const first = await rig({ world, fixer: fixerFor(true) });
    const running = first.go();
    await waitFor(() => seen.length === 2, "attempt 2 to start");
    first.abort.abort();
    expect((await running).status).toBe("failed");
    expect(first.store.get("K1")).toMatchObject({ state: "FIXING", attempt: 2 });

    const second = await rig({ dir: first.root, world, fixer: fixerFor(false) });
    expect(runIdFor(second.store.get("K1") ?? { key: "K1", attempt: 0 })).toBe("job-K1-a2");
    expect((await second.go()).status).toBe("succeeded");
    expect(second.store.get("K1")).toMatchObject({ state: "LOCAL_DONE", attempt: 2 });
    expect(seen).toEqual([1, 2, 2]);
    // Run a2 had no checkpoint: a fresh run, not a resume, and the worktree was made only once.
    expect(second.events().some((e) => e.agent === "runner" && e.step === "resume")).toBe(false);
    expect(world.calls.filter((line) => line.startsWith("git worktree add"))).toHaveLength(1);
    expect(world.calls.filter((line) => line.includes(" commit -m"))).toHaveLength(1);
  });

  it("does not start a fix when the run is aborted while waiting for the Fixer lock", async () => {
    const lock = createOwnedLock();
    await lock.acquire("other");
    const t = await rig({ lock });
    const running = t.go();
    await waitFor(() => t.store.get("K1")?.state === "WORKTREE_READY", "the worktree step");
    await new Promise((resolve) => setTimeout(resolve, 30));
    t.abort.abort();
    expect((await running).status).toBe("failed");
    expect(t.store.get("K1")?.state).toBe("WORKTREE_READY");
    expect(lock.holder()).toBe("other");
  });

  it("reports a job it cannot find, and a job with no base to compare with", async () => {
    const t = await rig();
    const tools = createJobTools({
      config: t.config,
      store: t.store,
      logger: createLogger({ dir: join(t.root, "x"), clock: createFakeClock() }),
      run: t.run,
      fixer: () => Promise.reject(new Error("unused")),
      lock: createOwnedLock(),
      signal: t.abort.signal,
    });
    const named = (name: string) => tools.find((tl) => tl.name === name);
    const call = (name: string, key: string) => Promise.resolve(named(name)?.execute({ key }, {} as never));
    await expect(call("job_worktree", "NOPE")).rejects.toThrow("unknown job NOPE");
    t.store.setState("K1", "WORKTREE_READY");
    await expect(call("job_fix", "K1")).rejects.toThrow("has no baseSha");
    expect(tools.map((tl) => tl.name)).toEqual(["job_worktree", "job_fix", "job_finish"]);
    expect(tools.every((tl) => tl.annotations?.idempotent === true)).toBe(true);
  });
});

// ---- the Skeptic inside the fix step (M8) ----------------------------------------------------

function skepticAnswering(result: AskResult<unknown>, asked: string[] = []): NonNullable<RigOptions["skeptic"]> {
  const ask = ((_agent: unknown, input: string) => {
    asked.push(input);
    return Promise.resolve(result);
  }) as AskJson;
  return ({ config, logger, run }) => skepticFactory({ config, logger, run, ask, clock: createFakeClock() });
}

const ALLOW: AskResult<unknown> = { ok: true, value: { changes_behaviour: false, reason: "only the fix" }, outputTokens: 10, ms: 30 };

/** A Fixer that is the stub, but counts its attempts. */
function countingFixer(attempts: number[]): NonNullable<RigOptions["fixer"]> {
  return (signal, run, config) => {
    const stub = stubFixer({ delayMs: 0, signal, clock: instantClock, worktreeDir: config.worktreeDir, run });
    return (job, attempt) => {
      attempts.push(attempt);
      return stub(job, attempt);
    };
  };
}

describe("the Skeptic in the fix step", () => {
  it("a real Fixer's fix is judged after the checks: TESTED, then REVIEWED with the verdict stored", async () => {
    const asked: string[] = [];
    const t = await rig({ fixerKind: "tirion", skeptic: skepticAnswering(ALLOW, asked) });
    expect((await t.go()).status).toBe("succeeded");
    const job = t.store.get("K1");
    expect(job).toMatchObject({ state: "LOCAL_DONE", skeptic: { verdict: "allow", reason: "only the fix", ms: 30 } });
    const states = t.events().filter((e) => e.agent === "job" && /^[A-Z_]+$/.test(e.step)).map((e) => e.step);
    expect(states).toEqual(["WORKTREE_READY", "FIXING", "FIXED", "TESTED", "REVIEWED", "LOCAL_DONE"]);
    expect(asked).toHaveLength(1);
    expect(t.events().find((e) => e.agent === "skeptic")?.msg).toBe("allow: only the fix (30 ms)");
    expect(t.events().some((e) => e.msg === "skeptic skipped: stub fixer")).toBe(false);
  });

  it("a deny abandons the job with the Skeptic's reason, commits nothing and does not retry", async () => {
    const attempts: number[] = [];
    const deny: AskResult<unknown> = { ok: true, value: { changes_behaviour: true, reason: "it renames a variable too" }, outputTokens: 10, ms: 30 };
    const t = await rig({ fixerKind: "tirion", fixer: countingFixer(attempts), skeptic: skepticAnswering(deny) });
    await t.go();
    expect(t.store.get("K1")).toMatchObject({ state: "ABANDONED", reason: "skeptic: it renames a variable too", skeptic: { verdict: "deny" } });
    expect(attempts).toEqual([1]);
    expect(t.world.calls.some((line) => line.includes(" commit -m"))).toBe(false);
    expect(t.world.calls.some((line) => line.startsWith("git worktree remove"))).toBe(true);
    expect(t.events().find((e) => e.agent === "skeptic")).toMatchObject({ step: "deny" });
  });

  it.each([
    [{ ok: false, kind: "timeout", detail: "slow" } as const, "skeptic: timeout"],
    [{ ok: false, kind: "unreachable", detail: "down" } as const, "skeptic: unreachable"],
    [{ ok: false, kind: "invalid", detail: "junk" } as const, "skeptic: invalid answer"],
  ])("a model that cannot answer (%j) denies: %s", async (answer, reason) => {
    const attempts: number[] = [];
    const t = await rig({ fixerKind: "tirion", fixer: countingFixer(attempts), skeptic: skepticAnswering(answer) });
    await t.go();
    expect(t.store.get("K1")).toMatchObject({ state: "ABANDONED", reason });
    expect(attempts).toEqual([1]);
  });

  it("refuses to fix at all with a real Fixer and no Skeptic wired, so nothing can be pushed unreviewed", async () => {
    const attempts: number[] = [];
    const t = await rig({ fixerKind: "tirion", fixer: countingFixer(attempts) });
    const result = await t.go();
    expect(result.status).toBe("failed");
    expect(result.steps.find((step) => step.error !== undefined)?.error).toContain("no Skeptic is wired");
    expect(attempts).toEqual([]);
    expect(t.store.get("K1")?.state).toBe("WORKTREE_READY");
  });

  it("the stub Fixer skips the Skeptic: it needs no model and reaches REVIEWED with skipped", async () => {
    const t = await rig();
    await t.go();
    expect(t.store.get("K1")).toMatchObject({ state: "LOCAL_DONE", skeptic: { verdict: "skipped", reason: "stub fixer", ms: 0 } });
    expect(t.events().find((e) => e.agent === "skeptic")).toMatchObject({ step: "skipped", msg: "skeptic skipped: stub fixer" });
  });

  function parkAtTested(t: Awaited<ReturnType<typeof rig>>, skeptic?: { verdict: "allow" | "deny"; reason: string; ms: number }): void {
    t.store.patch("K1", { baseSha: "base1", branch: "night/K1", attempt: 1, baseCounts: { "typescript:S7773": 2 } });
    for (const state of ["WORKTREE_READY", "FIXING", "FIXED"] as const) t.store.setState("K1", state);
    t.store.setState("K1", "TESTED", skeptic === undefined ? {} : { skeptic });
  }

  it("a crash between TESTED and REVIEWED is finished from the stored verdict, without fixing again", async () => {
    const attempts: number[] = [];
    const t = await rig({ fixerKind: "tirion", fixer: countingFixer(attempts) });
    parkAtTested(t, { verdict: "allow", reason: "only the fix", ms: 5 });
    await t.go();
    expect(t.store.get("K1")?.state).toBe("LOCAL_DONE");
    expect(attempts).toEqual([]);
    expect(t.world.calls.some((line) => line.includes(" commit -m"))).toBe(false);
  });

  it("a job at TESTED with no allowing verdict is abandoned, never reviewed by default", async () => {
    const none = await rig({ fixerKind: "tirion" });
    parkAtTested(none);
    await none.go();
    expect(none.store.get("K1")).toMatchObject({ state: "ABANDONED", reason: "skeptic: no verdict recorded" });
    const denied = await rig({ fixerKind: "tirion" });
    parkAtTested(denied, { verdict: "deny", reason: "no", ms: 5 });
    await denied.go();
    expect(denied.store.get("K1")).toMatchObject({ state: "ABANDONED", reason: "skeptic: no" });
  });

  it("finish refuses a job the Skeptic has not reviewed", async () => {
    const t = await rig();
    t.store.patch("K1", { baseSha: "base1" });
    for (const state of ["WORKTREE_READY", "FIXING", "FIXED", "TESTED"] as const) t.store.setState("K1", state);
    const tools = createJobTools(t.deps);
    const finish = tools.find((tl) => tl.name === "job_finish");
    await expect(async () => finish?.execute({ key: "K1" }, {} as never)).rejects.toThrow("has not been reviewed by the Skeptic");
  });
});
