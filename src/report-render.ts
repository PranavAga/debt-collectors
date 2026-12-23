import type { DefaultRow, Headline, IncidentRow, Need, Pair, ReportData, SettledRow, Tally, TriageTexts } from "./report-data.ts";

/** Everything the model may write: one paragraph per part of the report. The rest is code. */
export const PARAGRAPHS = ["headline", "suspects", "settled", "inDefault", "refused", "incidents", "needs"] as const;
export type Paragraph = (typeof PARAGRAPHS)[number];
export type Prose = Record<Paragraph, string>;

export const NONE = "none tonight";
export const LABEL_ONLY_SENTENCE = "`master` was red and the crew stayed in `label-only` for the rest of the night; nothing was reverted. A human decides.";
const UNAVAILABLE = "unavailable";

// ---- what is empty -----------------------------------------------------------------------------

function refusedCount(data: ReportData): number {
  return data.refused.scoutSkipped.length + data.refused.skippedJobs.length;
}

function incidentCount(data: ReportData): number {
  const { incidents } = data;
  return incidents.items.length + incidents.breakerTrips.length + incidents.crashes.length + incidents.resumes.length + incidents.restarts + incidents.flakySuites.length;
}

/** The paragraphs the report shows: an empty section says "none tonight" and has no prose. */
export function shownParagraphs(data: ReportData): Paragraph[] {
  const shown: Paragraph[] = ["headline"];
  if (data.suspects !== undefined) shown.push("suspects");
  if (data.settled.length > 0) shown.push("settled");
  if (data.inDefault.rows.length > 0) shown.push("inDefault");
  if (refusedCount(data) > 0) shown.push("refused");
  if (incidentCount(data) > 0) shown.push("incidents");
  if (data.needs.length > 0) shown.push("needs");
  return shown;
}

// ---- the code-written fallback prose -------------------------------------------------------------

function debtSentence(debt: Headline["debt"]): string {
  if (debt.direction === undefined || debt.recoveredText === undefined) return "The debt change is unavailable: a SonarQube reading is missing.";
  if (debt.direction === "recovered") return `Debt recovered: ${debt.recoveredText}.`;
  if (debt.direction === "grew") return `Debt grew by ${debt.recoveredText}.`;
  return "Debt is unchanged.";
}

/** Plain sentences made from the data alone: used when the model is missing, or its paragraph fails the number guard. */
export function fallbackProse(data: ReportData): Prose {
  const h = data.headline;
  const { counts } = data;
  return {
    headline: `Night of ${h.date}: ${h.mergedPrs} PR(s) merged and ${h.issuesClosed} issue(s) closed. ${debtSentence(h.debt)} The master gate is ${h.masterGate}.`,
    suspects: `master went red. ${counts.suspects} merge(s) have no green run behind them yet and are the suspects.`,
    settled: `${counts.settled} account(s) settled.`,
    inDefault: `${counts.inDefault} account(s) in default, with the complaint behind each.`,
    refused: `The Scout refused ${counts.scoutSkipped} issue(s) over ${data.refused.scans} scan(s), and ${counts.skippedJobs} job(s) were skipped.`,
    incidents: `${counts.incidents} incident(s), ${counts.crashes} crash(es), ${counts.breakerTrips} breaker trip(s), ${data.incidents.restarts} restart(s).`,
    needs: `${counts.needs} item(s) need a human.`,
  };
}

// ---- markdown pieces ---------------------------------------------------------------------------

function cell(value: string | number | undefined): string {
  if (value === undefined || value === "") return "-";
  return String(value).replace(/[\r\n]+/g, " ").split("|").join("\\|");
}

function table(headers: readonly string[], rows: ReadonlyArray<ReadonlyArray<string | number | undefined>>): string[] {
  return [`| ${headers.join(" | ")} |`, `| ${headers.map(() => "---").join(" | ")} |`, ...rows.map((row) => `| ${row.map(cell).join(" | ")} |`)];
}

function prLink(pr: number | undefined, url: string | undefined): string | undefined {
  if (pr === undefined) return undefined;
  return url === undefined ? `#${pr}` : `[#${pr}](${url})`;
}

/** `2026-12-19T22:00:00.000Z` as `2026-12-19 22:00 UTC`: cut from the data's own text. */
function when(iso: string): string {
  return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

function signed(value: number): string {
  return value > 0 ? `+${value}` : String(value);
}

function reading(value: number | undefined, suffix = ""): string {
  return value === undefined ? UNAVAILABLE : `${value}${suffix}`;
}

function changeOf(pair: Pair, unit: string): string {
  return pair.change === undefined ? UNAVAILABLE : `${signed(pair.change)}${unit}`;
}

function debtChange(debt: Headline["debt"]): string {
  if (debt.recoveredText === undefined || debt.direction === undefined) return UNAVAILABLE;
  if (debt.direction === "unchanged") return "none";
  return debt.direction === "recovered" ? `${debt.recoveredText} recovered` : `${debt.recoveredText} more debt`;
}

function headlineBody(h: Headline, text: string): string[] {
  const measures = table(
    ["Measure", "Before", "After", "Change"],
    [
      ["Technical debt", h.debt.beforeText ?? UNAVAILABLE, h.debt.afterText ?? UNAVAILABLE, debtChange(h.debt)],
      ["Code smells", reading(h.codeSmells.before), reading(h.codeSmells.after), changeOf(h.codeSmells, "")],
      ["Coverage", reading(h.coverage.before, "%"), reading(h.coverage.after, "%"), changeOf(h.coverage, " points")],
    ],
  );
  const states = h.jobsByState.map((entry) => `${entry.state} ${entry.count}`).join(", ");
  const green = h.lastGreenSha === undefined ? "" : ` (last green commit ${h.lastGreenSha})`;
  const ended = h.endedAt === undefined ? "unknown" : when(h.endedAt);
  const duration = h.durationText === undefined ? "" : ` (${h.durationText})`;
  const unclean = h.endedCleanly ? "" : "; the crew did not stop cleanly";
  return [
    text,
    "",
    ...measures,
    "",
    `- Issues closed: ${h.issuesClosed}`,
    `- PRs merged: ${h.mergedPrs}`,
    `- Jobs by final state: ${states}`,
    `- Queued, not started: ${h.jobsQueued}`,
    `- In flight when the crew stopped: ${h.jobsInFlight}`,
    `- master gate (last known): ${h.masterGate}${green}`,
    `- Night: ${when(h.startedAt)} to ${ended}${duration}${unclean}`,
    `- Heartbeats in the log: ${h.heartbeats}`,
  ];
}

function settledTable(rows: readonly SettledRow[]): string[] {
  return table(
    ["Issue", "State", "Rule", "File", "PR", "Added lines", "Attempts", "Verified on master", "Closure", "Skeptic"],
    rows.map((r) => [r.key, r.state, r.rule, r.file, prLink(r.pr, r.prUrl), r.addedLines ?? "unknown", r.attempts, r.verifiedOnMaster ? "yes" : "no", r.closure, r.skeptic]),
  );
}

function defaultTable(rows: readonly DefaultRow[]): string[] {
  return table(
    ["Issue", "Rule", "File", "PR", "Attempts", "Reason", "Complaint"],
    rows.map((r) => [r.key, r.rule, r.file, prLink(r.pr, r.prUrl), r.attempts, r.reason, r.complaint]),
  );
}

function tallyTable(title: string, unit: string, rows: readonly Tally[]): string[] {
  return rows.length === 0 ? [] : ["", `${title}:`, "", ...table(["Reason", unit], rows.map((r) => [r.reason, r.count]))];
}

function triageList(triage: TriageTexts): string[] {
  if (triage.shown.length === 0) return [];
  const more = triage.more > 0 ? [`- and ${triage.more} more`] : [];
  return ["", "The triage-skip texts:", "", ...triage.shown.map((text) => `- ${text}`), ...more];
}

function incidentTable(rows: readonly IncidentRow[]): string[] {
  return table(["Time", "Agent", "Job", "Message"], rows.map((r) => [when(r.time), r.agent, r.job, r.message]));
}

function otherEvents(data: ReportData): string[] {
  const { breakerTrips, crashes, resumes } = data.incidents;
  const kinds: Array<[string, IncidentRow]> = [
    ...breakerTrips.map((row): [string, IncidentRow] => ["breaker trip", row]),
    ...crashes.map((row): [string, IncidentRow] => ["crash", row]),
    ...resumes.map((row): [string, IncidentRow] => ["resume", row]),
  ];
  kinds.sort((a, b) => a[1].time.localeCompare(b[1].time));
  return kinds.length === 0 ? [] : ["", "Breaker trips, crashes and resumes:", "", ...table(["Time", "Kind", "Job", "Message"], kinds.map(([kind, row]) => [when(row.time), kind, row.job, row.message]))];
}

function incidentsBody(data: ReportData, text: string): string[] {
  const { incidents } = data;
  const flaky = incidents.flakySuites.map((entry) => `- ${entry.suite}: flaky in ${entry.jobs.length} ${entry.jobs.length === 1 ? "job" : "jobs"} (${entry.jobs.join(", ")})`);
  return [
    text,
    "",
    ...(incidents.items.length === 0 ? ["No incidents were logged."] : incidentTable(incidents.items)),
    ...otherEvents(data),
    "",
    `- Restarts of the crew: ${incidents.restarts}`,
    ...flaky,
  ];
}

function suspectsBody(data: ReportData, text: string): string[] {
  const suspects = data.suspects;
  if (suspects === undefined) return [];
  const runs = suspects.failingRuns.map((run) => `- Failing run: ${run.url === undefined ? "unknown" : `[run ${run.runId ?? "?"}](${run.url})`}${run.headSha === undefined ? "" : ` at ${run.headSha}`}`);
  const green = suspects.lastGreenSha === undefined ? [] : [`- Last green commit: ${suspects.lastGreenSha}`];
  const rows = suspects.jobs.map((r) => [r.key, prLink(r.pr, r.prUrl), r.mergeSha, r.rule, r.file]);
  return [text, "", ...runs, ...green, "", ...(rows.length === 0 ? ["No unverified merges."] : table(["Issue", "PR", "Merge commit", "Rule", "File"], rows))];
}

const OPEN_PR_TEXT: Readonly<Record<string, string>> = {
  labelled: "is labelled and waits for your review",
  "merge-conflict": "has a merge conflict",
  "head-changed": "changed after its checks, so it was not merged",
  "gate-coverage-only": "failed only the coverage gate",
  "pr-closed": "was closed",
  "sonar-timeout": "was left open: its CI and SonarQube results did not come in time",
  "pr-ci-failed": "was left open: its CI failed",
};

function who(need: Need): string {
  const link = prLink(need.pr, need.prUrl);
  return link === undefined ? `${need.job ?? "a job"}` : `${link} (${need.job ?? "a job"})`;
}

/** One code-written line per need: the model never words these. */
function needLine(need: Need): string {
  switch (need.code) {
    case "red-master":
      return `- master is red${need.runUrl === undefined ? "" : `: see the [failing run](${need.runUrl})`}. Nothing was reverted; find the cause.`;
    case "label-only-lock":
      return `- ${LABEL_ONLY_SENTENCE}`;
    case "open-pr":
      return `- ${who(need)} ${OPEN_PR_TEXT[need.detail ?? ""] ?? "is still open"}.`;
    case "unverified-merge":
      return `- ${who(need)} is merged, but no green master run covers it yet: check it.`;
    case "queued-carry-over":
      return `- ${need.count ?? 0} queued job(s) carry over to the next night.`;
    default:
      return `- ${who(need)} is verified on master, but SonarQube still shows the issue open.`;
  }
}

function needsBody(data: ReportData, text: string): string[] {
  return [text, "", ...data.needs.map(needLine)];
}

// ---- the report --------------------------------------------------------------------------------

function section(title: string, body: readonly string[]): string {
  return [`## ${title}`, "", ...body].join("\n");
}

function orNone(show: boolean, body: () => string[]): string[] {
  return show ? body() : [NONE];
}

/** The whole Markdown report. Every number comes from `data`; `prose` supplies only the sentences. */
export function renderReport(data: ReportData, prose: Prose): string {
  const refused = [prose.refused, ...tallyTable("Skipped by the Scout, summed over every scan", "Issues", data.refused.scoutSkipped), ...tallyTable("Skipped jobs", "Jobs", data.refused.skippedJobs), ...triageList(data.refused.triage)];
  const byClass = data.inDefault.byClass.map((entry) => `- ${entry.reasonClass}: ${entry.count}`);
  const parts: string[] = [`# Morning Report: ${data.headline.date}`];
  if (data.suspects !== undefined) parts.push(section("Suspects", suspectsBody(data, prose.suspects)));
  parts.push(section("Headline", headlineBody(data.headline, prose.headline)));
  parts.push(section("Accounts settled", orNone(data.settled.length > 0, () => [prose.settled, "", ...settledTable(data.settled)])));
  parts.push(section("Accounts in default", orNone(data.inDefault.rows.length > 0, () => [prose.inDefault, "", ...defaultTable(data.inDefault.rows), "", "By reason:", "", ...byClass])));
  parts.push(section("Accounts we refused to touch", orNone(refusedCount(data) > 0, () => refused)));
  parts.push(section("Incidents", orNone(incidentCount(data) > 0, () => incidentsBody(data, prose.incidents))));
  parts.push(section("What I need from you", orNone(data.needs.length > 0, () => needsBody(data, prose.needs))));
  const skipped = data.skippedLogLines > 0 ? [`_${data.skippedLogLines} log line(s) could not be read and were skipped._`] : [];
  return `${[...parts, ...skipped].join("\n\n")}\n`;
}
