import { describe, expect, it } from "vitest";
import { createOwnedLock } from "../src/mutex.ts";

describe("createOwnedLock", () => {
  it("lets the owner ask again without waiting, and frees on release", async () => {
    const lock = createOwnedLock();
    expect(await lock.acquire("a")).toBe(true);
    expect(await lock.acquire("a")).toBe(true);
    expect(lock.holder()).toBe("a");
    lock.release("b"); // not the owner: nothing happens
    expect(lock.holder()).toBe("a");
    lock.release("a");
    expect(lock.holder()).toBeUndefined();
  });

  it("hands the lock to waiters in order", async () => {
    const lock = createOwnedLock();
    await lock.acquire("a");
    const order: string[] = [];
    const b = lock.acquire("b").then(() => order.push("b"));
    const c = lock.acquire("c").then(() => order.push("c"));
    await Promise.resolve();
    expect(order).toEqual([]);
    lock.release("a");
    await b;
    expect(lock.holder()).toBe("b");
    lock.release("b");
    await c;
    expect(order).toEqual(["b", "c"]);
    expect(lock.holder()).toBe("c");
  });

  it("stops waiting when the signal aborts, and never takes the lock then", async () => {
    const lock = createOwnedLock();
    await lock.acquire("a");
    const abort = new AbortController();
    const waiting = lock.acquire("b", abort.signal);
    abort.abort();
    expect(await waiting).toBe(false);
    lock.release("a");
    expect(lock.holder()).toBeUndefined();
    expect(await lock.acquire("c", abort.signal)).toBe(false);
    expect(lock.holder()).toBeUndefined();
  });

  it("a granted waiter ignores a later abort", async () => {
    const lock = createOwnedLock();
    await lock.acquire("a");
    const abort = new AbortController();
    const waiting = lock.acquire("b", abort.signal);
    lock.release("a");
    expect(await waiting).toBe(true);
    abort.abort();
    expect(lock.holder()).toBe("b");
  });
});
