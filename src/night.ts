import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localDate } from "./clock.ts";
import type { Clock } from "./clock.ts";

export const NIGHT_FILE = "night.json";

/** One night's run. `runs/<date>/` uses `date`, the night's start date, even past midnight. */
export type Night = { date: string; startedAt: number; endedAt?: number };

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

/** Marks the night finished. Only a clean stop calls this, never a crash. */
export function endNight(options: { nightDir: string; clock: Clock }): Night {
  const { nightDir, clock } = options;
  const night = readNight(nightDir);
  if (night === undefined) throw new Error("no night to end");
  const ended: Night = { ...night, endedAt: clock.now() };
  writeNight(nightDir, ended);
  return ended;
}
