import { describe, expect, it } from "vitest";
import { buildReportData } from "../src/report-data.ts";
import { fillPlaceholders, numberProblem, placeholderMeanings, placeholdersOf } from "../src/report-numbers.ts";
import { fixtureInput } from "./helpers/reportKit.ts";

const known = { prsMerged: { meaning: "PRs merged", value: "3" }, duration: { meaning: "how long", value: "6 h 0 min" } };

describe("numberProblem", () => {
  it("accepts plain prose and known placeholders", () => {
    expect(numberProblem("{prsMerged} PRs were merged in {duration}. A good night!", known)).toBeUndefined();
    expect(numberProblem("", known)).toBeUndefined();
  });

  it("refuses any digit, wherever it sits", () => {
    expect(numberProblem("3 PRs", known)).toContain("digit");
    expect(numberProblem("PR #12", known)).toContain("digit");
    expect(numberProblem("rule S7773", known)).toContain("digit");
  });

  it("refuses every number word, whole words in any case", () => {
    for (const word of ["zero", "One", "TWELVE", "twenty", "ninety", "hundred", "thousand", "dozen", "Once", "twice", "thrice", "nine"]) {
      expect(numberProblem(`We saw ${word} of them.`, known)).toBe(`it has a number word (${word.toLowerCase()})`);
    }
    expect(numberProblem("twenty-one", known)).toContain("twenty");
  });

  it("does not take a word that merely contains a number word", () => {
    expect(numberProblem("Someone phoned, the honest ones, a bonehead, tenacity, often.", known)).toBeUndefined();
  });

  it("refuses a placeholder that is not in the map, or never closed", () => {
    expect(numberProblem("{unknown} PRs", known)).toBe("it has a placeholder that is not known ({unknown})");
    expect(numberProblem("{} PRs", known)).toContain("not known");
    expect(numberProblem("{prsMerged PRs", known)).toContain("not known");
    expect(numberProblem("{toString} PRs", known)).toContain("not known");
  });
});

describe("fillPlaceholders", () => {
  it("fills each placeholder with its value", () => {
    expect(fillPlaceholders("{prsMerged} PRs in {duration}; {prsMerged} again.", known)).toBe("3 PRs in 6 h 0 min; 3 again.");
    expect(fillPlaceholders("no placeholders", known)).toBe("no placeholders");
  });
});

describe("placeholdersOf", () => {
  const data = buildReportData(fixtureInput());
  const found = placeholdersOf(data);

  it("takes every value from the report data", () => {
    expect(found["prsMerged"]?.value).toBe("3");
    expect(found["issuesClosed"]?.value).toBe("1");
    expect(found["abandoned"]?.value).toBe("7");
    expect(found["skippedIssues"]?.value).toBe("118");
    expect(found["scans"]?.value).toBe("2");
    expect(found["debtRecovered"]?.value).toBe("2 h 0 min");
    expect(found["duration"]?.value).toBe("6 h 0 min");
    expect(found["queued"]?.value).toBe("0");
    expect(found["inFlight"]?.value).toBe("1");
  });

  it("leaves out a reading that is unavailable, so a sentence that uses it falls back", () => {
    const unmeasured = placeholdersOf(buildReportData(fixtureInput({ measuresAfter: undefined })));
    expect(unmeasured).not.toHaveProperty("debtRecovered");
  });

  it("tells the model names and meanings, never values", () => {
    const meanings = placeholderMeanings(found);
    expect(meanings["{prsMerged}"]).toBe("PRs merged");
    expect(Object.values(meanings).every((meaning) => !/\d/.test(meaning))).toBe(true);
  });
});
