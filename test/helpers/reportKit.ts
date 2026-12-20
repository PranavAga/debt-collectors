import type { Night } from "../../src/night.ts";
import { parseRunLog } from "../../src/report-data.ts";
import type { ReportInput } from "../../src/report-data.ts";
import type { Job } from "../../src/state.ts";

export const REPO = "PranavAga/prl-citizen-frontend";
export const DATE = "2026-12-19";
export const STARTED = Date.parse("2026-12-19T22:00:00.000Z");
export const ENDED = Date.parse("2026-12-20T04:00:00.000Z");
export const SHA_RED = "9f8e7d6c5b4a39281706f5e4d3c2b1a099887766";

export const BEFORE = { sqale_index: 600, code_smells: 40, coverage: 81.5 };
export const AFTER = { sqale_index: 480, code_smells: 33, coverage: 82.25 };

let counter = 0;

/** A job row with every required field; `over` sets the rest. */
export function job(key: string, state: Job["state"], over: Partial<Job> = {}): Job {
  counter += 1;
  return { key, number: counter, state, rule: "typescript:S7773", file: `src/${key}.ts`, line: 3, message: "m", attempt: 1, flakySuites: [], timings: {}, createdAt: STARTED + 1000, updatedAt: STARTED + 2000, ...over };
}

/** Settled, in default for every reason class, skipped, and in flight. */
export function fixtureJobs(): Job[] {
  counter = 0;
  const allow = { verdict: "allow" as const, reason: "same behaviour", ms: 5 };
  return [
    job("J1", "MERGED", { prNumber: 11, mergeSha: "aaaa1111bbbb2222", verifiedOnMaster: true, closure: "closed", skeptic: allow }),
    job("J2", "MERGED", { prNumber: 12, attempt: 2, mergeSha: "abc1234def5678", skeptic: allow, flakySuites: ["src/j2.test.ts"] }),
    job("J3", "MERGED", { prNumber: 13, mergeSha: "cccc3333dddd4444", verifiedOnMaster: true, closure: "pending", skeptic: allow }),
    job("J4", "ABANDONED", { reason: "skeptic: changes behaviour", skeptic: { verdict: "deny", reason: "parseInt(x) became Number.parseInt(x, 10)", ms: 9 } }),
    job("J5", "ABANDONED", { prNumber: 15, reason: "gate-coverage-only", remoteFeedback: ["new_coverage: 40 is less than 80"] }),
    job("J6", "ABANDONED", { prNumber: 16, reason: "merge-conflict" }),
    job("J7", "ABANDONED", { prNumber: 17, reason: "head-changed" }),
    job("J8", "ABANDONED", { prNumber: 18, reason: "pr-closed" }),
    job("J9", "ABANDONED", { prNumber: 19, reason: "sonar-timeout" }),
    job("J10", "ABANDONED", { reason: "eslint failed after 2 attempts" }),
    job("J11", "SKIPPED", { reason: "too-big", attempt: 0 }),
    job("J12", "SKIPPED", { reason: "too-big", attempt: 0 }),
    job("J13", "SKIPPED", { reason: "no-test", attempt: 0 }),
    job("J14", "LABELLED", { prNumber: 20, skeptic: allow }),
    job("J15", "TESTED"),
  ];
}

function line(time: string, agent: string, jobKey: string, step: string, msg: string, data?: Record<string, unknown>): string {
  return JSON.stringify({ time: `2026-12-${time}Z`, agent, job: jobKey, step, msg, ...(data === undefined ? {} : { data }) });
}

const LONG = "x".repeat(400);

/** A run.jsonl with a settled job, an abandoned one per reason, a deny, an incident, a breaker trip, a red master, skips over two scans, heartbeats and two bad lines. */
export const LOG_TEXT = [
  line("19T22:00:00.000", "crew", "-", "start", "crew started", { mode: "merge" }),
  line("19T22:00:01.000", "crew", "-", "measures", "measures before", { measures: BEFORE }),
  line("19T22:00:05.000", "scout", "-", "scan", "scan done", { seen: 62, skipped: { "refused-rule": 59, "isnan-isfinite": 1 }, deferred: { "file-busy": 4 } }),
  "this line is not JSON",
  line("19T22:05:00.000", "crew", "-", "heartbeat", "alive", { held: 1 }),
  line("19T22:20:00.000", "gatekeeper", "J1", "check", "attempt 1: every check passed", { attempt: 1, addedLines: 3 }),
  line("19T22:21:00.000", "gatekeeper", "J2", "check", "size failed", { attempt: 1, lines: ["25 added lines; at most 19 are allowed"] }),
  line("19T22:30:00.000", "gatekeeper", "J2", "check", "attempt 2: every check passed", { attempt: 2, addedLines: 5 }),
  line("19T22:31:00.000", "skeptic", "J4", "deny", "deny: changes", { verdict: "deny", reason: "parseInt(x) became Number.parseInt(x, 10)", ms: 9 }),
  line("19T22:32:00.000", "gatekeeper", "J10", "check", "eslint failed", { attempt: 2, lines: [LONG] }),
  line("19T22:40:00.000", "job", "J9", "incident", "sonar-timeout; PR #19 stays open for a human"),
  line("19T22:50:00.000", "breaker", "J10", "trip", "3 failures in a row; paused until 2026-12-19T23:20:00.000Z"),
  JSON.stringify({ hello: "world" }),
  line("19T23:00:00.000", "master", "-", "green", "master green at aaaa1111bb", { runId: 400, headSha: "aaaa1111bbbb2222", verified: 1, closed: 1 }),
  line("19T23:05:00.000", "crew", "-", "heartbeat", "alive", { held: 0 }),
  line("20T00:00:00.000", "crew", "-", "crash", "crew crashed: boom"),
  line("20T00:01:00.000", "crew", "-", "start", "crew started", { mode: "merge" }),
  line("20T00:01:01.000", "crew", "-", "resume", "continuing the unfinished night"),
  line("20T00:05:00.000", "scout", "-", "scan", "scan done", { seen: 61, skipped: { "refused-rule": 58 } }),
  line("20T01:00:00.000", "master", "-", "incident", "master is red (CI failure): run 501", { runId: 501, url: `https://github.com/${REPO}/actions/runs/501`, headSha: SHA_RED, why: "CI failure", suspects: ["J2"] }),
  line("20T01:00:01.000", "crew", "J14", "resume", "resume J14 at TESTED"),
  line("20T01:05:00.000", "crew", "-", "heartbeat", "alive", { held: 0 }),
  line("20T04:00:00.000", "crew", "-", "stop", "crew stopped (signal)", { reason: "signal" }),
].join("\n");

export function fixtureNight(over: Partial<Night> = {}): Night {
  return { date: DATE, startedAt: STARTED, endedAt: ENDED, modeOverride: "label-only", lastGreenSha: "aaaa1111bbbb2222", ...over };
}

export function fixtureInput(over: Partial<ReportInput> = {}): ReportInput {
  return { repo: REPO, jobs: fixtureJobs(), log: parseRunLog(LOG_TEXT), night: fixtureNight(), measuresBefore: BEFORE, measuresAfter: AFTER, ...over };
}
