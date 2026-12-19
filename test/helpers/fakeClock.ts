import type { Clock } from "../../src/clock.ts";

export type FakeClock = Clock & {
  /** Moves time forward, firing due timers in order and letting their callbacks settle. */
  advance(ms: number): Promise<void>;
  /** Timers waiting right now (sleeps and intervals). */
  pending(): number;
};

type Timer = { id: number; at: number; repeat?: number; fire: () => void };

/** 2026-12-19 22:00 local time: late evening, so a night runs past midnight. */
export const EVENING = new Date(2026, 11, 19, 22, 0, 0).getTime();

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

export function createFakeClock(start: number = EVENING): FakeClock {
  let current = start;
  let nextId = 1;
  let timers: Timer[] = [];

  function add(ms: number, fire: () => void, repeat?: number): Timer {
    const timer: Timer = { id: nextId++, at: current + ms, fire, ...(repeat === undefined ? {} : { repeat }) };
    timers.push(timer);
    return timer;
  }

  function remove(timer: Timer): void {
    timers = timers.filter((t) => t.id !== timer.id);
  }

  function nextDue(limit: number): Timer | undefined {
    const due = timers.filter((t) => t.at <= limit).sort((a, b) => a.at - b.at || a.id - b.id);
    return due[0];
  }

  return {
    now: () => current,
    sleep(ms, signal) {
      return new Promise((resolve) => {
        if (signal?.aborted) {
          resolve();
          return;
        }
        const timer = add(ms, () => {
          resolve();
        });
        signal?.addEventListener(
          "abort",
          () => {
            remove(timer);
            resolve();
          },
          { once: true },
        );
      });
    },
    every(ms, fn) {
      const timer = add(ms, fn, ms);
      return () => {
        remove(timer);
      };
    },
    async advance(ms) {
      const target = current + ms;
      for (let timer = nextDue(target); timer !== undefined; timer = nextDue(target)) {
        current = Math.max(current, timer.at);
        if (timer.repeat === undefined) remove(timer);
        else timer.at += timer.repeat;
        timer.fire();
        await settle();
      }
      current = target;
      await settle();
    },
    pending: () => timers.length,
  };
}
