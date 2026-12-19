import { describe, expect, it } from "vitest";
import type { Ledger } from "../src/ledger.ts";
import { finishJob, reconcile } from "../src/reconcile.ts";
import { createFakeClock } from "./helpers/fakeClock.ts";
import { ISSUE, newLedger, newStore } from "./helpers/ledgerKit.ts";
import { tempDir } from "./helpers/project.ts";

/** Takes a job from DISCOVERED to the state just before it ends. */
function advanceTo(store: ReturnType<typeof newStore>, key: string, last: "REVIEWED" | "FIXING"): void {
  const path = ["TRIAGED", "CLAIMED", "WORKTREE_READY", "FIXING", "FIXED", "TESTED", "REVIEWED"] as const;
  for (const state of path) {
    store.setState(key, state);
    if (state === last) return;
  }
}

/** A ledger whose queue writes fail, as if the process was killed right after the store write. */
function killedLedger(real: Ledger): Ledger {
  const killed = (): never => {
    throw new Error("killed between the two writes");
  };
  return { ...real, complete: killed, abandon: killed };
}

describe("finishJob (amendment 7: store first, then queue)", () => {
  it("writes the job store, then completes the queue item", () => {
    const dir = tempDir();
    const clock = createFakeClock();
    const store = newStore(dir, clock);
    const ledger = newLedger(dir, clock);
    store.upsert(ISSUE);
    advanceTo(store, ISSUE.key, "REVIEWED");
    ledger.enqueue(ISSUE.key, {});
    const lease = ledger.lease("w1");
    const result = finishJob({ store, ledger }, { leaseId: lease?.leaseId ?? "", key: ISSUE.key, state: "LOCAL_DONE" });
    expect(result).toEqual({ ok: true });
    expect(store.get(ISSUE.key)?.state).toBe("LOCAL_DONE");
    expect(ledger.items("done")).toHaveLength(1);
  });

  it("fails the queue item for an ABANDONED job and records the reason", () => {
    const dir = tempDir();
    const clock = createFakeClock();
    const store = newStore(dir, clock);
    const ledger = newLedger(dir, clock);
    store.upsert(ISSUE);
    advanceTo(store, ISSUE.key, "FIXING");
    ledger.enqueue(ISSUE.key, {});
    const lease = ledger.lease("w1");
    finishJob({ store, ledger }, { leaseId: lease?.leaseId ?? "", key: ISSUE.key, state: "ABANDONED", reason: "gate red" });
    expect(store.get(ISSUE.key)).toMatchObject({ state: "ABANDONED", reason: "gate red" });
    expect(ledger.items("failed")).toMatchObject([{ key: ISSUE.key, lastError: "gate red" }]);
  });

  it("an ABANDONED job without a reason still fails the queue item", () => {
    const dir = tempDir();
    const clock = createFakeClock();
    const store = newStore(dir, clock);
    const ledger = newLedger(dir, clock);
    store.upsert(ISSUE);
    ledger.enqueue(ISSUE.key, {});
    const lease = ledger.lease("w1");
    finishJob({ store, ledger }, { leaseId: lease?.leaseId ?? "", key: ISSUE.key, state: "ABANDONED" });
    expect(ledger.items("failed")).toMatchObject([{ lastError: "abandoned" }]);
  });

  it("refuses a forbidden store transition before touching the queue", () => {
    const dir = tempDir();
    const clock = createFakeClock();
    const store = newStore(dir, clock);
    const ledger = newLedger(dir, clock);
    store.upsert(ISSUE);
    ledger.enqueue(ISSUE.key, {});
    const lease = ledger.lease("w1");
    expect(() => finishJob({ store, ledger }, { leaseId: lease?.leaseId ?? "", key: ISSUE.key, state: "MERGED" })).toThrow();
    expect(ledger.items("leased")).toHaveLength(1);
  });
});

describe("reconcile", () => {
  function crashAfterStoreWrite(state: "LOCAL_DONE" | "ABANDONED") {
    const dir = tempDir();
    const clock = createFakeClock();
    const store = newStore(dir, clock);
    const ledger = newLedger(dir, clock);
    store.upsert(ISSUE);
    advanceTo(store, ISSUE.key, "REVIEWED");
    ledger.enqueue(ISSUE.key, {});
    const lease = ledger.lease("w1");
    const job = { leaseId: lease?.leaseId ?? "", key: ISSUE.key, state, reason: "why" };
    expect(() => finishJob({ store, ledger: killedLedger(ledger) }, job)).toThrow("killed");
    // The process dies here. A new one opens the same files.
    store.close();
    ledger.close();
    const reopenedStore = newStore(dir, clock);
    const reopenedLedger = newLedger(dir, clock);
    return { store: reopenedStore, ledger: reopenedLedger };
  }

  it("completes a finished job whose queue item was left behind by a kill", () => {
    const { store, ledger } = crashAfterStoreWrite("LOCAL_DONE");
    expect(store.get(ISSUE.key)?.state).toBe("LOCAL_DONE");
    expect(ledger.items("leased")).toHaveLength(1);
    ledger.reclaimStale();
    expect(ledger.items("queued")).toHaveLength(1);
    expect(reconcile({ store, ledger })).toEqual({ completed: [ISSUE.key], failed: [], unsettled: [], anomalies: [] });
    expect(ledger.items("done")).toHaveLength(1);
    expect(ledger.items("queued")).toHaveLength(0);
    expect(ledger.heldCount()).toBe(0);
  });

  it("fails the queue item of an ABANDONED job left behind by a kill", () => {
    const { store, ledger } = crashAfterStoreWrite("ABANDONED");
    ledger.reclaimStale();
    expect(reconcile({ store, ledger })).toMatchObject({ failed: [ISSUE.key], completed: [] });
    expect(ledger.items("failed")).toMatchObject([{ key: ISSUE.key, lastError: "why" }]);
  });

  it("is a no-op the second time", () => {
    const { store, ledger } = crashAfterStoreWrite("LOCAL_DONE");
    ledger.reclaimStale();
    reconcile({ store, ledger });
    expect(reconcile({ store, ledger })).toEqual({ completed: [], failed: [], unsettled: [], anomalies: [] });
  });

  it("leaves queued items of unfinished jobs, and items without a job, alone", () => {
    const dir = tempDir();
    const clock = createFakeClock();
    const store = newStore(dir, clock);
    const ledger = newLedger(dir, clock);
    store.upsert(ISSUE);
    ledger.enqueue(ISSUE.key, {});
    ledger.enqueue("orphan", {});
    expect(reconcile({ store, ledger })).toEqual({ completed: [], failed: [], unsettled: [], anomalies: [] });
    expect(ledger.items("queued")).toHaveLength(2);
  });

  it("flags a queue item that is done while its job is not (never the other way round)", () => {
    const dir = tempDir();
    const clock = createFakeClock();
    const store = newStore(dir, clock);
    const ledger = newLedger(dir, clock);
    store.upsert(ISSUE);
    ledger.enqueue(ISSUE.key, {});
    ledger.complete(ledger.lease("w1")?.leaseId ?? "");
    ledger.enqueue("fine", {});
    ledger.complete(ledger.lease("w1")?.leaseId ?? "");
    expect(reconcile({ store, ledger }).anomalies).toEqual([ISSUE.key]);
  });

  it("reports an item it cannot lease as unsettled", () => {
    const dir = tempDir();
    const clock = createFakeClock();
    const store = newStore(dir, clock);
    const ledger = newLedger(dir, clock);
    store.upsert(ISSUE);
    advanceTo(store, ISSUE.key, "REVIEWED");
    store.setState(ISSUE.key, "LOCAL_DONE");
    ledger.enqueue(ISSUE.key, {});
    const blocked: Ledger = { ...ledger, lease: () => undefined };
    expect(reconcile({ store, ledger: blocked }).unsettled).toEqual([ISSUE.key]);
  });

  it("reports an item whose settlement is refused as unsettled", () => {
    const dir = tempDir();
    const clock = createFakeClock();
    const store = newStore(dir, clock);
    const ledger = newLedger(dir, clock);
    store.upsert(ISSUE);
    advanceTo(store, ISSUE.key, "REVIEWED");
    store.setState(ISSUE.key, "LOCAL_DONE");
    ledger.enqueue(ISSUE.key, {});
    const refusing: Ledger = { ...ledger, complete: () => ({ ok: false, code: "stale_lease" }) };
    expect(reconcile({ store, ledger: refusing }).unsettled).toEqual([ISSUE.key]);
  });
});
