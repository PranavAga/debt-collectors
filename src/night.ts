import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localDate } from "./clock.ts";
import type { Clock } from "./clock.ts";
import type { Mode } from "./config.ts";

export const NIGHT_FILE = "night.json";

/** One night's run. `runs/<date>/` uses `date`, the night's start date, even past midnight. */
export type Night = {
  date: string;
  startedAt: number;
  endedAt?: number;
  /** Set by the `master` watch when master went red: the crew labels instead of merging (kept across a restart). */
  modeOverride?: "label-only";
  /** The head SHA of the newest green master run the watch has seen. */
  lastGreenSha?: string;
  /** The master runs the watch has handled (newest last), so a restart does not count one twice. */
  handledRuns?: number[];
  /** The base branch's measures when the night began (best effort; the Morning Report's "before"). */
  measuresBefore?: Measures;
};

/** SonarQube measures by metric key; a metric SonarQube had no value for is absent. */
export type Measures = Readonly<Record<string, number>>;

const MAX_HANDLED_RUNS = 50;

/** `expired` is the unfinished night that was too old to continue (amendment 9). */
export type NightStart = { night: Night; resumed: boolean; expired?: Night };

function isNight(value: unknown): value is Night {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v["date"] === "string" && typeof v["startedAt"] === "number";
}

export function readNight(nightDir: string): Night | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(nightDir, NIGHT_FILE), "utf8"));
    return isNight(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function writeNight(nightDir: string, night: Night): void {
  mkdirSync(nightDir, { recursive: true });
  const path = join(nightDir, NIGHT_FILE);
  const temp = `${path}.tmp`;
  writeFileSync(temp, JSON.stringify(night, null, 2));
  renameSync(temp, path);
}

/**
 * Starts a night, or continues the unfinished one: a night with no `endedAt` is kept, with its
 * date and `runs/<date>/` folder (amendment 6), unless it started more than `maxMs` ago: then it
 * is reported as `expired` and a new night replaces it (amendment 9).
 */
export function beginNight(options: { nightDir: string; clock: Clock; maxMs: number }): NightStart {
  const { nightDir, clock, maxMs } = options;
  const existing = readNight(nightDir);
  const startedAt = clock.now();
  const unfinished = existing !== undefined && existing.endedAt === undefined;
  if (unfinished && startedAt - existing.startedAt <= maxMs) {
    return { night: existing, resumed: true };
  }
  const night: Night = { date: localDate(startedAt), startedAt };
  writeNight(nightDir, night);
  return unfinished ? { night, resumed: false, expired: existing } : { night, resumed: false };
}

/** What the crew actually does: `merge` mode becomes `label-only` once the `master` watch has gone red. */
export function effectiveMode(config: { mode: Mode; nightDir: string }): Mode {
  if (config.mode !== "merge") return config.mode;
  return readNight(config.nightDir)?.modeOverride ?? config.mode;
}

/** The watch's durable state, written into the night file. A night that has ended or was never begun is left alone. */
export type WatchPatch = { modeOverride?: "label-only"; lastGreenSha?: string; handledRun?: number };

export function recordWatch(nightDir: string, patch: WatchPatch): Night {
  const night = readNight(nightDir);
  if (night === undefined) throw new Error("no night to record the master watch in");
  const handled = patch.handledRun === undefined ? night.handledRuns : [...(night.handledRuns ?? []), patch.handledRun].slice(-MAX_HANDLED_RUNS);
  const next: Night = {
    ...night,
    ...(patch.modeOverride === undefined ? {} : { modeOverride: patch.modeOverride }),
    ...(patch.lastGreenSha === undefined ? {} : { lastGreenSha: patch.lastGreenSha }),
    ...(handled === undefined ? {} : { handledRuns: handled }),
  };
  writeNight(nightDir, next);
  return next;
}

/** Stores the measures taken when the night began. */
export function recordMeasuresBefore(nightDir: string, measures: Measures): Night {
  const night = readNight(nightDir);
  if (night === undefined) throw new Error("no night to record measures in");
  const next: Night = { ...night, measuresBefore: measures };
  writeNight(nightDir, next);
  return next;
}

/** Marks the night finished. Only a clean stop calls this, never a crash. */
export function endNight(options: { nightDir: string; clock: Clock }): Night {
  const { nightDir, clock } = options;
  const night = readNight(nightDir);
  if (night === undefined) throw new Error("no night to end");
  const ended: Night = { ...night, endedAt: clock.now() };
  writeNight(nightDir, ended);
  return ended;
}
