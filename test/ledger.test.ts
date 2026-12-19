import { describe, expect, it } from "vitest";
import { createFakeClock } from "./helpers/fakeClock.ts";
import { ISSUE, LEASE_MS, newLedger, newStore } from "./helpers/ledgerKit.ts";
import { tempDir } from "./helpers/project.ts";

const MIN = 60_000;

describe("ledger", () => {
  it("dedups: one live item per issue key", () => {
    const ledger = newLedger(tempDir(), createFakeClock());
    expect(ledger.enqueue("K1", { file: "a.ts" })).toEqual({ deduped: false });
    expect(ledger.enqueue("K1", { file: "other.ts" })).toEqual({ deduped: true });
    expect(ledger.items()).toHaveLength(1);
    expect(ledger.items("queued").map((i) => i.key)).toEqual(["K1"]);
  });

  it("leases an item with its payload and tracks it", () => {
    const ledger = newLedger(tempDir(), createFakeClock());
    expect(ledger.lease("w1")).toBeUndefined();
    ledger.enqueue("K1", { file: "a.ts" });
    const lease = ledger.lease("w1");
    expect(lease).toMatchObject({ key: "K1", payload: { file: "a.ts" }, attempts: 0 });
    expect(ledger.heldCount()).toBe(1);
    expect(ledger.items("leased")).toHaveLength(1);
  });

  it("leases one specific item by key", () => {
    const ledger = newLedger(tempDir(), createFakeClock());
    ledger.enqueue("K1", {});
    ledger.enqueue("K2", {});
    expect(ledger.lease("w1", "K2")?.key).toBe("K2");
    expect(ledger.lease("w1", "none")).toBeUndefined();
  });

  it("replays the log when reopened", () => {
    const dir = tempDir();
    const clock = createFakeClock();
    const first = newLedger(dir, clock);
    first.enqueue("K1", { n: 1 });
    first.enqueue("K2", { n: 2 });
    first.complete(first.lease("w1", "K2")?.leaseId ?? "");
    first.close();
    const second = newLedger(dir, clock);
    expect(second.items("queued").map((i) => i.key)).toEqual(["K1"]);
    expect(second.items("done").map((i) => i.key)).toEqual(["K2"]);
    expect(second.enqueue("K2", {})).toEqual({ deduped: true });
  });

  it("reclaimStale returns a dead worker's job at once", () => {
    const dir = tempDir();
    const clock = createFakeClock();
    const dead = newLedger(dir, clock);
    dead.enqueue("K1", {});
    dead.lease("w1");
    dead.close();

    const revived = newLedger(dir, clock);
    expect(revived.lease("w2")).toBeUndefined();
    const reclaimed = revived.reclaimStale();
    expect(reclaimed).toMatchObject([{ key: "K1", state: "queued", attempts: 1 }]);
    expect(revived.lease("w2")?.key).toBe("K1");
  });

  it("reclaimStale has nothing to do on a clean queue", () => {
    const ledger = newLedger(tempDir(), createFakeClock());
    ledger.enqueue("K1", {});
    expect(ledger.reclaimStale()).toEqual([]);
  });

  it("refuses a late complete from a dead worker", async () => {
    const clock = createFakeClock();
    const ledger = newLedger(tempDir(), clock);
    ledger.enqueue("K1", {});
    const old = ledger.lease("w1");
    await clock.advance(LEASE_MS + 1);
    expect(ledger.complete(old?.leaseId ?? "")).toEqual({ ok: false, code: "lease_expired" });
    const fresh = ledger.lease("w2");
    expect(fresh?.key).toBe("K1");
    expect(ledger.complete(old?.leaseId ?? "")).toEqual({ ok: false, code: "stale_lease" });
    expect(ledger.complete(fresh?.leaseId ?? "")).toEqual({ ok: true });
    expect(ledger.items("done")).toHaveLength(1);
  });

  it("refuses an unknown lease", () => {
    const ledger = newLedger(tempDir(), createFakeClock());
    expect(ledger.renew("nope")).toEqual({ ok: false, code: "unknown_lease" });
    expect(ledger.abandon("nope", "x")).toEqual({ ok: false, code: "unknown_lease" });
  });

  it("keeps a lease alive while it is renewed on its own timer (amendment 2)", async () => {
    const clock = createFakeClock();
    const ledger = newLedger(tempDir(), clock);
    ledger.enqueue("K1", {});
    ledger.lease("w1");
    for (let i = 0; i < 8; i++) {
      await clock.advance(MIN);
      expect(ledger.renewHeld()).toEqual({ renewed: ["K1"], lost: [] });
    }
    // 8 minutes passed: past the 5-minute lease, yet nobody else can take the item.
    expect(ledger.lease("w2")).toBeUndefined();
    expect(ledger.items("leased")).toHaveLength(1);
  });

  it("reports a lease that was lost and stops renewing it", async () => {
    const clock = createFakeClock();
    const ledger = newLedger(tempDir(), clock);
    ledger.enqueue("K1", {});
    ledger.lease("w1");
    await clock.advance(LEASE_MS + 1);
    expect(ledger.renewHeld()).toEqual({ renewed: [], lost: ["K1"] });
    expect(ledger.heldCount()).toBe(0);
    expect(ledger.renewHeld()).toEqual({ renewed: [], lost: [] });
  });

  it("abandon ends the item permanently and frees its key", () => {
    const ledger = newLedger(tempDir(), createFakeClock());
    ledger.enqueue("K1", {});
    const lease = ledger.lease("w1");
    expect(ledger.abandon(lease?.leaseId ?? "", "tests failed")).toEqual({ ok: true });
    expect(ledger.items("failed")).toMatchObject([{ key: "K1", lastError: "tests failed" }]);
    expect(ledger.heldCount()).toBe(0);
    expect(ledger.enqueue("K1", {})).toEqual({ deduped: false });
  });

  it("dead-letters an item only after the crash budget is spent", () => {
    const dir = tempDir();
    const clock = createFakeClock();
    let ledger = newLedger(dir, clock, { maxAttempts: 2 });
    ledger.enqueue("K1", {});
    for (let crash = 1; crash <= 3; crash++) {
      ledger.lease("w1");
      ledger.close();
      ledger = newLedger(dir, clock, { maxAttempts: 2 });
      ledger.reclaimStale();
    }
    expect(ledger.items("dead")).toMatchObject([{ key: "K1", attempts: 3 }]);
  });

  it("a crash uses the queue's budget, not a fix attempt", () => {
    const dir = tempDir();
    const clock = createFakeClock();
    const store = newStore(dir, clock);
    store.upsert(ISSUE);
    store.patch(ISSUE.key, { attempt: 1 });
    let ledger = newLedger(dir, clock);
    ledger.enqueue(ISSUE.key, {});
    for (let crash = 1; crash <= 3; crash++) {
      ledger.lease("w1");
      ledger.close();
      ledger = newLedger(dir, clock);
      ledger.reclaimStale();
    }
    expect(ledger.items("queued")).toMatchObject([{ key: ISSUE.key, attempts: 3 }]);
    expect(store.get(ISSUE.key)?.attempt).toBe(1);
  });
});
