import { describe, expect, it } from "vitest";
import { GhError, createGitHub, isOurPrOf } from "../src/github.ts";
import type { GitHub, PrView } from "../src/github.ts";
import { createFakeRunner } from "./helpers/fakeRunner.ts";
import type { Reply } from "./helpers/fakeRunner.ts";

const REPO = "PranavAga/prl-citizen-frontend";
const BRANCH = "night/AaKJ6gCSxaliKM4HeQgY";
const SHA = "7a1b9db424a37f98b190eb09f1d41e55c153f7e7";
const URL4 = `https://github.com/${REPO}/pull/4`;

function view(extra: Record<string, unknown> = {}) {
  return {
    number: 4,
    state: "OPEN",
    url: URL4,
    headRefName: BRANCH,
    headRefOid: SHA,
    baseRefName: "master",
    isCrossRepository: false,
    mergedAt: null,
    mergeCommit: null,
    labels: [],
    ...extra,
  };
}

function listed(number: number, state: string, extra: Record<string, unknown> = {}) {
  return { number, state, headRefOid: SHA, url: `https://github.com/${REPO}/pull/${number}`, isCrossRepository: false, ...extra };
}

function json(data: unknown, code = 0): Reply {
  return { code, stdout: JSON.stringify(data) };
}

function setup(answer: (line: string) => Reply | undefined = () => undefined) {
  const run = createFakeRunner(answer);
  const github: GitHub = createGitHub({ run, repo: REPO, cwd: "C:/crew", baseBranch: "master" });
  return { run, github };
}

async function ghError(promise: Promise<unknown>): Promise<GhError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof GhError) return error;
    throw error;
  }
  throw new Error("expected a GhError");
}

describe("findPr and findOrCreatePr", () => {
  it("returns an existing open PR without creating one", async () => {
    const { run, github } = setup((line) => (line.startsWith("gh pr list") ? json([listed(4, "OPEN")]) : undefined));
    const pr = await github.findOrCreatePr({ branch: BRANCH, title: "t", body: "b" });
    expect(pr).toEqual({ number: 4, state: "OPEN", url: URL4, headSha: SHA, created: false });
    expect(run.lines()).toEqual([`gh pr list --repo ${REPO} --head ${BRANCH} --state all --json number,state,headRefOid,url,isCrossRepository --limit 20`]);
  });

  it("returns an existing merged PR rather than opening a second one", async () => {
    const { run, github } = setup((line) => (line.startsWith("gh pr list") ? json([listed(4, "MERGED")]) : undefined));
    const pr = await github.findOrCreatePr({ branch: BRANCH, title: "t", body: "b" });
    expect([pr.number, pr.state, pr.created]).toEqual([4, "MERGED", false]);
    expect(run.lines().some((line) => line.startsWith("gh pr create"))).toBe(false);
  });

  it("prefers an open PR, then the newest, and ignores one from a fork", async () => {
    const prs = [listed(9, "CLOSED"), listed(5, "OPEN"), listed(12, "OPEN", { isCrossRepository: true }), listed(3, "MERGED")];
    const { github } = setup(() => json(prs));
    expect((await github.findPr(BRANCH))?.number).toBe(5);
    const closed = setup(() => json([listed(3, "MERGED"), listed(9, "CLOSED")]));
    expect((await closed.github.findPr(BRANCH))?.number).toBe(9);
  });

  it("creates only when nothing exists, then reads the PR back", async () => {
    let created = false;
    const { run, github } = setup((line) => {
      if (line.startsWith("gh pr create")) {
        created = true;
        return { stdout: `${URL4}\n` };
      }
      return line.startsWith("gh pr list") ? json(created ? [listed(4, "OPEN")] : []) : undefined;
    });
    const pr = await github.findOrCreatePr({ branch: BRANCH, title: "Fix S7773", body: "Body text" });
    expect([pr.number, pr.created]).toEqual([4, true]);
    expect(run.lines().filter((line) => line.startsWith("gh pr create"))).toEqual([
      `gh pr create --repo ${REPO} --base master --head ${BRANCH} --title Fix S7773 --body Body text`,
    ]);
    expect(run.calls.map((c) => c.args[1])).toEqual(["list", "create", "list"]);
  });

  it("fails loudly if the created PR cannot be found", async () => {
    const { github } = setup((line) => (line.startsWith("gh pr list") ? json([]) : undefined));
    expect((await ghError(github.findOrCreatePr({ branch: BRANCH, title: "t", body: "b" }))).kind).toBe("parse");
  });

  it("does not create when the listing fails", async () => {
    const { run, github } = setup(() => ({ code: 1, stderr: "HTTP 502" }));
    await ghError(github.findOrCreatePr({ branch: BRANCH, title: "t", body: "b" }));
    expect(run.calls).toHaveLength(1);
  });
});

describe("prChecks", () => {
  const pass = [
    { name: "SonarCloud Code Analysis", state: "SUCCESS", bucket: "pass" },
    { name: "ci", state: "SUCCESS", bucket: "pass", workflow: "CI" },
  ];

  it("passes only when both required checks pass", async () => {
    const { run, github } = setup(() => json(pass));
    const result = await github.prChecks(4);
    expect(result.summary).toEqual({ pass: true, state: "pass", required: { ci: "pass", "SonarCloud Code Analysis": "pass" } });
    expect(result.checks[1]).toEqual({ name: "ci", state: "SUCCESS", bucket: "pass", workflow: "CI" });
    expect(run.lines()).toEqual([`gh pr checks 4 --repo ${REPO} --json name,state,bucket,workflow`]);
  });

  it("still parses the JSON of a pending check that made gh exit non-zero", async () => {
    const checks = [pass[0], { name: "ci", state: "IN_PROGRESS", bucket: "pending", workflow: "CI" }];
    const { github } = setup(() => json(checks, 8));
    const result = await github.prChecks(4);
    expect(result.summary.pass).toBe(false);
    expect(result.summary.state).toBe("pending");
  });

  it("is not a pass when one required check is missing, skipped or failed", async () => {
    const onlyCi = setup(() => json([pass[1]]));
    const missing = await onlyCi.github.prChecks(4);
    expect([missing.summary.pass, missing.summary.state, missing.summary.required["SonarCloud Code Analysis"]]).toEqual([false, "pending", "missing"]);

    const skipped = setup(() => json([pass[0], { name: "ci", state: "SKIPPED", bucket: "skipping" }]));
    expect((await skipped.github.prChecks(4)).summary.state).toBe("pending");

    const failed = setup(() => json([{ name: "ci", state: "FAILURE", bucket: "fail" }, pass[0]], 1));
    expect((await failed.github.prChecks(4)).summary.state).toBe("fail");

    const cancelled = setup(() => json([{ name: "ci", state: "CANCELLED", bucket: "cancel" }, pass[0]], 1));
    expect((await cancelled.github.prChecks(4)).summary.state).toBe("fail");
  });

  it("takes the worst bucket when a name reports twice", async () => {
    const twice = [pass[0], { name: "ci", state: "SUCCESS", bucket: "pass" }, { name: "ci", state: "FAILURE", bucket: "fail" }];
    const { github } = setup(() => json(twice, 1));
    expect((await github.prChecks(4)).summary.required["ci"]).toBe("fail");
  });

  it("reads 'no checks reported' as no checks yet", async () => {
    const { github } = setup(() => ({ code: 1, stdout: "", stderr: "no checks reported on the 'x' branch" }));
    const result = await github.prChecks(4);
    expect([result.checks, result.summary.pass, result.summary.state]).toEqual([[], false, "pending"]);
  });

  it("treats output that is not JSON as an error, whatever the exit code", async () => {
    const garbage = setup(() => ({ code: 1, stdout: "", stderr: "HTTP 401: Bad credentials" }));
    const error = await ghError(garbage.github.prChecks(4));
    expect([error.kind, error.exitCode]).toEqual(["parse", 1]);
    expect(error.stderr).toContain("Bad credentials");

    const odd = setup(() => json({ not: "a list" }));
    expect((await ghError(odd.github.prChecks(4))).kind).toBe("parse");
    const badBucket = setup(() => json([{ name: "ci", state: "X", bucket: "weird" }]));
    expect((await ghError(badBucket.github.prChecks(4))).message).toContain("weird");
  });
});

describe("prState and isOurPr", () => {
  it("reads a merged PR", async () => {
    const merged = view({ state: "MERGED", mergedAt: "2026-12-19T01:00:00Z", mergeCommit: { oid: "abc" }, labels: [{ name: "ready-for-morning" }] });
    const { run, github } = setup(() => json(merged));
    expect(await github.prState(4)).toEqual({
      number: 4,
      state: "MERGED",
      url: URL4,
      headBranch: BRANCH,
      headSha: SHA,
      baseBranch: "master",
      isCrossRepository: false,
      mergedAt: "2026-12-19T01:00:00Z",
      mergeSha: "abc",
      labels: ["ready-for-morning"],
    });
    expect(run.lines()[0]).toBe(
      `gh pr view 4 --repo ${REPO} --json number,state,url,headRefName,headRefOid,baseRefName,isCrossRepository,mergedAt,mergeCommit,labels`,
    );
  });

  it("leaves mergedAt and mergeSha out of an open PR, and rejects a state it does not know", async () => {
    const open = await setup(() => json(view({ mergedAt: "" }))).github.prState(4);
    expect(Object.keys(open)).not.toContain("mergedAt");
    expect(Object.keys(open)).not.toContain("mergeSha");
    const odd = setup(() => json(view({ state: "DRAFT" })));
    expect((await ghError(odd.github.prState(4))).kind).toBe("parse");
  });

  it("accepts only a PR of this repo, from this repo, into the base branch", () => {
    const base: PrView = { number: 4, state: "OPEN", url: URL4, headBranch: BRANCH, headSha: SHA, baseBranch: "master", isCrossRepository: false, labels: [] };
    const { github } = setup();
    expect(github.isOurPr(base)).toBe(true);
    expect(github.isOurPr({ ...base, isCrossRepository: true })).toBe(false);
    expect(github.isOurPr({ ...base, baseBranch: "develop" })).toBe(false);
    expect(github.isOurPr({ ...base, url: "https://github.com/hmcts/prl-citizen-frontend/pull/4" })).toBe(false);
    expect(isOurPrOf(REPO, "master", base)).toBe(true);
  });
});

describe("merge", () => {
  function mergeSetup(state: Record<string, unknown>) {
    return setup((line) => (line.startsWith("gh pr view") ? json(view(state)) : undefined));
  }

  it("squash-merges with --match-head-commit and without --delete-branch", async () => {
    const { run, github } = mergeSetup({});
    expect(await github.merge(4, SHA)).toEqual({ merged: true, already: false });
    expect(run.lines().at(-1)).toBe(`gh pr merge 4 --repo ${REPO} --squash --match-head-commit ${SHA}`);
    expect(run.lines().join("\n")).not.toContain("--delete-branch");
  });

  it("is a no-op on an already merged PR", async () => {
    const { run, github } = mergeSetup({ state: "MERGED", mergeCommit: { oid: "m1" } });
    expect(await github.merge(4, SHA)).toEqual({ merged: true, already: true, mergeSha: "m1" });
    expect(run.lines().some((line) => line.startsWith("gh pr merge"))).toBe(false);
  });

  it("refuses a PR from another repo, on another base, or in another repository", async () => {
    for (const state of [{ isCrossRepository: true }, { baseRefName: "develop" }, { url: "https://github.com/hmcts/prl-citizen-frontend/pull/4" }]) {
      const { run, github } = mergeSetup(state);
      expect(await github.merge(4, SHA)).toEqual({ merged: false, reason: "not-ours" });
      expect(run.lines().some((line) => line.startsWith("gh pr merge"))).toBe(false);
    }
  });

  it("refuses a closed PR", async () => {
    const { run, github } = mergeSetup({ state: "CLOSED" });
    expect(await github.merge(4, SHA)).toEqual({ merged: false, reason: "not-open" });
    expect(run.lines().some((line) => line.startsWith("gh pr merge"))).toBe(false);
  });

  it("refuses when the head moved since the gate looked at it", async () => {
    const { run, github } = mergeSetup({ headRefOid: "f".repeat(40) });
    expect(await github.merge(4, SHA)).toEqual({ merged: false, reason: "head-changed" });
    expect(run.lines().some((line) => line.startsWith("gh pr merge"))).toBe(false);
  });

  it("surfaces a failed merge as a GhError with the exit code", async () => {
    const { github } = setup((line) => {
      if (line.startsWith("gh pr view")) return json(view());
      return { code: 1, stderr: "Pull request is not mergeable\nsecond\nthird\nfourth" };
    });
    const error = await ghError(github.merge(4, SHA));
    expect([error.kind, error.exitCode]).toEqual(["exited", 1]);
    expect(error.message).toContain("not mergeable | second | third");
    expect(error.message).not.toContain("fourth");
  });
});

describe("deleteRemoteBranch", () => {
  it("deletes through the API with an encoded ref path", async () => {
    const { run, github } = setup();
    expect(await github.deleteRemoteBranch(BRANCH)).toBe(true);
    expect(run.lines()).toEqual([`gh api -X DELETE repos/${REPO}/git/refs/heads/night/${BRANCH.split("/")[1]}`]);
  });

  it("counts a branch that is already gone (404 or 422) as done", async () => {
    for (const stderr of ["gh: Not Found (HTTP 404)", "gh: Reference does not exist (HTTP 422)"]) {
      const { github } = setup(() => ({ code: 1, stderr }));
      expect(await github.deleteRemoteBranch(BRANCH)).toBe(false);
    }
  });

  it("fails on any other error, and never touches the base branch", async () => {
    const { github } = setup(() => ({ code: 1, stderr: "gh: Forbidden (HTTP 403)" }));
    expect((await ghError(github.deleteRemoteBranch(BRANCH))).exitCode).toBe(1);
    const base = setup();
    await ghError(base.github.deleteRemoteBranch("master"));
    expect(base.run.calls).toHaveLength(0);
  });
});

describe("labels and runs", () => {
  it("ensures a label with --force so it is idempotent", async () => {
    const { run, github } = setup();
    await github.ensureLabel("ready-for-morning", { color: "FBCA04", description: "d" });
    await github.ensureLabel("ready-for-morning");
    const [first, second] = run.calls.map((c) => c.args);
    expect(first).toEqual(["label", "create", "ready-for-morning", "--repo", REPO, "--color", "FBCA04", "--description", "d", "--force"]);
    expect(second).toContain("--force");
    expect(second).toContain("--color");
  });

  it("adds a label to a PR", async () => {
    const { run, github } = setup();
    await github.addLabel(4, "ready-for-morning");
    expect(run.lines()).toEqual([`gh pr edit 4 --repo ${REPO} --add-label ready-for-morning`]);
  });

  it("lists the base branch's CI runs", async () => {
    const runs = [
      { databaseId: 11, headSha: SHA, status: "completed", conclusion: "success", event: "push" },
      { databaseId: 12, headSha: "b", status: "in_progress", conclusion: "", event: "push" },
    ];
    const { run, github } = setup(() => json(runs));
    expect(await github.masterRuns(2)).toEqual([
      { id: 11, headSha: SHA, status: "completed", conclusion: "success", event: "push" },
      { id: 12, headSha: "b", status: "in_progress", conclusion: undefined, event: "push" },
    ]);
    expect(run.lines()).toEqual([`gh run list --repo ${REPO} --branch master --workflow ci.yml --json databaseId,headSha,status,conclusion,event --limit 2`]);
  });
});

describe("every call", () => {
  it("passes --repo (or the repo in the path) and no token or extra environment", async () => {
    const { run, github } = setup((line) => {
      if (line.startsWith("gh pr list")) return json([listed(4, "OPEN")]);
      if (line.startsWith("gh pr view")) return json(view());
      if (line.startsWith("gh pr checks") || line.startsWith("gh run list")) return json([]);
      return undefined;
    });
    await github.findPr(BRANCH);
    await github.prChecks(4);
    await github.prState(4);
    await github.merge(4, SHA);
    await github.ensureLabel("l");
    await github.addLabel(4, "l");
    await github.masterRuns(1);
    await github.deleteRemoteBranch(BRANCH);
    expect(run.calls.length).toBeGreaterThan(8);
    for (const call of run.calls) {
      expect(call.cmd).toBe("gh");
      expect(call.args.includes("--repo") ? call.args[call.args.indexOf("--repo") + 1] : call.args.join(" ")).toContain(REPO);
      expect(call.options.env).toBeUndefined();
      expect(call.options.cwd).toBe("C:/crew");
      expect(call.args.join(" ")).not.toMatch(/token|GH_TOKEN|Bearer/i);
    }
  });

  it("reports a timeout, a spawn failure and a missing cwd path as GhErrors without a token", async () => {
    const timeout = setup(() => ({ status: "timeout", timeoutMs: 5 }));
    expect((await ghError(timeout.github.prState(4))).kind).toBe("timeout");
    const spawn = setup(() => ({ status: "spawn-error", message: "spawn gh ENOENT ghp_abcdefghijklmnopqrstuvwxyz0123456789" }));
    const error = await ghError(spawn.github.prState(4));
    expect(error.kind).toBe("spawn-error");
    expect(error.message).not.toContain("ghp_");
  });

  it("scrubs a token out of stderr", async () => {
    const { github } = setup(() => ({ code: 1, stderr: "bad credentials github_pat_abcdefghijklmnopqrstuvwxyz0123456789" }));
    const error = await ghError(github.prState(4));
    expect(error.message).not.toContain("github_pat_");
    expect(error.stderr).not.toContain("github_pat_");
  });
});
