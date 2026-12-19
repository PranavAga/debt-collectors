import { openLedger } from "../../src/ledger.ts";
import type { Ledger, LedgerOptions } from "../../src/ledger.ts";
import { openJobStore } from "../../src/state.ts";
import type { JobStore } from "../../src/state.ts";
import type { FakeClock } from "./fakeClock.ts";
import { onCleanup } from "./project.ts";
import { join } from "node:path";

export const LEASE_MS = 5 * 60_000;

/** Opens the queue in `dir`; closed (idempotently) after the test. */
export function newLedger(dir: string, clock: FakeClock, options: Partial<LedgerOptions> = {}): Ledger {
  const ledger = openLedger({ dir, clock, leaseMs: LEASE_MS, maxAttempts: 6, ...options });
  onCleanup(() => {
    ledger.close();
  });
  return ledger;
}

/** Opens the job store in `dir`; closed after the test. */
export function newStore(dir: string, clock: FakeClock): JobStore {
  const store = openJobStore(join(dir, "jobs.sqlite"), () => clock.now());
  onCleanup(() => {
    store.close();
  });
  return store;
}

export const ISSUE = {
  key: "AaKJ1",
  rule: "typescript:S7773",
  file: "src/a.ts",
  line: 10,
  message: "Prefer Number.parseInt",
};
