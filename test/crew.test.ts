import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startCrew } from "../src/crew.ts";
import type { CrewContext, CrewDeps } from "../src/crew.ts";
import type { ConfigOverrides } from "../src/config.ts";
import { CrewLockedError } from "../src/safety.ts";
import { EVENING, createFakeClock } from "./helpers/fakeClock.ts";
import { ISSUE } from "./helpers/ledgerKit.ts";
import { tempConfig, tempDir } from "./helpers/project.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;

type Setup = ReturnType<typeof setup>;
type LogEvent = { agent: string; job: string; step: string; msg: string; data?: Record<string, unknown> };

function setup(overrides: ConfigOverrides = {}, root: string = tempDir()) {
  const config = tempConfig(overrides, root);
  const clock = createFakeClock();
  const abort = new AbortController();
  const deps: CrewDeps = { config, clock, pid: 100, startedAt: 5000, isAlive: () => false, signal: abort.signal };
  return { config, clock, abort, deps, root };
}

function lines(s: Setup, file = "run.log"): string[] {
  const path = join(s.config.runsDir, "2026-12-19", file);
  return existsSync(path) ? readFileSync(path, "utf8").trimEnd().split("\n") : [];
}

function events(s: Setup): LogEvent[] {
  return lines(s, "run.jsonl").map((line) => JSON.parse(line) as LogEvent);
}

function count(s: Setup, step: string): number {
  return events(s).filter((e) => e.step === step).length;
}

function readNight(s: Setup): { date: string; endedAt?: number } {
  return JSON.parse(readFileSync(join(s.config.nightDir, "night.json"), "utf8"));
}

function touchStop(s: Setup): void {
  mkdirSync(s.config.nightDir, { recursive: true });
  writeFileSync(join(s.config.nightDir, "STOP"), "");
}

/** Lets the loop reach its first sleep. */
async function boot(s: Setup): Promise<void> {
  await s.clock.advance(0);
}

describe("startCrew", () => {
  it("--once logs start and stop, ends the night cleanly and frees the lock", async () => {
    const s = setup({ once: true });
    const result = await startCrew(s.deps);
    expect(result).toMatchObject({ exitCode: 0, reason: "once" });
    const log = lines(s);
    expect(log).toHaveLength(2);
    expect(log[0]).toContain(" · crew · - · start · crew started (mode local, fixer tirion)");
    expect(log[1]).toContain(" · crew · - · stop · crew stopped (once)");
    expect(lines(s, "run.jsonl")).toHaveLength(2);
    expect(readNight(s).endedAt).toBe(s.clock.now());
    expect(existsSync(join(s.config.nightDir, "crew.lock"))).toBe(false);
    expect(s.clock.pending()).toBe(0);
  });

  it("runs the tick hook once per pass and hands it the crew's parts", async () => {
    const s = setup({ once: true });
    let calls = 0;
    let jobs: unknown[] = [{}];
    let config: unknown;
    await startCrew({
      ...s.deps,
      tick: async (ctx: CrewContext) => {
        calls += 1;
        config = ctx.config;
        jobs = ctx.store.list();
      },
    });
    expect(calls).toBe(1);
    expect(config).toBe(s.config);
    expect(jobs).toEqual([]);
  });

  it("keeps looping until the abort signal, then stops cleanly", async () => {
    const s = setup();
    let ticks = 0;
    const done = startCrew({ ...s.deps, tick: async () => void (ticks += 1) });
    await boot(s);
    await s.clock.advance(5 * 5000);
    expect(ticks).toBe(6);
    s.abort.abort();
    expect(await done).toMatchObject({ exitCode: 0, reason: "signal" });
    expect(readNight(s).endedAt).toBeDefined();
    expect(s.clock.pending()).toBe(0);
  });

  it("STOP parks the loop before any work", async () => {
    const s = setup();
    touchStop(s);
    let ticks = 0;
    const result = await startCrew({ ...s.deps, tick: async () => void (ticks += 1) });
    expect(result).toMatchObject({ exitCode: 0, reason: "stop-file" });
    expect(ticks).toBe(0);
    expect(lines(s).at(-1)).toContain("crew stopped (stop-file)");
  });

  it("STOP in the middle of a job lets the step finish, then parks", async () => {
    const s = setup();
    let ticks = 0;
    let finished = false;
    const done = startCrew({
      ...s.deps,
      tick: async () => {
        ticks += 1;
        touchStop(s);
        await s.clock.sleep(1000);
        finished = true;
      },
    });
    await boot(s);
    await s.clock.advance(1000);
    expect(await done).toMatchObject({ reason: "stop-file" });
    expect(finished).toBe(true);
    expect(ticks).toBe(1);
  });

  it("writes a heartbeat every 5 minutes", async () => {
    const s = setup();
    const done = startCrew(s.deps);
    await boot(s);
    await s.clock.advance(4 * MIN);
    expect(count(s, "heartbeat")).toBe(0);
    await s.clock.advance(MIN);
    expect(count(s, "heartbeat")).toBe(1);
    await s.clock.advance(10 * MIN);
    expect(count(s, "heartbeat")).toBe(3);
    expect(events(s).find((e) => e.step === "heartbeat")?.data).toEqual({ held: 0, queued: 0 });
    s.abort.abort();
    await done;
  });

  it("fires the rescan timer every 30 minutes and calls the rescan hook", async () => {
    const s = setup();
    let rescans = 0;
    const done = startCrew({ ...s.deps, rescan: async () => void (rescans += 1) });
    await boot(s);
    expect(rescans).toBe(1);
    await s.clock.advance(29 * MIN);
    expect(rescans).toBe(1);
    await s.clock.advance(MIN);
    await s.clock.advance(30 * MIN);
    expect(rescans).toBe(3);
    expect(count(s, "rescan")).toBe(2);
    s.abort.abort();
    await done;
  });

  it("scans once at boot, after the queue is repaired, and hands the hook the crew's parts", async () => {
    const s = setup({ once: true });
    const seen: string[] = [];
    await startCrew({
      ...s.deps,
      rescan: async (ctx: CrewContext) => {
        seen.push(ctx.config === s.config ? "config" : "other", String(ctx.ledger.items().length));
      },
    });
    expect(seen).toEqual(["config", "0"]);
    expect(count(s, "boot-scan")).toBe(1);
    expect(count(s, "rescan")).toBe(0);
  });

  it("logs a boot scan that fails and carries on", async () => {
    const s = setup({ once: true });
    const result = await startCrew({
      ...s.deps,
      rescan: async () => {
        throw new Error("sonar is down");
      },
    });
    expect(result).toMatchObject({ exitCode: 0, reason: "once" });
    expect(events(s).find((e) => e.step === "boot-scan" && e.msg.startsWith("failed"))?.msg).toBe("failed: sonar is down");
  });

  it("--scout-only runs the boot scan and stops cleanly without looping or ticking", async () => {
    const s = setup({ scoutOnly: true });
    let scans = 0;
    let ticks = 0;
    const result = await startCrew({
      ...s.deps,
      tick: async () => void (ticks += 1),
      rescan: async () => void (scans += 1),
    });
    expect(result).toMatchObject({ exitCode: 0, reason: "scout-only" });
    expect([scans, ticks]).toEqual([1, 0]);
    expect(lines(s).at(-1)).toContain("crew stopped (scout-only)");
    expect(readNight(s).endedAt).toBe(s.clock.now());
    expect(s.clock.pending()).toBe(0);
  });

  it("ticks the rescan as a no-op when there is no hook, and logs a failing hook", async () => {
    const s = setup();
    const done = startCrew({
      ...s.deps,
      rescan: async () => {
        throw new Error("sonar is down");
      },
    });
    await boot(s);
    await s.clock.advance(30 * MIN);
    expect(events(s).find((e) => e.step === "rescan" && e.msg.startsWith("failed"))?.msg).toBe("failed: sonar is down");
    s.abort.abort();
    expect(await done).toMatchObject({ exitCode: 0 });

    const quiet = setup();
    const quietDone = startCrew(quiet.deps);
    await boot(quiet);
    await quiet.clock.advance(30 * MIN);
    expect(count(quiet, "rescan")).toBe(1);
    quiet.abort.abort();
    await quietDone;
  });

  it("renews held leases on its own timer while a step is still running (amendment 2)", async () => {
    const s = setup();
    let ctx: CrewContext | undefined;
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ticks = 0;
    const done = startCrew({
      ...s.deps,
      tick: async (c) => {
        ticks += 1;
        if (ticks > 1) return;
        ctx = c;
        c.ledger.enqueue(ISSUE.key, {});
        c.ledger.lease("worker");
        await gate; // like awaiting Tirion for many minutes
      },
    });
    await boot(s);
    for (let minute = 0; minute < 8; minute++) await s.clock.advance(MIN);
    expect(ctx?.ledger.items("leased")).toHaveLength(1);
    expect(count(s, "lease-lost")).toBe(0);
    expect(ctx?.ledger.heldCount()).toBe(1);
    release();
    s.abort.abort();
    await done;
  });

  it("logs a lease it could not renew in time", async () => {
    const s = setup();
    // A sluggish clock: timers fire ten times later than asked, so the 5-minute lease lapses first.
    const sluggish = { ...s.clock, every: (ms: number, fn: () => void) => s.clock.every(ms * 10, fn) };
    let ticks = 0;
    const done = startCrew({
      ...s.deps,
      clock: sluggish,
      tick: async (c) => {
        ticks += 1;
        if (ticks > 1) return;
        c.ledger.enqueue(ISSUE.key, {});
        c.ledger.lease("worker");
      },
    });
    await boot(s);
    await s.clock.advance(10 * MIN);
    expect(events(s).find((e) => e.step === "lease-lost")?.msg).toBe(`lost lease(s): ${ISSUE.key}`);
    s.abort.abort();
    await done;
  });

  it("pauses when the breaker trips and carries on after the pause", async () => {
    const s = setup();
    let ticks = 0;
    const done = startCrew({
      ...s.deps,
      tick: async (ctx) => {
        ticks += 1;
        if (ticks <= 3) ctx.jobEnded(`J${ticks}`, "ABANDONED");
      },
    });
    await boot(s);
    await s.clock.advance(15_000);
    expect(ticks).toBe(3);
    const trip = events(s).find((e) => e.step === "trip");
    expect(trip).toMatchObject({ agent: "breaker", job: "J3" });
    expect(trip?.msg).toContain("3 failures in a row; paused until");
    await s.clock.advance(29 * MIN);
    expect(ticks).toBe(3);
    await s.clock.advance(2 * MIN);
    expect(ticks).toBeGreaterThan(3);
    expect(count(s, "resume")).toBe(1);
    s.abort.abort();
    await done;
  });

  it("a job ending in a way that does not count never trips the breaker", async () => {
    const s = setup({ once: true });
    await startCrew({
      ...s.deps,
      tick: async (ctx) => {
        for (const key of ["a", "b", "c", "d"]) ctx.jobEnded(key, "SKIPPED");
      },
    });
    expect(count(s, "trip")).toBe(0);
  });

  it("refuses to start while another live crew holds the lock", async () => {
    const s = setup({ once: true });
    await startCrew({ ...s.deps, tick: async () => undefined });
    writeFileSync(join(s.config.nightDir, "crew.lock"), JSON.stringify({ pid: 7, startedAt: 1, token: "t" }));
    await expect(startCrew({ ...s.deps, isAlive: () => true })).rejects.toBeInstanceOf(CrewLockedError);
    expect(existsSync(join(s.config.nightDir, "crew.lock"))).toBe(true);
  });

  it("logs a crash, leaves the night open and frees the lock", async () => {
    const s = setup({ once: true });
    const result = await startCrew({
      ...s.deps,
      tick: async () => {
        throw new Error("kaboom");
      },
    });
    expect(result).toMatchObject({ exitCode: 1, reason: "crash" });
    const crash = events(s).find((e) => e.step === "crash");
    expect(crash?.msg).toBe("crew crashed: kaboom");
    expect(String(crash?.data?.["stack"])).toContain("kaboom");
    expect(readNight(s).endedAt).toBeUndefined();
    expect(existsSync(join(s.config.nightDir, "crew.lock"))).toBe(false);
    expect(s.clock.pending()).toBe(0);
  });

  it("logs a crash that is not an Error", async () => {
    const s = setup({ once: true });
    const result = await startCrew({
      ...s.deps,
      tick: () => Promise.reject("just a string"),
    });
    expect(result.exitCode).toBe(1);
    expect(events(s).find((e) => e.step === "crash")?.msg).toBe("crew crashed: just a string");
  });

  it("resumes the unfinished night into the same run.log, even past midnight", async () => {
    const s = setup({ once: true });
    await startCrew({
      ...s.deps,
      tick: async () => {
        throw new Error("crash one");
      },
    });
    await s.clock.advance(5 * HOUR); // 03:00 the next day
    const second = await startCrew(s.deps);
    expect(second.night.date).toBe("2026-12-19");
    const steps = events(s).map((e) => e.step);
    expect(steps).toEqual(["start", "crash", "start", "resume", "stop"]);
    expect(events(s)[3]?.msg).toContain("continuing the unfinished night 2026-12-19");
    expect(readNight(s).endedAt).toBeDefined();
  });

  it("does not continue a night older than nightMaxMs, and says so in the new night's log", async () => {
    const s = setup({ once: true });
    await startCrew({
      ...s.deps,
      tick: async () => {
        throw new Error("crash one");
      },
    });
    await s.clock.advance(20 * HOUR); // 18:00 the next day; the old night is 20 h old, the limit is 16 h
    const second = await startCrew(s.deps);
    expect(second.night.date).toBe("2026-12-20");
    const log = readFileSync(join(s.config.runsDir, "2026-12-20", "run.jsonl"), "utf8").trimEnd().split("\n");
    const steps = log.map((line) => (JSON.parse(line) as LogEvent).step);
    expect(steps).toEqual(["start", "expired", "stop"]);
    const expired = JSON.parse(log[1] ?? "{}") as LogEvent;
    expect(expired).toMatchObject({ agent: "crew", job: "-" });
    expect(expired.msg).toBe(
      `previous night 2026-12-19 never stopped cleanly (started ${new Date(EVENING).toISOString()})`,
    );
    expect(readNight(s).date).toBe("2026-12-20");
  });

  it("starts a new night after a clean stop", async () => {
    const s = setup({ once: true });
    await startCrew(s.deps);
    await s.clock.advance(20 * HOUR);
    const second = await startCrew(s.deps);
    expect(second.night.date).toBe("2026-12-20");
    expect(count(s, "resume")).toBe(0);
  });

  it("after a kill: reclaims the dead crew's lease and finishes the job it had already ended", async () => {
    const s = setup({ once: true });
    // First crew: ends the job in the store, then dies before telling the queue (amendment 7).
    await startCrew({
      ...s.deps,
      tick: async (ctx) => {
        ctx.store.upsert(ISSUE);
        for (const state of ["TRIAGED", "CLAIMED", "WORKTREE_READY", "FIXING", "FIXED", "TESTED", "LOCAL_DONE"] as const) {
          ctx.store.setState(ISSUE.key, state);
        }
        ctx.ledger.enqueue(ISSUE.key, {});
        ctx.ledger.lease("worker");
        throw new Error("killed");
      },
    });
    // The kill also leaves its lock behind. Its process is gone.
    writeFileSync(join(s.config.nightDir, "crew.lock"), JSON.stringify({ pid: 4242, startedAt: 1, token: "dead" }));

    let leftover: string[] = [];
    const second = await startCrew({
      ...s.deps,
      tick: async (ctx) => {
        leftover = ctx.ledger.items("queued").map((i) => i.key);
        expect(ctx.ledger.items("done").map((i) => i.key)).toEqual([ISSUE.key]);
      },
    });
    expect(second.exitCode).toBe(0);
    expect(leftover).toEqual([]);
    const all = events(s);
    expect(all.find((e) => e.step === "crash" && e.msg.startsWith("previous crew"))?.msg).toBe(
      "previous crew (pid 4242) died without a clean stop",
    );
    expect(all.find((e) => e.step === "reclaim")?.msg).toBe("1 stale lease(s) returned to the queue");
    expect(all.find((e) => e.step === "reconcile")?.data).toMatchObject({ completed: [ISSUE.key] });
  });

  it("reports an unreadable previous holder without a pid", async () => {
    const s = setup({ once: true });
    mkdirSync(s.config.nightDir, { recursive: true });
    writeFileSync(join(s.config.nightDir, "crew.lock"), "garbage");
    await startCrew(s.deps);
    expect(events(s).find((e) => e.step === "crash")?.msg).toBe("previous crew died without a clean stop");
  });
});
