import { describe, expect, it } from "vitest";
import { LABEL_ONLY_SENTENCE, NONE, writeMorningReport } from "../src/clerk.ts";
import { createModelPort } from "../src/models.ts";
import type { AskFailure, AskJson, AskResult, JsonAgent, Validate } from "../src/models.ts";
import { buildReportData, parseRunLog } from "../src/report-data.ts";
import type { ReportData } from "../src/report-data.ts";
import { LOG_TEXT, fixtureInput, fixtureJobs, fixtureNight, job } from "./helpers/reportKit.ts";
import { localModel } from "./helpers/scoutKit.ts";

const SIX = ["Headline", "Accounts settled", "Accounts in default", "Accounts we refused to touch", "Incidents", "What I need from you"];
const quiet = LOG_TEXT.split("\n").filter((line) => !line.includes("master is red")).join("\n");

const full = (): ReportData => buildReportData(fixtureInput());
const noSuspects = (): ReportData => buildReportData(fixtureInput({ log: parseRunLog(quiet), night: fixtureNight({ modeOverride: undefined }) }));
const empty = (): ReportData => buildReportData({ repo: "o/r", jobs: [], log: { events: [], skipped: 0 }, night: { date: "2026-12-19", startedAt: 1_000_000 } });
const unmeasured = (): ReportData => buildReportData(fixtureInput({ measuresAfter: undefined, measuresBefore: undefined, log: parseRunLog(quiet.replace(/"measures":\{[^}]*\}/, '"measures":{}')) }));

type Reply = Partial<Record<"headline" | "suspects" | "settled" | "inDefault" | "refused" | "incidents" | "needs", string>>;

/** A fake model port: `answer` goes through the caller's own validator, as `askJson` does. */
function modelSays(answer: unknown): AskJson & { inputs: string[]; agents: JsonAgent[] } {
  const inputs: string[] = [];
  const agents: JsonAgent[] = [];
  const ask = <T>(agent: JsonAgent, input: string, validate: Validate<T>): Promise<AskResult<T>> => {
    inputs.push(input);
    agents.push(agent);
    const value = validate(answer);
    return Promise.resolve(value === undefined ? { ok: false, kind: "invalid", detail: "does not match the schema" } : { ok: true, value, outputTokens: 5, ms: 1 });
  };
  return Object.assign(ask, { inputs, agents });
}

function modelFails(kind: AskFailure): AskJson {
  return <T>(): Promise<AskResult<T>> => Promise.resolve({ ok: false, kind, detail: `the model is ${kind}` });
}

function headings(report: string): string[] {
  return report.split("\n").filter((line) => line.startsWith("## ")).map((line) => line.slice(3));
}

function notesOf(): { notes: string[]; note: (line: string) => void } {
  const notes: string[] = [];
  return { notes, note: (line) => void notes.push(line) };
}

/** Numbers as plain digit runs, found with a different scan than the Clerk's own, so the check is independent. */
function digitRuns(text: string): string[] {
  return (text.match(/\d+(?:\.\d+)?/g) ?? []).map((run) => String(Number(run)));
}

function expectEveryNumberInData(report: string, data: ReportData): void {
  const known = new Set(digitRuns(JSON.stringify(data)));
  const strangers = digitRuns(report).filter((run) => !known.has(run));
  expect(strangers).toEqual([]);
}

describe("writeMorningReport: the layout", () => {
  it("puts Suspects first, above the headline, when master went red, then the six sections in order", async () => {
    const report = await writeMorningReport(full(), undefined);
    expect(report.startsWith("# Morning Report: 2026-12-19\n")).toBe(true);
    expect(headings(report)).toEqual(["Suspects", ...SIX]);
  });

  it("has exactly the six sections, in order, when there are no suspects", async () => {
    expect(headings(await writeMorningReport(noSuspects(), undefined))).toEqual(SIX);
  });

  it("says 'none tonight' in every empty section, and still has all six headings", async () => {
    const report = await writeMorningReport(empty(), undefined);
    expect(headings(report)).toEqual(SIX);
    expect(report.split(NONE).length - 1).toBe(5);
    expect(report).toContain("## Accounts settled\n\nnone tonight");
    expect(report).toContain("## What I need from you\n\nnone tonight");
  });

  it("renders the tables, the PR links and the numbers in code", async () => {
    const report = await writeMorningReport(full(), undefined);
    expect(report).toContain("| Technical debt | 10 h 0 min | 8 h 0 min | 2 h 0 min recovered |");
    expect(report).toContain("| Coverage | 81.5% | 82.25% | +0.75 points |");
    expect(report).toContain("| J1 | MERGED | typescript:S7773 | src/J1.ts | [#11](https://github.com/PranavAga/prl-citizen-frontend/pull/11) | 3 | 1 | yes | closed | allow |");
    expect(report).toContain("| J14 | LABELLED |");
    expect(report).toContain("- Jobs by final state: MERGED 3, ABANDONED 7, SKIPPED 3, LOCAL_DONE 0, LABELLED 1");
    expect(report).toContain("| refused-rule | 117 |");
    expect(report).toContain("- skeptic: 1");
    expect(report).toContain("[failing run](https://github.com/PranavAga/prl-citizen-frontend/actions/runs/501)");
    expect(report).toContain("_2 log line(s) could not be read and were skipped._");
  });

  it("renders queued vs in flight, one triage-skip row with its texts, the queued need and each flaky suite once", async () => {
    const suite = "src/main/modules/fileupload/index.test.ts";
    const triage = ["a", "b", "c", "d", "e", "f", "g"].map((text, i) => job(`T${i}`, "SKIPPED", { reason: `triage: not a fit ${text}`, attempt: 0 }));
    const flaky = ["K1", "K2", "K3"].map((key, i) => job(key, "MERGED", { flakySuites: [`C:\\wt\\${60 + i}\\${suite.split("/").join("\\")}`] }));
    const jobs = [...triage, ...flaky, job("Q1", "TRIAGED"), job("Q2", "TRIAGED"), job("F1", "FIXING")];
    const data = buildReportData(fixtureInput({ jobs, log: { events: [], skipped: 0 }, night: fixtureNight({ modeOverride: undefined }), worktreeDir: "C:\\wt" }));
    const report = await writeMorningReport(data, undefined);
    expect(report).toContain("- Queued, not started: 2");
    expect(report).toContain("- In flight when the crew stopped: 1");
    expect(report).not.toContain("Jobs still in flight");
    expect(report).toContain("| triage-skip | 7 |");
    expect(report).toContain("- not a fit a\n- not a fit b\n- not a fit c\n- not a fit d\n- not a fit e\n- and 2 more");
    expect(report).toContain("- 2 queued job(s) carry over to the next night.");
    expect(report).toContain(`- ${suite}: flaky in 3 jobs (K1, K2, K3)`);
    expect(report.split(suite).length - 1).toBe(1);
  });

  it("escapes a pipe in a table cell and keeps a multi-line message on one row", async () => {
    const jobs = [job("P1", "ABANDONED", { reason: "x: y", remoteFeedback: ["a | b\nsecond"] })];
    const report = await writeMorningReport(buildReportData(fixtureInput({ jobs, log: { events: [], skipped: 0 } })), undefined);
    expect(report).toContain("a \\| b second");
  });

  it("says the 'after' numbers are unavailable rather than inventing them", async () => {
    const report = await writeMorningReport(unmeasured(), undefined);
    expect(report).toContain("| Technical debt | unavailable | unavailable | unavailable |");
    expect(report).toContain("| Code smells | unavailable | unavailable | unavailable |");
    expect(report).toContain("The debt change is unavailable");
  });
});

describe("writeMorningReport: the model's prose", () => {
  const good: Reply = {
    headline: "A good night at the counting house: {prsMerged} PRs merged and {issuesClosed} issue closed in {duration}.",
    suspects: "master went red, so the merges with no green run behind them are under suspicion.",
    settled: "{settled} accounts settled, {prsMerged} of them merged.",
    inDefault: "{abandoned} accounts are in default; the complaints are in the table.",
    refused: "We turned away {skippedIssues} issues the rules say we must not touch.",
    incidents: "{incidents} incidents, {crashes} crash, and the breaker tripped {breakerTrips} time.",
    needs: "Start with the red master, then the open PRs.",
  };
  const goodFilled = {
    headline: "A good night at the counting house: 3 PRs merged and 1 issue closed in 6 h 0 min.",
    settled: "4 accounts settled, 3 of them merged.",
    inDefault: "7 accounts are in default; the complaints are in the table.",
    refused: "We turned away 118 issues the rules say we must not touch.",
    incidents: "2 incidents, 1 crash, and the breaker tripped 1 time.",
  };

  it("keeps a clean paragraph, and fills each placeholder with the real number", async () => {
    const { notes, note } = notesOf();
    const ask = modelSays(good);
    const report = await writeMorningReport(full(), ask, note);
    for (const text of Object.values(goodFilled)) expect(report).toContain(text);
    expect(report).toContain(good.needs);
    expect(report).not.toContain("{");
    expect(notes).toEqual([]);
    expect(ask.agents[0]?.name).toBe("clerk");
  });

  it("gives the model the placeholder names and meanings with the data, never a value", async () => {
    const ask = modelSays(good);
    await writeMorningReport(full(), ask);
    const input = JSON.parse(ask.inputs[0] ?? "{}") as { placeholders: Record<string, string>; data: unknown };
    expect(input.data).toEqual(JSON.parse(JSON.stringify(full())));
    expect(input.placeholders["{prsMerged}"]).toBe("PRs merged");
    expect(Object.values(input.placeholders).every((meaning) => !/\d/.test(meaning))).toBe(true);
    expect(ask.agents[0]?.instructions).toContain("never write a number");
  });

  it("replaces a paragraph with a number word, and says which one", async () => {
    const { notes, note } = notesOf();
    const report = await writeMorningReport(full(), modelSays({ ...good, headline: "This was a good night for nine PRs plus one more." }), note);
    expect(report).not.toContain("nine PRs");
    expect(report).toContain("Night of 2026-12-19: 3 PR(s) merged and 1 issue(s) closed.");
    expect(report).toContain(goodFilled.settled);
    expect(notes).toEqual(['clerk: paragraph "headline" replaced by the code-written sentence: it has a number word (nine)']);
  });

  it("replaces a paragraph with 'twice'", async () => {
    const report = await writeMorningReport(full(), modelSays({ ...good, incidents: "The breaker tripped twice." }));
    expect(report).not.toContain("twice");
    expect(report).toContain("2 incident(s), 1 crash(es)");
  });

  it("replaces a paragraph with a digit: '8 scans', a PR number, a SHA", async () => {
    const { notes, note } = notesOf();
    const report = await writeMorningReport(full(), modelSays({ ...good, refused: "The crew refused 8 scans.", settled: "PR #12 was settled.", suspects: "Blame commit 9f8e7d6c5b4a." }), note);
    expect(report).not.toContain("refused 8 scans");
    expect(report).not.toContain("#12 was settled");
    expect(report).toContain("The Scout refused 118 issue(s) over 2 scan(s)");
    expect(report).toContain("4 account(s) settled.");
    expect(notes).toHaveLength(3);
    expect(notes.every((n) => n.endsWith("it has a digit: the model never writes a number"))).toBe(true);
  });

  it("replaces a paragraph with a placeholder that is not in the map", async () => {
    const { notes, note } = notesOf();
    const report = await writeMorningReport(full(), modelSays({ ...good, settled: "{unknown} accounts settled." }), note);
    expect(report).not.toContain("{unknown}");
    expect(report).toContain("4 account(s) settled.");
    expect(notes).toEqual(['clerk: paragraph "settled" replaced by the code-written sentence: it has a placeholder that is not known ({unknown})']);
  });

  it("replaces a paragraph that uses a placeholder with no value tonight", async () => {
    const data = buildReportData(fixtureInput({ measuresAfter: undefined }));
    const report = await writeMorningReport(data, modelSays({ headline: "Debt recovered: {debtRecovered}." }));
    expect(report).toContain("The debt change is unavailable");
    expect(report).not.toContain("{debtRecovered}");
  });

  it("replaces a paragraph that is empty, too long, or holds a table, a heading or a code block", async () => {
    const { notes, note } = notesOf();
    const reply = { ...good, headline: "", settled: "x".repeat(800), inDefault: "| a | b |", refused: "# Heading", incidents: "```js```" };
    const report = await writeMorningReport(full(), modelSays(reply), note);
    expect(notes.map((n) => n.split(": ").at(-1))).toEqual(["it is empty", "it is too long", "it holds markdown structure", "it holds markdown structure", "it holds markdown structure"]);
    expect(report).not.toContain("```");
    expect(report).toContain(good.needs);
  });

  it("falls back for a missing or non-string paragraph, section by section", async () => {
    const report = await writeMorningReport(full(), modelSays({ headline: good.headline, settled: 5 }));
    expect(report).toContain(goodFilled.headline);
    expect(report).toContain("4 account(s) settled.");
  });

  it("ignores prose for a section it does not show", async () => {
    const { notes, note } = notesOf();
    await writeMorningReport(empty(), modelSays({ settled: "Invented 77 settled." }), note);
    expect(notes).toEqual([]);
  });

  for (const kind of ["invalid", "timeout", "unreachable"] as const) {
    it(`falls back to the code's sentences when the model is ${kind}, and says so`, async () => {
      const { notes, note } = notesOf();
      const report = await writeMorningReport(full(), modelFails(kind), note);
      expect(report).toContain("Night of 2026-12-19: 3 PR(s) merged");
      expect(headings(report)).toEqual(["Suspects", ...SIX]);
      expect(notes).toEqual([`clerk: the model answered ${kind} (the model is ${kind}); every paragraph uses the code-written sentence`]);
    });
  }

  it("falls back when the answer is not an object, and when the port itself throws", async () => {
    const { notes, note } = notesOf();
    expect(await writeMorningReport(full(), modelSays("just text"), note)).toContain("Night of 2026-12-19");
    const throwing: AskJson = () => Promise.reject(new Error("socket closed"));
    expect(await writeMorningReport(full(), throwing, note)).toContain("Night of 2026-12-19");
    expect(notes[1]).toContain("unreachable (socket closed)");
    const stringThrow: AskJson = () => Promise.reject("odd");
    await writeMorningReport(full(), stringThrow, note);
    expect(notes[2]).toContain("(odd)");
  });

  it("works through the real model port on a scripted model, with the schema accepted", async () => {
    const provider = localModel(JSON.stringify({ headline: "{prsMerged} PRs merged tonight.", suspects: "s", settled: "s", inDefault: "s", refused: "s", incidents: "s", needs: "s" }));
    const report = await writeMorningReport(full(), createModelPort(provider));
    expect(report).toContain("3 PRs merged tonight.");
  });

  it("falls back through the real model port when the scripted model answers nonsense", async () => {
    const report = await writeMorningReport(full(), createModelPort(localModel("not json at all")));
    expect(report).toContain("Night of 2026-12-19");
  });
});

describe("writeMorningReport: the red master", () => {
  it("always carries the label-only sentence when modeOverride is set: no model, a failing one, or a chatty one", async () => {
    for (const ask of [undefined, modelFails("timeout"), modelSays({ needs: "Nothing to say." })]) {
      expect(await writeMorningReport(full(), ask)).toContain(`- ${LABEL_ONLY_SENTENCE}`);
    }
    const overrideOnly = buildReportData(fixtureInput({ log: parseRunLog(quiet) }));
    expect(await writeMorningReport(overrideOnly, undefined)).toContain(LABEL_ONLY_SENTENCE);
  });

  it("does not carry it when the mode was never overridden", async () => {
    expect(await writeMorningReport(noSuspects(), undefined)).not.toContain(LABEL_ONLY_SENTENCE);
  });

  it("words each need in code: open PRs, unverified merges, pending closures", async () => {
    const ciFailed = job("J16", "ABANDONED", { prNumber: 21, reason: "pr-ci-failed: build, lint" });
    const report = await writeMorningReport(buildReportData(fixtureInput({ jobs: [...fixtureJobs(), ciFailed] })), undefined);
    expect(report).toContain("(J9) was left open: its CI and SonarQube results did not come in time.");
    expect(report).toContain("- [#21](https://github.com/PranavAga/prl-citizen-frontend/pull/21) (J16) was left open: its CI failed.");
    expect(report).toContain("- [#15](https://github.com/PranavAga/prl-citizen-frontend/pull/15) (J5) failed only the coverage gate.");
    expect(report).toContain("- [#16](https://github.com/PranavAga/prl-citizen-frontend/pull/16) (J6) has a merge conflict.");
    expect(report).toContain("(J7) changed after its checks, so it was not merged.");
    expect(report).toContain("(J8) was closed.");
    expect(report).toContain("(J14) is labelled and waits for your review.");
    expect(report).toContain("(J2) is merged, but no green master run covers it yet: check it.");
    expect(report).toContain("(J3) is verified on master, but SonarQube still shows the issue open.");
    expect(report).toContain("- master is red: see the [failing run]");
  });
});

describe("writeMorningReport: every number comes from the data", () => {
  const scenarios: Array<[string, () => ReportData]> = [
    ["a full night", full],
    ["a night with no suspects", noSuspects],
    ["an empty night", empty],
    ["a night without measures", unmeasured],
  ];
  const prose = { headline: "Debt fell by 2 h 0 min; see 82.25% coverage and PR #12.", settled: "4 settled.", needs: "9f8e7d6c5b4a is the red commit.", incidents: "{incidents} incidents." };

  for (const [name, data] of scenarios) {
    it(`holds for ${name}, with no model, a polite one, and one that lies`, async () => {
      for (const ask of [undefined, modelSays(prose), modelSays({ headline: "There were 4242 PRs.", settled: "PR #31337", needs: "deadbeef99", incidents: "7.77" })]) {
        const built = data();
        expectEveryNumberInData(await writeMorningReport(built, ask), built);
      }
    });
  }
});
