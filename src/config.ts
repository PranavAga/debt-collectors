import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const MODES = ["local", "label-only", "merge"] as const;
export const FIXERS = ["tirion", "stub"] as const;
export const DEFAULT_CONFIG_PATH = "config/night.config.json";
export const MIN_MODEL_TIMEOUT_MS = 900_000;
export const DEFAULT_MASTER_WATCH_MS = 120_000;

export type Mode = (typeof MODES)[number];
export type FixerKind = (typeof FIXERS)[number];

export type NightConfig = {
  readonly mode: Mode;
  readonly fixer: FixerKind;
  /** Run one pass of the loop, then stop cleanly (`--once`). */
  readonly once: boolean;
  /** Boot, run one Scout scan, then stop cleanly (`--scout-only`). */
  readonly scoutOnly: boolean;
  readonly repo: string;
  readonly baseBranch: string;
  /** Prefix of every fix branch (`night/` in the night, `plug/` in the plug test). */
  readonly branchPrefix: string;
  /** Job workflows running at once (the Fixer lock still lets one job fix and check at a time). */
  readonly maxConcurrentJobs: number;
  /** The stub Fixer: how long it pretends to work. */
  readonly stub: { readonly delayMs: number };
  readonly targetDir: string;
  readonly worktreeDir: string;
  readonly nightDir: string;
  readonly runsDir: string;
  readonly sonar: { readonly host: string; readonly organization: string; readonly project: string };
  readonly allowlist: readonly string[];
  readonly protectedPaths: readonly string[];
  /** Rules Scout records as refused and never fixes. */
  readonly reportOnlyRules: readonly string[];
  /** A fix may add at most this many lines (amendment 17). */
  readonly maxAddedLines: number;
  /** Model triage calls per scan. */
  readonly triagePerScan: number;
  /** Scout stops triaging once the queue holds this many items. */
  readonly maxQueued: number;
  /** Lines of code shown on each side of the issue's line. */
  readonly snippetRadius: number;
  readonly maxPrsPerNight: number;
  /** Fix attempts per issue (kept in the job store). */
  readonly maxFixAttempts: number;
  /** Queue attempts per item: a crash budget, separate from the fix attempts. */
  readonly queueMaxAttempts: number;
  readonly leaseVisibilityMs: number;
  readonly leaseRenewMs: number;
  readonly heartbeatMs: number;
  readonly rescanMs: number;
  /** How often the crew looks at the base branch's CI and gate (`merge` mode only). */
  readonly masterWatchMs: number;
  readonly pollMs: number;
  /** How long the `sonar` step waits for a PR's checks and gate before it gives up (the PR stays open). */
  readonly sonarWaitMs: number;
  /** An unfinished night older than this is not continued (amendment 9). */
  readonly nightMaxMs: number;
  /**
   * How long this start of the crew may run (`--max-hours`): then it stops by itself as a STOP file
   * would (no new job; the jobs in flight finish). Counted from this start, not from the night's.
   * Unset: no limit.
   */
  readonly maxRunMs?: number;
  readonly breaker: { readonly threshold: number; readonly pauseMs: number };
  readonly model: { readonly baseUrl: string; readonly model: string; readonly timeoutMs: number };
  readonly tirion: {
    /** Path to `tirion.exe`; when unset the Fixer looks in `%LOCALAPPDATA%\Programs\tirion`, then on PATH. */
    readonly exe?: string;
    readonly providerProfile: string;
    readonly baseModel: string;
    readonly numCtx: number;
    /** Tirion's own `--timeout`, in seconds. */
    readonly timeoutSec: number;
    /** Tirion's `--max-model-requests`. */
    readonly maxModelRequests: number;
    /** How long to wait before rerunning a Tirion that found the provider unreachable (exit 75). */
    readonly backoffMs: number;
    /** Exit-75 reruns in a row before the Fixer gives up for now. */
    readonly maxBackoffs: number;
  };
  /** The git identity of the crew's commits, so a machine without `user.name` / `user.email` still commits. */
  readonly commitAuthor: { readonly name: string; readonly email: string };
};

/** Values from the command line. They replace the file's values before validation. */
export type ConfigOverrides = { mode?: string; fixer?: string; once?: boolean; scoutOnly?: boolean; maxPrs?: number; maxRunMs?: number };
export type CliOptions = { configPath?: string; overrides: ConfigOverrides };

type RawConfig = Record<string, unknown>;

export class ConfigError extends Error {
  readonly errors: readonly string[];

  constructor(errors: readonly string[]) {
    super(`invalid configuration:\n${errors.map((e) => ` - ${e}`).join("\n")}`);
    this.name = "ConfigError";
    this.errors = errors;
  }
}

function isRecord(value: unknown): value is RawConfig {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function lookup(raw: RawConfig, path: string): unknown {
  let current: unknown = raw;
  for (const part of path.split(".")) {
    if (!isRecord(current)) return undefined;
    current = current[part];
  }
  return current;
}

function problem(value: unknown, expected: string): string {
  return value === undefined ? "is missing" : `must be ${expected}`;
}

/** Reads typed fields from the raw JSON and remembers every bad one. */
function createReader(raw: RawConfig) {
  const errors: string[] = [];
  const fail = (path: string, message: string): void => {
    errors.push(`${path}: ${message}`);
  };

  function str(path: string): string {
    const value = lookup(raw, path);
    if (typeof value === "string" && value.trim() !== "") return value;
    fail(path, problem(value, "a non-empty string"));
    return "";
  }

  function optStr(path: string): string | undefined {
    const value = lookup(raw, path);
    if (value === undefined) return undefined;
    return str(path);
  }

  function int(path: string, min: number): number {
    const value = lookup(raw, path);
    if (typeof value === "number" && Number.isInteger(value) && value >= min) return value;
    fail(path, problem(value, `an integer >= ${min}`));
    return min;
  }

  /** Like `int`, but a missing value stays `undefined`. */
  function optInt(path: string, min: number): number | undefined {
    return lookup(raw, path) === undefined ? undefined : int(path, min);
  }

  /** Like `int`, but a missing value is `fallback`. */
  function intOr(path: string, min: number, fallback: number): number {
    return lookup(raw, path) === undefined ? fallback : int(path, min);
  }

  function strs(path: string): string[] {
    const value = lookup(raw, path);
    const ok =
      Array.isArray(value) && value.every((v) => typeof v === "string" && v.trim() !== "");
    if (ok) return value as string[];
    fail(path, problem(value, "a list of non-empty strings"));
    return [];
  }

  function oneOf<T extends string>(path: string, allowed: readonly T[]): T {
    const value = lookup(raw, path);
    const match = allowed.find((candidate) => candidate === value);
    if (match !== undefined) return match;
    fail(path, `${problem(value, `one of ${allowed.join(", ")}`)}${describe(value)}`);
    return allowed[0];
  }

  return { errors, fail, str, optStr, int, optInt, intOr, strs, oneOf };
}

function describe(value: unknown): string {
  return typeof value === "string" ? ` (got "${value}")` : "";
}

type Reader = ReturnType<typeof createReader>;

function readTimings(r: Reader) {
  const maxRunMs = r.optInt("maxRunMs", 1000);
  return {
    ...(maxRunMs === undefined ? {} : { maxRunMs }),
    leaseVisibilityMs: r.int("leaseVisibilityMs", 1000),
    leaseRenewMs: r.int("leaseRenewMs", 1000),
    heartbeatMs: r.int("heartbeatMs", 1000),
    rescanMs: r.int("rescanMs", 1000),
    masterWatchMs: r.intOr("masterWatchMs", 1000, DEFAULT_MASTER_WATCH_MS),
    pollMs: r.int("pollMs", 1),
    sonarWaitMs: r.int("sonarWaitMs", 1000),
    nightMaxMs: r.int("nightMaxMs", 1000),
  };
}

function readPaths(r: Reader, root: string) {
  return {
    targetDir: resolve(root, r.str("targetDir")),
    worktreeDir: resolve(root, r.str("worktreeDir")),
    nightDir: resolve(root, r.str("nightDir")),
    runsDir: resolve(root, r.str("runsDir")),
  };
}

function readServices(r: Reader) {
  const exe = r.optStr("tirion.exe");
  return {
    sonar: {
      host: r.str("sonar.host"),
      organization: r.str("sonar.organization"),
      project: r.str("sonar.project"),
    },
    breaker: { threshold: r.int("breaker.threshold", 1), pauseMs: r.int("breaker.pauseMs", 0) },
    model: {
      baseUrl: r.str("model.baseUrl"),
      model: r.str("model.model"),
      // A call can wait behind a running Tirion fix, so a short timeout would fail it for nothing.
      timeoutMs: r.int("model.timeoutMs", MIN_MODEL_TIMEOUT_MS),
    },
    tirion: {
      ...(exe === undefined ? {} : { exe }),
      providerProfile: r.str("tirion.providerProfile"),
      baseModel: r.str("tirion.baseModel"),
      numCtx: r.int("tirion.numCtx", 1),
      timeoutSec: r.int("tirion.timeoutSec", 1),
      maxModelRequests: r.int("tirion.maxModelRequests", 1),
      backoffMs: r.int("tirion.backoffMs", 0),
      maxBackoffs: r.int("tirion.maxBackoffs", 1),
    },
    commitAuthor: { name: r.str("commitAuthor.name"), email: r.str("commitAuthor.email") },
  };
}

function buildConfig(r: Reader, root: string, flags: { once: boolean; scoutOnly: boolean }): NightConfig {
  return {
    mode: r.oneOf("mode", MODES),
    fixer: r.oneOf("fixer", FIXERS),
    ...flags,
    repo: r.str("repo"),
    baseBranch: r.str("baseBranch"),
    branchPrefix: r.str("branchPrefix"),
    maxConcurrentJobs: r.int("maxConcurrentJobs", 1),
    stub: { delayMs: r.int("stub.delayMs", 0) },
    ...readPaths(r, root),
    allowlist: r.strs("allowlist"),
    protectedPaths: r.strs("protectedPaths"),
    reportOnlyRules: r.strs("reportOnlyRules"),
    maxAddedLines: r.int("maxAddedLines", 1),
    triagePerScan: r.int("triagePerScan", 1),
    maxQueued: r.int("maxQueued", 1),
    snippetRadius: r.int("snippetRadius", 1),
    maxPrsPerNight: r.int("maxPrsPerNight", 0),
    maxFixAttempts: r.int("maxFixAttempts", 1),
    queueMaxAttempts: r.int("queueMaxAttempts", 1),
    ...readTimings(r),
    ...readServices(r),
  };
}

/** Checks that span fields. The stub fixer must never be able to push (amendment 5). */
function crossChecks(merged: RawConfig, config: NightConfig, fieldsOk: boolean): string[] {
  const errors: string[] = [];
  if (merged["fixer"] === "stub" && merged["mode"] !== "local") {
    errors.push(`fixer: "stub" is only allowed with mode "local" (got mode ${describeMode(merged["mode"])})`);
  }
  if (fieldsOk && config.leaseRenewMs >= config.leaseVisibilityMs) {
    errors.push("leaseRenewMs: must be smaller than leaseVisibilityMs");
  }
  const overlap = fieldsOk ? config.reportOnlyRules.filter((rule) => config.allowlist.includes(rule)) : [];
  if (overlap.length > 0) errors.push(`reportOnlyRules: ${overlap.join(", ")} is also on the allowlist`);
  return errors;
}

function describeMode(mode: unknown): string {
  return typeof mode === "string" ? `"${mode}"` : "missing";
}

function readJsonFile(path: string): RawConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new ConfigError([`cannot read ${path}: ${errorMessage(error)}`]);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ConfigError([`${path} is not valid JSON: ${errorMessage(error)}`]);
  }
  if (!isRecord(parsed)) throw new ConfigError([`${path} must hold a JSON object`]);
  return parsed;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function definedOverrides(overrides: ConfigOverrides): RawConfig {
  const result: RawConfig = {};
  if (overrides.mode !== undefined) result["mode"] = overrides.mode;
  if (overrides.fixer !== undefined) result["fixer"] = overrides.fixer;
  if (overrides.maxPrs !== undefined) result["maxPrsPerNight"] = overrides.maxPrs;
  if (overrides.maxRunMs !== undefined) result["maxRunMs"] = overrides.maxRunMs;
  return result;
}

/**
 * Reads and validates the config file. Relative paths resolve against `root`, which defaults to the
 * current directory (`npm run night` always runs in the repo root), whichever folder the config file
 * sits in. Throws a ConfigError that lists every bad field.
 */
export function loadConfig(
  path: string,
  overrides: ConfigOverrides = {},
  root: string = process.cwd(),
): NightConfig {
  const merged: RawConfig = { ...readJsonFile(path), ...definedOverrides(overrides) };
  const reader = createReader(merged);
  const config = buildConfig(reader, root, { once: overrides.once === true, scoutOnly: overrides.scoutOnly === true });
  const fieldsOk = reader.errors.length === 0;
  const errors = [...reader.errors, ...crossChecks(merged, config, fieldsOk)];
  if (errors.length > 0) throw new ConfigError(errors);
  return config;
}

type ValueFlag = "mode" | "fixer" | "configPath" | "maxPrs" | "maxHours";

const VALUE_FLAGS: ReadonlyMap<string, ValueFlag> = new Map([
  ["--mode", "mode"],
  ["--fixer", "fixer"],
  ["--config", "configPath"],
  ["--max-prs", "maxPrs"],
  ["--max-hours", "maxHours"],
]);

const WHOLE_NUMBER = /^\d{1,9}$/;
/** Hours, whole or with up to 3 decimals: `8`, `7.5`, `0.05`. */
const HOURS = /^\d{1,4}(\.\d{1,3})?$/;
const HOUR_MS = 3_600_000;

function splitFlag(arg: string): [string, string | undefined] {
  const eq = arg.indexOf("=");
  if (!arg.startsWith("--") || eq < 0) return [arg, undefined];
  return [arg.slice(0, eq), arg.slice(eq + 1)];
}

function takeValue(args: string[]): string | undefined {
  const next = args[0];
  if (next === undefined || next.startsWith("--")) return undefined;
  return args.shift();
}

/** `--max-prs` takes a whole number (0 included: the night opens no PR). */
function readMaxPrs(text: string | undefined, errors: string[]): number | undefined {
  if (text === undefined) return undefined;
  if (WHOLE_NUMBER.test(text)) return Number(text);
  errors.push(`--max-prs must be a whole number (got "${text}")`);
  return undefined;
}

/** `--max-hours` takes a number of hours above 0, and becomes `maxRunMs`. */
function readMaxHours(text: string | undefined, errors: string[]): number | undefined {
  if (text === undefined) return undefined;
  const ms = HOURS.test(text) ? Math.round(Number(text) * HOUR_MS) : 0;
  if (ms >= 1000) return ms;
  errors.push(`--max-hours must be a number of hours above 0, such as 8 or 7.5 (got "${text}")`);
  return undefined;
}

/** Turns `--mode local --once` style arguments into overrides. Lists every bad argument. */
export function parseArgs(argv: readonly string[]): CliOptions {
  const errors: string[] = [];
  const found: { mode?: string; fixer?: string; configPath?: string; maxPrs?: string; maxHours?: string; once?: boolean; scoutOnly?: boolean } = {};
  const args = [...argv];
  while (args.length > 0) {
    const [name, inline] = splitFlag(args.shift() ?? "");
    const key = VALUE_FLAGS.get(name);
    if (name === "--once") {
      found.once = true;
    } else if (name === "--scout-only") {
      found.scoutOnly = true;
    } else if (key === undefined) {
      errors.push(`unknown argument: ${name}`);
    } else {
      const value = inline ?? takeValue(args);
      if (value === undefined) errors.push(`${name} needs a value`);
      else found[key] = value;
    }
  }
  const { configPath, maxPrs: maxPrsText, maxHours: maxHoursText, ...overrides } = found;
  const maxPrs = readMaxPrs(maxPrsText, errors);
  const maxRunMs = readMaxHours(maxHoursText, errors);
  if (errors.length > 0) throw new ConfigError(errors);
  return {
    ...(configPath === undefined ? {} : { configPath }),
    overrides: { ...overrides, ...(maxPrs === undefined ? {} : { maxPrs }), ...(maxRunMs === undefined ? {} : { maxRunMs }) },
  };
}
