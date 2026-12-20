import type { ReportData } from "./report-data.ts";

/**
 * The Clerk never writes a number. Code owns a fixed map of placeholders (`{prsMerged}`), each with a
 * plain meaning; the model sees the names and meanings only, writes `{prsMerged} PRs were merged`, and
 * code fills in the values after the guard. Plain character scans: no regex with backtracking.
 */

export type Placeholders = Readonly<Record<string, { meaning: string; value: string }>>;

const NUMBER_WORDS: ReadonlySet<string> = new Set([
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty",
  "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety",
  "hundred", "thousand", "dozen", "once", "twice", "thrice",
]);

const OPEN = "{";
const CLOSE = "}";

function entry(meaning: string, value: number | string | undefined): Placeholders[string] | undefined {
  return value === undefined ? undefined : { meaning, value: String(value) };
}

/** The placeholders this night's data supports: one that has no value (an unavailable reading) is left out. */
export function placeholdersOf(data: ReportData): Placeholders {
  const { headline, counts, refused, incidents } = data;
  const entries: Array<[string, Placeholders[string] | undefined]> = [
    ["prsMerged", entry("PRs merged", headline.mergedPrs)],
    ["issuesClosed", entry("issues closed in SonarQube", headline.issuesClosed)],
    ["settled", entry("accounts settled (PRs merged or labelled)", counts.settled)],
    ["abandoned", entry("accounts in default (abandoned jobs)", counts.inDefault)],
    ["skippedIssues", entry("issues the Scout refused, summed over every scan", counts.scoutSkipped)],
    ["skippedJobs", entry("jobs that were skipped", counts.skippedJobs)],
    ["scans", entry("Scout scans", refused.scans)],
    ["incidents", entry("incidents logged", counts.incidents)],
    ["crashes", entry("crew crashes", counts.crashes)],
    ["breakerTrips", entry("circuit breaker trips", counts.breakerTrips)],
    ["restarts", entry("restarts of the crew", incidents.restarts)],
    ["flakySuites", entry("distinct flaky test suites", incidents.flakySuites.length)],
    ["suspects", entry("merges with no green master run behind them yet", counts.suspects)],
    ["needs", entry("items that need a human", counts.needs)],
    ["queued", entry("jobs queued but never started", headline.jobsQueued)],
    ["inFlight", entry("jobs in flight when the crew stopped", headline.jobsInFlight)],
    ["debtRecovered", entry("technical debt recovered or added, with its unit", headline.debt.recoveredText)],
    ["duration", entry("how long the night lasted, with its unit", headline.durationText)],
  ];
  const found: Record<string, { meaning: string; value: string }> = {};
  for (const [name, item] of entries) if (item !== undefined) found[name] = item;
  return found;
}

/** What the model is told: each placeholder's name and meaning, never its value. */
export function placeholderMeanings(placeholders: Placeholders): Record<string, string> {
  return Object.fromEntries(Object.entries(placeholders).map(([name, item]) => [`{${name}}`, item.meaning]));
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isLetter(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z");
}

/** The name between a `{` at `from` and the next `}`, and where the placeholder ends; `undefined` when it is never closed. */
function placeholderAt(text: string, from: number): { name: string; end: number } | undefined {
  const close = text.indexOf(CLOSE, from);
  return close < 0 ? undefined : { name: text.slice(from + 1, close), end: close + 1 };
}

/** The letters of the word that starts at `from`. */
function wordAt(text: string, from: number): string {
  let end = from;
  while (end < text.length && isLetter(text.charAt(end))) end += 1;
  return text.slice(from, end);
}

/**
 * Why the model's raw text cannot be used, or `undefined` when it holds no digit, no number word and no
 * placeholder outside `known`.
 */
export function numberProblem(text: string, known: Placeholders): string | undefined {
  let i = 0;
  while (i < text.length) {
    const ch = text.charAt(i);
    if (isDigit(ch)) return "it has a digit: the model never writes a number";
    if (ch === OPEN) {
      const found = placeholderAt(text, i);
      if (found === undefined || !Object.hasOwn(known, found.name)) return `it has a placeholder that is not known (${text.slice(i, found?.end ?? i + 1)})`;
      i = found.end;
    } else if (isLetter(ch)) {
      const word = wordAt(text, i);
      if (NUMBER_WORDS.has(word.toLowerCase())) return `it has a number word (${word.toLowerCase()})`;
      i += word.length;
    } else {
      i += 1;
    }
  }
  return undefined;
}

/** `text` with each placeholder replaced by its value; run only on text that passed `numberProblem`. */
export function fillPlaceholders(text: string, known: Placeholders): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const found = text.charAt(i) === OPEN ? placeholderAt(text, i) : undefined;
    if (found === undefined) {
      out += text.charAt(i);
      i += 1;
    } else {
      out += known[found.name]?.value ?? "";
      i = found.end;
    }
  }
  return out;
}
