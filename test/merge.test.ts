import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SqliteOmegaDurableTaskJournalStore, ToolRegistry, defineWorkflow, inputStep, outputStep, toolStep } from "@future-agi/omega-core";
import type { JsonObject } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { openCheckpointStore } from "../src/checkpoints.ts";
import type { NightConfig } from "../src/config.ts";
import { GhError, isOurPrOf } from "../src/github.ts";
import type { GitHub, MergeResult, PrView } from "../src/github.ts";
import { createLogger } from "../src/log.ts";
import { createMergeTools, resolveIndeterminateMerge } from "../src/merge.ts";
import type { MergeDeps } from "../src/merge.ts";
import { createOwnedLock } from "../src/mutex.ts";
import { beginNight, recordWatch } from "../src/night.ts";
import { READY_LABEL } from "../src/publish.ts";
import { createJobRunner, isIndeterminate } from "../src/runner.ts";
import type { Sonar } from "../src/sonar.ts";
import type { Job, JobState } from "../src/state.ts";
import { createFakeClock } from "./helpers/fakeClock.ts";
import { createFakeRunner } from "./helpers/fakeRunner.ts";
import { newStore } from "./helpers/ledgerKit.ts";
import { onCleanup, tempConfig, tempDir } from "./helpers/project.ts";

const REPO = "PranavAga/prl-citizen-frontend";
const HEAD = "head000001";
const MERGE_SHA = "merge00001";
const FILE = "src/main/a.ts";

type World = {
  state: PrView["state"];
  foreign: boolean;
  headSha: string;
  mergeSha: string | undefined;
  /** What `github.merge` does next: a result, or an error to throw. */
  next: MergeResult | Error;
  merges: Array<[number, string]>;
  deleted: string[];
  deleteFails: boolean;
  ensured: string[];
  labelled: Array<[number, string]>;
  active: number;
  maxActive: number;
  hold: Promise<void> | undefined;
  /** PRs this fake has merged, whatever `state` says for the rest. */
  mergedPrs: Set<number>;
};

function newWorld(): World {
  return {
    state: "OPEN",
    foreign: false,
    headSha: HEAD,
    mergeSha: undefined,
    next: { merged: true, already: false },
    merges: [],
    deleted: [],
    deleteFails: false,
    ensured: [],
    labelled: [],
    active: 0,
    maxActive: 0,
    hold: undefined,
    mergedPrs: new Set(),
  };
}

function viewOf(world: World, number: number): PrView {
  const slug = world.foreign ? "someone/else" : REPO;
  const merged = world.state === "OPEN" && world.mergedPrs.has(number);
  const mergeSha = merged ? MERGE_SHA : world.mergeSha;
  return {
    number,
    state: merged ? "MERGED" : world.state,
    url: `https://github.com/${slug}/pull/${number}`,
    headBranch: "night/K1",
    headSha: world.headSha,
    baseBranch: "master",
    isCrossRepository: false,
    labels: [],
    ...(mergeSha === undefined ? {} : { mergeSha }),
  };
}

function fakeGithub(world: World): GitHub {
  const github = {
    prState: (number: number) => Promise.resolve(viewOf(world, number)),
    isOurPr: (view: PrView) => isOurPrOf(REPO, "master", view),
    merge: async (number: number, sha: string): Promise<MergeResult> => {
      world.merges.push([number, sha]);
      world.active += 1;
      world.maxActive = Math.max(world.maxActive, world.active);
      try {
        await world.hold;
        if (world.next instanceof Error) throw world.next;
        if (world.next.merged && !world.next.already) world.mergedPrs.add(number);
        return world.next;
      } finally {
        world.active -= 1;
      }
    },
    deleteRemoteBranch: (branch: string) => {
      if (world.deleteFails) return Promise.reject(new Error("gh: HTTP 500"));
      world.deleted.push(branch);
      return Promise.resolve(true);
    },
    ensureLabel: (name: string) => {
      world.ensured.push(name);
      return Promise.resolve();
    },
    addLabel: (number: number, name: string) => {
      world.labelled.push([number, name]);
      return Promise.resolve();
    },
  };
  return github as unknown as GitHub;
}

const PASS_SKEPTIC = { verdict: "allow", reason: "only the fix", ms: 1 } as const;
const CLIMB: readonly JobState[] = ["WORKTREE_READY", "FIXING", "FIXED", "TESTED", "REVIEWED", "PUSHED", "PR_OPEN", "SONAR_PENDING", "GATE_PASSED"];

function rig(options: { dir?: string; world?: World } = {}) {
  const root = options.dir ?? tempDir();
  const config: NightConfig = { ...tempConfig({ mode: "merge" }, root), worktreeDir: join(root, "wt"), targetDir: join(root, "target") };
  const world = options.world ?? newWorld();
  const clock = createFakeClock();
  const store = newStore(config.nightDir, clock);
  const logger = createLogger({ dir: join(config.runsDir, "2026-12-19"), clock });
  const calls: string[] = [];
  const run = createFakeRunner((line) => {
    calls.push(line);
    if (line === "git rev-parse HEAD") return { stdout: `${HEAD}\n` };
    return undefined;
  });
  const abort = new AbortController();
  const deps: MergeDeps = {
    config,
    store,
    logger,
    run,
    fixer: () => Promise.reject(new Error("unused")),
    lock: createOwnedLock(),
    signal: abort.signal,
    clock,
    github: fakeGithub(world),
    sonar: {} as unknown as Sonar,
    mergeLock: createOwnedLock(),
  };
  const seed = (key: string, pr: number, patch: { branch?: string } = {}): Job => {
    const existing = store.get(key);
    if (existing !== undefined) return existing;
    store.upsert({ key, rule: "typescript:S7773", file: FILE, line: 2, message: "Prefer Number.parseInt" });
    store.setState(key, "TRIAGED");
    store.setState(key, "CLAIMED");
    store.patch(key, { baseSha: "base1", branch: patch.branch ?? `night/${key}`, attempt: 1, skeptic: PASS_SKEPTIC });
    for (const state of CLIMB) store.setState(key, state, state === "PR_OPEN" ? { prNumber: pr } : {});
    return store.get(key) as Job;
  };
  seed("K1", 7);
  const events = (): Array<{ agent: string; job: string; step: string; msg: string }> => {
    const path = join(logger.dir, "run.jsonl");
    return existsSync(path) ? readFileSync(path, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line)) : [];
  };
  const [merge] = createMergeTools(deps);
  const step = async (key = "K1"): Promise<JsonObject> => {
    const execute = (merge as unknown as { execute: (input: { key: string }, context: object) => Promise<JsonObject> | JsonObject }).execute;
    return await execute({ key }, {});
  };
  const messages = (name: string): string[] => events().filter((e) => e.step === name).map((e) => e.msg);
  const job = (key = "K1"): Job => store.get(key) as Job;
  return { config, world, deps, store, logger, calls, abort, events, messages, step, seed, job, root, merge };
}

const pause = (ms = 30): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("the merge tool", () => {
  it("is journaled and NOT idempotent, and is named job_merge", () => {
    const t = rig();
    expect(t.merge?.name).toBe("job_merge");
    expect(t.merge?.annotations?.idempotent).toBe(false);
  });

  it("squash-merges the commit whose gate passed, stores the merge SHA, deletes the branch and removes the worktree", async () => {
    const t = rig();
    expect(await t.step()).toMatchObject({ status: "MERGED", mergeSha: MERGE_SHA });
    expect(t.world.merges).toEqual([[7, HEAD]]);
    expect(t.job()).toMatchObject({ state: "MERGED", mergeSha: MERGE_SHA });
    expect(t.world.deleted).toEqual(["night/K1"]);
    expect(t.calls).toContain("git worktree prune");
    expect(t.calls).toContain("git branch -D night/K1");
    expect(t.messages("MERGED")).toEqual([`PR #7 https://github.com/${REPO}/pull/7 merged (squash); merge commit ${MERGE_SHA}`]);
    expect(t.messages("incident")).toEqual([]);
  });

  it("is a no-op on a PR that is already merged: it records the merge SHA and merges nothing", async () => {
    const world = newWorld();
    world.state = "MERGED";
    world.mergeSha = "already0001";
    const t = rig({ world });
    await t.step();
    expect(t.world.merges).toEqual([]);
    expect(t.job()).toMatchObject({ state: "MERGED", mergeSha: "already0001" });
    expect(t.messages("MERGED")[0]).toContain("was already merged");
    expect(t.world.deleted).toEqual(["night/K1"]);
  });

  it("runs again after it finished without merging twice", async () => {
    const t = rig();
    await t.step();
    expect(await t.step()).toMatchObject({ status: "MERGED" });
    expect(t.world.merges).toHaveLength(1);
  });

  it("abandons a PR that is not ours (not-our-pr, an incident) and merges nothing", async () => {
    const world = newWorld();
    world.foreign = true;
    const t = rig({ world });
    await t.step();
    expect(t.world.merges).toEqual([]);
    expect(t.job()).toMatchObject({ state: "ABANDONED", reason: "not-our-pr" });
    expect(t.messages("incident")[0]).toContain("merge refused (not-our-pr)");
  });

  it("abandons a PR that was closed (pr-closed)", async () => {
    const world = newWorld();
    world.state = "CLOSED";
    const t = rig({ world });
    await t.step();
    expect(t.world.merges).toEqual([]);
    expect(t.job()).toMatchObject({ state: "ABANDONED", reason: "pr-closed" });
  });

  it("abandons with head-changed when someone pushed to the branch, an incident that leaves the PR open", async () => {
    const world = newWorld();
    world.next = { merged: false, reason: "head-changed" };
    const t = rig({ world });
    await t.step();
    expect(t.job()).toMatchObject({ state: "ABANDONED", reason: "head-changed" });
    expect(t.messages("incident")[0]).toBe("merge refused (head-changed); PR #7 is left as it is for a human");
    expect(t.messages("ABANDONED")).toEqual(["head-changed (PR #7 stays open)"]);
    expect(t.world.deleted).toEqual([]);
  });

  it("abandons with pr-closed or not-our-pr when GitHub says so at the merge itself", async () => {
    const closed = newWorld();
    closed.next = { merged: false, reason: "not-open" };
    const a = rig({ world: closed });
    await a.step();
    expect(a.job().reason).toBe("pr-closed");
    const foreign = newWorld();
    foreign.next = { merged: false, reason: "not-ours" };
    const b = rig({ world: foreign });
    await b.step();
    expect(b.job().reason).toBe("not-our-pr");
  });

  it("abandons with merge-conflict when GitHub cannot merge the PR, leaving the PR open and the branch alone", async () => {
    const world = newWorld();
    world.next = new GhError("exited", ["pr", "merge", "7"], "exit 1", 1, "Pull request #7 is not mergeable: the merge commit cannot be cleanly created.");
    const t = rig({ world });
    await t.step();
    expect(t.job()).toMatchObject({ state: "ABANDONED", reason: "merge-conflict" });
    expect(t.messages("incident")[0]).toBe("merge refused (merge-conflict); PR #7 is left as it is for a human");
    expect(t.world.deleted).toEqual([]);
    expect(t.world.state).toBe("OPEN");
  });

  it("lets any other gh failure fail the step, so the loop abandons the job with the error", async () => {
    const world = newWorld();
    world.next = new GhError("exited", ["pr", "merge", "7"], "exit 1: GraphQL: Required status check is expected", 1, "GraphQL: Required status check is expected");
    const t = rig({ world });
    await expect(t.step()).rejects.toThrow("Required status check");
    expect(t.job().state).toBe("GATE_PASSED");
    world.next = new Error("not a gh error");
    await expect(t.step()).rejects.toThrow("not a gh error");
  });

  it("still ends MERGED when the branch cannot be deleted or the worktree cannot be removed, and says so", async () => {
    const world = newWorld();
    world.deleteFails = true;
    const t = rig({ world });
    await t.step();
    expect(t.job().state).toBe("MERGED");
    expect(t.messages("cleanup")[0]).toBe("could not delete night/K1 on origin: gh: HTTP 500");
  });

  it("notes a merge GitHub shows no commit for, since the master watch cannot verify it", async () => {
    const world = newWorld();
    world.next = { merged: true, already: true };
    world.state = "MERGED";
    const t = rig({ world });
    await t.step();
    expect(t.job()).toMatchObject({ state: "MERGED" });
    expect(t.job().mergeSha).toBeUndefined();
    expect(t.messages("incident")[0]).toContain("no merge commit");
  });

  it("refuses a job that has not passed the gate, and leaves a retry alone", async () => {
    const t = rig();
    t.seed("K9", 9);
    t.store.setState("K9", "RETRY");
    expect(await t.step("K9")).toEqual({ status: "RETRY", outcome: "retry" });
    t.store.upsert({ key: "K8", rule: "r", file: "f.ts", line: 1, message: "m" });
    await expect(t.step("K8")).rejects.toThrow("has not passed the gate");
    await expect(t.step("NOPE")).rejects.toThrow("unknown job NOPE");
    expect(t.world.merges).toEqual([]);
  });

  it("holds the merge lock: two jobs at merge never overlap", async () => {
    const world = newWorld();
    let release: () => void = () => undefined;
    world.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const t = rig({ world });
    t.seed("K2", 8);
    const both = Promise.all([t.step("K1"), t.step("K2")]);
    await pause();
    expect(world.merges).toEqual([[7, HEAD]]); // K2 waits for the lock
    expect(t.deps.mergeLock.holder()).toBe("K1");
    release();
    await both;
    expect(world.merges.map(([pr]) => pr)).toEqual([7, 8]);
    expect(world.maxActive).toBe(1);
    expect(t.deps.mergeLock.holder()).toBeUndefined();
    expect([t.job("K1").state, t.job("K2").state]).toEqual(["MERGED", "MERGED"]);
  });

  it("frees the lock when the merge throws, and stops waiting for it when the crew is aborted", async () => {
    const world = newWorld();
    world.next = new Error("boom");
    const t = rig({ world });
    await expect(t.step()).rejects.toThrow("boom");
    expect(t.deps.mergeLock.holder()).toBeUndefined();
    await t.deps.mergeLock.acquire("other");
    t.abort.abort();
    await expect(t.step()).rejects.toThrow();
    expect(t.world.merges).toHaveLength(1);
  });

  it("labels instead of merging once the master watch switched the crew to label-only", async () => {
    const t = rig();
    beginNight({ nightDir: t.config.nightDir, clock: createFakeClock(), maxMs: 1_000_000 });
    recordWatch(t.config.nightDir, { modeOverride: "label-only" });
    await t.step();
    expect(t.world.merges).toEqual([]);
    expect(t.world.ensured).toEqual([READY_LABEL]);
    expect(t.world.labelled).toEqual([[7, READY_LABEL]]);
    expect(t.job().state).toBe("LABELLED");
    expect(t.messages("label")[0]).toContain("label-only mode now");
  });

  it("merges when the night file holds no override, and in a night with an override a PR already merged is still just recorded", async () => {
    const t = rig();
    beginNight({ nightDir: t.config.nightDir, clock: createFakeClock(), maxMs: 1_000_000 });
    await t.step();
    expect(t.job().state).toBe("MERGED");
    const world = newWorld();
    world.state = "MERGED";
    world.mergeSha = "m2";
    const other = rig({ world });
    beginNight({ nightDir: other.config.nightDir, clock: createFakeClock(), maxMs: 1_000_000 });
    recordWatch(other.config.nightDir, { modeOverride: "label-only" });
    await other.step();
    expect(other.job()).toMatchObject({ state: "MERGED", mergeSha: "m2" });
    expect(other.world.labelled).toEqual([]);
  });
});

describe("resolving a merge whose resume was refused", () => {
  it("PR merged: the job is MERGED with GitHub's merge SHA, and cleaned up", async () => {
    const world = newWorld();
    world.state = "MERGED";
    world.mergeSha = "ghsha00001";
    const t = rig({ world });
    const ended = await resolveIndeterminateMerge(t.deps, "K1");
    expect(ended).toMatchObject({ state: "MERGED", mergeSha: "ghsha00001" });
    expect(world.merges).toEqual([]);
    expect(world.deleted).toEqual(["night/K1"]);
    expect(t.messages("resolve")).toEqual(["resolved an indeterminate merge for PR #7: MERGED"]);
  });

  it("still open, ours, at the same head: merges now, under the merge lock", async () => {
    const t = rig();
    const ended = await resolveIndeterminateMerge(t.deps, "K1");
    expect(ended).toMatchObject({ state: "MERGED", mergeSha: MERGE_SHA });
    expect(t.world.merges).toEqual([[7, HEAD]]);
    expect(t.deps.mergeLock.holder()).toBeUndefined();
    expect(t.messages("resolve")).toEqual(["resolved an indeterminate merge for PR #7: MERGED"]);
  });

  it("waits for a merge that is running, so the two never overlap", async () => {
    const world = newWorld();
    let release: () => void = () => undefined;
    world.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const t = rig({ world });
    t.seed("K2", 8);
    const running = t.step("K2");
    await pause();
    const resolving = resolveIndeterminateMerge(t.deps, "K1");
    await pause();
    expect(world.merges).toEqual([[8, HEAD]]);
    release();
    await Promise.all([running, resolving]);
    expect(world.maxActive).toBe(1);
    expect(world.merges.map(([pr]) => pr)).toEqual([8, 7]);
  });

  it("open but the head moved: ABANDONED head-changed, the PR left open", async () => {
    const world = newWorld();
    world.next = { merged: false, reason: "head-changed" };
    const t = rig({ world });
    const ended = await resolveIndeterminateMerge(t.deps, "K1");
    expect(ended).toMatchObject({ state: "ABANDONED", reason: "head-changed" });
    expect(t.messages("resolve")).toEqual(["resolved an indeterminate merge for PR #7: ABANDONED (head-changed)"]);
  });

  it("closed or not ours: ABANDONED with the reason of the merge step", async () => {
    const closed = newWorld();
    closed.state = "CLOSED";
    const a = rig({ world: closed });
    expect(await resolveIndeterminateMerge(a.deps, "K1")).toMatchObject({ state: "ABANDONED", reason: "pr-closed" });
    const foreign = newWorld();
    foreign.foreign = true;
    const b = rig({ world: foreign });
    expect(await resolveIndeterminateMerge(b.deps, "K1")).toMatchObject({ state: "ABANDONED", reason: "not-our-pr" });
    expect(b.messages("resolve")).toEqual(["resolved an indeterminate merge for PR #7: ABANDONED (not-our-pr)"]);
  });

  it("a conflict while resolving abandons with merge-conflict; a job that already ended, or never merged, is left alone", async () => {
    const world = newWorld();
    world.next = new GhError("exited", ["pr", "merge"], "exit 1", 1, "Pull request is not mergeable");
    const t = rig({ world });
    expect(await resolveIndeterminateMerge(t.deps, "K1")).toMatchObject({ state: "ABANDONED", reason: "merge-conflict" });
    expect(await resolveIndeterminateMerge(t.deps, "K1")).toMatchObject({ state: "ABANDONED" });
    expect(world.merges).toHaveLength(1);
    t.store.upsert({ key: "K5", rule: "r", file: "f.ts", line: 1, message: "m" });
    expect(await resolveIndeterminateMerge(t.deps, "K5")).toBeUndefined();
  });
});

describe("a merge killed mid-way, on a real Omega runner", () => {
  async function process(dir: string, world: World, signal: AbortSignal) {
    const rigged = rig({ dir, world });
    const journalStore = await SqliteOmegaDurableTaskJournalStore.open(join(dir, "journal.sqlite"));
    const checkpoints = openCheckpointStore(join(dir, "checkpoints.sqlite"));
    onCleanup(() => {
      checkpoints.close();
      journalStore.close();
    });
    const tools = new ToolRegistry();
    for (const tool of createMergeTools(rigged.deps)) tools.register(tool);
    const workflow = defineWorkflow({
      id: "merge-only",
      name: "Merge only",
      steps: [inputStep(), toolStep("merge", "job_merge", { arguments: { key: "{{input.key}}" } }), outputStep("final", { inputFrom: "nodes.merge.content" })],
    }).workflow;
    const runner = createJobRunner({ journalStore, checkpoints, tools, workflow, logger: rigged.logger });
    return { rigged, run: () => runner.runOrResume({ key: "K1", attempt: 1 }, signal) };
  }

  it("is refused on resume as indeterminate, and resolveIndeterminateMerge ends the job from what GitHub shows", async () => {
    const dir = tempDir();
    // First process: GitHub merged the PR, then the crew died before it heard back (the call never returns).
    const dying = newWorld();
    dying.hold = new Promise<void>(() => undefined);
    const first = await process(dir, dying, new AbortController().signal);
    void first.run();
    await pause(100);
    expect(dying.merges).toHaveLength(1);

    // Second process, same files: GitHub shows the PR merged.
    const after = newWorld();
    after.state = "MERGED";
    after.mergeSha = "ghsha00001";
    const second = await process(dir, after, new AbortController().signal);
    const result = await second.run();
    expect(result.status).toBe("failed");
    expect(isIndeterminate(result)).toBe(true);
    expect(after.merges).toEqual([]); // never rerun blindly
    const ended = await resolveIndeterminateMerge(second.rigged.deps, "K1");
    expect(ended).toMatchObject({ state: "MERGED", mergeSha: "ghsha00001" });
  });
});
