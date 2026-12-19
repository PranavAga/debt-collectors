import type { Ledger, SettleResult } from "./ledger.ts";
import { isTerminal } from "./state.ts";
import type { JobState, JobStore } from "./state.ts";

export type Stores = { store: JobStore; ledger: Ledger };

export type ReconcileReport = {
  /** Terminal jobs whose queue item was still open and is now completed. */
  completed: string[];
  /** ABANDONED jobs whose queue item was still open and is now failed. */
  failed: string[];
  /** Queue items that could not be settled. */
  unsettled: string[];
  /** Queue says done but the job store says unfinished. This write order should never produce it. */
  anomalies: string[];
};

function settleQueue(ledger: Ledger, leaseId: string, state: JobState, reason: string | undefined): SettleResult {
  return state === "ABANDONED" ? ledger.abandon(leaseId, reason ?? "abandoned") : ledger.complete(leaseId);
}

/**
 * Ends a job: the job store is written first, then the queue is told (amendment 7). A kill
 * between the two writes leaves the queue behind the store, which `reconcile` repairs at boot.
 */
export function finishJob(
  { store, ledger }: Stores,
  job: { leaseId: string; key: string; state: JobState; reason?: string },
): SettleResult {
  store.setState(job.key, job.state, job.reason === undefined ? {} : { reason: job.reason });
  return settleQueue(ledger, job.leaseId, job.state, job.reason);
}

function settleByKey({ store, ledger }: Stores, key: string, report: ReconcileReport): void {
  const job = store.get(key);
  if (job === undefined || !isTerminal(job.state)) return;
  const lease = ledger.lease("reconcile", key);
  if (lease === undefined) {
    report.unsettled.push(key);
    return;
  }
  const result = settleQueue(ledger, lease.leaseId, job.state, job.reason);
  if (!result.ok) report.unsettled.push(key);
  else if (job.state === "ABANDONED") report.failed.push(key);
  else report.completed.push(key);
}

function findAnomalies({ store, ledger }: Stores, report: ReconcileReport): void {
  for (const item of ledger.items("done")) {
    const job = store.get(item.key);
    if (job !== undefined && !isTerminal(job.state)) report.anomalies.push(item.key);
  }
}

/**
 * Boot reconcile. A job that is terminal in the store but still queued in the queue is completed
 * there (failed, for ABANDONED); never the other way round. Call after `reclaimStale`.
 */
export function reconcile(stores: Stores): ReconcileReport {
  const report: ReconcileReport = { completed: [], failed: [], unsettled: [], anomalies: [] };
  for (const item of stores.ledger.items("queued")) settleByKey(stores, item.key, report);
  findAnomalies(stores, report);
  return report;
}
