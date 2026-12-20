import { readFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { GLOBAL_NAMES, PARSE_NAMES, bareCallIndexes, countBareCalls } from "./bare-calls.ts";
import type { NightConfig } from "./config.ts";
import { addedLineCount, changedPaths, diff } from "./git.ts";
import type { CommandRunner, RunResult } from "./proc.ts";
import type { Job } from "./state.ts";

export const CHECK_NAMES = ["scope", "size", "whitespace", "eslint", "tsc", "jest", "counts", "line"] as const;
export type CheckName = (typeof CHECK_NAMES)[number];

/** Per-check time limits, in milliseconds. */
export const TIMEOUTS = { eslint: 120_000, tsc: 180_000, jest: 600_000, report: 120_000 } as const;
export const MAX_ERROR_LINES = 40;
export const S7773 = "typescript:S7773";
export const ESLINT_PREFIX = "external_eslint_repo:";

const NODE = "node";
const ESLINT_BIN = "node_modules/eslint/bin/eslint.js";
const TSC_BIN = "node_modules/typescript/bin/tsc";
const JEST_BIN = "node_modules/jest/bin/jest.js";
const REPORT_SCRIPT = "scripts/sonar-eslint-report.js";

export type CheckEvidence = { check: CheckName; ok: boolean; ms: number; lines: string[] };

export type Certificate = {
  verdict: "pass" | "fail";
  failedCheck?: CheckName;
  /** One entry per check that ran, in order; the last one is the failure when the verdict is `fail`. */
  evidence: CheckEvidence[];
  /** Suites that failed once and passed on the rerun. */
  flakySuites: string[];
  /** Milliseconds per check that ran. */
  timings: Record<string, number>;
  /** Lines the fix adds to the target file, as the size check counted them. */
  addedLines?: number;
};

export type LocalChecksInput = {
  /** The worktree. */
  wt: string;
  job: Pick<Job, "rule" | "file" | "line" | "baseCounts">;
  baseSha: string;
  /** The whitespace-insensitive diff the Fixer captured before prettier. */
  rawDiff: string;
  run: CommandRunner;
  /** Where reports go: `<nightDir>/checks/<key>-a<N>/`, never inside the worktree. */
  checksDir: string;
  config: Pick<NightConfig, "maxAddedLines" | "allowlist">;
};

type Verdict = { ok: boolean; lines: string[]; flaky?: string[]; addedLines?: number };

function pass(flaky?: string[]): Verdict {
  return { ok: true, lines: [], ...(flaky === undefined ? {} : { flaky }) };
}

function fail(...lines: string[]): Verdict {
  return { ok: false, lines };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nonEmptyLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "");
}

/** `--silent` output is plain, but eslint and jest colour their text when they think a terminal is there. */
function stripAnsi(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\u001b" && text[i + 1] === "[") {
      i += 2;
      while (i < text.length && !/[A-Za-z]/.test(text[i] ?? "")) i += 1;
    } else {
      out += text[i];
    }
  }
  return out;
}

// ---- rule counts -----------------------------------------------------------------------------

export type EslintMessage = { ruleId: string | null; line?: number; message?: string };
export type RuleReport = { counts: Record<string, number>; messages: EslintMessage[] };

function parseReport(json: string): EslintMessage[] {
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed)) throw new Error("the eslint report is not a list");
  const messages: EslintMessage[] = [];
  for (const entry of parsed as Array<{ messages?: EslintMessage[] }>) messages.push(...(entry.messages ?? []));
  return messages;
}

function readTarget(wt: string, file: string): string {
  return readFileSync(join(wt, file), "utf8");
}

function countsFor(allowlist: readonly string[], messages: readonly EslintMessage[], text: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const rule of allowlist) {
    if (rule === S7773) {
      counts[rule] = countBareCalls(text, GLOBAL_NAMES);
    } else {
      const ruleId = rule.startsWith(ESLINT_PREFIX) ? rule.slice(ESLINT_PREFIX.length) : rule;
      counts[rule] = messages.filter((message) => message.ruleId === ruleId).length;
    }
  }
  return counts;
}

export type CountOptions = {
  wt: string;
  file: string;
  allowlist: readonly string[];
  run: CommandRunner;
  /** Where the report is written. */
  outFile: string;
};

/**
 * The file's count for every allowlisted rule: the ESLint rules from `sonar-eslint-report.js`, S7773
 * by scanning the text. Throws when the report script does not finish.
 */
export async function countRules(options: CountOptions): Promise<RuleReport> {
  const { wt, file, allowlist, run, outFile } = options;
  const result = await run(NODE, [REPORT_SCRIPT, outFile, file], { cwd: wt, timeoutMs: TIMEOUTS.report });
  if (result.status !== "exited" || result.code !== 0) {
    throw new Error(`rule report failed: ${describeRun(result)}`);
  }
  const messages = parseReport(readFileSync(outFile, "utf8"));
  return { counts: countsFor(allowlist, messages, readTarget(wt, file)), messages };
}

function describeRun(result: RunResult): string {
  if (result.status === "timeout") return `timed out after ${result.timeoutMs} ms`;
  if (result.status === "spawn-error") return result.message;
  const text = stripAnsi(`${result.stderr}\n${result.stdout}`);
  return `exit ${result.code}: ${nonEmptyLines(text).slice(0, 3).join(" | ")}`;
}

// ---- the checks ------------------------------------------------------------------------------

type Ctx = { input: LocalChecksInput; report: () => Promise<RuleReport> };

async function scopeCheck({ input }: Ctx): Promise<Verdict> {
  const paths = await changedPaths(input.run, input.wt, input.baseSha);
  const [only] = paths;
  if (paths.length === 1 && only === input.job.file) return pass();
  const found = paths.length === 0 ? "nothing changed against the base" : `changed: ${paths.join(", ")}`;
  return fail(found, `exactly ${input.job.file} may change`);
}

async function sizeCheck({ input }: Ctx): Promise<Verdict> {
  const added = await addedLineCount(input.run, input.wt, { baseSha: input.baseSha, file: input.job.file });
  const max = input.config.maxAddedLines;
  return added <= max ? { ...pass(), addedLines: added } : fail(`${added} added lines; at most ${max} are allowed`);
}

/** The blob hashes on `index …` lines differ between the Fixer's diff and the committed one. */
function withoutIndexLines(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !line.startsWith("index "))
    .join("\n")
    .trim();
}

async function whitespaceCheck({ input }: Ctx): Promise<Verdict> {
  const now = await diff(input.run, input.wt, { baseSha: input.baseSha, ignoreWhitespace: true, file: input.job.file });
  if (withoutIndexLines(now) === withoutIndexLines(input.rawDiff)) return pass();
  return fail("the change differs from the Fixer's own, beyond whitespace (prettier or something else edited it)");
}

function problemLines(output: string, pattern: RegExp): string[] {
  const lines = nonEmptyLines(stripAnsi(output));
  const problems = lines.filter((line) => pattern.test(line));
  return problems.length > 0 ? problems : lines;
}

/** Runs a node tool in the worktree and turns anything but exit 0 into a failure with its useful lines. */
async function runTool(ctx: Ctx, args: string[], timeoutMs: number, pattern: RegExp): Promise<Verdict> {
  const { input } = ctx;
  const result = await input.run(NODE, args, { cwd: input.wt, timeoutMs });
  if (result.status === "exited" && result.code === 0) return pass();
  if (result.status !== "exited") return fail(describeRun(result));
  return fail(...problemLines(`${result.stdout}\n${result.stderr}`, pattern));
}

function eslintCheck(ctx: Ctx): Promise<Verdict> {
  return runTool(ctx, [ESLINT_BIN, ctx.input.job.file], TIMEOUTS.eslint, /^\s*\d+:\d+\s/);
}

function tscCheck(ctx: Ctx): Promise<Verdict> {
  return runTool(ctx, [TSC_BIN, "--noEmit", "-p", "tsconfig.eslint.json"], TIMEOUTS.tsc, /error TS\d+/);
}

type JestSuite = { name: string; status: string; message?: string };
type JestRun = { suites: JestSuite[]; exit: RunResult };

async function runJest(ctx: Ctx, outFile: string, selector: string[]): Promise<JestRun | Verdict> {
  const { input } = ctx;
  const args = [JEST_BIN, "--silent", ...selector, "--json", "--outputFile", outFile];
  const exit = await input.run(NODE, args, { cwd: input.wt, timeoutMs: TIMEOUTS.jest });
  if (exit.status !== "exited") return fail(describeRun(exit));
  if (exit.code === 0) return { suites: [], exit };
  let parsed: { testResults?: JestSuite[] };
  try {
    parsed = JSON.parse(readFileSync(outFile, "utf8")) as { testResults?: JestSuite[] };
  } catch {
    return fail(`jest ${describeRun(exit)}`, "and wrote no readable report");
  }
  return { suites: parsed.testResults ?? [], exit };
}

function failedSuites(run: JestRun): JestSuite[] {
  return run.suites.filter((suite) => suite.status === "failed");
}

function jestFailureLines(run: JestRun): string[] {
  const lines = failedSuites(run).flatMap((suite) => [`FAIL ${suite.name}`, ...nonEmptyLines(stripAnsi(suite.message ?? ""))]);
  return lines.length > 0 ? lines : [`jest ${describeRun(run.exit)}`];
}

function isVerdict(value: JestRun | Verdict): value is Verdict {
  return "ok" in value;
}

/** A suite as the repo knows it (`src/a.test.ts`, forward slashes), so the record does not depend on where the worktree was. */
function worktreeRelative(wt: string, name: string): string {
  const path = relative(wt, name);
  const inside = path !== "" && !path.startsWith("..") && !isAbsolute(path);
  return (inside ? path : name).split("\\").join("/");
}

/** Related tests; suites that fail are rerun once, and a pass on the rerun makes them flaky, not failed. */
async function jestCheck(ctx: Ctx): Promise<Verdict> {
  const first = await runJest(ctx, join(ctx.input.checksDir, "jest.json"), ["--findRelatedTests", ctx.input.job.file]);
  if (isVerdict(first)) return first;
  const failed = failedSuites(first);
  if (first.exit.status === "exited" && first.exit.code === 0) return pass();
  if (failed.length === 0) return fail(...jestFailureLines(first));
  const names = failed.map((suite) => suite.name);
  const second = await runJest(ctx, join(ctx.input.checksDir, "jest-rerun.json"), ["--runTestsByPath", ...names]);
  if (isVerdict(second)) return second;
  if (second.exit.status === "exited" && second.exit.code === 0) return pass(names.map((name) => worktreeRelative(ctx.input.wt, name)));
  return fail(...jestFailureLines(second));
}

async function countsCheck(ctx: Ctx): Promise<Verdict> {
  const { job, config } = ctx.input;
  const before = job.baseCounts;
  if (before === undefined) return fail("the job has no stored base counts to compare with");
  const { counts } = await ctx.report();
  const worse = config.allowlist.filter((rule) => (counts[rule] ?? 0) > (before[rule] ?? 0));
  if (worse.length === 0) return pass();
  return fail(...worse.map((rule) => `${rule}: ${before[rule] ?? 0} before, ${counts[rule] ?? 0} after`));
}

function lineText(text: string, line: number): string {
  const found = text.split("\n")[line - 1] ?? "";
  return found.endsWith("\r") ? found.slice(0, -1) : found;
}

async function lineCheck(ctx: Ctx): Promise<Verdict> {
  const { job, wt } = ctx.input;
  if (job.rule === S7773) {
    const text = lineText(readTarget(wt, job.file), job.line);
    return bareCallIndexes(text, PARSE_NAMES).length === 0 ? pass() : fail(`line ${job.line} still has a bare call: ${text.trim()}`);
  }
  const ruleId = job.rule.startsWith(ESLINT_PREFIX) ? job.rule.slice(ESLINT_PREFIX.length) : job.rule;
  const { messages } = await ctx.report();
  const hits = messages.filter((message) => message.ruleId === ruleId && message.line === job.line);
  if (hits.length === 0) return pass();
  return fail(...hits.map((hit) => `line ${job.line} still reports ${ruleId}: ${hit.message ?? ""}`.trim()));
}

const CHECKS: ReadonlyArray<readonly [CheckName, (ctx: Ctx) => Promise<Verdict>]> = [
  ["scope", scopeCheck],
  ["size", sizeCheck],
  ["whitespace", whitespaceCheck],
  ["eslint", eslintCheck],
  ["tsc", tscCheck],
  ["jest", jestCheck],
  ["counts", countsCheck],
  ["line", lineCheck],
];

async function runCheck(name: CheckName, check: (ctx: Ctx) => Promise<Verdict>, ctx: Ctx): Promise<CheckEvidence & { flaky: string[]; addedLines?: number }> {
  const started = performance.now();
  let verdict: Verdict;
  try {
    verdict = await check(ctx);
  } catch (error) {
    verdict = fail(`${name} could not run: ${describeError(error)}`);
  }
  const ms = Math.round(performance.now() - started);
  return { check: name, ok: verdict.ok, ms, lines: verdict.lines, flaky: verdict.flaky ?? [], ...(verdict.addedLines === undefined ? {} : { addedLines: verdict.addedLines }) };
}

/** One rule report per run, shared by the count check and the target-line check. */
function memoReport(input: LocalChecksInput): () => Promise<RuleReport> {
  let report: Promise<RuleReport> | undefined;
  return () => {
    report ??= countRules({
      wt: input.wt,
      file: input.job.file,
      allowlist: input.config.allowlist,
      run: input.run,
      outFile: join(input.checksDir, "report.json"),
    });
    return report;
  };
}

/**
 * The Gatekeeper's local checks, cheapest first; the first failure stops the run. Plain code: it
 * ignores the Fixer's exit code and report, and never edits the worktree.
 */
export async function localChecks(input: LocalChecksInput): Promise<Certificate> {
  const ctx: Ctx = { input, report: memoReport(input) };
  const evidence: CheckEvidence[] = [];
  const timings: Record<string, number> = {};
  let flakySuites: string[] = [];
  let addedLines: number | undefined;
  for (const [name, check] of CHECKS) {
    const { flaky, addedLines: counted, ...entry } = await runCheck(name, check, ctx);
    evidence.push(entry);
    timings[name] = entry.ms;
    flakySuites = [...flakySuites, ...flaky];
    addedLines ??= counted;
    if (!entry.ok) return { verdict: "fail", failedCheck: name, evidence, flakySuites, timings };
  }
  return { verdict: "pass", evidence, flakySuites, timings, ...(addedLines === undefined ? {} : { addedLines }) };
}

/** The failing check's useful lines (eslint messages, tsc errors, jest failures), at most 40: the retry prompt's feedback. */
export function errorLines(cert: Certificate): string[] {
  const failed = cert.evidence.find((entry) => !entry.ok);
  if (failed === undefined) return [];
  return failed.lines.slice(0, MAX_ERROR_LINES);
}
