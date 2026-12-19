import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { JsonObject } from "@future-agi/omega-core";
import type { NightConfig } from "./config.ts";
import type { Ledger } from "./ledger.ts";
import type { Logger } from "./log.ts";
import type { AskJson, AskResult, JsonAgent } from "./models.ts";
import type { CommandRunner, RunResult } from "./proc.ts";
import type { Sonar, SonarIssue } from "./sonar.ts";
import { isTerminal } from "./state.ts";
import type { JobStore, NewJob } from "./state.ts";

export const TRIAGE_PROMPT_PATH = resolve(import.meta.dirname, "../prompts/scout-triage.md");

const TEST_SUFFIX = ".test.ts";
const FETCH_TIMEOUT_MS = 120_000;
const LIST_TIMEOUT_MS = 60_000;
const SHOW_TIMEOUT_MS = 30_000;
/** A triage answer is about 40-80 tokens with thinking off; far more means thinking is on by mistake. */
const MAX_EXPECTED_TOKENS = 500;
/** The schema enforces it (Ollama's grammar honours `maxLength`); a longer `reason` is an invalid answer. */
export const MAX_REASON_CHARS = 200;

const TRIAGE_SCHEMA: JsonObject = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["SAFE", "SKIP"] },
    reason: { type: "string", maxLength: MAX_REASON_CHARS },
    est_lines: { type: "integer", minimum: 0 },
  },
  required: ["verdict", "reason", "est_lines"],
  additionalProperties: false,
};

export type Verdict = { verdict: "SAFE" | "SKIP"; reason: string; est_lines: number };

export type SkipReason =
  | "not-allowlisted"
  | "test-file"
  | "protected-path"
  | "no-test-file"
  | "isnan-isfinite"
  | "already-attempted"
  | "file-busy"
  | "stale-line";

/** `permanent` skips are written to the job store; the others are only logged and tried again next scan. */
export type FilterResult = { ok: true } | { skip: SkipReason; permanent: boolean };

export type FilterContext = {
  config: Pick<NightConfig, "allowlist" | "protectedPaths" | "sonar">;
  /** Every file at `origin/<baseBranch>` (one `git ls-tree`). */
  files: ReadonlySet<string>;
  store: JobStore;
  /** Files that already have an issue queued in this scan. */
  busyFiles: ReadonlySet<string>;
  /** The file's text at `origin/<baseBranch>`; `undefined` when it is not there. */
  read: (file: string) => Promise<string | undefined>;
};

export type ScanGate = { busy: boolean };

export type ScoutPorts = {
  sonar: Sonar;
  run: CommandRunner;
  ask: AskJson;
  /** The triage instructions (`prompts/scout-triage.md`). */
  prompt: string;
};

export type ScanDeps = ScoutPorts & {
  config: Pick<
    NightConfig,
    | "allowlist"
    | "reportOnlyRules"
    | "protectedPaths"
    | "baseBranch"
    | "targetDir"
    | "triagePerScan"
    | "maxQueued"
    | "snippetRadius"
    | "maxAddedLines"
    | "sonar"
  >;
  logger: Logger;
  store: JobStore;
  ledger: Ledger;
  gate: ScanGate;
};

export type ScanSummary = {
  seen: number;
  queued: number;
  recovered: number;
  skipped: Record<string, number>;
  deferred: Record<string, number>;
  triageCalls: number;
  triageMs: number;
};

export function loadTriagePrompt(path: string = TRIAGE_PROMPT_PATH): string {
  return readFileSync(path, "utf8");
}

/** The file path of an issue: its component without the `<project>:` prefix. */
export function issueFile(issue: SonarIssue, project: string): string {
  const prefix = `${project}:`;
  return issue.component.startsWith(prefix) ? issue.component.slice(prefix.length) : issue.component;
}

/** Lines of a text, without line breaks and without the empty piece after a final one. */
function fileLines(text: string): string[] {
  const lines = text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** The lines within `radius` of `line`, numbered; the issue's own line is marked with `>`. */
export function snippet(text: string, line: number, radius: number): string {
  const lines = fileLines(text);
  const first = Math.max(1, line - radius);
  const last = Math.min(lines.length, line + radius);
  const width = String(last).length;
  const out: string[] = [];
  for (let n = first; n <= last; n += 1) {
    out.push(`${n === line ? ">" : " "} ${String(n).padStart(width)} | ${lines[n - 1]}`);
  }
  return out.join("\n");
}

function siblingTest(file: string): string {
  const dot = file.lastIndexOf(".");
  return `${dot < 0 ? file : file.slice(0, dot)}${TEST_SUFFIX}`;
}

function isProtected(file: string, protectedPaths: readonly string[]): boolean {
  return protectedPaths.some((entry) => file.startsWith(entry) || file.includes(`/${entry}`));
}

function namesIsNanOrIsFinite(issue: SonarIssue): boolean {
  return issue.rule === "typescript:S7773" && (issue.message.includes("isNaN") || issue.message.includes("isFinite"));
}

/**
 * A plain `parseInt`/`parseFloat` issue is safe by code, not by the model: a live 9b run skipped one
 * ("does not apply here") and the skip stuck. The hard filters already removed `isNaN`/`isFinite`.
 */
function isPlainParse(issue: SonarIssue): boolean {
  return issue.rule === "typescript:S7773" && (issue.message.includes("parseInt") || issue.message.includes("parseFloat"));
}

function permanent(skip: SkipReason): FilterResult {
  return { skip, permanent: true };
}

function transient(skip: SkipReason): FilterResult {
  return { skip, permanent: false };
}

function staticCheck(issue: SonarIssue, file: string, ctx: FilterContext): FilterResult | undefined {
  if (!ctx.config.allowlist.includes(issue.rule)) return permanent("not-allowlisted");
  if (file.endsWith(TEST_SUFFIX)) return permanent("test-file");
  if (isProtected(file, ctx.config.protectedPaths)) return permanent("protected-path");
  if (!ctx.files.has(siblingTest(file))) return permanent("no-test-file");
  if (namesIsNanOrIsFinite(issue)) return permanent("isnan-isfinite");
  return undefined;
}

function liveCheck(issue: SonarIssue, file: string, ctx: FilterContext): FilterResult | undefined {
  const known = ctx.store.get(issue.key);
  // A job still in DISCOVERED was cut short by a crash: it is triaged again.
  if (known !== undefined && known.state !== "DISCOVERED") return transient("already-attempted");
  const otherLive = ctx.store.byFile(file).some((job) => job.key !== issue.key && !isTerminal(job.state));
  return ctx.busyFiles.has(file) || otherLive ? transient("file-busy") : undefined;
}

async function isStale(issue: SonarIssue, file: string, ctx: FilterContext): Promise<boolean> {
  const text = await ctx.read(file);
  if (text === undefined || issue.line === undefined) return true;
  return issue.line < 1 || issue.line > fileLines(text).length;
}

/** The checks that keep an issue away from the model, in a fixed order. */
export async function hardFilter(issue: SonarIssue, ctx: FilterContext): Promise<FilterResult> {
  const file = issueFile(issue, ctx.config.sonar.project);
  const found = staticCheck(issue, file, ctx) ?? liveCheck(issue, file, ctx);
  if (found !== undefined) return found;
  return (await isStale(issue, file, ctx)) ? transient("stale-line") : { ok: true };
}

function validateVerdict(raw: unknown): Verdict | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const { verdict, reason, est_lines: estLines } = record;
  if (Object.keys(record).length !== 3) return undefined;
  if (verdict !== "SAFE" && verdict !== "SKIP") return undefined;
  if (typeof reason !== "string" || reason.length > MAX_REASON_CHARS) return undefined;
  if (typeof estLines !== "number" || !Number.isInteger(estLines) || estLines < 0) return undefined;
  return { verdict, reason, est_lines: estLines };
}

export type TriageDeps = { ask: AskJson; sonar: Pick<Sonar, "ruleName">; prompt: string };
type TriageIssue = Pick<NewJob, "rule" | "file" | "line" | "message">;

/** Asks the model whether one issue is a mechanical, no-behaviour-change fix. */
export async function triage(issue: TriageIssue, code: string, deps: TriageDeps): Promise<AskResult<Verdict>> {
  const name = await deps.sonar.ruleName(issue.rule).catch(() => issue.rule);
  const input = [
    `Rule: ${issue.rule}`,
    `Rule name: ${name}`,
    `Message: ${issue.message}`,
    `File: ${issue.file}`,
    `Line: ${issue.line}`,
    "Code:",
    code,
  ].join("\n");
  const agent: JsonAgent = { name: "scout", instructions: deps.prompt, schema: TRIAGE_SCHEMA };
  return deps.ask(agent, input, validateVerdict);
}

type Tally = {
  queued: number;
  calls: number;
  ms: number;
  skipped: Record<string, number>;
  deferred: Record<string, number>;
  modelDown: boolean;
};

type Pass = {
  deps: ScanDeps;
  ctx: FilterContext;
  busyFiles: Set<string>;
  tally: Tally;
};

function bump(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

/** Groups the model's free-text skip reasons under one name in the summary. */
function bucket(reason: string): string {
  return reason.startsWith("triage:") ? "triage-skip" : reason;
}

function describeCounts(counts: Record<string, number>): string {
  const parts = Object.entries(counts).map(([name, n]) => `${name}=${n}`);
  return parts.length === 0 ? "none" : parts.join(" ");
}

function failed(command: string, result: RunResult): string {
  if (result.status === "exited") return `git ${command} exited ${result.code}: ${result.stderr.trim()}`;
  return `git ${command} ${result.status === "timeout" ? `timed out after ${result.timeoutMs} ms` : result.message}`;
}

async function git(deps: ScanDeps, args: readonly string[], timeoutMs: number): Promise<RunResult> {
  return deps.run("git", args, { cwd: deps.config.targetDir, timeoutMs });
}

async function gitText(deps: ScanDeps, args: readonly string[], timeoutMs: number): Promise<string> {
  const result = await git(deps, args, timeoutMs);
  if (result.status !== "exited" || result.code !== 0) throw new Error(failed(args.join(" "), result));
  return result.stdout;
}

/** Fetches the base branch once, lists its files in one call, and reads files with `git show`. */
async function openFileView(deps: ScanDeps): Promise<Pick<FilterContext, "files" | "read">> {
  const ref = `origin/${deps.config.baseBranch}`;
  await gitText(deps, ["fetch", "origin", deps.config.baseBranch], FETCH_TIMEOUT_MS);
  const listing = await gitText(deps, ["-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", ref], LIST_TIMEOUT_MS);
  const files = new Set(fileLines(listing).filter((name) => name !== ""));
  const cache = new Map<string, Promise<string | undefined>>();
  async function show(file: string): Promise<string | undefined> {
    const result = await git(deps, ["show", `${ref}:${file}`], SHOW_TIMEOUT_MS);
    return result.status === "exited" && result.code === 0 ? result.stdout : undefined;
  }
  function read(file: string): Promise<string | undefined> {
    let text = cache.get(file);
    if (text === undefined) {
      text = show(file);
      cache.set(file, text);
    }
    return text;
  }
  return { files, read };
}

function toJob(issue: SonarIssue, project: string): NewJob {
  return { key: issue.key, rule: issue.rule, file: issueFile(issue, project), line: issue.line ?? 0, message: issue.message };
}

function queuePayload(job: NewJob): Record<string, string | number> {
  return { key: job.key, rule: job.rule, file: job.file, line: job.line, message: job.message };
}

/** Writes a SKIPPED job, unless the store already holds a settled one for the key (never revived, never twice). */
function recordSkip(pass: Pass, job: NewJob, reason: string): void {
  const { store } = pass.deps;
  const known = store.get(job.key);
  if (known !== undefined && known.state !== "DISCOVERED") {
    bump(pass.tally.deferred, "already-attempted");
    return;
  }
  store.upsert(job);
  store.setState(job.key, "SKIPPED", { reason });
  bump(pass.tally.skipped, bucket(reason));
}

/** Amendment 7 recovery: a TRIAGED job missing from the queue is queued again; `enqueue` dedups the rest. */
function requeueTriaged(deps: ScanDeps): number {
  let recovered = 0;
  for (const job of deps.store.list({ states: ["TRIAGED"] })) {
    if (!deps.ledger.enqueue(job.key, queuePayload(job)).deduped) recovered += 1;
  }
  if (recovered > 0) deps.logger.event("scout", undefined, "recover", `${recovered} TRIAGED job(s) put back in the queue`);
  return recovered;
}

function recordRefused(pass: Pass, issues: readonly SonarIssue[]): void {
  for (const issue of issues) recordSkip(pass, toJob(issue, pass.deps.config.sonar.project), "refused-rule");
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function sortIssues(issues: readonly SonarIssue[], allowlist: readonly string[], project: string): SonarIssue[] {
  return [...issues].sort(
    (a, b) =>
      allowlist.indexOf(a.rule) - allowlist.indexOf(b.rule) ||
      compareText(issueFile(a, project), issueFile(b, project)) ||
      (a.line ?? 0) - (b.line ?? 0),
  );
}

/** Why no more triage calls may be made now, or `undefined` when one may. */
function triageBlock(pass: Pass): string | undefined {
  const { deps, tally } = pass;
  if (tally.modelDown) return "model-down";
  if (tally.calls >= deps.config.triagePerScan) return "triage-limit";
  return deps.ledger.items("queued").length >= deps.config.maxQueued ? "queue-full" : undefined;
}

function queueJob(pass: Pass, job: NewJob): void {
  const { store, ledger } = pass.deps;
  // Amendment 7: the job store first, then the queue.
  store.setState(job.key, "TRIAGED");
  ledger.enqueue(job.key, queuePayload(job));
  pass.busyFiles.add(job.file);
  pass.tally.queued += 1;
}

function settleVerdict(pass: Pass, job: NewJob, answer: Verdict): void {
  if (answer.verdict === "SKIP") {
    recordSkip(pass, job, `triage: ${answer.reason}`);
  } else if (answer.est_lines > pass.deps.config.maxAddedLines) {
    recordSkip(pass, job, "too-large");
  } else {
    queueJob(pass, job);
  }
}

function applyAnswer(pass: Pass, job: NewJob, result: AskResult<Verdict>): void {
  const { logger } = pass.deps;
  if (result.ok) {
    const { value, ms, outputTokens } = result;
    logger.event("scout", job.key, "triage", `${value.verdict} in ${ms} ms, ${outputTokens} output tokens: ${value.reason}`, {
      verdict: value.verdict,
      est_lines: value.est_lines,
      ms,
      outputTokens,
    });
    if (outputTokens > MAX_EXPECTED_TOKENS) {
      logger.event("scout", job.key, "warn", `triage used ${outputTokens} output tokens; thinking may be on`, { outputTokens });
    }
    settleVerdict(pass, job, value);
  } else if (result.kind === "invalid") {
    logger.event("scout", job.key, "triage", `invalid answer: ${result.detail}`);
    recordSkip(pass, job, "triage-invalid");
  } else {
    // The job stays DISCOVERED: the next scan triages it again.
    pass.tally.modelDown = true;
    logger.event("scout", job.key, "incident", `model ${result.kind} while triaging; no more triage this scan: ${result.detail}`);
  }
}

async function triageIssue(pass: Pass, job: NewJob): Promise<void> {
  const { deps } = pass;
  deps.store.upsert(job);
  const text = (await pass.ctx.read(job.file)) ?? "";
  const started = performance.now();
  const result = await triage(job, snippet(text, job.line, deps.config.snippetRadius), deps);
  pass.tally.calls += 1;
  pass.tally.ms += performance.now() - started;
  applyAnswer(pass, job, result);
}

/** SAFE by rule: no model call, so it does not count toward `triagePerScan`. A full queue still holds it back. */
function triageByRule(pass: Pass, job: NewJob): void {
  if (pass.deps.ledger.items("queued").length >= pass.deps.config.maxQueued) {
    bump(pass.tally.deferred, "queue-full");
    return;
  }
  pass.deps.store.upsert(job);
  pass.deps.logger.event("scout", job.key, "triage", "SAFE by rule (plain parseInt/parseFloat): est_lines 1", {
    verdict: "SAFE",
    est_lines: 1,
    source: "rule",
  });
  queueJob(pass, job);
}

async function considerIssue(pass: Pass, issue: SonarIssue): Promise<void> {
  const job = toJob(issue, pass.deps.config.sonar.project);
  const verdict = await hardFilter(issue, pass.ctx);
  if ("skip" in verdict) {
    if (verdict.permanent) recordSkip(pass, job, verdict.skip);
    else bump(pass.tally.deferred, verdict.skip);
    return;
  }
  if (isPlainParse(issue)) {
    triageByRule(pass, job);
    return;
  }
  const blocked = triageBlock(pass);
  if (blocked === undefined) await triageIssue(pass, job);
  else bump(pass.tally.deferred, blocked);
}

function summarise(seen: number, recovered: number, tally: Tally): ScanSummary {
  return {
    seen,
    queued: tally.queued,
    recovered,
    skipped: tally.skipped,
    deferred: tally.deferred,
    triageCalls: tally.calls,
    triageMs: Math.round(tally.ms),
  };
}

function logSummary(logger: Logger, summary: ScanSummary): void {
  const seconds = (summary.triageMs / 1000).toFixed(1);
  logger.event(
    "scout",
    undefined,
    "scan",
    `scan done: seen ${summary.seen}, queued ${summary.queued}, recovered ${summary.recovered}, skipped ${describeCounts(summary.skipped)}, deferred ${describeCounts(summary.deferred)}, ${summary.triageCalls} triage call(s) in ${seconds} s`,
    { ...summary },
  );
}

async function runScan(deps: ScanDeps): Promise<ScanSummary> {
  const { config, sonar, store } = deps;
  const view = await openFileView(deps);
  const allowed = await sonar.openIssues(config.allowlist);
  const reportOnly = await sonar.openIssues(config.reportOnlyRules);
  const recovered = requeueTriaged(deps);
  const busyFiles = new Set<string>();
  const ctx: FilterContext = { config, store, busyFiles, ...view };
  const tally: Tally = { queued: 0, calls: 0, ms: 0, skipped: {}, deferred: {}, modelDown: false };
  const pass: Pass = { deps, ctx, busyFiles, tally };
  recordRefused(pass, reportOnly);
  for (const issue of sortIssues(allowed, config.allowlist, config.sonar.project)) await considerIssue(pass, issue);
  const summary = summarise(allowed.length + reportOnly.length, recovered, tally);
  logSummary(deps.logger, summary);
  return summary;
}

/**
 * One Scout pass: fetch the base branch, read the open issues, filter, triage with the model, and
 * queue the safe ones. Returns `undefined` at once when another scan is still running (the 30-minute
 * timer is fire-and-forget, and a first scan can outlast it).
 */
export async function scan(deps: ScanDeps): Promise<ScanSummary | undefined> {
  if (deps.gate.busy) {
    deps.logger.event("scout", undefined, "scan", "scan skipped: the previous scan is still running");
    return undefined;
  }
  deps.gate.busy = true;
  try {
    return await runScan(deps);
  } finally {
    deps.gate.busy = false;
  }
}

/** What the crew hands a scan: the parts of its context that Scout uses. */
export type ScoutContext = Pick<ScanDeps, "config" | "logger" | "store" | "ledger">;

/** The crew's `rescan` hook: every call is one scan, and calls never overlap. */
export function createScout(ports: ScoutPorts): (ctx: ScoutContext) => Promise<void> {
  const gate: ScanGate = { busy: false };
  return async (ctx) => {
    await scan({ ...ports, ...ctx, gate });
  };
}
