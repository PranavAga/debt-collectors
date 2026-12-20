import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MEASURES_AFTER_FILE, REPORT_FILE, parseReportArgs, runReport } from "../src/report-cli.ts";
import type { ReportEnv } from "../src/report-cli.ts";
import { createLogger } from "../src/log.ts";
import { beginNight, recordMeasuresBefore } from "../src/night.ts";
import type { JobState } from "../src/state.ts";
import { createFakeClock } from "./helpers/fakeClock.ts";
import { createFakeFetch } from "./helpers/fakeFetch.ts";
import type { FetchReply } from "./helpers/fakeFetch.ts";
import { newStore } from "./helpers/ledgerKit.ts";
import { REAL_CONFIG, tempConfig, tempDir } from "./helpers/project.ts";
import { instantClock, localModel } from "./helpers/scoutKit.ts";

const DATE = "2026-12-19";
const TAKEN = Date.parse("2026-12-20T07:00:00.000Z");
const PATH: readonly JobState[] = ["TRIAGED", "CLAIMED", "WORKTREE_READY", "FIXING", "FIXED", "TESTED", "REVIEWED", "PUSHED", "PR_OPEN", "SONAR_PENDING", "GATE_PASSED", "MERGED"];

function measuresBody(sqale: number): FetchReply {
  return { body: { component: { measures: [{ metric: "sqale_index", value: String(sqale) }, { metric: "code_smells", value: "33" }, { metric: "coverage", value: "82.25" }] } } };
}

/** A project root holding a night: config, night.json with its "before" measures, run.jsonl and jobs.sqlite. */
function world() {
  const root = tempDir();
  mkdirSync(join(root, "config"));
  cpSync(REAL_CONFIG, join(root, "config", "night.config.json"));
  const config = tempConfig({}, root);
  const clock = createFakeClock();
  beginNight({ nightDir: config.nightDir, clock, maxMs: 1_000_000_000 });
  recordMeasuresBefore(config.nightDir, { sqale_index: 600, code_smells: 40, coverage: 81.5 });
  const nightRuns = join(config.runsDir, DATE);
  const logger = createLogger({ dir: nightRuns, clock });
  logger.event("crew", undefined, "start", "crew started", { mode: "merge" });
  logger.heartbeat();
  logger.event("job", "J1", "incident", "something odd");
  const store = newStore(config.nightDir, clock);
  store.upsert({ key: "J1", rule: "typescript:S7773", file: "src/j1.ts", line: 3, message: "m" });
  for (const state of PATH) store.setState("J1", state, state === "PR_OPEN" ? { prNumber: 11 } : state === "MERGED" ? { mergeSha: "abc1234def" } : {});
  store.patch("J1", { verifiedOnMaster: true, closure: "closed" });
  const sonar = { sqale: 480, down: false };
  const fetch = createFakeFetch(() => (sonar.down ? new Error("connection refused") : measuresBody(sonar.sqale)));
  const out: string[] = [];
  const err: string[] = [];
  const env: ReportEnv = { cwd: root, stdout: (line) => void out.push(line), stderr: (line) => void err.push(line), clock: { ...instantClock, now: () => TAKEN }, fetch, sonarToken: "" };
  const report = () => readFileSync(join(nightRuns, REPORT_FILE), "utf8");
  return { root, config, nightRuns, sonar, fetch, out, err, env, report, store };
}

describe("parseReportArgs", () => {
  it("reads the date, the config path, --refresh and --no-model, with or without =", () => {
    expect(parseReportArgs([])).toEqual({ refresh: false, noModel: false });
    expect(parseReportArgs(["--date", DATE, "--config=x.json", "--refresh", "--no-model"])).toEqual({ date: DATE, configPath: "x.json", refresh: true, noModel: true });
  });

  it("lists every bad argument", () => {
    expect(() => parseReportArgs(["--date", "yesterday", "--bogus", "--config"])).toThrow(/--bogus[\s\S]*--config needs a value[\s\S]*YYYY-MM-DD/);
    expect(() => parseReportArgs(["--date"])).toThrow("--date needs a value");
    expect(() => parseReportArgs(["--date", "--refresh"])).toThrow("--date needs a value");
    expect(() => parseReportArgs(["--date="])).toThrow("--date needs a value");
  });
});

describe("runReport: usage and missing files", () => {
  it("exits 1 for an argument error, a bad config file, or a config with bad fields", async () => {
    const w = world();
    expect(await runReport(["--wat"], w.env)).toBe(1);
    expect(w.err).toEqual(["report: unknown argument: --wat"]);
    expect(await runReport(["--config", "nowhere.json"], w.env)).toBe(1);
    expect(w.err[1]).toContain("cannot read");
    writeFileSync(join(w.root, "bad.json"), '{"mode":"nope"}');
    expect(await runReport(["--config", "bad.json"], w.env)).toBe(1);
    expect(w.err.some((line) => line.includes("mode"))).toBe(true);
    expect(w.out).toEqual([]);
    expect(existsSync(join(w.nightRuns, REPORT_FILE))).toBe(false);
  });

  it("exits 2 when the project has no night at all", async () => {
    const root = tempDir();
    mkdirSync(join(root, "config"));
    cpSync(REAL_CONFIG, join(root, "config", "night.config.json"));
    const err: string[] = [];
    expect(await runReport([], { cwd: root, stdout: () => undefined, stderr: (line) => void err.push(line) })).toBe(2);
    expect(err[0]).toContain("the night's files are missing (no night in");
  });

  it("exits 2 when the date has no log, or there is no job store", async () => {
    const w = world();
    expect(await runReport(["--date", "2026-01-01"], w.env)).toBe(2);
    expect(w.err[0]).toContain("run.jsonl");
    const bare = world();
    writeFileSync(join(bare.config.nightDir, "jobs.sqlite"), "this is not a database");
    expect(await runReport(["--date", DATE, "--no-model"], bare.env)).toBe(2);
    expect(bare.err[0]).toContain("cannot read");
    expect(existsSync(join(bare.nightRuns, REPORT_FILE))).toBe(false);
  });

  it("exits 2 when jobs.sqlite is not there", async () => {
    const w = world();
    w.store.close();
    rmSync(join(w.config.nightDir, "jobs.sqlite"));
    expect(await runReport(["--date", DATE, "--no-model"], w.env)).toBe(2);
    expect(w.err[0]).toContain("jobs.sqlite");
    expect(existsSync(join(w.nightRuns, REPORT_FILE))).toBe(false);
  });
});

describe("runReport: the report", () => {
  it("writes MORNING_REPORT.md with all six sections and prints its path, writing nothing else but the measures", async () => {
    const w = world();
    expect(await runReport(["--date", DATE, "--no-model"], w.env)).toBe(0);
    expect(w.out).toEqual([join(w.nightRuns, REPORT_FILE)]);
    const text = w.report();
    for (const heading of ["Headline", "Accounts settled", "Accounts in default", "Accounts we refused to touch", "Incidents", "What I need from you"]) expect(text).toContain(`## ${heading}`);
    expect(text).toContain("| Technical debt | 10 h 0 min | 8 h 0 min | 2 h 0 min recovered |");
    expect(text).toContain("| J1 | MERGED |");
    expect(text).toContain("something odd");
    expect(readdirSync(w.nightRuns).sort()).toEqual([REPORT_FILE, MEASURES_AFTER_FILE, "run.jsonl", "run.log"].sort());
    expect(JSON.parse(readFileSync(join(w.nightRuns, MEASURES_AFTER_FILE), "utf8"))).toEqual({ takenAt: "2026-12-20T07:00:00.000Z", measures: { sqale_index: 480, code_smells: 33, coverage: 82.25 } });
    expect(w.fetch.paths()).toEqual([expect.stringContaining("/api/measures/component?component=PranavAga_prl-citizen-frontend&metricKeys=sqale_index%2Ccode_smells%2Ccoverage&branch=master")]);
  });

  it("takes the newest night in runs/ when there is no --date, and --config from a given file", async () => {
    const w = world();
    mkdirSync(join(w.config.runsDir, "2026-12-01"));
    mkdirSync(join(w.config.runsDir, "notes"));
    cpSync(join(w.root, "config", "night.config.json"), join(w.root, "other.json"));
    expect(await runReport(["--config", "other.json", "--no-model"], w.env)).toBe(0);
    expect(w.out).toEqual([join(w.nightRuns, REPORT_FILE)]);
  });

  it("reuses measures-after.json on a rerun, so the numbers stay put, and --refresh takes them again", async () => {
    const w = world();
    await runReport(["--date", DATE, "--no-model"], w.env);
    const first = w.report();
    w.sonar.sqale = 300;
    await runReport(["--date", DATE, "--no-model"], w.env);
    expect(w.report()).toBe(first);
    expect(w.fetch.calls).toHaveLength(1);
    await runReport(["--date", DATE, "--no-model", "--refresh"], w.env);
    expect(w.fetch.calls).toHaveLength(2);
    expect(w.report()).toContain("| Technical debt | 10 h 0 min | 5 h 0 min | 5 h 0 min recovered |");
  });

  it("says the 'after' numbers are unavailable when SonarQube is down, and writes no measures file", async () => {
    const w = world();
    w.sonar.down = true;
    expect(await runReport(["--date", DATE, "--no-model"], w.env)).toBe(0);
    expect(w.report()).toContain("| Technical debt | 10 h 0 min | unavailable | unavailable |");
    expect(existsSync(join(w.nightRuns, MEASURES_AFTER_FILE))).toBe(false);
    expect(w.err).toHaveLength(1);
    expect(w.err[0]).toContain('could not read the "after" measures from SonarQube');
    expect(w.err[0]).toContain("they are unavailable");
  });

  it("keeps the earlier numbers when a --refresh cannot reach SonarQube", async () => {
    const w = world();
    await runReport(["--date", DATE, "--no-model"], w.env);
    w.sonar.down = true;
    await runReport(["--date", DATE, "--no-model", "--refresh"], w.env);
    expect(w.report()).toContain("8 h 0 min");
    expect(w.err.at(-1)).toContain("keeping the earlier ones");
  });

  it("treats a SonarQube answer with no values, or a damaged measures file, as unavailable and takes them again", async () => {
    const w = world();
    w.fetch.calls.length = 0;
    const empty = createFakeFetch(() => ({ body: { component: { measures: [] } } }));
    await runReport(["--date", DATE, "--no-model"], { ...w.env, fetch: empty });
    expect(w.report()).toContain("| Technical debt | 10 h 0 min | unavailable |");
    expect(existsSync(join(w.nightRuns, MEASURES_AFTER_FILE))).toBe(false);
    writeFileSync(join(w.nightRuns, MEASURES_AFTER_FILE), "{broken");
    await runReport(["--date", DATE, "--no-model"], w.env);
    expect(w.report()).toContain("8 h 0 min");
    writeFileSync(join(w.nightRuns, MEASURES_AFTER_FILE), '{"measures":5}');
    await runReport(["--date", DATE, "--no-model"], w.env);
    writeFileSync(join(w.nightRuns, MEASURES_AFTER_FILE), "[1]");
    await runReport(["--date", DATE, "--no-model"], w.env);
    expect(w.fetch.calls).toHaveLength(3);
  });

  it("uses the model's prose unless --no-model, and the code's sentences when it is unreachable", async () => {
    const w = world();
    const prose = JSON.stringify({ headline: "{prsMerged} PR merged and {issuesClosed} issue closed: a tidy night.", suspects: "s", settled: "s", inDefault: "s", refused: "s", incidents: "s", needs: "s" });
    await runReport(["--date", DATE], { ...w.env, provider: localModel(prose) });
    expect(w.report()).toContain("1 PR merged and 1 issue closed: a tidy night.");
    await runReport(["--date", DATE, "--no-model"], { ...w.env, provider: localModel(prose) });
    expect(w.report()).toContain("Night of 2026-12-19: 1 PR(s) merged");
    await runReport(["--date", DATE], { ...w.env, provider: localModel("garbage") });
    expect(w.report()).toContain("Night of 2026-12-19: 1 PR(s) merged");
    expect(w.err.some((line) => line.startsWith("clerk: the model answered invalid"))).toBe(true);
  });

  it("reports on an earlier night from its own log, leaving the newer night's jobs out", async () => {
    const w = world();
    const older = join(w.config.runsDir, "2026-12-10");
    mkdirSync(older, { recursive: true });
    const line = (time: string, step: string, data: Record<string, unknown>) => JSON.stringify({ time, agent: "crew", job: "-", step, msg: step, data });
    writeFileSync(join(older, "run.jsonl"), [line("2026-12-10T22:00:00.000Z", "start", { mode: "label-only" }), line("2026-12-10T22:00:01.000Z", "measures", { measures: { sqale_index: 100 } }), line("2026-12-11T01:00:00.000Z", "stop", {})].join("\n"));
    expect(await runReport(["--date", "2026-12-10", "--no-model"], w.env)).toBe(0);
    const text = readFileSync(join(older, REPORT_FILE), "utf8");
    expect(text).toContain("# Morning Report: 2026-12-10");
    expect(text).toContain("## Accounts settled\n\nnone tonight");
    expect(text).toContain("| Technical debt | 1 h 40 min | 8 h 0 min |");
    expect(text).toContain("3 h 0 min");
  });
});
