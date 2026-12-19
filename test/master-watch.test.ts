import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { MasterRun } from "../src/github.ts";
import { createLogger } from "../src/log.ts";
import { watchMaster } from "../src/master-watch.ts";
import type { WatchDeps } from "../src/master-watch.ts";
import { beginNight, effectiveMode, readNight } from "../src/night.ts";
import type { GateResult, SonarIssue } from "../src/sonar.ts";
import type { JobState } from "../src/state.ts";
import { createFakeClock } from "./helpers/fakeClock.ts";
import { createFakeRunner } from "./helpers/fakeRunner.ts";
import { newStore } from "./helpers/ledgerKit.ts";
import { tempConfig, tempDir } from "./helpers/project.ts";

const OK: GateResult = { state: "ok", conditions: [{ metric: "new_violations", status: "OK" }] };
const ERROR: GateResult = { state: "error", conditions: [{ metric: "new_violations", status: "ERROR" }, { metric: "new_duplicated_lines_density", status: "OK" }] };

const PATH: readonly JobState[] = ["TRIAGED", "CLAIMED", "WORKTREE_READY", "FIXING", "FIXED", "TESTED", "REVIEWED", "PUSHED", "PR_OPEN", "SONAR_PENDING", "GATE_PASSED", "MERGED"];

function run(id: number, headSha: string, conclusion: string | undefined, status = "completed"): MasterRun {
  return { id, headSha, status, conclusion, event: "push" };
}

function issue(key: string, status: string): SonarIssue {
  return { key, rule: "typescript:S7773", component: "p:src/a.ts", message: "m", status };
}

type World = {
  runs: MasterRun[];
  gate: GateResult;
  issues: Record<string, SonarIssue | Error | undefined>;
  /** `<mergeSha>><headSha>` pairs git calls an ancestor; a sha starting with `bad` is not a commit git knows. */
  ancestors: Set<string>;
  fetchCode: number;
  gateCalls: number;
};

function rig() {
  const root = tempDir();
  const config = { ...tempConfig({ mode: "merge" }, root), targetDir: join(root, "target") };
  const clock = createFakeClock();
  beginNight({ nightDir: config.nightDir, clock, maxMs: 1_000_000 });
  const store = newStore(config.nightDir, clock);
  const logger = createLogger({ dir: join(config.runsDir, "2026-12-19"), clock });
  const world: World = { runs: [], gate: OK, issues: {}, ancestors: new Set(), fetchCode: 0, gateCalls: 0 };
  const runner = createFakeRunner((line) => {
    if (line === "git fetch origin master") return { code: world.fetchCode, stderr: world.fetchCode === 0 ? "" : "fatal: unable to access" };
    const match = /^git merge-base --is-ancestor (\S+) (\S+)$/.exec(line);
    if (match === null) return undefined;
    if (match[1]?.startsWith("bad") === true) return { code: 128, stderr: "fatal: Not a valid commit name" };
    return { code: world.ancestors.has(`${match[1]}>${match[2]}`) ? 0 : 1 };
  });
  const deps: WatchDeps = {
    config,
    store,
    logger,
    run: runner,
    github: { masterRuns: (limit: number) => Promise.resolve(world.runs.slice(0, limit)) },
    sonar: {
      branchGate: () => {
        world.gateCalls += 1;
        return Promise.resolve(world.gate);
      },
      issue: (key: string) => {
        const found = world.issues[key];
        return found instanceof Error ? Promise.reject(found) : Promise.resolve(found);
      },
    },
  };
  const merged = (key: string, mergeSha: string | undefined, pr = 1) => {
    store.upsert({ key, rule: "typescript:S7773", file: `src/${key}.ts`, line: 1, message: "m" });
    for (const state of PATH) {
      store.setState(key, state, state === "PR_OPEN" ? { prNumber: pr } : state === "MERGED" && mergeSha !== undefined ? { mergeSha } : {});
    }
  };
  const events = (): Array<{ agent: string; job: string; step: string; msg: string; data?: Record<string, unknown> }> => {
    const path = join(logger.dir, "run.jsonl");
    return existsSync(path) ? readFileSync(path, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line)) : [];
  };
  const messages = (step: string): string[] => events().filter((e) => e.step === step).map((e) => e.msg);
  const night = () => readNight(config.nightDir);
  return { config, deps, store, world, runner, merged, events, messages, night };
}

describe("watchMaster: a green run", () => {
  it("verifies the merges the run's commit contains, and only those, and closes their issues", async () => {
    const t = rig();
    t.merged("A", "mergeA0001", 11);
    t.merged("B", "mergeB0001", 12);
    t.merged("C", "mergeC0001", 13);
    t.world.runs = [run(100, "headsha0001abcdef", "success")];
    t.world.ancestors = new Set(["mergeA0001>headsha0001abcdef", "mergeB0001>headsha0001abcdef"]);
    t.world.issues = { A: issue("A", "CLOSED"), B: issue("B", "OPEN") };
    expect(await watchMaster(t.deps)).toBe("green");
    expect(t.store.get("A")).toMatchObject({ verifiedOnMaster: true, closure: "closed" });
    expect(t.store.get("B")).toMatchObject({ verifiedOnMaster: true, closure: "pending" });
    expect(t.store.get("C")?.verifiedOnMaster).toBeUndefined(); // merged after the run's commit
    expect(t.store.get("C")?.closure).toBeUndefined();
    expect(t.messages("green")).toEqual(["master green at headsha000: 2 merge(s) verified, 1 issue(s) closed"]);
    expect(t.night()).toMatchObject({ lastGreenSha: "headsha0001abcdef", handledRuns: [100] });
    expect(t.runner.lines()[0]).toBe("git fetch origin master");
    expect(t.world.gateCalls).toBe(1);
  });

  it("counts a merge whose SHA is the run's own commit as covered", async () => {
    const t = rig();
    t.merged("A", "samesha001");
    t.world.runs = [run(100, "samesha001", "success")];
    t.world.ancestors = new Set(["samesha001>samesha001"]);
    t.world.issues = { A: issue("A", "CLOSED") };
    await watchMaster(t.deps);
    expect(t.store.get("A")).toMatchObject({ verifiedOnMaster: true, closure: "closed" });
  });

  it("rechecks a pending closure on the next green run, and does not count the merge as verified again", async () => {
    const t = rig();
    t.merged("A", "mergeA0001");
    t.world.runs = [run(100, "head1", "success")];
    t.world.ancestors = new Set(["mergeA0001>head1", "mergeA0001>head2"]);
    t.world.issues = { A: issue("A", "OPEN") };
    await watchMaster(t.deps);
    expect(t.store.get("A")?.closure).toBe("pending");
    t.world.issues = { A: issue("A", "CLOSED") };
    t.world.runs = [run(101, "head2", "success"), run(100, "head1", "success")];
    expect(await watchMaster(t.deps)).toBe("green");
    expect(t.store.get("A")).toMatchObject({ verifiedOnMaster: true, closure: "closed" });
    expect(t.messages("green")).toEqual(["master green at head1: 1 merge(s) verified, 0 issue(s) closed", "master green at head2: 0 merge(s) verified, 1 issue(s) closed"]);
    expect(t.night()?.handledRuns).toEqual([100, 101]);
    // A closed issue is not asked about again.
    t.world.issues = { A: new Error("must not be asked") };
    t.world.runs = [run(102, "head3", "success")];
    expect(await watchMaster(t.deps)).toBe("green");
    expect(t.messages("green").at(-1)).toBe("master green at head3: 0 merge(s) verified, 0 issue(s) closed");
  });

  it("leaves the closure pending when SonarQube has no such issue or cannot be asked, and says so", async () => {
    const t = rig();
    t.merged("A", "mergeA0001");
    t.merged("B", "mergeB0001");
    t.world.runs = [run(100, "head1", "success")];
    t.world.ancestors = new Set(["mergeA0001>head1", "mergeB0001>head1"]);
    t.world.issues = { A: undefined, B: new Error("sonar is down") };
    await watchMaster(t.deps);
    expect(t.store.get("A")).toMatchObject({ verifiedOnMaster: true, closure: "pending" });
    expect(t.store.get("B")).toMatchObject({ verifiedOnMaster: true, closure: "pending" });
    expect(t.messages("closure")).toEqual(["could not ask SonarQube about the issue: sonar is down"]);
  });

  it("leaves a merge git cannot place for the next green run, and ignores a merge with no SHA", async () => {
    const t = rig();
    t.merged("A", "badsha0001");
    t.merged("B", undefined);
    t.world.runs = [run(100, "head1", "success")];
    await watchMaster(t.deps);
    expect(t.store.get("A")?.verifiedOnMaster).toBeUndefined();
    expect(t.store.get("B")?.verifiedOnMaster).toBeUndefined();
    expect(t.messages("ancestor")).toEqual(["git could not tell whether badsha0001 is in head1; left for the next green run"]);
    expect(t.messages("green")).toEqual(["master green at head1: 0 merge(s) verified, 0 issue(s) closed"]);
  });

  it("does not record the run when the fetch fails, so the next look tries again", async () => {
    const t = rig();
    t.merged("A", "mergeA0001");
    t.world.runs = [run(100, "head1", "success")];
    t.world.fetchCode = 128;
    await expect(watchMaster(t.deps)).rejects.toThrow("git fetch origin master failed: fatal: unable to access");
    expect(t.night()?.handledRuns).toBeUndefined();
    t.world.fetchCode = 0;
    expect(await watchMaster(t.deps)).toBe("green");
  });
});

describe("watchMaster: which run counts", () => {
  it("ignores a cancelled run (cancel-in-progress) and judges the newest completed one before it", async () => {
    const t = rig();
    t.merged("A", "mergeA0001");
    t.world.runs = [run(103, "headC", "cancelled"), run(102, "headB", "cancelled"), run(101, "headA", "success")];
    t.world.ancestors = new Set(["mergeA0001>headA"]);
    t.world.issues = { A: issue("A", "CLOSED") };
    expect(await watchMaster(t.deps)).toBe("green");
    expect(t.night()?.handledRuns).toEqual([101]);
    expect(effectiveMode(t.config)).toBe("merge");
  });

  it("does nothing when every run is cancelled, or there are none", async () => {
    const t = rig();
    t.world.runs = [run(2, "h2", "cancelled"), run(1, "h1", "cancelled")];
    expect(await watchMaster(t.deps)).toBe("idle");
    t.world.runs = [];
    expect(await watchMaster(t.deps)).toBe("idle");
    expect(t.night()?.handledRuns).toBeUndefined();
    expect(t.events()).toEqual([]);
  });

  it("does nothing for a run still going, and judges the completed run behind it only once", async () => {
    const t = rig();
    t.world.runs = [run(5, "h5", undefined, "in_progress")];
    expect(await watchMaster(t.deps)).toBe("idle");
    expect(t.world.gateCalls).toBe(0);
    expect(t.runner.calls).toEqual([]);
    expect(t.night()?.modeOverride).toBeUndefined();
    t.world.runs = [run(5, "h5", undefined, "queued"), run(4, "h4", "success")];
    expect(await watchMaster(t.deps)).toBe("green");
    expect(await watchMaster(t.deps)).toBe("idle");
  });

  it("does not count a handled run again, after a restart either", async () => {
    const t = rig();
    t.merged("A", "mergeA0001");
    t.world.runs = [run(100, "head1", "success")];
    t.world.ancestors = new Set(["mergeA0001>head1"]);
    t.world.issues = { A: issue("A", "CLOSED") };
    expect(await watchMaster(t.deps)).toBe("green");
    const calls = t.runner.calls.length;
    expect(await watchMaster(t.deps)).toBe("idle");
    // A restart continues the unfinished night: its handled runs come back from the night file.
    beginNight({ nightDir: t.config.nightDir, clock: createFakeClock(), maxMs: 1_000_000 });
    expect(await watchMaster(t.deps)).toBe("idle");
    expect(t.runner.calls).toHaveLength(calls);
    expect(t.messages("green")).toHaveLength(1);
  });

  it("says nothing about a run that was skipped or came out neutral", async () => {
    const t = rig();
    for (const conclusion of ["skipped", "neutral", "action_required", undefined]) {
      t.world.runs = [run(7, "h7", conclusion)];
      expect(await watchMaster(t.deps), String(conclusion)).toBe("idle");
    }
    expect(t.world.gateCalls).toBe(0);
    expect(t.night()?.handledRuns).toBeUndefined();
  });
});

describe("watchMaster: a red master", () => {
  it("switches to label-only at once, persisted, and names the failing run and every merge since the last green commit", async () => {
    const t = rig();
    t.merged("OLD", "mergeOld001", 20);
    t.merged("NEW1", "mergeNew01", 21);
    t.merged("NEW2", "mergeNew02", 22);
    t.world.runs = [run(100, "green1", "success")];
    t.world.ancestors = new Set(["mergeOld001>green1"]);
    t.world.issues = { OLD: issue("OLD", "CLOSED") };
    await watchMaster(t.deps);
    expect(t.store.get("OLD")?.verifiedOnMaster).toBe(true);

    t.world.runs = [run(101, "red00001", "failure"), run(100, "green1", "success")];
    expect(await watchMaster(t.deps)).toBe("red");
    expect(effectiveMode(t.config)).toBe("label-only");
    expect(t.night()).toMatchObject({ modeOverride: "label-only", lastGreenSha: "green1", handledRuns: [100, 101] });
    const [incident] = t.events().filter((e) => e.agent === "master" && e.step === "incident");
    expect(incident?.msg).toContain("master is red (CI failure)");
    expect(incident?.msg).toContain("run 101 https://github.com/PranavAga/prl-citizen-frontend/actions/runs/101");
    expect(incident?.msg).toContain("NEW1 (PR #21, mergeNew01)");
    expect(incident?.msg).toContain("NEW2 (PR #22, mergeNew02)");
    expect(incident?.msg).not.toContain("OLD");
    expect(incident?.data).toMatchObject({ runId: 101, suspects: ["NEW1", "NEW2"] });
    // Nothing is reverted and no merge is touched.
    expect(t.runner.lines().filter((line) => /revert|push|reset/.test(line))).toEqual([]);
    expect(t.store.get("NEW1")?.state).toBe("MERGED");
    expect(t.world.gateCalls).toBe(1); // the failing CI needs no gate look
  });

  it("keeps the switch across a restart of the same night, and judges the red run once", async () => {
    const t = rig();
    t.merged("A", "mergeA0001");
    t.world.runs = [run(9, "red9", "failure")];
    await watchMaster(t.deps);
    const restarted = beginNight({ nightDir: t.config.nightDir, clock: createFakeClock(), maxMs: 1_000_000 });
    expect(restarted.resumed).toBe(true);
    expect(effectiveMode(t.config)).toBe("label-only");
    expect(await watchMaster(t.deps)).toBe("idle");
    expect(t.events().filter((e) => e.step === "incident")).toHaveLength(1);
  });

  it("goes red on a failing gate even when CI passed, naming the failed condition", async () => {
    const t = rig();
    t.merged("A", "mergeA0001");
    t.world.runs = [run(50, "head50", "success")];
    t.world.ancestors = new Set(["mergeA0001>head50"]);
    t.world.gate = ERROR;
    expect(await watchMaster(t.deps)).toBe("red");
    expect(effectiveMode(t.config)).toBe("label-only");
    expect(t.messages("incident")[0]).toContain("master is red (the quality gate is ERROR: new_violations)");
    expect(t.store.get("A")?.verifiedOnMaster).toBeUndefined(); // not verified by a red master
    expect(t.runner.calls).toEqual([]);
  });

  it("goes red on a timed-out run and logs a new incident for a later red run while already label-only", async () => {
    const t = rig();
    t.world.runs = [run(1, "h1", "timed_out")];
    expect(await watchMaster(t.deps)).toBe("red");
    t.world.runs = [run(2, "h2", "failure"), run(1, "h1", "timed_out")];
    expect(await watchMaster(t.deps)).toBe("red");
    expect(t.events().filter((e) => e.step === "incident")).toHaveLength(2);
    expect(t.messages("incident")[1]).toContain("suspects since the last green commit: none");
  });

  it("a green run afterwards does not switch the crew back: that is for a human", async () => {
    const t = rig();
    t.world.runs = [run(1, "h1", "failure")];
    await watchMaster(t.deps);
    t.world.runs = [run(2, "h2", "success"), run(1, "h1", "failure")];
    expect(await watchMaster(t.deps)).toBe("green");
    expect(effectiveMode(t.config)).toBe("label-only");
  });
});
