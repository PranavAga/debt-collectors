import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { systemClock } from "./clock.ts";
import type { Clock } from "./clock.ts";
import { writeMorningReport } from "./clerk.ts";
import { ConfigError, DEFAULT_CONFIG_PATH, loadConfig } from "./config.ts";
import type { NightConfig } from "./config.ts";
import { createLocalProvider, createModelPort } from "./models.ts";
import type { ModelProvider } from "@future-agi/omega-core";
import { readNight } from "./night.ts";
import type { Measures } from "./night.ts";
import { buildReportData, jobsOfNight, parseRunLog, resolveNight } from "./report-data.ts";
import { REPORT_MEASURES, createSonar } from "./sonar.ts";
import type { FetchFn } from "./sonar.ts";
import { readJobsReadOnly } from "./state.ts";
import type { Job } from "./state.ts";

export const REPORT_FILE = "MORNING_REPORT.md";
export const MEASURES_AFTER_FILE = "measures-after.json";

const DATE_FORMAT = /^\d{4}-\d{2}-\d{2}$/;

export type ReportOptions = { date?: string; configPath?: string; refresh: boolean; noModel: boolean };

/** The injectable ports: tests pass fakes, the script passes the real ones. */
export type ReportEnv = {
  cwd: string;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  clock?: Clock;
  fetch?: FetchFn;
  provider?: ModelProvider;
  /** Read from `process.env` when absent. Sent to SonarQube as a bearer token; optional. */
  sonarToken?: string;
};

type ValueFlag = "date" | "configPath";

const VALUE_FLAGS: ReadonlyMap<string, ValueFlag> = new Map([
  ["--date", "date"],
  ["--config", "configPath"],
]);

function takeValue(args: string[]): string | undefined {
  const next = args[0];
  if (next === undefined || next.startsWith("--")) return undefined;
  return args.shift();
}

/** Turns `--date 2026-12-19 --refresh` style arguments into options. Lists every bad argument. */
export function parseReportArgs(argv: readonly string[]): ReportOptions {
  const errors: string[] = [];
  const found: { date?: string; configPath?: string } = {};
  let refresh = false;
  let noModel = false;
  const args = [...argv];
  while (args.length > 0) {
    const arg = args.shift() ?? "";
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = eq < 0 ? arg : arg.slice(0, eq);
    const key = VALUE_FLAGS.get(name);
    if (name === "--refresh") refresh = true;
    else if (name === "--no-model") noModel = true;
    else if (key === undefined) errors.push(`unknown argument: ${name}`);
    else {
      const value = eq < 0 ? takeValue(args) : arg.slice(eq + 1);
      if (value === undefined || value === "") errors.push(`${name} needs a value`);
      else found[key] = value;
    }
  }
  if (found.date !== undefined && !DATE_FORMAT.test(found.date)) errors.push(`--date must look like YYYY-MM-DD (got "${found.date}")`);
  if (errors.length > 0) throw new ConfigError(errors);
  return { ...found, refresh, noModel };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The newest `runs/<YYYY-MM-DD>` folder. */
function newestNight(runsDir: string): string | undefined {
  if (!existsSync(runsDir)) return undefined;
  const dates = readdirSync(runsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && DATE_FORMAT.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  return dates.at(-1);
}

// ---- the "after" measures ------------------------------------------------------------------------

function readStoredMeasures(path: string): Measures | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    const measures = typeof parsed === "object" && parsed !== null ? (parsed as { measures?: unknown }).measures : undefined;
    if (typeof measures !== "object" || measures === null) return undefined;
    const numbers = Object.entries(measures).filter((entry): entry is [string, number] => typeof entry[1] === "number");
    return numbers.length === 0 ? undefined : Object.fromEntries(numbers);
  } catch {
    return undefined;
  }
}

async function takeMeasures(config: NightConfig, env: ReportEnv): Promise<Measures> {
  const token = env.sonarToken ?? process.env["SONAR_TOKEN"];
  const clock = env.clock ?? systemClock;
  const sonar = createSonar({ fetch: env.fetch ?? fetch, ...config.sonar, ...(token === undefined || token === "" ? {} : { token }), clock });
  return sonar.measures(REPORT_MEASURES, config.baseBranch);
}

/**
 * The numbers after the night. A rerun reuses `measures-after.json`, so the report stays stable;
 * `--refresh` takes them again. When SonarQube cannot answer they are unavailable (or the file's, on a
 * refresh): never invented.
 */
async function measuresAfter(config: NightConfig, env: ReportEnv, nightRuns: string, refresh: boolean): Promise<Measures | undefined> {
  const path = join(nightRuns, MEASURES_AFTER_FILE);
  const stored = readStoredMeasures(path);
  if (stored !== undefined && !refresh) return stored;
  try {
    const measures = await takeMeasures(config, env);
    if (Object.keys(measures).length === 0) throw new Error("SonarQube has no values for the measures");
    writeFileSync(path, JSON.stringify({ takenAt: new Date((env.clock ?? systemClock).now()).toISOString(), measures }, null, 2));
    return measures;
  } catch (error) {
    env.stderr(`report: could not read the "after" measures from SonarQube (${describeError(error)}); ${stored === undefined ? "they are unavailable" : "keeping the earlier ones"}`);
    return stored;
  }
}

// ---- the run -------------------------------------------------------------------------------------

type NightFolder = { date: string; dir: string };

function findNight(config: NightConfig, options: ReportOptions): NightFolder | undefined {
  const date = options.date ?? newestNight(config.runsDir);
  return date === undefined ? undefined : { date, dir: join(config.runsDir, date) };
}

/**
 * Writes `runs/<date>/MORNING_REPORT.md` (and `measures-after.json`) and prints the path. Exit codes:
 * 0 written, 1 usage or configuration error, 2 the night's files are missing. Nothing else is written.
 */
export async function runReport(argv: readonly string[], env: ReportEnv): Promise<0 | 1 | 2> {
  let options: ReportOptions;
  let config: NightConfig;
  try {
    options = parseReportArgs(argv);
    config = loadConfig(resolve(env.cwd, options.configPath ?? DEFAULT_CONFIG_PATH), {}, env.cwd);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    for (const line of error.errors) env.stderr(`report: ${line}`);
    return 1;
  }
  const night = findNight(config, options);
  const logPath = night === undefined ? undefined : join(night.dir, "run.jsonl");
  const jobsPath = join(config.nightDir, "jobs.sqlite");
  if (night === undefined || logPath === undefined || !existsSync(logPath) || !existsSync(jobsPath)) {
    env.stderr(`report: the night's files are missing (${night === undefined ? `no night in ${config.runsDir}` : `${logPath ?? ""} and ${jobsPath} must both exist`})`);
    return 2;
  }
  const log = parseRunLog(readFileSync(logPath, "utf8"));
  const theNight = resolveNight(night.date, readNight(config.nightDir), log.events);
  let jobs: Job[];
  try {
    jobs = jobsOfNight(readJobsReadOnly(jobsPath), theNight, log.events);
  } catch (error) {
    env.stderr(`report: cannot read ${jobsPath}: ${describeError(error)}`);
    return 2;
  }
  const after = await measuresAfter(config, env, night.dir, options.refresh);
  const data = buildReportData({ repo: config.repo, jobs, log, night: theNight, worktreeDir: config.worktreeDir, ...(theNight.measuresBefore === undefined ? {} : { measuresBefore: theNight.measuresBefore }), ...(after === undefined ? {} : { measuresAfter: after }) });
  const ask = options.noModel ? undefined : createModelPort(env.provider ?? createLocalProvider(config.model));
  const path = join(night.dir, REPORT_FILE);
  writeFileSync(path, await writeMorningReport(data, ask, (line) => env.stderr(line)));
  env.stdout(path);
  return 0;
}

// `npm run report` runs this file; importing it (the tests) does not.
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  process.exitCode = await runReport(process.argv.slice(2), { cwd: process.cwd(), stdout: (line) => console.log(line), stderr: (line) => console.error(line) });
}
