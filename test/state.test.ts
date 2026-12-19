import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { JOB_STATES, TERMINAL_STATES, canTransition, isTerminal, openJobStore } from "../src/state.ts";
import type { JobState } from "../src/state.ts";
import { onCleanup, tempDir } from "./helpers/project.ts";

const ISSUE = { key: "AaKJ1", rule: "typescript:S7773", file: "src/a.ts", line: 10, message: "Prefer Number.parseInt" };

function newStore() {
  const path = join(tempDir(), "nested", "jobs.sqlite");
  const store = openJobStore(path);
  onCleanup(() => {
    store.close();
  });
  return { path, store };
}

describe("job states", () => {
  it("has every state of the brief plus LOCAL_DONE and LABELLED", () => {
    expect(JOB_STATES).toHaveLength(18);
    expect(JOB_STATES).toContain("LOCAL_DONE");
    expect([...TERMINAL_STATES].sort()).toEqual(["ABANDONED", "LABELLED", "LOCAL_DONE", "MERGED", "SKIPPED"]);
    expect(isTerminal("MERGED")).toBe(true);
    expect(isTerminal("FIXING")).toBe(false);
  });

  it("allows the main chain, one step at a time", () => {
    const chain: JobState[] = [
      "DISCOVERED", "TRIAGED", "CLAIMED", "WORKTREE_READY", "FIXING", "FIXED", "TESTED", "REVIEWED",
      "PUSHED", "PR_OPEN", "SONAR_PENDING", "GATE_PASSED", "MERGED",
    ];
    for (let i = 0; i + 1 < chain.length; i++) {
      expect(canTransition(chain[i] as JobState, chain[i + 1] as JobState), `${chain[i]} → ${chain[i + 1]}`).toBe(true);
    }
  });

  it("allows exactly the amendment 10 paths around the Skeptic", () => {
    expect(JOB_STATES.filter((to) => canTransition("TESTED", to) && to !== "TESTED" && to !== "ABANDONED")).toEqual(["REVIEWED", "RETRY"]);
    expect(JOB_STATES.filter((to) => canTransition("REVIEWED", to) && to !== "REVIEWED" && to !== "ABANDONED")).toEqual(["PUSHED", "RETRY", "LOCAL_DONE"]);
    expect(JOB_STATES.filter((to) => canTransition("GATE_PASSED", to) && to !== "GATE_PASSED" && to !== "ABANDONED")).toEqual(["MERGED", "RETRY", "LABELLED"]);
  });

  it("refuses the paths that skip the Skeptic", () => {
    expect(canTransition("TESTED", "PUSHED")).toBe(false);
    expect(canTransition("TESTED", "LOCAL_DONE")).toBe(false);
    expect(canTransition("REVIEWED", "MERGED")).toBe(false);
    expect(canTransition("GATE_PASSED", "REVIEWED")).toBe(false);
    expect(canTransition("TESTED", "ABANDONED")).toBe(true);
  });

  it("ends a label-only job at LABELLED, after the gate", () => {
    expect(canTransition("GATE_PASSED", "LABELLED")).toBe(true);
    expect(canTransition("SONAR_PENDING", "LABELLED")).toBe(false);
    expect(isTerminal("LABELLED")).toBe(true);
  });

  it("lets a failed attempt retry, then fix again", () => {
    expect(canTransition("SONAR_PENDING", "RETRY")).toBe(true);
    expect(canTransition("RETRY", "FIXING")).toBe(true);
    expect(canTransition("RETRY", "MERGED")).toBe(false);
  });

  it("lets only DISCOVERED and TRIAGED jobs be skipped", () => {
    expect(canTransition("DISCOVERED", "SKIPPED")).toBe(true);
    expect(canTransition("TRIAGED", "SKIPPED")).toBe(true);
    expect(canTransition("FIXING", "SKIPPED")).toBe(false);
  });

  it("lets every live state be abandoned or repeated", () => {
    for (const state of JOB_STATES.filter((s) => !isTerminal(s))) {
      expect(canTransition(state, "ABANDONED"), state).toBe(true);
      expect(canTransition(state, state), state).toBe(true);
    }
  });

  it("never leaves a terminal state", () => {
    for (const from of TERMINAL_STATES) {
      for (const to of JOB_STATES) expect(canTransition(from, to), `${from} → ${to}`).toBe(false);
    }
  });

  it("refuses jumps and going backwards", () => {
    expect(canTransition("DISCOVERED", "FIXING")).toBe(false);
    expect(canTransition("FIXED", "FIXING")).toBe(false);
    expect(canTransition("CLAIMED", "MERGED")).toBe(false);
  });
});

describe("job store", () => {
  it("adds a job in DISCOVERED with the next short number", () => {
    const { store } = newStore();
    const first = store.upsert(ISSUE);
    const second = store.upsert({ ...ISSUE, key: "AaKJ2" });
    expect(first).toMatchObject({ ...ISSUE, number: 1, state: "DISCOVERED", attempt: 0, flakySuites: [], timings: {} });
    expect(second.number).toBe(2);
    expect(first.baseSha).toBeUndefined();
  });

  it("refreshes the issue fields on a second upsert but keeps state and number", () => {
    const { store } = newStore();
    store.upsert(ISSUE);
    store.setState(ISSUE.key, "TRIAGED");
    const again = store.upsert({ ...ISSUE, line: 42 });
    expect(again).toMatchObject({ line: 42, state: "TRIAGED", number: 1 });
    expect(store.list()).toHaveLength(1);
  });

  it("moves through states, applying a patch with each", () => {
    const { store } = newStore();
    store.upsert(ISSUE);
    store.setState(ISSUE.key, "TRIAGED");
    store.setState(ISSUE.key, "CLAIMED");
    const job = store.setState(ISSUE.key, "WORKTREE_READY", { baseSha: "abc123", branch: "night/AaKJ1" });
    expect(job).toMatchObject({ state: "WORKTREE_READY", baseSha: "abc123", branch: "night/AaKJ1" });
  });

  it("refuses a forbidden transition and an unknown job", () => {
    const { store } = newStore();
    store.upsert(ISSUE);
    expect(() => store.setState(ISSUE.key, "FIXING")).toThrow("cannot move from DISCOVERED to FIXING");
    expect(() => store.setState("nope", "TRIAGED")).toThrow("unknown job nope");
    expect(() => store.patch("nope", { attempt: 1 })).toThrow("unknown job nope");
    expect(store.get("nope")).toBeUndefined();
  });

  it("patches fields without touching the state", () => {
    const { store } = newStore();
    store.upsert(ISSUE);
    const job = store.patch(ISSUE.key, {
      attempt: 2,
      prNumber: 7,
      reason: "why",
      flakySuites: ["a.test.ts"],
      timings: { fix: 1500 },
    });
    expect(job).toMatchObject({
      state: "DISCOVERED",
      attempt: 2,
      prNumber: 7,
      reason: "why",
      flakySuites: ["a.test.ts"],
      timings: { fix: 1500 },
    });
  });

  it("survives being reopened", () => {
    const { path, store } = newStore();
    store.upsert(ISSUE);
    store.setState(ISSUE.key, "TRIAGED");
    store.patch(ISSUE.key, { attempt: 1, timings: { scout: 6 } });
    store.close();
    const reopened = openJobStore(path);
    expect(reopened.get(ISSUE.key)).toMatchObject({ state: "TRIAGED", attempt: 1, timings: { scout: 6 } });
    expect(reopened.upsert({ ...ISSUE, key: "AaKJ2" }).number).toBe(2);
    reopened.close();
  });

  it("lists by state, by file and as attempted keys", () => {
    const { store } = newStore();
    store.upsert(ISSUE);
    store.upsert({ ...ISSUE, key: "K2", file: "src/b.ts" });
    store.upsert({ ...ISSUE, key: "K3" });
    store.setState("K2", "SKIPPED", { reason: "no sibling test" });
    expect(store.list().map((j) => j.key)).toEqual(["AaKJ1", "K2", "K3"]);
    expect(store.list({ states: ["SKIPPED"] }).map((j) => j.key)).toEqual(["K2"]);
    expect(store.list({ states: ["SKIPPED", "DISCOVERED"] })).toHaveLength(3);
    expect(store.list({ states: [] })).toHaveLength(3);
    expect(store.byFile("src/a.ts").map((j) => j.key)).toEqual(["AaKJ1", "K3"]);
    expect(store.byFile("src/none.ts")).toEqual([]);
    expect([...store.attemptedKeys()].sort()).toEqual(["AaKJ1", "K2", "K3"]);
    expect(store.get("K2")?.reason).toBe("no sibling test");
  });

  it("stamps created and updated times from the injected clock", () => {
    const path = join(tempDir(), "jobs.sqlite");
    let time = 1000;
    const store = openJobStore(path, () => time);
    store.upsert(ISSUE);
    time = 2500;
    const job = store.setState(ISSUE.key, "TRIAGED");
    expect(job).toMatchObject({ createdAt: 1000, updatedAt: 2500 });
    store.close();
  });
});

describe("job store: remote feedback", () => {
  it("keeps SonarQube's complaint as a list, and adds the column to an older store", () => {
    const { store } = newStore();
    store.upsert(ISSUE);
    expect(store.get(ISSUE.key)?.remoteFeedback).toBeUndefined();
    store.patch(ISSUE.key, { remoteFeedback: ["a line 1: x", "b line 2: y"] });
    expect(store.get(ISSUE.key)?.remoteFeedback).toEqual(["a line 1: x", "b line 2: y"]);
    const path = join(tempDir(), "older.sqlite");
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE jobs (key TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE, state TEXT NOT NULL, rule TEXT NOT NULL,
      file TEXT NOT NULL, line INTEGER NOT NULL, message TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, base_sha TEXT, branch TEXT,
      pr_number INTEGER, reason TEXT, flaky_suites TEXT NOT NULL DEFAULT '[]', timings TEXT NOT NULL DEFAULT '{}', base_counts TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
    old.close();
    const reopened = openJobStore(path);
    onCleanup(() => {
      reopened.close();
    });
    reopened.upsert(ISSUE);
    reopened.patch(ISSUE.key, { remoteFeedback: ["z"] });
    expect(reopened.get(ISSUE.key)?.remoteFeedback).toEqual(["z"]);
  });
});

describe("job store: the Skeptic and the merge", () => {
  it("keeps the Skeptic's verdict, the merge SHA, the master check and the closure", () => {
    const { store } = newStore();
    store.upsert(ISSUE);
    const bare = store.get(ISSUE.key);
    expect([bare?.skeptic, bare?.mergeSha, bare?.verifiedOnMaster, bare?.closure]).toEqual([undefined, undefined, undefined, undefined]);
    store.patch(ISSUE.key, { skeptic: { verdict: "allow", reason: "only the fix", ms: 120 }, mergeSha: "abc123", verifiedOnMaster: true, closure: "pending" });
    expect(store.get(ISSUE.key)).toMatchObject({ skeptic: { verdict: "allow", reason: "only the fix", ms: 120 }, mergeSha: "abc123", verifiedOnMaster: true, closure: "pending" });
    store.patch(ISSUE.key, { verifiedOnMaster: false });
    expect(store.get(ISSUE.key)?.verifiedOnMaster).toBe(false);
  });

  it("adds the columns to a store written by an older build", () => {
    const path = join(tempDir(), "m7.sqlite");
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE jobs (key TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE, state TEXT NOT NULL, rule TEXT NOT NULL,
      file TEXT NOT NULL, line INTEGER NOT NULL, message TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, base_sha TEXT, branch TEXT,
      pr_number INTEGER, reason TEXT, flaky_suites TEXT NOT NULL DEFAULT '[]', timings TEXT NOT NULL DEFAULT '{}', base_counts TEXT,
      remote_feedback TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
    old.close();
    const store = openJobStore(path);
    onCleanup(() => {
      store.close();
    });
    store.upsert(ISSUE);
    store.patch(ISSUE.key, { mergeSha: "m1", closure: "closed" });
    expect(store.get(ISSUE.key)).toMatchObject({ mergeSha: "m1", closure: "closed" });
  });
});

describe("job store: base counts", () => {
  it("keeps the before counts as JSON, set once with a patch", () => {
    const { store } = newStore();
    store.upsert(ISSUE);
    expect(store.get(ISSUE.key)?.baseCounts).toBeUndefined();
    store.patch(ISSUE.key, { baseCounts: { "typescript:S7773": 2, "external_eslint_repo:prefer-template": 0 } });
    expect(store.get(ISSUE.key)?.baseCounts).toEqual({ "typescript:S7773": 2, "external_eslint_repo:prefer-template": 0 });
  });

  it("adds the column to a store written by an older build, keeping its rows", () => {
    const path = join(tempDir(), "old.sqlite");
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE jobs (key TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE, state TEXT NOT NULL, rule TEXT NOT NULL,
      file TEXT NOT NULL, line INTEGER NOT NULL, message TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, base_sha TEXT, branch TEXT,
      pr_number INTEGER, reason TEXT, flaky_suites TEXT NOT NULL DEFAULT '[]', timings TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
    old.exec("INSERT INTO jobs (key, number, state, rule, file, line, message, created_at, updated_at) VALUES ('K0', 1, 'TRIAGED', 'r', 'f.ts', 1, 'm', 1, 1)");
    old.close();
    const store = openJobStore(path);
    onCleanup(() => {
      store.close();
    });
    expect(store.get("K0")).toMatchObject({ state: "TRIAGED" });
    store.patch("K0", { baseCounts: { r: 1 } });
    expect(store.get("K0")?.baseCounts).toEqual({ r: 1 });
  });
});