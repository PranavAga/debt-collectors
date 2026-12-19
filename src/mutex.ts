/**
 * A lock that one named owner holds across several steps (the Fixer lock spans a job's `fix` and
 * `check` steps). Asking again as the current owner is a no-op, so a repeated step does not deadlock.
 */
export type OwnedLock = {
  /** Waits for the lock. Resolves `false` when `signal` aborts first; the caller does not hold it then. */
  acquire(owner: string, signal?: AbortSignal): Promise<boolean>;
  /** Frees the lock if `owner` holds it (a no-op otherwise) and hands it to the next waiter. */
  release(owner: string): void;
  holder(): string | undefined;
};

type Waiter = { owner: string; grant: (granted: boolean) => void };

export function createOwnedLock(): OwnedLock {
  let current: string | undefined;
  const waiters: Waiter[] = [];

  function handOver(): void {
    const next = waiters.shift();
    current = next?.owner;
    next?.grant(true);
  }

  return {
    acquire(owner, signal) {
      if (current === owner) return Promise.resolve(true);
      if (signal?.aborted === true) return Promise.resolve(false);
      if (current === undefined) {
        current = owner;
        return Promise.resolve(true);
      }
      return new Promise<boolean>((resolve) => {
        const waiter: Waiter = {
          owner,
          grant: (granted) => {
            signal?.removeEventListener("abort", onAbort);
            resolve(granted);
          },
        };
        function onAbort(): void {
          const at = waiters.indexOf(waiter);
          if (at >= 0) waiters.splice(at, 1);
          waiter.grant(false);
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        waiters.push(waiter);
      });
    },
    release(owner) {
      if (current === owner) handOver();
    },
    holder: () => current,
  };
}
