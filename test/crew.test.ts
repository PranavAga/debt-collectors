import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentWorkflowRunOutput } from "@future-agi/omega-core";
import { startCrew } from "../src/crew.ts";
import { createJobLoop } from "../src/jobs.ts";
import { createOwnedLock } from "../src/mutex.ts";
import type { OwnedLock } from "../src/mutex.ts";
import { INDETERMINATE_MARKER } from "../src/runner.ts";
import type { JobRunner } from "../src/runner.ts";
import { JOB_STATES } from "../src/state.ts";
import type { Job, JobState } from "../src/state.ts";
import type { CrewContext, CrewDeps } from "../src/crew.ts";
import type { ConfigOverrides } from "../src/config.ts";
import { CrewLockedError } from "../src/safety.ts";
import { EVENING, createFakeClock } from "./helpers/fakeClock.ts";
import { ISSUE, newLedger } from "./helpers/ledgerKit.ts";
import { tempConfig, tempDir } from "./helpers/project.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;

type Setup = ReturnType<typeof setup>;
type LogEvent = { agent: string; job: string; step: string; msg: string; data?: Record<string, unknown> };

function setup(overrides: ConfigOverrides = {}, root: string = tempDir()) {
  abandoned.length = 0;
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

  it("fires the rescan timer every `rescanMs` and calls the rescan hook", async () => {
    const s = setup();
    let rescans = 0;
    const done = startCrew({ ...s.deps, rescan: async () => void (rescans += 1) });
    await boot(s);
    expect(rescans).toBe(1);
    await s.clock.advance(s.config.rescanMs - MIN);
    expect(rescans).toBe(1);
    await s.clock.advance(MIN);
    await s.clock.advance(s.config.rescanMs);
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
    await s.clock.advance(s.config.rescanMs);
    expect(events(s).find((e) => e.step === "rescan" && e.msg.startsWith("failed"))?.msg).toBe("failed: sonar is down");
    s.abort.abort();
    expect(await done).toMatchObject({ exitCode: 0 });

    const quiet = setup();
    const quietDone = startCrew(quiet.deps);
    await boot(quiet);
    await quiet.clock.advance(s.config.rescanMs);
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

  it("reads the measures at the start of a new night, keeps them in night.json and logs them", async () => {
    const s = setup({ once: true });
    const measures = { sqale_index: 600, code_smells: 40, coverage: 81.5 };
    await startCrew({ ...s.deps, measures: async () => measures });
    expect(events(s).map((e) => e.step)).toEqual(["start", "measures", "stop"]);
    expect(events(s)[1]?.data).toEqual({ measures });
    expect(JSON.parse(readFileSync(join(s.config.nightDir, "night.json"), "utf8"))).toMatchObject({ measuresBefore: measures });
  });

  it("does not read the measures again when it resumes the night, and keeps the first ones", async () => {
    const s = setup({ once: true });
    await startCrew({
      ...s.deps,
      measures: async () => ({ sqale_index: 600 }),
      tick: async () => {
        throw new Error("crash one");
      },
    });
    let asked = 0;
    await startCrew({
      ...s.deps,
      measures: async () => {
        asked += 1;
        return { sqale_index: 1 };
      },
    });
    expect(asked).toBe(0);
    expect(count(s, "measures")).toBe(1);
    expect(JSON.parse(readFileSync(join(s.config.nightDir, "night.json"), "utf8"))).toMatchObject({ measuresBefore: { sqale_index: 600 } });
  });

  it("logs and ignores a SonarQube failure while taking the measures: the night goes on", async () => {
    const s = setup({ once: true });
    const result = await startCrew({
      ...s.deps,
      measures: async () => {
        throw new Error("sonar is down");
      },
    });
    expect(result).toMatchObject({ exitCode: 0, reason: "once" });
    const [entry] = events(s).filter((e) => e.step === "measures");
    expect(entry?.msg).toBe("could not read the measures before the night: sonar is down");
    expect(readNight(s)).not.toHaveProperty("measuresBefore");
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
        for (const state of ["TRIAGED", "CLAIMED", "WORKTREE_READY", "FIXING", "FIXED", "TESTED", "REVIEWED", "LOCAL_DONE"] as const) {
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

  it("--scout-only exits 1 with scan-failed when the boot scan failed, and still ends the night", async () => {
    const s = setup({ scoutOnly: true });
    const result = await startCrew({
      ...s.deps,
      rescan: async () => {
        throw new Error("sonar is down");
      },
    });
    expect(result).toMatchObject({ exitCode: 1, reason: "scan-failed" });
    expect(lines(s).at(-1)).toContain("crew stopped (scan-failed)");
    expect(readNight(s).endedAt).toBeDefined();
  });

  it("a normal run still carries on after a failed boot scan", async () => {
    const s = setup({ once: true });
    const result = await startCrew({
      ...s.deps,
      rescan: async () => {
        throw new Error("sonar is down");
      },
    });
    expect(result).toMatchObject({ exitCode: 0, reason: "once" });
  });

  it("hands the abort signal to the context, and logs the tool journal source, a notice and closes the hooks", async () => {
    const s = setup({ once: true });
    let seen: AbortSignal | undefined;
    let closed = 0;
    await startCrew({
      ...s.deps,
      jobs: async () => ({
        journalSource: "explicit",
        notice: "a notice",
        tick: async (ctx) => {
          seen = ctx.signal;
        },
        close: () => {
          closed += 1;
        },
      }),
    });
    expect(seen).toBe(s.abort.signal);
    expect(closed).toBe(1);
    const start = events(s).find((e) => e.step === "start");
    expect(start?.msg).toBe("crew started (mode local, fixer tirion, tool journal explicit)");
    expect(start?.data).toMatchObject({ toolJournalSource: "explicit" });
    expect(events(s).find((e) => e.step === "notice")?.msg).toBe("a notice");
  });

  it("does not build the job loop for --scout-only", async () => {
    const s = setup({ scoutOnly: true });
    let built = 0;
    await startCrew({
      ...s.deps,
      jobs: async () => {
        built += 1;
        return undefined;
      },
    });
    expect(built).toBe(0);
  });
});

// ---- the job loop ----------------------------------------------------------------------------

type Fake = {
  runner: JobRunner;
  calls: string[];
  lock: OwnedLock;
  /** Replaces the default cleanup (which ends the job ABANDONED and logs the event, as the workflow's does). */
  abandon?: (key: string, reason: string) => Promise<Job>;
  resolveIndeterminate?: (key: string) => Promise<Job | undefined>;
};

const abandoned: Array<[string, string]> = [];

const CHAIN: JobState[] = ["WORKTREE_READY", "FIXING", "FIXED", "TESTED", "REVIEWED", "LOCAL_DONE"];

/** Moves the job through the states a real run would, ending in `last`. */
function walk(ctx: CrewContext, key: string, last: JobState, reason?: string): void {
  if (last === "ABANDONED") {
    ctx.store.setState(key, last, { reason: reason ?? "abandoned" });
    return;
  }
  for (const state of CHAIN) {
    if (state === last) break;
    if (JOB_STATES.indexOf(ctx.store.get(key)?.state ?? "TRIAGED") < JOB_STATES.indexOf(state)) ctx.store.setState(key, state);
  }
  ctx.store.setState(key, last, reason === undefined ? {} : { reason });
}

function output(status: "succeeded" | "failed", error?: string): AgentWorkflowRunOutput {
  return { status, steps: error === undefined ? [] : [{ error }] } as unknown as AgentWorkflowRunOutput;
}

/** Queues `key` as the Scout would: TRIAGED in the store, then in the queue; `at` moves it further along. */
function seed(ctx: CrewContext, key: string, at: JobState = "TRIAGED"): void {
  ctx.store.upsert({ ...ISSUE, key });
  ctx.store.setState(key, "TRIAGED");
  for (const state of ["CLAIMED", "WORKTREE_READY", "FIXING"] as const) {
    if (JOB_STATES.indexOf(at) >= JOB_STATES.indexOf(state)) ctx.store.setState(key, state);
  }
  ctx.ledger.enqueue(key, {});
}

function loopCrew(s: Setup, ctxHook: (ctx: CrewContext) => Fake, extra: Partial<CrewDeps> = {}) {
  return startCrew({
    ...s.deps,
    jobs: async (ctx) => {
      const fake = ctxHook(ctx);
      const abandon =
        fake.abandon ??
        (async (key: string, reason: string) => {
          abandoned.push([key, reason]);
          ctx.logger.event("job", key, "ABANDONED", reason);
          return ctx.store.setState(key, "ABANDONED", { reason });
        });
      const loop = createJobLoop({ runner: fake.runner, lock: fake.lock, abandon, ...(fake.resolveIndeterminate === undefined ? {} : { resolveIndeterminate: fake.resolveIndeterminate }) });
      return { tick: loop.tick, drain: loop.drain, journalSource: "explicit" };
    },
    ...extra,
  });
}

function fakeRunner(run: (job: Pick<Job, "key" | "attempt" | "state">) => Promise<AgentWorkflowRunOutput> | AgentWorkflowRunOutput, lock = createOwnedLock()): Fake {
  const calls: string[] = [];
  const runner: JobRunner = {
    journalSource: "explicit",
    runOrResume: async (job) => {
      calls.push(job.key);
      return run(job as Job);
    },
  };
  return { runner, calls, lock };
}

describe("the job loop", () => {
  it("runs a queued job to LOCAL_DONE, writing the store before the queue (amendment 7)", async () => {
    const s = setup({ once: true });
    const order: string[] = [];
    await loopCrew(s, (ctx) => {
      seed(ctx, "K1", "TRIAGED");
      const complete = ctx.ledger.complete;
      ctx.ledger.complete = (leaseId) => {
        order.push(`queue complete, store says ${ctx.store.get("K1")?.state}`);
        return complete(leaseId);
      };
      return fakeRunner((job) => {
        order.push(`run at ${ctx.store.get(job.key)?.state}`);
        walk(ctx, job.key, "LOCAL_DONE");
        return output("succeeded");
      });
    });
    expect(order).toEqual(["run at CLAIMED", "queue complete, store says LOCAL_DONE"]);
    expect(count(s, "resume")).toBe(0); // a job at TRIAGED is started, not resumed
  });

  it("logs `resume <key> at <state>` for a job that was already past CLAIMED", async () => {
    const s = setup({ once: true });
    let seen: string | undefined;
    await loopCrew(s, (ctx) => {
      seed(ctx, "K1", "FIXING");
      return fakeRunner((job) => {
        seen = ctx.store.get(job.key)?.state;
        walk(ctx, job.key, "LOCAL_DONE");
        return output("succeeded");
      });
    });
    expect(seen).toBe("FIXING");
    expect(events(s).some((e) => e.step === "resume" && e.msg === "resume K1 at FIXING")).toBe(true);
  });

  it("settles an abandoned job as failed in the queue and counts it for the breaker", async () => {
    const s = setup({ once: true });
    await loopCrew(s, (ctx) => {
      seed(ctx, "K1");
      return fakeRunner((job) => {
        walk(ctx, job.key, "ABANDONED", "eslint failed: bad");
        return output("succeeded");
      });
    });
    expect(newLedger(s.config.nightDir, s.clock).items("failed")).toMatchObject([{ key: "K1", lastError: "eslint failed: bad" }]);
  });

  it("abandons a job whose run ended without a terminal state, naming the step's error", async () => {
    const s = setup({ once: true });
    await loopCrew(s, (ctx) => {
      seed(ctx, "K1");
      seed(ctx, "K2");
      return fakeRunner((job) => {
        if (job.key === "K2") return output("failed", "push is started; its external effect is indeterminate");
        return output("failed", "worktree: boom");
      });
    });
    const incidents = events(s).filter((e) => e.step === "incident").map((e) => e.msg);
    expect(incidents).toEqual([
      "the workflow failed: worktree: boom",
      "a step's external effect is indeterminate: push is started; its external effect is indeterminate",
    ]);
    // Each goes through the cleanup path and logs an ABANDONED event, which the plug test waits for.
    expect(abandoned).toEqual([
      ["K1", "the workflow failed: worktree: boom"],
      ["K2", "a step's external effect is indeterminate: push is started; its external effect is indeterminate"],
    ]);
    expect(events(s).filter((e) => e.step === "ABANDONED").map((e) => e.job)).toEqual(["K1", "K2"]);
  });

  it("keeps a job whose provider stayed unreachable: state and lease kept, an incident logged, one failure for the breaker", async () => {
    const s = setup({ once: true });
    const before = abandoned.length;
    const ended: string[] = [];
    let state: string | undefined;
    await loopCrew(s, (ctx) => {
      seed(ctx, "K1", "FIXING");
      const jobEnded = ctx.jobEnded.bind(ctx);
      ctx.jobEnded = (key, endState) => {
        ended.push(`${key}:${endState}`);
        jobEnded(key, endState);
      };
      return fakeRunner((job) => {
        state = ctx.store.get(job.key)?.state;
        return output("failed", "job_fix: ollama unreachable after 15 tries");
      });
    });
    expect(state).toBe("FIXING");
    expect(abandoned).toHaveLength(before);
    expect(events(s).filter((e) => e.step === "incident").map((e) => e.msg)).toEqual(["ollama unreachable after 15 tries"]);
    expect(events(s).some((e) => e.step === "interrupted" && e.job === "K1")).toBe(true);
    expect(ended).toEqual(["K1:ABANDONED"]);
    expect(newLedger(s.config.nightDir, s.clock).items("failed")).toEqual([]);
  });

  it("still ends the job when the cleanup itself fails, and says so", async () => {
    const s = setup({ once: true });
    let state: string | undefined;
    await loopCrew(s, (ctx) => {
      seed(ctx, "K1");
      const fake = fakeRunner(() => output("failed", "worktree: boom"));
      fake.abandon = () => Promise.reject(new Error("worktree is locked"));
      ctx.ledger.abandon = () => {
        state = ctx.store.get("K1")?.state;
        return { ok: true };
      };
      return fake;
    });
    expect(state).toBe("ABANDONED");
    expect(events(s).map((e) => e.msg)).toContain("cleanup failed: worktree is locked");
  });

  it("abandons a job whose run threw, and a queue item that has no job", async () => {
    const s = setup({ once: true });
    await loopCrew(s, (ctx) => {
      seed(ctx, "K1");
      ctx.ledger.enqueue("GHOST", {});
      return fakeRunner(() => {
        throw new Error("git exploded");
      });
    });
    const incidents = events(s).filter((e) => e.step === "incident").map((e) => e.msg);
    expect(incidents).toContain("the workflow crashed: git exploded");
    expect(incidents).toContain("a queue item has no job in the job store; abandoned in the queue");
  });

  it("settles a leased job that is already terminal in the store without running it", async () => {
    const s = setup({ once: true });
    const fake = { calls: [] as string[] };
    await loopCrew(
      s,
      (ctx) => {
        seed(ctx, "K1", "FIXING");
        const inner = fakeRunner(() => output("succeeded"));
        fake.calls = inner.calls;
        return inner;
      },
      {
        // The boot scan runs after the queue is repaired, so the job turns terminal behind the queue's back.
        rescan: async (ctx) => {
          walk(ctx, "K1", "LOCAL_DONE");
        },
      },
    );
    expect(fake.calls).toEqual([]);
    expect(newLedger(s.config.nightDir, s.clock).items("done").map((i) => i.key)).toEqual(["K1"]);
  });

  it("logs a queue settlement the queue refused", async () => {
    const s = setup({ once: true });
    await loopCrew(s, (ctx) => {
      seed(ctx, "K1");
      ctx.ledger.complete = () => ({ ok: false, code: "unknown_lease" });
      return fakeRunner((job) => {
        walk(ctx, job.key, "LOCAL_DONE");
        return output("succeeded");
      });
    });
    expect(events(s).find((e) => e.step === "settle")?.msg).toBe("the queue refused the LOCAL_DONE settlement: unknown_lease");
  });

  it("STOP in the middle of a job lets it finish, leases nothing more, then parks", async () => {
    const s = setup();
    s.deps.config = { ...s.config, maxConcurrentJobs: 1 };
    const result = await loopCrew(s, (ctx) => {
      seed(ctx, "K1");
      seed(ctx, "K2");
      return fakeRunner((job) => {
        touchStop(s);
        walk(ctx, job.key, "LOCAL_DONE");
        return output("succeeded");
      });
    });
    expect(result).toMatchObject({ reason: "stop-file" });
    const after = newLedger(s.config.nightDir, s.clock);
    expect(after.items("done").map((i) => i.key)).toEqual(["K1"]);
    expect(after.items("queued").map((i) => i.key)).toEqual(["K2"]);
  });

  it("an abort in the middle of a job leaves the state and the lease for the next start", async () => {
    const s = setup();
    const lock = createOwnedLock();
    const result = await loopCrew(s, (ctx) => {
      seed(ctx, "K1");
      return fakeRunner(async (job) => {
        await lock.acquire(job.key);
        ctx.store.setState(job.key, "WORKTREE_READY");
        ctx.store.setState(job.key, "FIXING");
        s.abort.abort();
        return output("failed", "interrupted");
      }, lock);
    });
    expect(result).toMatchObject({ exitCode: 0, reason: "signal" });
    expect(lock.holder()).toBeUndefined();
    expect(events(s).find((e) => e.step === "interrupted")?.msg).toContain("interrupted at FIXING");
    // The lease was never settled, so the next start finds the job where it was.
    const again = setup({ once: true }, s.root);
    const seen: string[] = [];
    await loopCrew(again, (ctx) => {
      return fakeRunner((job) => {
        seen.push(`${job.key}@${ctx.store.get(job.key)?.state}`);
        walk(ctx, job.key, "LOCAL_DONE");
        return output("succeeded");
      });
    });
    expect(seen).toEqual(["K1@FIXING"]);
  });

  it("an abort that makes the run throw is not an abandon either", async () => {
    const s = setup();
    let state: string | undefined;
    await loopCrew(s, (ctx) => {
      seed(ctx, "K1", "FIXING");
      return fakeRunner((job) => {
        s.abort.abort();
        state = ctx.store.get(job.key)?.state;
        throw new Error("aborted");
      });
    });
    expect(state).toBe("FIXING");
    expect(count(s, "incident")).toBe(0);
  });

  it("lets only one job into fix + check at a time (the Fixer lock), while two jobs run", async () => {
    const s = setup({ once: true });
    const lock = createOwnedLock();
    const order: string[] = [];
    const gates = new Map<string, () => void>();
    const done = loopCrew(s, (ctx) => {
      seed(ctx, "K1");
      seed(ctx, "K2");
      return fakeRunner(async (job) => {
        await lock.acquire(job.key);
        order.push(`in ${job.key}`);
        await new Promise<void>((resolve) => gates.set(job.key, resolve));
        order.push(`out ${job.key}`);
        lock.release(job.key);
        walk(ctx, job.key, "LOCAL_DONE");
        return output("succeeded");
      }, lock);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(order).toEqual(["in K1"]);
    gates.get("K1")?.();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(order).toEqual(["in K1", "out K1", "in K2"]);
    gates.get("K2")?.();
    await done;
    expect(order).toEqual(["in K1", "out K1", "in K2", "out K2"]);
  });
});

// ---- the pipelined job loop (M7) -------------------------------------------------------------

function pause(ms = 50): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A promise the test opens when it wants a job's run to go on. */
function gate(): { opened: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** Walks a job through the label-only states, from wherever it is, to `last`. */
function publishWalk(ctx: CrewContext, key: string, last: JobState): void {
  const path: JobState[] = ["WORKTREE_READY", "FIXING", "FIXED", "TESTED", "REVIEWED", "PUSHED", "PR_OPEN", "SONAR_PENDING", "GATE_PASSED", "LABELLED"];
  for (const state of path.slice(0, path.indexOf(last) + 1)) {
    const at = ctx.store.get(key)?.state ?? "TRIAGED";
    // A job in RETRY goes straight to FIXING: its worktree is reused and its state left alone.
    const due = at === "RETRY" ? state !== "WORKTREE_READY" : JOB_STATES.indexOf(at) <= JOB_STATES.indexOf(state);
    if (due) ctx.store.setState(key, state);
  }
}

describe("the pipelined job loop", () => {
  it("a job waiting in sonar does not stop another job from fixing, and the tick does not wait for it", async () => {
    const s = setup();
    const lock = createOwnedLock();
    const waiting = gate();
    const order: string[] = [];
    let seen: CrewContext | undefined;
    const done = loopCrew(s, (ctx) => {
      seen = ctx;
      seed(ctx, "K1");
      seed(ctx, "K2");
      return fakeRunner(async (job) => {
        await lock.acquire(job.key);
        order.push(`${job.key} fix`);
        lock.release(job.key);
        if (job.key === "K1") {
          order.push("K1 waits for sonar");
          await waiting.opened;
          order.push("K1 done");
        }
        walk(ctx, job.key, "LOCAL_DONE");
        return output("succeeded");
      }, lock);
    });
    await pause();
    expect(order).toEqual(["K1 fix", "K1 waits for sonar", "K2 fix"]);
    expect(seen?.store.get("K2")?.state).toBe("LOCAL_DONE");
    expect(seen?.store.get("K1")?.state).toBe("CLAIMED");
    waiting.open();
    await pause();
    s.abort.abort();
    expect(await done).toMatchObject({ reason: "signal" });
    expect(order.at(-1)).toBe("K1 done");
    expect(newLedger(s.config.nightDir, s.clock).items("done").map((i) => i.key).sort((a, b) => a.localeCompare(b))).toEqual(["K1", "K2"]);
  });

  it("refills a slot the moment a job ends, without waiting for the next tick", async () => {
    const s = setup();
    s.deps.config = { ...s.config, maxConcurrentJobs: 1 };
    const gates = new Map<string, ReturnType<typeof gate>>([["K1", gate()], ["K2", gate()], ["K3", gate()]]);
    let calls: string[] = [];
    const done = loopCrew(s, (ctx) => {
      seed(ctx, "K1");
      seed(ctx, "K2");
      seed(ctx, "K3");
      const fake = fakeRunner(async (job) => {
        await gates.get(job.key)?.opened;
        walk(ctx, job.key, "LOCAL_DONE");
        return output("succeeded");
      });
      calls = fake.calls;
      return fake;
    });
    await pause();
    expect(calls).toEqual(["K1"]); // one slot
    gates.get("K1")?.open();
    await pause();
    expect(calls).toEqual(["K1", "K2"]); // no clock advance, so no tick: the slot refilled itself
    gates.get("K2")?.open();
    gates.get("K3")?.open();
    await pause();
    expect(calls).toEqual(["K1", "K2", "K3"]);
    s.abort.abort();
    await done;
  });

  it("does not refill a slot in --once mode: one pass of the loop is one batch", async () => {
    const s = setup({ once: true });
    s.deps.config = { ...s.config, maxConcurrentJobs: 1 };
    const done = loopCrew(s, (ctx) => {
      seed(ctx, "K1");
      seed(ctx, "K2");
      return fakeRunner((job) => {
        walk(ctx, job.key, "LOCAL_DONE");
        return output("succeeded");
      });
    });
    await done;
    const after = newLedger(s.config.nightDir, s.clock);
    expect(after.items("done").map((i) => i.key)).toEqual(["K1"]);
    expect(after.items("queued").map((i) => i.key)).toEqual(["K2"]);
  });

  it("PR cap: a PR needs a slot from the lease on, so jobs in flight finish and no new job is leased (logged once)", async () => {
    const s = setup({ mode: "label-only", maxPrs: 1 });
    const first = gate();
    let calls: string[] = [];
    let seen: CrewContext | undefined;
    const done = loopCrew(s, (ctx) => {
      seen = ctx;
      seed(ctx, "K1");
      seed(ctx, "K2");
      seed(ctx, "K3");
      const fake = fakeRunner(async (job) => {
        await first.opened;
        ctx.store.patch(job.key, { prNumber: 9 });
        walk(ctx, job.key, "ABANDONED", "stopped for the test");
        return output("succeeded");
      });
      calls = fake.calls;
      return fake;
    });
    await pause();
    expect(calls).toEqual(["K1"]); // K1 holds the only PR slot although it has no PR yet
    first.open();
    await pause();
    expect(seen?.store.get("K1")?.prNumber).toBe(9);
    expect(calls).toEqual(["K1"]); // its PR counts now: still capped
    await s.clock.advance(5000);
    expect(calls).toEqual(["K1"]);
    expect(events(s).filter((e) => e.step === "pr-cap")).toHaveLength(1);
    expect(events(s).find((e) => e.step === "pr-cap")?.msg).toContain("pr-cap reached (1 PRs a night)");
    s.abort.abort();
    await done;
    expect(newLedger(s.config.nightDir, s.clock).items("queued").map((i) => i.key)).toEqual(["K2", "K3"]);
  });

  it("PR cap: a job that already has its PR is still leased and finishes, even ahead of an older queue item", async () => {
    const s = setup({ mode: "label-only", maxPrs: 1, once: true });
    let calls: string[] = [];
    await loopCrew(s, (ctx) => {
      seed(ctx, "K2");
      seed(ctx, "K1", "FIXING");
      ctx.store.patch("K1", { prNumber: 3 });
      const fake = fakeRunner((job) => {
        walk(ctx, job.key, "ABANDONED", "x");
        return output("succeeded");
      });
      calls = fake.calls;
      return fake;
    });
    expect(calls).toEqual(["K1"]);
    expect(newLedger(s.config.nightDir, s.clock).items("queued").map((i) => i.key)).toEqual(["K2"]);
  });

  it("has no PR cap in local mode", async () => {
    const s = setup({ once: true, maxPrs: 0 });
    const calls: string[] = [];
    await loopCrew(s, (ctx) => {
      seed(ctx, "K1");
      return fakeRunner((job) => {
        calls.push(job.key);
        walk(ctx, job.key, "LOCAL_DONE");
        return output("succeeded");
      });
    });
    expect(calls).toEqual(["K1"]);
    expect(count(s, "pr-cap")).toBe(0);
  });

  it("STOP with two jobs in flight lets both finish, leases nothing more, then parks", async () => {
    const s = setup();
    const gates = new Map<string, ReturnType<typeof gate>>([["K1", gate()], ["K2", gate()]]);
    let calls: string[] = [];
    const done = loopCrew(s, (ctx) => {
      seed(ctx, "K1");
      seed(ctx, "K2");
      seed(ctx, "K3");
      const fake = fakeRunner(async (job) => {
        await gates.get(job.key)?.opened;
        walk(ctx, job.key, "LOCAL_DONE");
        return output("succeeded");
      });
      calls = fake.calls;
      return fake;
    });
    await pause();
    expect(calls).toEqual(["K1", "K2"]);
    touchStop(s);
    await s.clock.advance(5000); // the loop wakes, sees STOP and parks, but waits for the jobs in flight
    gates.get("K1")?.open();
    gates.get("K2")?.open();
    expect(await done).toMatchObject({ reason: "stop-file" });
    const after = newLedger(s.config.nightDir, s.clock);
    expect(after.items("done").map((i) => i.key).sort((a, b) => a.localeCompare(b))).toEqual(["K1", "K2"]);
    expect(after.items("queued").map((i) => i.key)).toEqual(["K3"]);
    expect(calls).toEqual(["K1", "K2"]);
  });

  it("--max-hours: the time limit parks the loop like STOP, logs the limit and ends the night", async () => {
    const s = setup({ maxRunMs: 2 * HOUR });
    let ticks = 0;
    const done = startCrew({ ...s.deps, tick: async () => void (ticks += 1) });
    await boot(s);
    const deadline = new Date(s.clock.now() + 2 * HOUR).toISOString();
    await s.clock.advance(2 * HOUR - 5000);
    const before = ticks;
    expect(count(s, "stop")).toBe(0);
    await s.clock.advance(5000);
    expect(await done).toMatchObject({ exitCode: 0, reason: "time-limit" });
    expect(ticks).toBe(before);
    expect(events(s).filter((e) => e.step === "time-limit").map((e) => e.msg)).toEqual([
      `stops by itself at ${deadline} (2 h after this start); the jobs in flight finish first`,
      "time limit reached: no new jobs; the jobs in flight finish",
    ]);
    expect(lines(s).at(-1)).toContain("crew stopped (time-limit)");
    expect(readNight(s).endedAt).toBeDefined();
    expect(s.clock.pending()).toBe(0);
  });

  it("--max-hours: no limit is logged without it", async () => {
    const s = setup({ once: true });
    await startCrew(s.deps);
    expect(count(s, "time-limit")).toBe(0);
  });

  it("--max-hours with two jobs in flight lets both finish, leases nothing more, then parks", async () => {
    const s = setup({ maxRunMs: HOUR });
    const gates = new Map<string, ReturnType<typeof gate>>([["K1", gate()], ["K2", gate()]]);
    let calls: string[] = [];
    const done = loopCrew(s, (ctx) => {
      seed(ctx, "K1");
      seed(ctx, "K2");
      seed(ctx, "K3");
      const fake = fakeRunner(async (job) => {
        await gates.get(job.key)?.opened;
        walk(ctx, job.key, "LOCAL_DONE");
        return output("succeeded");
      });
      calls = fake.calls;
      return fake;
    });
    await pause();
    expect(calls).toEqual(["K1", "K2"]);
    await s.clock.advance(HOUR); // the limit passes: the loop parks, but waits for the jobs in flight
    gates.get("K1")?.open();
    await pause();
    expect(calls).toEqual(["K1", "K2"]); // K1's free slot is not refilled
    gates.get("K2")?.open();
    expect(await done).toMatchObject({ reason: "time-limit" });
    const after = newLedger(s.config.nightDir, s.clock);
    expect(after.items("done").map((i) => i.key).sort((a, b) => a.localeCompare(b))).toEqual(["K1", "K2"]);
    expect(after.items("queued").map((i) => i.key)).toEqual(["K3"]);
  });

  it("Ctrl+C with two jobs in flight interrupts both and keeps their leases for the next start", async () => {
    const s = setup();
    const hold = gate();
    const done = loopCrew(s, (ctx) => {
      seed(ctx, "K1");
      seed(ctx, "K2");
      return fakeRunner(async () => {
        await hold.opened;
        return output("failed", "interrupted");
      });
    });
    await pause();
    s.abort.abort();
    hold.open();
    expect(await done).toMatchObject({ reason: "signal" });
    expect(count(s, "interrupted")).toBe(2);
    expect(newLedger(s.config.nightDir, s.clock).items("done")).toEqual([]);
  });

  it("a remote retry is a new run, not an ending; LABELLED counts as a success for the breaker", async () => {
    const s = setup({ once: true });
    const states: Array<string | undefined> = [];
    const ended: string[] = [];
    await loopCrew(s, (ctx) => {
      seed(ctx, "K1");
      const jobEnded = ctx.jobEnded.bind(ctx);
      ctx.jobEnded = (key, state) => {
        ended.push(`${key}:${state}`);
        jobEnded(key, state);
      };
      return fakeRunner((job) => {
        states.push(ctx.store.get(job.key)?.state);
        if (states.length === 1) {
          publishWalk(ctx, job.key, "SONAR_PENDING");
          ctx.store.setState(job.key, "RETRY", { remoteFeedback: ["r line 1: m"] });
        } else {
          publishWalk(ctx, job.key, "LABELLED");
        }
        return output("succeeded");
      });
    });
    expect(states).toEqual(["CLAIMED", "RETRY"]);
    expect(ended).toEqual(["K1:LABELLED"]);
    expect(events(s).filter((e) => e.step === "retry").map((e) => e.msg)).toHaveLength(1);
    expect(newLedger(s.config.nightDir, s.clock).items("done").map((i) => i.key)).toEqual(["K1"]);
  });

  it("a run that fails while the job waits in RETRY is abandoned like any failed run", async () => {
    const s = setup({ once: true });
    await loopCrew(s, (ctx) => {
      seed(ctx, "K1");
      return fakeRunner((job) => {
        publishWalk(ctx, job.key, "SONAR_PENDING");
        ctx.store.setState(job.key, "RETRY");
        return output("failed", "job_worktree: boom");
      });
    });
    expect(abandoned.at(-1)).toEqual(["K1", "the workflow failed: job_worktree: boom"]);
  });

  it("stops leasing while the breaker is paused, and the jobs left stay queued", async () => {
    const s = setup();
    s.deps.config = { ...s.config, maxConcurrentJobs: 1 };
    const done = loopCrew(s, (ctx) => {
      for (const key of ["K1", "K2", "K3", "K4"]) seed(ctx, key);
      return fakeRunner((job) => {
        walk(ctx, job.key, "ABANDONED", "bad");
        return output("succeeded");
      });
    });
    await pause();
    s.abort.abort();
    await done;
    expect(count(s, "trip")).toBe(1);
    expect(newLedger(s.config.nightDir, s.clock).items("queued").map((i) => i.key)).toEqual(["K4"]);
  });

  it("logs a failing lease or a failing job instead of dying", async () => {
    const s = setup({ once: true });
    await loopCrew(s, (ctx) => {
      seed(ctx, "K1");
      ctx.jobEnded = () => {
        throw new Error("breaker broke");
      };
      return fakeRunner((job) => {
        walk(ctx, job.key, "LOCAL_DONE");
        return output("succeeded");
      });
    });
    expect(events(s).map((e) => e.msg)).toContain("the job loop failed: breaker broke");
    const again = setup({ once: true });
    await loopCrew(again, (ctx) => {
      ctx.ledger.lease = () => {
        throw new Error("db locked");
      };
      return fakeRunner(() => output("succeeded"));
    });
    expect(events(again).map((e) => e.msg)).toContain("could not lease a job: db locked");
  });
});

// ---- jobs in flight while the crew drains (the M7 review bug) --------------------------------

function longJob(s: Setup, hold: ReturnType<typeof gate>) {
  return loopCrew(s, (ctx) => {
    seed(ctx, "K1");
    return fakeRunner(async (job) => {
      await hold.opened;
      walk(ctx, job.key, "LOCAL_DONE");
      return output("succeeded");
    });
  });
}

function heartbeats(s: Setup): number {
  return events(s).filter((e) => e.step === "heartbeat").length;
}

describe("the drain keeps the timers running", () => {
  it("--once: a job that outlives the lease still settles ok, and the heartbeat goes on while it runs", async () => {
    const s = setup({ once: true });
    const hold = gate();
    const done = longJob(s, hold);
    await pause();
    // The loop has returned (--once), so the crew is draining: 7 minutes pass, more than leaseVisibilityMs (5).
    for (let minute = 0; minute < 7; minute += 1) await s.clock.advance(MIN);
    expect(heartbeats(s)).toBeGreaterThanOrEqual(1);
    hold.open();
    expect(await done).toMatchObject({ exitCode: 0, reason: "once" });
    expect(events(s).filter((e) => e.step === "settle" || e.step === "lease-lost")).toEqual([]);
    expect(newLedger(s.config.nightDir, s.clock).items("done").map((i) => i.key)).toEqual(["K1"]);
    expect(s.clock.pending()).toBe(0); // the timers stopped once the drain was over
  });

  it("STOP with a job in flight: the job settles ok past the lease, and the heartbeat goes on", async () => {
    const s = setup();
    const hold = gate();
    const done = longJob(s, hold);
    await pause();
    touchStop(s);
    await s.clock.advance(s.config.pollMs); // the loop wakes, sees STOP and starts draining
    const before = heartbeats(s);
    for (let minute = 0; minute < 11; minute += 1) await s.clock.advance(MIN);
    expect(heartbeats(s)).toBeGreaterThan(before);
    hold.open();
    expect(await done).toMatchObject({ reason: "stop-file" });
    expect(events(s).filter((e) => e.step === "settle" || e.step === "lease-lost")).toEqual([]);
    expect(newLedger(s.config.nightDir, s.clock).items("done").map((i) => i.key)).toEqual(["K1"]);
  });

  it("an abort interrupts the jobs in flight, and the drain ends", async () => {
    const s = setup();
    const hold = gate();
    const done = longJob(s, hold);
    await pause();
    s.abort.abort();
    hold.open();
    expect(await done).toMatchObject({ reason: "signal" });
  });
});

describe("the master watch timer", () => {
  it("runs every masterWatchMs in merge mode", async () => {
    const s = setup({ mode: "merge" });
    let calls = 0;
    const running = startCrew({ ...s.deps, masterWatch: () => { calls += 1; return Promise.resolve(); } });
    await pause();
    await s.clock.advance(2 * MIN);
    expect(calls).toBe(1);
    await s.clock.advance(2 * MIN);
    expect(calls).toBe(2);
    s.abort.abort();
    await running;
  });

  it("never runs outside merge mode, and a failing watch is logged, not fatal", async () => {
    const local = setup();
    let calls = 0;
    const running = startCrew({ ...local.deps, masterWatch: () => { calls += 1; return Promise.resolve(); } });
    await pause();
    await local.clock.advance(5 * MIN);
    expect(calls).toBe(0);
    local.abort.abort();
    await running;
    const merge = setup({ mode: "merge" });
    const failing = startCrew({ ...merge.deps, masterWatch: () => Promise.reject(new Error("gh is down")) });
    await pause();
    await merge.clock.advance(2 * MIN);
    merge.abort.abort();
    expect(await failing).toMatchObject({ exitCode: 0 });
    expect(events(merge).map((e) => e.msg)).toContain("failed: gh is down");
  });
});

describe("a refused resume of the merge", () => {
  const indeterminate = output("failed", `tool job_merge ${INDETERMINATE_MARKER}`);

  it("is handed to resolveIndeterminate, and the job it ends settles the queue", async () => {
    const s = setup({ once: true });
    const resolved: string[] = [];
    await loopCrew(s, (ctx) => {
      seed(ctx, "K1");
      return {
        ...fakeRunner(() => indeterminate),
        resolveIndeterminate: (key) => {
          resolved.push(key);
          return Promise.resolve(ctx.store.setState(key, "ABANDONED", { reason: "pr-closed" }));
        },
      };
    });
    expect(resolved).toEqual(["K1"]);
    expect(abandoned).toEqual([]);
    expect(newLedger(s.config.nightDir, s.clock).items("failed").map((i) => i.key)).toEqual(["K1"]);
  });

  it("falls back to the ordinary abandon when the job never reached a merge", async () => {
    const s = setup({ once: true });
    await loopCrew(s, (ctx) => {
      seed(ctx, "K1");
      return { ...fakeRunner(() => indeterminate), resolveIndeterminate: () => Promise.resolve(undefined) };
    });
    expect(abandoned).toEqual([["K1", "a step's external effect is indeterminate: tool job_merge is started; its external effect is indeterminate"]]);
  });
});
