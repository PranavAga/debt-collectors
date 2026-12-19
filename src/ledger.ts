import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createWorkQueue, createWorkQueueSqliteEventStore, WorkQueueError } from "@future-agi/omega-core";
import type { JsonObject, WorkQueue, WorkQueueErrorCode, WorkQueueItem } from "@future-agi/omega-core";
import type { Clock } from "./clock.ts";

export const WORK_KIND = "fix";
export const DEFAULT_TENANT = "prl";

export type LedgerOptions = {
  /** Folder for `queue.sqlite` (the `.night` folder). */
  dir: string;
  clock: Clock;
  /** Lease visibility: how long a dead worker keeps its lease. */
  leaseMs: number;
  /** The crash budget: queue attempts per item. Not the fix-attempt counter. */
  maxAttempts: number;
  tenantId?: string;
};

export type Lease = { leaseId: string; key: string; payload: JsonObject; attempts: number };
export type LedgerItem = { key: string; state: WorkQueueItem["state"]; attempts: number; lastError?: string };
export type SettleResult = { ok: true } | { ok: false; code: WorkQueueErrorCode };
export type RenewReport = { renewed: string[]; lost: string[] };

export type Ledger = {
  /** Queues the issue once; a second call with the same key is a no-op while the item is live. */
  enqueue(key: string, payload: JsonObject): { deduped: boolean };
  /** Leases the next item (or the one with `key`). The lease is tracked for renewal. */
  lease(workerId: string, key?: string): Lease | undefined;
  renew(leaseId: string): SettleResult;
  /** Renews every held lease. Called on its own timer, not on the heartbeat (amendment 2). */
  renewHeld(): RenewReport;
  /** Late settlements (after the lease was lost) are refused, not thrown. */
  complete(leaseId: string): SettleResult;
  /** A permanent failure: the item ends `failed`, and its key is released. */
  abandon(leaseId: string, reason: string): SettleResult;
  /** Returns every lease of a dead crew to the queue at once. */
  reclaimStale(): LedgerItem[];
  items(state?: WorkQueueItem["state"]): LedgerItem[];
  heldCount(): number;
  close(): void;
};

function toItem(item: WorkQueueItem): LedgerItem {
  return {
    key: item.idempotencyKey,
    state: item.state,
    attempts: item.attempts,
    ...(item.lastError === undefined ? {} : { lastError: item.lastError }),
  };
}

function settle(action: () => unknown): SettleResult {
  try {
    action();
    return { ok: true };
  } catch (error) {
    if (error instanceof WorkQueueError) return { ok: false, code: error.code };
    throw error;
  }
}

/** The durable work queue (omega's `createWorkQueue` on a SQLite event log) for the crew's jobs. */
export function openLedger(options: LedgerOptions): Ledger {
  const { clock, leaseMs, maxAttempts } = options;
  const tenantId = options.tenantId ?? DEFAULT_TENANT;
  mkdirSync(options.dir, { recursive: true });
  const queue: WorkQueue = createWorkQueue({
    eventStore: createWorkQueueSqliteEventStore({ databasePath: join(options.dir, "queue.sqlite") }),
    now: () => clock.now(),
    leaseVisibilityMs: leaseMs,
  });
  const held = new Map<string, string>();

  function renew(leaseId: string): SettleResult {
    return settle(() => queue.renewLease(leaseId));
  }

  function release(leaseId: string, action: () => unknown): SettleResult {
    held.delete(leaseId);
    return settle(action);
  }

  return {
    enqueue(key, payload) {
      const result = queue.enqueue({ idempotencyKey: key, kind: WORK_KIND, payload, tenantId, maxAttempts });
      return { deduped: result.deduped };
    },
    lease(workerId, key) {
      const granted = queue.lease(workerId, { tenantId, ...(key === undefined ? {} : { idempotencyKey: key }) });
      if (granted === undefined) return undefined;
      const { item, leaseId } = granted;
      held.set(leaseId, item.idempotencyKey);
      return { leaseId, key: item.idempotencyKey, payload: item.payload, attempts: item.attempts };
    },
    renew,
    renewHeld() {
      const report: RenewReport = { renewed: [], lost: [] };
      for (const [leaseId, key] of [...held]) {
        if (renew(leaseId).ok) {
          report.renewed.push(key);
        } else {
          held.delete(leaseId);
          report.lost.push(key);
        }
      }
      return report;
    },
    complete: (leaseId) => release(leaseId, () => queue.complete(leaseId)),
    abandon: (leaseId, reason) => release(leaseId, () => queue.fail(leaseId, reason, { retryable: false })),
    reclaimStale() {
      held.clear();
      // +1: a lease granted this very millisecond expires at now + leaseMs.
      return queue.expireLeases({ now: clock.now() + leaseMs + 1 }).map(toItem);
    },
    items: (state) => queue.list(state === undefined ? {} : { state }).map(toItem),
    heldCount: () => held.size,
    close() {
      queue.close?.();
    },
  };
}
