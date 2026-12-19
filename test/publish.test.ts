import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SqliteOmegaDurableTaskJournalStore, ToolRegistry } from "@future-agi/omega-core";
import type { JsonObject, ToolDefinition } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import type { Clock } from "../src/clock.ts";
import { openCheckpointStore } from "../src/checkpoints.ts";
import type { ConfigOverrides, NightConfig } from "../src/config.ts";
import { stubFixer } from "../src/fixer-stub.ts";
import type { Fixer } from "../src/fixer-stub.ts";
import { isOurPrOf } from "../src/github.ts";
import type { Check, CheckBucket, GitHub, PrChecks, PrView } from "../src/github.ts";
import { worktreePath } from "../src/git.ts";
import { createLogger } from "../src/log.ts";
import { createOwnedLock } from "../src/mutex.ts";
import { MAX_POLL_MS, READY_LABEL, conditionLine, createPublishTools, issueLine, issueUrl, passCondition, prBody, prsTonight } from "../src/publish.ts";
import type { PublishDeps, Snapshot, Verdict } from "../src/publish.ts";
import { createJobRunner } from "../src/runner.ts";
import { createSonar } from "../src/sonar.ts";
import type { GateCondition, PrGate, Sonar, SonarIssue } from "../src/sonar.ts";
import { openJobStore } from "../src/state.ts";
import type { JobPatch, JobState } from "../src/state.ts";
import { buildJobWorkflow, createJobTools } from "../src/workflow.ts";
import { createFakeClock } from "./helpers/fakeClock.ts";
import { createFakeFetch } from "./helpers/fakeFetch.ts";
import { createFakeRunner } from "./helpers/fakeRunner.ts";
import type { Call, FakeRunner, Reply } from "./helpers/fakeRunner.ts";
import { newStore } from "./helpers/ledgerKit.ts";
import { onCleanup, tempConfig, tempDir } from "./helpers/project.ts";
import { instantClock } from "./helpers/scoutKit.ts";

// ---- snapshots -------------------------------------------------------------------------------

function checksFor(ci: CheckBucket | "missing", failing: readonly string[] = []): PrChecks {
  const checks: Check[] = ci === "missing" ? [] : [{ name: "ci", bucket: ci, state: ci.toUpperCase() }];
  for (const name of failing) checks.push({ name, bucket: "fail", state: "FAILURE" });
  const failed = ci === "fail" || ci === "cancel";
  const state = ci === "pass" ? "pass" : failed ? "fail" : "pending";
  return { checks, summary: { pass: ci === "pass", state, required: { ci, "SonarCloud Code Analysis": "pass" } } };
}

const GATE_OK: PrGate = { state: "ok", conditions: [] };
const PENDING: PrGate = { state: "pending" };

function gateError(...conditions: Array<[string, string, string]>): PrGate {
  const list: GateCondition[] = conditions.map(([metric, actual, threshold]) => ({ metric, actual, threshold, status: "ERROR", comparator: "GT" }));
  return { state: "error", conditions: list };
}

function issue(line: number | undefined, message = "Prefer Number.parseInt", rule = "typescript:S7773"): SonarIssue {
  return { key: `I${line ?? 0}`, rule, component: "p:src/main/a.ts", message, status: "OPEN", ...(line === undefined ? {} : { line }) };
}

function snap(ci: CheckBucket | "missing", gate: PrGate, issues: SonarIssue[] = [], failing: string[] = []): Snapshot {
  return { checks: checksFor(ci, failing), gate, issues };
}

describe("passCondition (brief §6, amendments 16 and 17)", () => {
  const verdict = (snapshot: Snapshot): Verdict => passCondition(snapshot);

  it("passes when ci passed, the gate is OK and there are no new issues", () => {
    expect(verdict(snap("pass", GATE_OK))).toEqual({ kind: "pass" });
  });

  it("is pending while ci is not final, the gate is pending, or checks are missing", () => {
    expect(verdict(snap("pending", GATE_OK))).toEqual({ kind: "pending", detail: "ci pending" });
    expect(verdict(snap("missing", GATE_OK))).toEqual({ kind: "pending", detail: "ci missing" });
    expect(verdict(snap("skipping", GATE_OK)).kind).toBe("pending");
    expect(verdict(snap("pass", PENDING)).kind).toBe("pending");
  });

  it("a failed ci check is an incident that names the failed checks, with no retry", () => {
    expect(verdict(snap("fail", GATE_OK))).toEqual({ kind: "incident", reason: "pr-ci-failed: ci" });
    expect(verdict(snap("cancel", GATE_OK))).toEqual({ kind: "incident", reason: "pr-ci-failed: ci" });
    expect(verdict(snap("fail", gateError(["new_violations", "2", "0"]), [issue(3)], ["lint", "ci"]))).toEqual({ kind: "incident", reason: "pr-ci-failed: ci, lint" });
    // The SonarQube check is the gate's own echo: it is never named as the failed check.
    const echo = checksFor("fail");
    echo.checks.push({ name: "SonarCloud Code Analysis", bucket: "fail", state: "FAILURE" });
    expect(verdict({ checks: echo, gate: GATE_OK, issues: [] })).toEqual({ kind: "incident", reason: "pr-ci-failed: ci" });
    const unnamed = checksFor("fail");
    unnamed.checks.length = 0;
    expect(verdict({ checks: unnamed, gate: GATE_OK, issues: [] })).toEqual({ kind: "incident", reason: "pr-ci-failed: ci" });
  });

  it("new issues are a retry, one line per issue", () => {
    expect(verdict(snap("pass", GATE_OK, [issue(3), issue(undefined, "No line")]))).toEqual({
      kind: "retry",
      lines: ["typescript:S7773 line 3: Prefer Number.parseInt", "typescript:S7773: No line"],
    });
  });

  it("a failed gate condition other than new_coverage is a retry, with the issue lines first", () => {
    const gate = gateError(["new_violations", "1", "0"], ["new_coverage", "0.0", "80"]);
    expect(verdict(snap("pass", gate, [issue(7)]))).toEqual({
      kind: "retry",
      lines: ["typescript:S7773 line 7: Prefer Number.parseInt", "new_violations 1 (threshold 0)"],
    });
    expect(verdict(snap("pass", gateError(["new_duplicated_lines_density", "9.5", "3"])))).toEqual({ kind: "retry", lines: ["new_duplicated_lines_density 9.5 (threshold 3)"] });
  });

  it("a gate that fails on new_coverage and nothing else is an incident, not feedback (amendment 17)", () => {
    expect(verdict(snap("pass", gateError(["new_coverage", "0.0", "80"])))).toEqual({ kind: "incident", reason: "gate-coverage-only" });
  });

  it("a gate that errors without naming a condition is still a retry", () => {
    expect(verdict(snap("pass", { state: "error", conditions: [] }))).toEqual({ kind: "retry", lines: ["the quality gate failed without naming a condition"] });
  });

  it("an OK condition list does not count, and a missing actual or threshold is shown as ?", () => {
    const gate: PrGate = { state: "error", conditions: [{ metric: "new_violations", status: "OK" }, { metric: "x", status: "ERROR" }] };
    expect(verdict(snap("pass", gate))).toEqual({ kind: "retry", lines: ["x ? (threshold ?)"] });
    expect(conditionLine({ metric: "m", status: "ERROR", actual: "1", threshold: "0" })).toBe("m 1 (threshold 0)");
    expect(issueLine(issue(4, "msg", "r:x"))).toBe("r:x line 4: msg");
  });
});

// ---- the fake world: git, GitHub, SonarQube --------------------------------------------------

const FILE = "src/main/a.ts";
const TEXT = "const a = parseFloat(y);\nconst b = parseInt(x);\n";
const BRANCH = "night/K1";
const PR = 7;

type Poll = { ci: CheckBucket | "missing"; gate: PrGate; issues?: SonarIssue[]; failing?: string[] };

type World = {
  calls: string[];
  added: boolean;
  text: string;
  head: string;
  commits: number;
  remote: string | undefined;
  pushes: string[];
  pushFails: boolean;
  /** `git push` exits 0 but the remote does not move. */
  pushLies: boolean;
  removeFails: boolean;
  /** One entry per poll of SonarQube; the last one repeats. */
  script: Poll[];
  polls: number;
  current: Poll | undefined;
  /** The next N `prState` calls show a head that is not our commit. */
  staleHeads: number;
  checksFail: number;
  pr: { number: number } | undefined;
  prUrl: string;
  prState: PrView["state"];
  created: Array<{ branch: string; title: string; body: string }>;
  found: number;
  ensured: string[];
  labelled: Array<[number, string]>;
};

function newWorld(): World {
  return {
    calls: [],
    added: false,
    text: TEXT,
    head: "head000001",
    commits: 0,
    remote: undefined,
    pushes: [],
    pushFails: false,
    pushLies: false,
    removeFails: false,
    script: [{ ci: "pass", gate: GATE_OK }],
    polls: 0,
    current: undefined,
    staleHeads: 0,
    checksFail: 0,
    pr: undefined,
    prUrl: `https://github.com/PranavAga/prl-citizen-frontend/pull/${PR}`,
    prState: "OPEN",
    created: [],
    found: 0,
    ensured: [],
    labelled: [],
  };
}

/** Fake git and target: the worktree comes into being on `git worktree add`; every local check passes. */
function gitWorld(config: NightConfig, world: World): FakeRunner {
  const listing = (): Reply => {
    const wt = worktreePath(config.worktreeDir, 1).replaceAll("\\", "/");
    const main = `worktree ${config.targetDir.replaceAll("\\", "/")}\nHEAD a\nbranch refs/heads/master`;
    return { stdout: world.added ? `${main}\n\nworktree ${wt}\nHEAD b\nbranch refs/heads/${BRANCH}\n` : `${main}\n` };
  };
  return createFakeRunner((line: string, call: Call) => {
    world.calls.push(line);
    if (line === "git worktree list --porcelain") return listing();
    if (line.startsWith("git rev-parse --verify --quiet")) return { code: 1 };
    if (line.startsWith("git rev-parse --verify origin")) return { stdout: "base1\n" };
    if (line === "git merge-base HEAD origin/master") return { stdout: "base1\n" };
    if (line.startsWith("git worktree add")) {
      const path = call.args[4] ?? "";
      mkdirSync(dirname(join(path, FILE)), { recursive: true });
      writeFileSync(join(path, FILE), world.text);
      world.added = true;
    }
    if (line.startsWith("git reset --hard")) {
      writeFileSync(join(String(call.options.cwd), FILE), world.text);
      world.head = "base1";
    }
    if (line.startsWith("git worktree remove")) {
      if (world.removeFails) return { code: 128, stderr: "locked" };
      world.added = false;
    }
    if (line.startsWith("git diff --name-only")) return { stdout: `${FILE}\0` };
    if (line.startsWith("git diff --numstat")) return { stdout: `1\t1\t${FILE}\n` };
    if (line.startsWith("git diff --no-color -w")) return { stdout: "RAW" };
    if (line.startsWith("git diff --no-color")) return { stdout: "ABANDON DIFF" };
    if (line === "git diff --cached --quiet") return { code: 1 };
    if (line.includes(" commit -m")) {
      world.commits += 1;
      world.head = `commit${world.commits}`;
    }
    if (line === "git rev-parse HEAD") return { stdout: `${world.head}\n` };
    if (line.startsWith("git ls-remote origin")) return { stdout: world.remote === undefined ? "" : `${world.remote}\trefs/heads/${BRANCH}\n` };
    if (line.startsWith("git push ")) {
      if (world.pushFails) return { code: 1, stderr: "! [rejected] (stale info)" };
      world.pushes.push(line);
      if (!world.pushLies) world.remote = world.head;
    }
    if (line.includes("sonar-eslint-report.js")) writeFileSync(call.args[1] ?? "", "[]");
    return undefined;
  });
}

function fakeGithub(world: World, repo: string): GitHub {
  const view = (n: number): PrView => ({
    number: n,
    state: world.prState,
    url: world.prUrl,
    headBranch: BRANCH,
    headSha: world.staleHeads > 0 ? "stale00000" : (world.remote ?? ""),
    baseBranch: "master",
    isCrossRepository: false,
    labels: [],
  });
  const github = {
    findOrCreatePr: (input: { branch: string; title: string; body: string }) => {
      if (world.pr !== undefined) {
        world.found += 1;
        return Promise.resolve({ number: world.pr.number, state: world.prState, url: world.prUrl, headSha: world.remote ?? "", created: false });
      }
      world.pr = { number: PR };
      world.created.push(input);
      return Promise.resolve({ number: PR, state: "OPEN" as const, url: world.prUrl, headSha: world.remote ?? "", created: true });
    },
    prState: (n: number) => {
      const shown = view(n);
      if (world.staleHeads > 0) world.staleHeads -= 1;
      return Promise.resolve(shown);
    },
    isOurPr: (v: PrView) => isOurPrOf(repo, "master", v),
    prChecks: (): Promise<PrChecks> => {
      if (world.checksFail > 0) {
        world.checksFail -= 1;
        return Promise.reject(new Error("gh: network is down"));
      }
      const poll = world.script[Math.min(world.polls, world.script.length - 1)] as Poll;
      world.polls += 1;
      world.current = poll;
      return Promise.resolve(checksFor(poll.ci, poll.failing));
    },
    ensureLabel: (name: string) => {
      world.ensured.push(name);
      return Promise.resolve();
    },
    addLabel: (pr: number, name: string) => {
      world.labelled.push([pr, name]);
      return Promise.resolve();
    },
  };
  return github as unknown as GitHub;
}

function fakeSonar(world: World): Sonar {
  const sonar = {
    prGate: () => Promise.resolve(world.current?.gate ?? PENDING),
    prNewIssues: () => Promise.resolve(world.current?.issues ?? []),
  };
  return sonar as unknown as Sonar;
}

type Rig = Awaited<ReturnType<typeof rig>>;

type RigOptions = {
  dir?: string;
  world?: World;
  overrides?: ConfigOverrides;
  sonar?: (world: World) => Sonar;
  nowFrom?: number;
};

/** A job K1 in CLAIMED, the whole label-only workflow on a real Omega runner, and every port faked. */
async function rig(options: RigOptions = {}) {
  const root = options.dir ?? tempDir();
  const config: NightConfig = { ...tempConfig(options.overrides ?? {}, root), fixer: "stub", worktreeDir: join(root, "wt"), targetDir: join(root, "target") };
  const world = options.world ?? newWorld();
  const run = gitWorld(config, world);
  const clock = createFakeClock();
  const store = newStore(config.nightDir, clock);
  const logger = createLogger({ dir: join(config.runsDir, "2026-12-19"), clock });
  const abort = new AbortController();
  const lock = createOwnedLock();
  const seen: Array<[number, string | undefined]> = [];
  const stub = stubFixer({ delayMs: 0, signal: abort.signal, clock: instantClock, worktreeDir: config.worktreeDir, run });
  const fixer: Fixer = (job, attempt, feedback) => {
    seen.push([attempt, feedback]);
    return stub(job, attempt);
  };
  const sleeps: number[] = [];
  let now = options.nowFrom ?? 0;
  const pubClock: Clock = {
    now: () => now,
    sleep: (ms) => {
      sleeps.push(ms);
      now += ms;
      return Promise.resolve();
    },
    every: () => () => undefined,
  };
  const deps: PublishDeps = {
    config,
    store,
    logger,
    run,
    fixer,
    lock,
    signal: abort.signal,
    clock: pubClock,
    github: fakeGithub(world, config.repo),
    sonar: options.sonar?.(world) ?? fakeSonar(world),
  };
  const tools = new ToolRegistry();
  const all: ToolDefinition[] = [...createJobTools(deps), ...createPublishTools(deps)];
  for (const t of all) tools.register(t);
  const journalStore = await SqliteOmegaDurableTaskJournalStore.open(join(config.nightDir, "journal.sqlite"));
  const checkpoints = openCheckpointStore(join(config.nightDir, "checkpoints.sqlite"));
  onCleanup(() => {
    checkpoints.close();
    journalStore.close();
  });
  const runner = createJobRunner({ journalStore, checkpoints, tools, workflow: buildJobWorkflow("label-only"), logger });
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
  /** Runs one workflow step's tool directly, as the workflow would. */
  const step = async (name: string): Promise<JsonObject> => {
    const found = all.find((t) => t.name === name);
    if (found === undefined) throw new Error(`no tool ${name}`);
    const execute = (found as unknown as { execute: (input: { key: string }, context: object) => Promise<JsonObject> | JsonObject }).execute;
    return await execute({ key: "K1" }, {});
  };
  return { config, world, run, store, abort, lock, go, events, step, sleeps, deps, root, seen, checkpoints };
}

const CLIMB: readonly JobState[] = ["WORKTREE_READY", "FIXING", "FIXED", "TESTED", "REVIEWED", "PUSHED", "PR_OPEN", "SONAR_PENDING", "GATE_PASSED"];

/** Puts K1 at `target` on the main path, with the fields the earlier steps would have stored. */
function climb(t: Rig, target: JobState, patch: JobPatch = {}): void {
  t.store.patch("K1", { baseSha: "base1", branch: BRANCH, attempt: 1, ...patch });
  for (const state of CLIMB.slice(0, CLIMB.indexOf(target) + 1)) t.store.setState("K1", state);
}

function messages(t: Rig, step: string): string[] {
  return t.events().filter((e) => e.step === step).map((e) => e.msg);
}

// ---- push ------------------------------------------------------------------------------------

describe("the push step", () => {
  it("is a no-op when the remote branch is already at HEAD, and logs the remote SHA", async () => {
    const t = await rig();
    climb(t, "REVIEWED");
    t.world.remote = t.world.head;
    expect(await t.step("job_push")).toMatchObject({ status: "PUSHED", pushed: false });
    expect(t.world.calls.some((line) => line.startsWith("git push"))).toBe(false);
    expect(t.store.get("K1")?.state).toBe("PUSHED");
    expect(messages(t, "PUSHED")[0]).toContain("already on origin at head000001");
  });

  it("pushes a branch the remote does not have yet with an empty lease, and a rerun pushes nothing again", async () => {
    const t = await rig();
    climb(t, "REVIEWED");
    expect(await t.step("job_push")).toMatchObject({ pushed: true });
    expect(t.world.pushes).toEqual([`git push --force-with-lease=refs/heads/${BRANCH}: origin HEAD:refs/heads/${BRANCH}`]);
    // A rerun after the step finished is skipped; one after a kill (pushed, PUSHED not yet stored) sees the remote at HEAD.
    expect(await t.step("job_push")).toMatchObject({ status: "PUSHED", resumed: true });
    expect(t.world.pushes).toHaveLength(1);
  });

  it("pushes a new commit with a lease on the SHA the remote holds, logging it before and after", async () => {
    const t = await rig();
    climb(t, "REVIEWED");
    t.world.remote = "oldsha00001";
    expect(await t.step("job_push")).toMatchObject({ pushed: true, sha: "head000001" });
    expect(t.world.pushes).toEqual([`git push --force-with-lease=refs/heads/${BRANCH}:oldsha00001 origin HEAD:refs/heads/${BRANCH}`]);
    expect(t.world.calls.find((line) => line.startsWith("git push"))).toBeDefined();
    const call = t.run.calls.find((c) => c.args[0] === "push");
    expect(call?.options.cwd).toBe(worktreePath(t.config.worktreeDir, 1));
    expect(messages(t, "PUSHED")[0]).toBe(`pushed ${BRANCH}: origin oldsha0000 -> head000001`);
  });

  it("refuses a branch outside the prefix, and a job that has not passed its checks", async () => {
    const t = await rig();
    climb(t, "REVIEWED", { branch: "feature/x" });
    await expect(t.step("job_push")).rejects.toThrow("refusing to push feature/x");
    t.store.patch("K1", { branch: undefined });
    expect(t.world.calls.some((line) => line.startsWith("git push"))).toBe(false);
    const early = await rig();
    await expect(early.step("job_push")).rejects.toThrow("has not passed its local checks");
  });

  it("fails when git refuses the push, and when the remote does not end at HEAD", async () => {
    const refused = await rig();
    climb(refused, "REVIEWED");
    refused.world.pushFails = true;
    await expect(refused.step("job_push")).rejects.toThrow("rejected");
    const lying = await rig();
    climb(lying, "REVIEWED");
    lying.world.pushLies = true;
    await expect(lying.step("job_push")).rejects.toThrow("pushed night/K1, but origin has nothing and HEAD is head000001");
    expect(lying.store.get("K1")?.state).toBe("REVIEWED");
  });
});

// ---- pr --------------------------------------------------------------------------------------

describe("the pr step", () => {
  it("opens a PR only when there is none: title, body, PR_OPEN and the stored number", async () => {
    const t = await rig();
    climb(t, "PUSHED", { timings: { eslint: 12, tsc: 3400 } });
    t.world.remote = t.world.head;
    expect(await t.step("job_pr")).toMatchObject({ status: "PR_OPEN", pr: PR, created: true });
    expect(t.world.created).toHaveLength(1);
    expect(t.world.created[0]).toMatchObject({ branch: BRANCH, title: `Fix typescript:S7773 in ${FILE}` });
    expect(t.store.get("K1")).toMatchObject({ state: "PR_OPEN", prNumber: PR });
    expect(messages(t, "PR_OPEN")[0]).toContain(`opened PR #${PR}`);
  });

  it("finds the PR that already exists and never creates a second one", async () => {
    const t = await rig();
    climb(t, "PUSHED");
    t.world.pr = { number: PR };
    expect(await t.step("job_pr")).toMatchObject({ status: "PR_OPEN", pr: PR, created: false });
    expect(t.world.created).toHaveLength(0);
    expect(messages(t, "PR_OPEN")[0]).toContain(`found PR #${PR}`);
    // A repeat after PR_OPEN is skipped.
    expect(await t.step("job_pr")).toMatchObject({ resumed: true, pr: PR });
    expect(t.world.found).toBe(1);
  });

  it("refuses a PR that is not ours, and one that is not open", async () => {
    const foreign = await rig();
    climb(foreign, "PUSHED");
    foreign.world.pr = { number: PR };
    foreign.world.prUrl = "https://github.com/someone/else/pull/7";
    await expect(foreign.step("job_pr")).rejects.toThrow(`PR #${PR} is not ours`);
    expect(foreign.store.get("K1")?.state).toBe("PUSHED");
    const closed = await rig();
    climb(closed, "PUSHED");
    closed.world.pr = { number: PR };
    closed.world.prState = "CLOSED";
    await expect(closed.step("job_pr")).rejects.toThrow(`PR #${PR} is CLOSED`);
  });

  it("refuses to push-and-open for a branch outside the prefix, or a job not yet pushed", async () => {
    const t = await rig();
    climb(t, "REVIEWED");
    await expect(t.step("job_pr")).rejects.toThrow("has not been pushed");
    const odd = await rig();
    climb(odd, "PUSHED", { branch: "other/x" });
    await expect(odd.step("job_pr")).rejects.toThrow("refusing to push other/x");
  });

  it("builds a body with the issue, link, attempt, session and timings, and no token or local path", async () => {
    const t = await rig();
    climb(t, "PUSHED", { attempt: 2, timings: { eslint: 12, tsc: 3400 } });
    await t.step("job_pr");
    const body = t.world.created[0]?.body ?? "";
    expect(body).toContain("`typescript:S7773`: Prefer Number.parseInt");
    expect(body).toContain(`\`${FILE}:2\``);
    expect(body).toContain("https://sonarcloud.io/project/issues?id=PranavAga_prl-citizen-frontend&open=K1");
    expect(body).toContain("**Attempt:** 2 of 2");
    expect(body).toContain("`fix-K1-a2`");
    expect(body).toContain("eslint 12 ms, tsc 3400 ms");
    expect(body.split("\n").at(-1)).toBe("Opened by Debt Collectors: fixed by Tirion, checked by the Gatekeeper, waiting for SonarQube.");
    expect(body).not.toMatch(/gh[pousr]_|github_pat_|SONAR_TOKEN|GH_TOKEN|Bearer/);
    for (const local of [t.root, t.config.nightDir, t.config.worktreeDir, t.config.targetDir]) expect(body).not.toContain(local);
  });

  it("describes a job with no timings and no attempt yet, and trims the host's trailing slashes", () => {
    const sonar = { host: "https://sonar.example//", organization: "o", project: "a b" };
    expect(issueUrl(sonar, "K 1")).toBe("https://sonar.example/project/issues?id=a%20b&open=K%201");
    const job = openJobStore(join(tempDir(), "j.sqlite"));
    onCleanup(() => {
      job.close();
    });
    const made = job.upsert({ key: "K1", rule: "r", file: "f.ts", line: 1, message: "m" });
    const body = prBody({ config: { sonar, maxFixAttempts: 2 } as NightConfig }, made);
    expect(body).toContain("**Local checks:** none recorded");
    expect(body).toContain("**Attempt:** 1 of 2");
  });

  it("stops at the per-night cap, but never blocks a job that already has its PR", async () => {
    const capped = await rig({ overrides: { maxPrs: 1 } });
    climb(capped, "PUSHED");
    capped.store.upsert({ key: "K2", rule: "typescript:S7773", file: "src/b.ts", line: 1, message: "m" });
    capped.store.patch("K2", { prNumber: 3 });
    const result = await capped.step("job_pr");
    expect(result).toMatchObject({ status: "ABANDONED", reason: "pr-cap: 1 PR(s) already opened tonight" });
    expect(capped.world.created).toHaveLength(0);
    expect(messages(capped, "ABANDONED")[0]).toBe("pr-cap: 1 PR(s) already opened tonight");

    const holder = await rig({ overrides: { maxPrs: 0 } });
    climb(holder, "PUSHED", { prNumber: PR });
    holder.world.pr = { number: PR };
    expect(await holder.step("job_pr")).toMatchObject({ status: "PR_OPEN", pr: PR });
  });
});

describe("prsTonight", () => {
  it("counts the jobs with a PR that were touched since the night began", () => {
    const dir = tempDir();
    let time = 1000;
    const store = openJobStore(join(dir, "jobs.sqlite"), () => time);
    onCleanup(() => {
      store.close();
    });
    for (const key of ["A", "B", "C"]) store.upsert({ key, rule: "r", file: `${key}.ts`, line: 1, message: "m" });
    store.patch("A", { prNumber: 1 });
    time = 5000;
    store.patch("B", { prNumber: 2 });
    expect(prsTonight(store, dir)).toBe(2); // no night file: everything counts
    writeFileSync(join(dir, "night.json"), JSON.stringify({ date: "2026-12-19", startedAt: 3000 }));
    expect(prsTonight(store, dir)).toBe(1); // A's PR is from an earlier night
  });
});

// ---- sonar -----------------------------------------------------------------------------------

/** K1 with its PR open, the PR head at our commit, ready for the `sonar` step. */
function atPrOpen(t: Rig, patch: JobPatch = {}): void {
  climb(t, "PR_OPEN", { prNumber: PR, ...patch });
  t.world.remote = t.world.head;
}

const NEW_ISSUE_LINE = "typescript:S7773 line 2: Prefer Number.parseInt";

describe("the sonar step", () => {
  it("polls with the injected clock until the checks and gate are final, then passes (GATE_PASSED)", async () => {
    const t = await rig();
    atPrOpen(t);
    t.world.script = [{ ci: "pending", gate: PENDING }, { ci: "pass", gate: PENDING }, { ci: "pass", gate: GATE_OK }];
    expect(await t.step("job_sonar")).toMatchObject({ status: "GATE_PASSED", pr: PR });
    expect(t.store.get("K1")?.state).toBe("GATE_PASSED");
    expect(t.sleeps).toEqual([5000, 10_000]);
    expect(messages(t, "waiting")).toEqual([`PR #${PR}: ci pending`, `PR #${PR}: the quality gate is not final for the PR's head yet`]);
    expect(await t.step("job_sonar")).toMatchObject({ status: "GATE_PASSED", resumed: true });
  });

  it("backs off from pollMs, doubling to 60 s, and gives up after sonarWaitMs: sonar-timeout, an incident, the PR stays open", async () => {
    const t = await rig();
    atPrOpen(t);
    t.world.script = [{ ci: "pending", gate: PENDING }];
    expect(await t.step("job_sonar")).toMatchObject({ status: "ABANDONED", reason: "sonar-timeout" });
    expect(t.sleeps.slice(0, 6)).toEqual([5000, 10_000, 20_000, 40_000, 60_000, 60_000]);
    expect(Math.max(...t.sleeps)).toBe(MAX_POLL_MS);
    expect(t.sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(t.config.sonarWaitMs);
    expect(messages(t, "incident")).toEqual([`sonar-timeout; PR #${PR} stays open for a human`]);
    expect(messages(t, "ABANDONED")).toEqual([`sonar-timeout (PR #${PR} stays open)`]);
    expect(messages(t, "waiting")).toHaveLength(1); // the same news is logged once
  });

  it("attempt 1 with new issues or a failed condition: RETRY, with one feedback line per issue and per condition", async () => {
    const t = await rig();
    atPrOpen(t);
    t.world.script = [{ ci: "pass", gate: gateError(["new_violations", "1", "0"], ["new_coverage", "0.0", "80"]), issues: [issue(2)] }];
    expect(await t.step("job_sonar")).toMatchObject({ status: "RETRY", outcome: "retry", attempt: 1 });
    expect(t.store.get("K1")).toMatchObject({ state: "RETRY", remoteFeedback: [NEW_ISSUE_LINE, "new_violations 1 (threshold 0)"] });
    expect(messages(t, "RETRY")[0]).toContain(`SonarQube rejected attempt 1: ${NEW_ISSUE_LINE} | new_violations 1 (threshold 0); starting attempt 2`);
    // The steps after it do nothing while the job is in RETRY.
    expect(await t.step("job_sonar")).toMatchObject({ status: "RETRY" });
    expect(await t.step("job_label")).toMatchObject({ status: "RETRY" });
    expect(t.world.ensured).toEqual([]);
  });

  it("the same at attempt 2: ABANDONED with those lines as the reason, the PR left open", async () => {
    const t = await rig();
    atPrOpen(t, { attempt: 2 });
    t.world.script = [{ ci: "pass", gate: gateError(["new_violations", "1", "0"]), issues: [issue(2)] }];
    expect(await t.step("job_sonar")).toMatchObject({ status: "ABANDONED", reason: `${NEW_ISSUE_LINE} | new_violations 1 (threshold 0)` });
    expect(t.store.get("K1")?.state).toBe("ABANDONED");
    expect(messages(t, "ABANDONED")[0]).toContain(`(PR #${PR} stays open)`);
  });

  it("a gate that fails on new_coverage alone is an incident: ABANDONED gate-coverage-only, no retry", async () => {
    const t = await rig();
    atPrOpen(t);
    t.world.script = [{ ci: "pass", gate: gateError(["new_coverage", "0.0", "80"]) }];
    expect(await t.step("job_sonar")).toMatchObject({ status: "ABANDONED", reason: "gate-coverage-only" });
    expect(t.store.get("K1")?.remoteFeedback).toBeUndefined();
    expect(messages(t, "incident")).toEqual([`gate-coverage-only; PR #${PR} stays open for a human`]);
  });

  it("a failed ci check is an incident: ABANDONED pr-ci-failed with the check names, no retry", async () => {
    const t = await rig();
    atPrOpen(t);
    t.world.script = [{ ci: "fail", gate: GATE_OK, failing: ["lint"] }];
    expect(await t.step("job_sonar")).toMatchObject({ status: "ABANDONED", reason: "pr-ci-failed: ci, lint" });
    expect(messages(t, "incident")).toEqual([`pr-ci-failed: ci, lint; PR #${PR} stays open for a human`]);
  });

  it("waits while the PR still shows another commit than ours (amendment 16)", async () => {
    const t = await rig();
    atPrOpen(t);
    t.world.staleHeads = 2;
    expect(await t.step("job_sonar")).toMatchObject({ status: "GATE_PASSED" });
    expect(t.sleeps).toEqual([5000, 10_000]);
    expect(t.world.polls).toBe(1); // checks and gate were not even read for a stale head
    expect(messages(t, "waiting")).toEqual([`PR #${PR}: the PR head is stale00000, ours is head000001`]);
  });

  it("counts a failed look (network, rate limit) as pending, not as a verdict", async () => {
    const t = await rig();
    atPrOpen(t);
    t.world.checksFail = 1;
    expect(await t.step("job_sonar")).toMatchObject({ status: "GATE_PASSED" });
    expect(messages(t, "waiting")).toEqual([`PR #${PR}: poll failed: gh: network is down`]);
  });

  it("abandons when the PR was closed or merged, or is not ours any more", async () => {
    const merged = await rig();
    atPrOpen(merged);
    merged.world.prState = "MERGED";
    expect(await merged.step("job_sonar")).toMatchObject({ reason: "pr-merged: #7" });
    const foreign = await rig();
    atPrOpen(foreign);
    foreign.world.prUrl = "https://github.com/someone/else/pull/7";
    expect(await foreign.step("job_sonar")).toMatchObject({ reason: "pr-not-ours: #7" });
  });

  it("stops waiting when the crew is stopped, and refuses a job with no PR", async () => {
    const t = await rig();
    atPrOpen(t);
    t.world.script = [{ ci: "pending", gate: PENDING }];
    t.abort.abort();
    await expect(t.step("job_sonar")).rejects.toThrow("the crew was stopped while waiting for SonarQube");
    expect(t.store.get("K1")?.state).toBe("SONAR_PENDING");
    const bare = await rig();
    climb(bare, "PR_OPEN");
    await expect(bare.step("job_sonar")).rejects.toThrow("has no PR to wait for");
  });

  it("reads the real client: a PR analysed at an older commit is pending, a 404 is pending, then the gate decides", async () => {
    let phase = 0;
    const fetch = createFakeFetch((url) => {
      const { pathname } = new URL(url);
      if (pathname === "/api/project_pull_requests/list") {
        phase += 1;
        return { body: { pullRequests: [{ key: String(PR), commit: { sha: phase === 1 ? "oldanalysed" : "head000001" } }] } };
      }
      if (pathname === "/api/qualitygates/project_status") {
        return phase === 2 ? { status: 404, body: { errors: [{ msg: "Pull request 7 not found" }] } } : { body: { projectStatus: { status: "OK", conditions: [] } } };
      }
      if (pathname === "/api/issues/search") return { body: { total: 0, issues: [], paging: { total: 0 } } };
      return undefined;
    });
    const sonar = createSonar({ fetch, host: "https://sonarcloud.io", organization: "o", project: "p", clock: instantClock });
    const t = await rig({ sonar: () => sonar });
    atPrOpen(t);
    expect(await t.step("job_sonar")).toMatchObject({ status: "GATE_PASSED" });
    expect(t.sleeps).toEqual([5000, 10_000]);
    expect(phase).toBe(3);
  });
});

// ---- label -----------------------------------------------------------------------------------

describe("the label step", () => {
  it("adds the label, removes the worktree and keeps the branch, ending LABELLED", async () => {
    const t = await rig();
    climb(t, "GATE_PASSED", { prNumber: PR });
    t.world.added = true;
    expect(await t.step("job_label")).toMatchObject({ status: "LABELLED" });
    expect(t.world.ensured).toEqual([READY_LABEL]);
    expect(t.world.labelled).toEqual([[PR, READY_LABEL]]);
    expect(t.store.get("K1")?.state).toBe("LABELLED");
    expect(t.world.calls.filter((line) => line.startsWith("git worktree remove --force"))).toHaveLength(1);
    expect(t.world.calls.some((line) => line.includes("branch -D") || line.includes("--delete") || line.includes("push origin :"))).toBe(false);
    expect(messages(t, "LABELLED")[0]).toBe(`PR #${PR} labelled ready-for-morning; branch ${BRANCH} kept`);
    // LABELLED is terminal: a rerun does nothing.
    expect(await t.step("job_label")).toMatchObject({ status: "LABELLED" });
    expect(t.world.labelled).toHaveLength(1);
  });

  it("still ends LABELLED when the worktree cannot be removed, and says so", async () => {
    const t = await rig();
    climb(t, "GATE_PASSED", { prNumber: PR });
    t.world.added = true;
    t.world.removeFails = true;
    expect(await t.step("job_label")).toMatchObject({ status: "LABELLED" });
    expect(messages(t, "cleanup")[0]).toContain("could not remove the worktree: git worktree remove");
  });

  it("refuses a job that has not passed the gate", async () => {
    const t = await rig();
    atPrOpen(t);
    await expect(t.step("job_label")).rejects.toThrow("has not passed the gate");
    expect(t.world.ensured).toEqual([]);
  });
});

// ---- the whole label-only workflow -----------------------------------------------------------

const STATES = /^[A-Z_]+$/;

function stateLog(t: Rig): string[] {
  return t.events().filter((e) => e.agent === "job" && STATES.test(e.step)).map((e) => e.step);
}

describe("the label-only workflow", () => {
  it("runs worktree, fix, push, pr, sonar, label to a LABELLED job, whose worktree is gone and whose branch stays", async () => {
    const t = await rig();
    t.world.script = [{ ci: "pending", gate: PENDING }, { ci: "pass", gate: GATE_OK }];
    const result = await t.go();
    expect(result.status).toBe("succeeded");
    expect(t.store.get("K1")).toMatchObject({ state: "LABELLED", attempt: 1, prNumber: PR });
    expect(stateLog(t)).toEqual(["WORKTREE_READY", "FIXING", "FIXED", "TESTED", "REVIEWED", "PUSHED", "PR_OPEN", "SONAR_PENDING", "GATE_PASSED", "LABELLED"]);
    expect(t.world.created.map((c) => c.title)).toEqual([`Fix typescript:S7773 in ${FILE}`]);
    expect(t.world.pushes).toEqual([`git push --force-with-lease=refs/heads/${BRANCH}: origin HEAD:refs/heads/${BRANCH}`]);
    expect(t.world.labelled).toEqual([[PR, READY_LABEL]]);
    expect(t.world.added).toBe(false);
    expect(t.world.remote).toBe("commit1");
    expect(t.sleeps).toEqual([5000]);
    expect(t.lock.holder()).toBeUndefined();
  });

  it("remote retry: attempt 1 is rejected by SonarQube, a new run -a2 gets the feedback, force-pushes and ends LABELLED", async () => {
    const t = await rig();
    t.world.script = [{ ci: "pass", gate: GATE_OK, issues: [issue(2)] }, { ci: "pass", gate: GATE_OK }];
    const first = await t.go();
    expect(first.status).toBe("succeeded"); // the run ends; its output says retry
    expect(t.store.get("K1")).toMatchObject({ state: "RETRY", attempt: 1, prNumber: PR, baseSha: "base1", remoteFeedback: [NEW_ISSUE_LINE] });
    expect(t.checkpoints.load("job-K1-a1")?.phase).toBe("finished");
    expect(t.world.calls.some((line) => line.startsWith("git worktree remove"))).toBe(false);

    const second = await t.go();
    expect(second.status).toBe("succeeded");
    expect(t.store.get("K1")).toMatchObject({ state: "LABELLED", attempt: 2 });
    expect(t.checkpoints.load("job-K1-a2")?.phase).toBe("finished");
    expect(t.seen).toEqual([[1, undefined], [2, NEW_ISSUE_LINE]]);
    expect(t.world.pushes).toEqual([
      `git push --force-with-lease=refs/heads/${BRANCH}: origin HEAD:refs/heads/${BRANCH}`,
      `git push --force-with-lease=refs/heads/${BRANCH}:commit1 origin HEAD:refs/heads/${BRANCH}`,
    ]);
    expect(t.world.created).toHaveLength(1);
    expect(t.world.found).toBe(1);
    expect(t.world.calls.filter((line) => line.startsWith("git reset --hard base1"))).toHaveLength(2);
    expect(stateLog(t)).toEqual([
      "WORKTREE_READY", "FIXING", "FIXED", "TESTED", "REVIEWED", "PUSHED", "PR_OPEN", "SONAR_PENDING", "RETRY",
      "FIXING", "FIXED", "TESTED", "REVIEWED", "PUSHED", "PR_OPEN", "SONAR_PENDING", "GATE_PASSED", "LABELLED",
    ]);
  });

  it("no third attempt: the same complaint at attempt 2 abandons the job, and a rerun does nothing", async () => {
    const t = await rig();
    t.world.script = [{ ci: "pass", gate: GATE_OK, issues: [issue(2)] }];
    await t.go();
    await t.go();
    expect(t.store.get("K1")).toMatchObject({ state: "ABANDONED", attempt: 2, reason: NEW_ISSUE_LINE });
    expect(messages(t, "ABANDONED")).toEqual([`${NEW_ISSUE_LINE} (PR #${PR} stays open)`]);
    expect(t.seen).toHaveLength(2);
    await t.go();
    expect(t.seen).toHaveLength(2);
    expect(t.world.pushes).toHaveLength(2);
    expect(t.world.labelled).toEqual([]);
  });

  it("a push refused by git fails the run and leaves the job at REVIEWED for the loop to abandon", async () => {
    const t = await rig();
    t.world.pushFails = true;
    const result = await t.go();
    expect(result.status).toBe("failed");
    expect(t.store.get("K1")?.state).toBe("REVIEWED");
  });
});
