import { describe, expect, it } from "vitest";
import type { LogEvent } from "../src/report-data.ts";
import { buildReportData, formatMinutes, jobsOfNight, measuresFromLog, parseRunLog, reasonClassOf, repoRelativeSuite, resolveNight } from "../src/report-data.ts";
import { AFTER, BEFORE, DATE, ENDED, LOG_TEXT, REPO, SHA_RED, STARTED, fixtureInput, fixtureJobs, fixtureNight, job } from "./helpers/reportKit.ts";

const withoutRedMaster = LOG_TEXT.split("\n").filter((line) => !line.includes("master is red")).join("\n");

describe("parseRunLog", () => {
  it("keeps the events, and skips and counts a line that is not JSON or not an event", () => {
    const log = parseRunLog(LOG_TEXT);
    expect(log.skipped).toBe(2);
    expect(log.events).toHaveLength(21);
    expect(log.events[0]).toMatchObject({ agent: "crew", step: "start", data: { mode: "merge" } });
  });

  it("skips an event with a bad time or a missing field, and blank lines", () => {
    const text = ['{"time":"yesterday","agent":"a","job":"-","step":"s","msg":"m"}', '{"time":"2026-12-19T22:00:00Z","agent":"a","job":"-","step":"s"}', "", "[]", "  "].join("\r\n");
    expect(parseRunLog(text)).toEqual({ events: [], skipped: 3 });
  });
});

describe("buildReportData: the headline", () => {
  const { headline } = buildReportData(fixtureInput());

  it("works out the debt recovered, the smells and the coverage", () => {
    expect(headline.debt).toEqual({ before: 600, after: 480, beforeText: "10 h 0 min", afterText: "8 h 0 min", recoveredMinutes: 120, recoveredText: "2 h 0 min", direction: "recovered" });
    expect(headline.codeSmells).toEqual({ before: 40, after: 33, change: -7 });
    expect(headline.coverage).toEqual({ before: 81.5, after: 82.25, change: 0.75 });
  });

  it("counts closed issues, merged PRs and jobs by terminal state", () => {
    expect(headline.issuesClosed).toBe(1);
    expect(headline.mergedPrs).toBe(3);
    expect(headline.jobsByState).toEqual([
      { state: "MERGED", count: 3 },
      { state: "ABANDONED", count: 7 },
      { state: "SKIPPED", count: 3 },
      { state: "LOCAL_DONE", count: 0 },
      { state: "LABELLED", count: 1 },
    ]);
    expect(headline.jobsInFlight).toBe(1);
    expect(headline.jobsQueued).toBe(0);
  });

  it("counts jobs queued (DISCOVERED, TRIAGED) apart from jobs in flight (any other non-terminal state)", () => {
    const jobs = [job("Q1", "TRIAGED"), job("Q2", "TRIAGED"), job("Q3", "DISCOVERED"), job("Q4", "TRIAGED"), job("F1", "FIXING"), job("F2", "MERGED")];
    const { headline } = buildReportData(fixtureInput({ jobs, log: { events: [], skipped: 0 } }));
    expect(headline).toMatchObject({ jobsQueued: 4, jobsInFlight: 1 });
  });

  it("holds every count the prose may quote, so no sentence adds anything up", () => {
    expect(buildReportData(fixtureInput()).counts).toEqual({ settled: 4, inDefault: 7, scoutSkipped: 118, skippedJobs: 3, incidents: 2, breakerTrips: 1, crashes: 1, resumes: 1, suspects: 1, needs: 10 });
  });

  it("gives the night's times, the heartbeats, the mode and the last known master gate", () => {
    expect(headline).toMatchObject({ date: DATE, mode: "merge", startedAt: "2026-12-19T22:00:00.000Z", endedAt: "2026-12-20T04:00:00.000Z", endedCleanly: true, durationMinutes: 360, durationText: "6 h 0 min", heartbeats: 3, masterGate: "red", lastGreenSha: "aaaa1111bbbb2222" });
  });

  it("reports the debt as grown, or unchanged, when it did not fall", () => {
    expect(buildReportData(fixtureInput({ measuresAfter: { sqale_index: 650 } })).headline.debt).toMatchObject({ recoveredMinutes: -50, recoveredText: "50 min", direction: "grew" });
    expect(buildReportData(fixtureInput({ measuresAfter: { sqale_index: 600 } })).headline.debt.direction).toBe("unchanged");
  });

  it("leaves a missing measure out, never a number: no 'after' means no recovered debt", () => {
    const data = buildReportData(fixtureInput({ measuresAfter: undefined })).headline;
    expect(data.debt).toEqual({ before: 600, beforeText: "10 h 0 min" });
    expect(data.codeSmells).toEqual({ before: 40 });
    expect(data.coverage).toEqual({ before: 81.5 });
    const neither = buildReportData(fixtureInput({ measuresBefore: undefined, measuresAfter: undefined, log: parseRunLog(withoutRedMaster.replace(/"measures":\{[^}]*\}/, '"measures":{}')) })).headline;
    expect(neither.debt).toEqual({});
  });

  it("takes the 'before' numbers from the log when night.json has none", () => {
    const data = buildReportData(fixtureInput({ measuresBefore: undefined })).headline;
    expect(data.debt).toMatchObject({ before: 600, recoveredMinutes: 120 });
  });

  it("ends an unfinished night at its last log line, and says it did not end cleanly", () => {
    const { endedAt: _gone, ...open } = fixtureNight();
    const data = buildReportData(fixtureInput({ night: open })).headline;
    expect(data).toMatchObject({ endedCleanly: false, endedAt: "2026-12-20T04:00:00.000Z", durationMinutes: 360 });
  });

  it("is green when the last master event is a green run, and unknown with no master event at all", () => {
    const green = withoutRedMaster;
    expect(buildReportData(fixtureInput({ log: parseRunLog(green), night: fixtureNight({ modeOverride: undefined }) })).headline.masterGate).toBe("green");
    const none = green.split("\n").filter((line) => !line.includes('"agent":"master"')).join("\n");
    expect(buildReportData(fixtureInput({ log: parseRunLog(none), night: fixtureNight({ modeOverride: undefined }) })).headline.masterGate).toBe("unknown");
    expect(buildReportData(fixtureInput({ log: parseRunLog(none) })).headline.masterGate).toBe("red");
  });
});

describe("buildReportData: accounts settled", () => {
  const { settled } = buildReportData(fixtureInput());

  it("has a row for each MERGED job and each LABELLED one, with the added lines from the Gatekeeper's passing check", () => {
    expect(settled.map((row) => row.key)).toEqual(["J1", "J2", "J3", "J14"]);
    expect(settled[0]).toEqual({ key: "J1", state: "MERGED", rule: "typescript:S7773", file: "src/J1.ts", pr: 11, prUrl: `https://github.com/${REPO}/pull/11`, addedLines: 3, attempts: 1, verifiedOnMaster: true, closure: "closed", skeptic: "allow" });
  });

  it("uses the newest passing count, and leaves it out when the log has none", () => {
    expect(settled[1]).toMatchObject({ key: "J2", addedLines: 5, attempts: 2, verifiedOnMaster: false });
    expect(settled[1]).not.toHaveProperty("closure");
    expect(settled[3]).toMatchObject({ key: "J14", state: "LABELLED", pr: 20 });
    expect(settled[3]).not.toHaveProperty("addedLines");
  });
});

describe("buildReportData: accounts in default", () => {
  const { inDefault } = buildReportData(fixtureInput());
  const row = (key: string) => inDefault.rows.find((r) => r.key === key);

  it("has every ABANDONED job with its reason and class", () => {
    expect(inDefault.rows.map((r) => r.key)).toEqual(["J4", "J5", "J6", "J7", "J8", "J9", "J10"]);
    expect(inDefault.rows.map((r) => r.reasonClass)).toEqual(["skeptic", "gate-coverage-only", "merge-conflict", "head-changed", "pr-closed", "sonar-timeout", "eslint-failed"]);
    expect(inDefault.byClass).toEqual([
      { reasonClass: "eslint-failed", count: 1 },
      { reasonClass: "gate-coverage-only", count: 1 },
      { reasonClass: "head-changed", count: 1 },
      { reasonClass: "merge-conflict", count: 1 },
      { reasonClass: "pr-closed", count: 1 },
      { reasonClass: "skeptic", count: 1 },
      { reasonClass: "sonar-timeout", count: 1 },
    ]);
  });

  it("carries the real complaint: the Skeptic's reason, SonarQube's feedback, the incident line", () => {
    expect(row("J4")?.complaint).toBe("parseInt(x) became Number.parseInt(x, 10)");
    expect(row("J5")?.complaint).toBe("new_coverage: 40 is less than 80");
    expect(row("J9")?.complaint).toBe("sonar-timeout; PR #19 stays open for a human");
    expect(row("J6")).not.toHaveProperty("complaint");
  });

  it("cuts a long complaint to 300 characters", () => {
    const complaint = row("J10")?.complaint ?? "";
    expect(complaint).toHaveLength(300);
    expect(complaint.endsWith("…")).toBe(true);
  });

  it("groups the trial's abandon reasons: tirion-exit-1 twice, no-change twice", () => {
    const nothing = "scope failed: nothing changed against the base | exactly src/main/a.ts may change";
    const jobs = [job("T1", "ABANDONED", { reason: "tirion exited with code 1" }), job("T2", "ABANDONED", { reason: nothing }), job("T3", "ABANDONED", { reason: "tirion exited with code 1" }), job("T4", "ABANDONED", { reason: nothing })];
    const { byClass } = buildReportData(fixtureInput({ jobs, log: { events: [], skipped: 0 } })).inDefault;
    expect(byClass).toEqual([
      { reasonClass: "no-change", count: 2 },
      { reasonClass: "tirion-exit-1", count: 2 },
    ]);
  });

  it("falls back to the Skeptic's stored reason, and says when no reason was recorded", () => {
    const jobs = [job("S1", "ABANDONED", { skeptic: { verdict: "deny", reason: "stored", ms: 1 } }), job("S2", "ABANDONED", { reason: "pr-merged: #4" })];
    const rows = buildReportData(fixtureInput({ jobs, log: { events: [], skipped: 0 } })).inDefault.rows;
    expect(rows[0]).toMatchObject({ reason: "no reason recorded", reasonClass: "unknown", complaint: "stored" });
    expect(rows[1]).toMatchObject({ reason: "pr-merged: #4", reasonClass: "pr-merged" });
  });
});

describe("buildReportData: accounts we refused to touch", () => {
  it("sums the Scout's skip tallies over every scan, and counts SKIPPED jobs by reason", () => {
    const { refused } = buildReportData(fixtureInput());
    expect(refused.scans).toBe(2);
    expect(refused.scoutSkipped).toEqual([
      { reason: "refused-rule", count: 117 },
      { reason: "isnan-isfinite", count: 1 },
    ]);
    expect(refused.skippedJobs).toEqual([
      { reason: "too-big", count: 2 },
      { reason: "no-test", count: 1 },
    ]);
    expect(refused.triage).toEqual({ shown: [], more: 0 });
  });

  it("tallies every triage: skip as one triage-skip row, and lists the first five texts, each cut to 120 characters, then how many more", () => {
    const long = "y".repeat(200);
    const triaged = ["a", "b", long, "d", "e", "f", "g"].map((text, i) => job(`K${i}`, "SKIPPED", { reason: `triage: ${text}`, attempt: 0 }));
    const jobs = [...triaged, job("S1", "SKIPPED", { reason: "too-big" }), job("S2", "TRIAGED", { reason: "triage: still queued" })];
    const { refused } = buildReportData(fixtureInput({ jobs, log: { events: [], skipped: 0 } }));
    expect(refused.skippedJobs).toEqual([
      { reason: "triage-skip", count: 7 },
      { reason: "too-big", count: 1 },
    ]);
    expect(refused.triage.shown).toEqual(["a", "b", `${"y".repeat(119)}…`, "d", "e"]);
    expect(refused.triage.more).toBe(2);
  });
});

describe("buildReportData: incidents", () => {
  const { incidents } = buildReportData(fixtureInput());

  it("lists every incident in time order, and the breaker trips, crashes, resumes and restarts", () => {
    expect(incidents.items).toEqual([
      { time: "2026-12-19T22:40:00.000Z", agent: "job", job: "J9", message: "sonar-timeout; PR #19 stays open for a human" },
      { time: "2026-12-20T01:00:00.000Z", agent: "master", job: "-", message: "master is red (CI failure): run 501" },
    ]);
    expect(incidents.breakerTrips).toHaveLength(1);
    expect(incidents.crashes).toEqual([{ time: "2026-12-20T00:00:00.000Z", agent: "crew", job: "-", message: "crew crashed: boom" }]);
    expect(incidents.resumes).toHaveLength(1); // the job's own resume line is not the night's
    expect(incidents.restarts).toBe(1);
  });

  it("names the flaky suites, each once, with its jobs", () => {
    expect(incidents.flakySuites).toEqual([{ suite: "src/j2.test.ts", jobs: ["J2"] }]);
  });

  it("turns the trial's absolute worktree paths into one repo-relative suite, listed once with its three jobs", () => {
    const worktreeDir = "C:\\Users\\x\\wt";
    const suite = "src/main/modules/fileupload/index.test.ts";
    const jobs = [
      job("AaKJ1", "MERGED", { flakySuites: [`C:\\Users\\x\\wt\\61\\src\\main\\modules\\fileupload\\index.test.ts`] }),
      job("AaKJ2", "MERGED", { flakySuites: [`c:/users/x/wt/62/${suite}`] }),
      job("AaKJ3", "ABANDONED", { flakySuites: [suite, `C:\\Users\\x\\wt\\63\\${suite.split("/").join("\\")}`] }),
    ];
    const data = buildReportData(fixtureInput({ jobs, log: { events: [], skipped: 0 }, worktreeDir }));
    expect(data.incidents.flakySuites).toEqual([{ suite, jobs: ["AaKJ1", "AaKJ2", "AaKJ3"] }]);
  });

  it("keeps a suite outside the worktree directory as it is, with forward slashes", () => {
    expect(repoRelativeSuite("D:\\other\\61\\a.test.ts", "C:\\wt")).toBe("D:/other/61/a.test.ts");
    expect(repoRelativeSuite("C:\\wt\\notanumber\\a.test.ts", "C:\\wt\\")).toBe("C:/wt/notanumber/a.test.ts");
    expect(repoRelativeSuite("C:\\wt\\5\\a.test.ts", undefined)).toBe("C:/wt/5/a.test.ts");
    expect(repoRelativeSuite("src/a.test.ts", "C:\\wt")).toBe("src/a.test.ts");
  });

  it("orders by time even when the file is out of order", () => {
    const events = [
      { time: "2026-12-19T23:00:00Z", agent: "a", job: "-", step: "incident", msg: "second" },
      { time: "2026-12-19T22:00:00Z", agent: "a", job: "-", step: "incident", msg: "first" },
    ];
    const data = buildReportData(fixtureInput({ jobs: [], log: { events, skipped: 0 } }));
    expect(data.incidents.items.map((i) => i.message)).toEqual(["first", "second"]);
  });
});

describe("buildReportData: suspects", () => {
  it("names the failing run and only the merges not verified on master, after a red master", () => {
    const { suspects } = buildReportData(fixtureInput());
    expect(suspects).toEqual({
      failingRuns: [{ runId: 501, url: `https://github.com/${REPO}/actions/runs/501`, headSha: SHA_RED, message: "master is red (CI failure): run 501" }],
      lastGreenSha: "aaaa1111bbbb2222",
      jobs: [{ key: "J2", rule: "typescript:S7773", file: "src/J2.ts", pr: 12, prUrl: `https://github.com/${REPO}/pull/12`, mergeSha: "abc1234def5678" }],
    });
  });

  it("is absent when master never went red and the mode was never overridden", () => {
    const data = buildReportData(fixtureInput({ log: parseRunLog(withoutRedMaster), night: fixtureNight({ modeOverride: undefined }) }));
    expect(data).not.toHaveProperty("suspects");
    expect(data.labelOnlyLock).toBe(false);
  });

  it("appears for a red master in the log even when night.json has no override, and for an override with no red line", () => {
    const logOnly = buildReportData(fixtureInput({ night: fixtureNight({ modeOverride: undefined }) }));
    expect(logOnly.suspects?.failingRuns).toHaveLength(1);
    const overrideOnly = buildReportData(fixtureInput({ log: parseRunLog(withoutRedMaster) }));
    expect(overrideOnly.suspects).toMatchObject({ failingRuns: [], jobs: [{ key: "J2" }] });
  });
});

describe("buildReportData: what a human has to do", () => {
  it("lists codes: red master, the label-only lock, open PRs, unverified merges, pending closures", () => {
    const ciFailed = job("J16", "ABANDONED", { prNumber: 21, reason: "pr-ci-failed: build, lint" });
    const { needs } = buildReportData(fixtureInput({ jobs: [...fixtureJobs(), ciFailed] }));
    expect(needs.map((n) => `${n.code}:${n.job ?? ""}:${n.detail ?? ""}`)).toEqual([
      "red-master::",
      "label-only-lock::",
      "open-pr:J5:gate-coverage-only",
      "open-pr:J6:merge-conflict",
      "open-pr:J7:head-changed",
      "open-pr:J8:pr-closed",
      "open-pr:J9:sonar-timeout",
      "open-pr:J14:labelled",
      "open-pr:J16:pr-ci-failed",
      "unverified-merge:J2:",
      "pending-closure:J3:",
    ]);
    expect(needs[0]).toEqual({ code: "red-master", runUrl: `https://github.com/${REPO}/actions/runs/501` });
    expect(needs[2]).toMatchObject({ pr: 15, prUrl: `https://github.com/${REPO}/pull/15` });
  });

  it("asks the human to carry queued jobs over to the next night", () => {
    const jobs = [job("Q1", "TRIAGED"), job("Q2", "TRIAGED"), job("M1", "MERGED", { prNumber: 3, verifiedOnMaster: true, closure: "closed" })];
    const { needs } = buildReportData(fixtureInput({ jobs, log: { events: [], skipped: 0 }, night: fixtureNight({ modeOverride: undefined }) }));
    expect(needs).toEqual([{ code: "queued-carry-over", count: 2 }]);
    const none = buildReportData(fixtureInput({ jobs: [jobs[2] as (typeof jobs)[number]], log: { events: [], skipped: 0 }, night: fixtureNight({ modeOverride: undefined }) }));
    expect(none.needs).toEqual([]);
  });

  it("has the label-only lock whenever modeOverride is set, and not otherwise", () => {
    const quiet = buildReportData(fixtureInput({ log: parseRunLog(withoutRedMaster), night: fixtureNight({ modeOverride: undefined }) }));
    expect(quiet.needs.some((n) => n.code === "label-only-lock" || n.code === "red-master")).toBe(false);
    expect(buildReportData(fixtureInput({ log: parseRunLog(withoutRedMaster) })).needs.some((n) => n.code === "label-only-lock")).toBe(true);
  });
});

describe("buildReportData: an empty night", () => {
  it("has zero counts, no rows, no measures, no suspects and nothing to do", () => {
    const night = { date: DATE, startedAt: STARTED };
    const data = buildReportData({ repo: REPO, jobs: [], log: { events: [], skipped: 0 }, night });
    expect(data.headline).toMatchObject({ issuesClosed: 0, mergedPrs: 0, jobsQueued: 0, jobsInFlight: 0, heartbeats: 0, masterGate: "unknown", endedCleanly: false, debt: {}, codeSmells: {}, coverage: {} });
    expect(data.headline).not.toHaveProperty("durationText");
    expect(data.headline.jobsByState.every((entry) => entry.count === 0)).toBe(true);
    expect(data.settled).toEqual([]);
    expect(data.inDefault).toEqual({ rows: [], byClass: [] });
    expect(data.refused).toEqual({ scans: 0, scoutSkipped: [], skippedJobs: [], triage: { shown: [], more: 0 } });
    expect(data.incidents).toEqual({ items: [], breakerTrips: [], crashes: [], resumes: [], restarts: 0, flakySuites: [] });
    expect(data.needs).toEqual([]);
    expect(data).not.toHaveProperty("suspects");
  });
});

function nightEvent(agent: string, jobKey: string, step: string): LogEvent {
  return { time: "2026-12-19T23:00:00.000Z", agent, job: jobKey, step, msg: step };
}

describe("helpers", () => {
  it("formats minutes as hours and minutes", () => {
    expect(formatMinutes(0)).toBe("0 min");
    expect(formatMinutes(59.6)).toBe("1 h 0 min");
    expect(formatMinutes(125)).toBe("2 h 5 min");
    expect(formatMinutes(-30)).toBe("30 min");
  });

  it("takes the reason class from the text before the first colon, when that is a plain word", () => {
    expect(reasonClassOf("skeptic: changes behaviour")).toBe("skeptic");
    expect(reasonClassOf("merge-conflict")).toBe("merge-conflict");
    expect(reasonClassOf("Something Odd: x")).toBe("other");
    expect(reasonClassOf("tirion exited with code 1")).toBe("tirion-exit-1");
    expect(reasonClassOf("tirion exited with code 137")).toBe("tirion-exit-137");
    expect(reasonClassOf("tirion exited with code null")).toBe("other");
    expect(reasonClassOf("scope failed: nothing changed against the base | exactly a.ts may change")).toBe("no-change");
    expect(reasonClassOf("scope failed: touched b.ts")).toBe("scope-failed");
    for (const check of ["size", "whitespace", "eslint", "tsc", "jest", "counts", "line"]) expect(reasonClassOf(`${check} failed after 2 attempts`)).toBe(`${check}-failed`);
    expect(reasonClassOf("nothing failed here")).toBe("other");
    expect(reasonClassOf("build failed")).toBe("other");
    expect(reasonClassOf(`${"a".repeat(41)}: x`)).toBe("other");
    expect(reasonClassOf(undefined)).toBe("unknown");
    expect(reasonClassOf("  ")).toBe("unknown");
  });

  it("reads the logged measures, keeping only numbers", () => {
    expect(measuresFromLog(parseRunLog(LOG_TEXT).events)).toEqual(BEFORE);
    const odd = [{ time: "2026-12-19T22:00:00Z", agent: "crew", job: "-", step: "measures", msg: "m", data: { measures: { a: 1, b: "x" } } }];
    expect(measuresFromLog(odd)).toEqual({ a: 1 });
    expect(measuresFromLog([])).toBeUndefined();
  });

  it("uses night.json for its own date, and rebuilds the night from the log for another", () => {
    const stored = fixtureNight();
    expect(resolveNight(DATE, stored, [])).toBe(stored);
    const rebuilt = resolveNight(DATE, fixtureNight({ date: "2026-12-25" }), parseRunLog(LOG_TEXT).events);
    expect(rebuilt).toEqual({ date: DATE, startedAt: STARTED, endedAt: ENDED, modeOverride: "label-only", lastGreenSha: "aaaa1111bbbb2222" });
    const quiet = resolveNight(DATE, undefined, parseRunLog(withoutRedMaster).events);
    expect(quiet).not.toHaveProperty("modeOverride");
    const empty = resolveNight(DATE, undefined, []);
    expect(empty).toEqual({ date: DATE, startedAt: new Date(`${DATE}T00:00:00`).getTime() });
  });

  it("keeps the jobs made or worked on inside the night's window", () => {
    const night = fixtureNight();
    const jobs = [job("in", "MERGED"), job("old", "MERGED", { createdAt: STARTED - 9000, updatedAt: STARTED - 5000 }), job("late", "MERGED", { createdAt: ENDED + 5000, updatedAt: ENDED + 6000 }), job("carried", "MERGED", { createdAt: STARTED - 9000, updatedAt: STARTED + 100 })];
    const events = [nightEvent("scout", "carried", "triage")];
    expect(jobsOfNight(jobs, night, events).map((j) => j.key)).toEqual(["in", "carried"]);
    expect(jobsOfNight(jobs, { date: DATE, startedAt: STARTED }, events).map((j) => j.key)).toEqual(["in", "late", "carried"]);
    expect(fixtureJobs()).toHaveLength(15);
    expect(AFTER.sqale_index).toBe(480);
  });

  it("drops an old job that only the master watch touched", () => {
    const old = job("old", "MERGED", { createdAt: STARTED - 9000, updatedAt: STARTED + 100 });
    expect(jobsOfNight([old], fixtureNight(), [nightEvent("master", "old", "green")])).toEqual([]);
  });

  it("keeps an old job that has a job event in the night", () => {
    const old = job("old", "MERGED", { createdAt: STARTED - 9000, updatedAt: STARTED + 100 });
    expect(jobsOfNight([old], fixtureNight(), [nightEvent("job", "old", "MERGED")]).map((j) => j.key)).toEqual(["old"]);
  });

  it("keeps a job created in the window even with no events", () => {
    expect(jobsOfNight([job("new", "SKIPPED")], fixtureNight(), []).map((j) => j.key)).toEqual(["new"]);
  });

  it("shows a job triaged in the night and merged after its end as TRIAGED", () => {
    const carried = job("c", "MERGED", { prNumber: 7, createdAt: STARTED + 10, updatedAt: ENDED + 5000 });
    const [shown] = jobsOfNight([carried], fixtureNight(), [nightEvent("scout", "c", "triage")]);
    expect(shown).toEqual({ ...carried, state: "TRIAGED" });
  });

  it("shows the night's last job state for a job that changed after the end", () => {
    const carried = job("c", "MERGED", { createdAt: STARTED + 10, updatedAt: ENDED + 5000 });
    const events = [nightEvent("job", "c", "TESTED"), nightEvent("job", "c", "incident"), nightEvent("job", "c", "PR_OPEN")];
    expect(jobsOfNight([carried], fixtureNight(), events)[0]?.state).toBe("PR_OPEN");
  });

  it("keeps a job MERGED in the night when it was patched after the end", () => {
    const merged = job("m", "MERGED", { createdAt: STARTED + 10, updatedAt: ENDED + 5000, verifiedOnMaster: true });
    const events = [nightEvent("job", "m", "TESTED"), nightEvent("job", "m", "MERGED"), nightEvent("master", "m", "green")];
    expect(jobsOfNight([merged], fixtureNight(), events)).toEqual([merged]);
  });

  it("drops mergeSha, verifiedOnMaster and closure from a job shown at an earlier state", () => {
    const carried = job("c", "MERGED", { prNumber: 7, createdAt: STARTED + 10, updatedAt: ENDED + 5000, mergeSha: "abc123", verifiedOnMaster: true, closure: "closed" });
    const events = [nightEvent("scout", "c", "triage")];
    const [shown] = jobsOfNight([carried], fixtureNight(), events);
    expect(shown?.state).toBe("TRIAGED");
    expect(shown).not.toHaveProperty("mergeSha");
    expect(shown).not.toHaveProperty("verifiedOnMaster");
    expect(shown).not.toHaveProperty("closure");
    const data = buildReportData(fixtureInput({ jobs: jobsOfNight([carried], fixtureNight(), events), log: { events, skipped: 0 } }));
    expect(data.headline.issuesClosed).toBe(0);
    expect(data.headline.mergedPrs).toBe(0);
  });

  it("keeps closure and verifiedOnMaster on a job MERGED in the night and verified after its end", () => {
    const merged = job("m", "MERGED", { createdAt: STARTED + 10, updatedAt: ENDED + 5000, mergeSha: "abc123", verifiedOnMaster: true, closure: "closed" });
    const [shown] = jobsOfNight([merged], fixtureNight(), [nightEvent("job", "m", "MERGED")]);
    expect(shown).toMatchObject({ state: "MERGED", mergeSha: "abc123", verifiedOnMaster: true, closure: "closed" });
  });

  it("does not count a non-MERGED job with closure closed as an issue closed", () => {
    const data = buildReportData(fixtureInput({ jobs: [job("x", "ABANDONED", { closure: "closed" })], log: { events: [], skipped: 0 } }));
    expect(data.headline.issuesClosed).toBe(0);
  });

  it("never rewrites a state while the night has no end", () => {
    const merged = job("m", "MERGED", { createdAt: STARTED + 10, updatedAt: ENDED + 5000 });
    expect(jobsOfNight([merged], { date: DATE, startedAt: STARTED }, [])).toEqual([merged]);
  });
});
