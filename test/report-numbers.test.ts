import { describe, expect, it } from "vitest";
import { extractNumbers, isShaLike, knownNumbers, unknownNumbers } from "../src/report-numbers.ts";

describe("extractNumbers", () => {
  it("finds integers, decimals, percentages and #-style PR numbers", () => {
    expect(extractNumbers("3 PRs, 82.25% coverage, #123 and 0.5.")).toEqual(["3", "82.25", "123", "0.5"]);
  });

  it("writes a number one way whatever its spelling", () => {
    expect(extractNumbers("007 and 7.0 and 82.50")).toEqual(["7", "7", "82.5"]);
  });

  it("takes the digits out of identifiers and dates", () => {
    expect(extractNumbers("typescript:S7773 in J12 on 2026-12-19T22:00:00.000Z")).toEqual(["7773", "12", "2026", "12", "19", "22", "0", "0"]); // 22 : 00 : 00.000 (a decimal)
  });

  it("reads a version-like run as decimals and integers, and a trailing dot as a full stop", () => {
    expect(extractNumbers("version 3.2.1 shipped in 2026.")).toEqual(["3.2", "1", "2026"]);
  });

  it("recognises a commit SHA of seven or more hex characters, lower-cased, and does not split it into digits", () => {
    expect(extractNumbers("at 9F8E7D6c and abc1234 only")).toEqual(["9f8e7d6c", "abc1234"]);
  });

  it("does not take a plain word, a short hex run, or text with no digits for a number", () => {
    expect(extractNumbers("feedbad decade abc12 no numbers here")).toEqual(["12"]);
    expect(extractNumbers("")).toEqual([]);
  });

  it("copes with a long input without slowing down", () => {
    const text = `${"1".repeat(20_000)}.${"2".repeat(20_000)}!`.repeat(5);
    const started = Date.now();
    expect(extractNumbers(text)).toHaveLength(5);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("isShaLike", () => {
  it("needs seven hex characters with a digit and a letter", () => {
    expect(isShaLike("abc1234")).toBe(true);
    expect(isShaLike("abc123")).toBe(false);
    expect(isShaLike("1234567")).toBe(false);
    expect(isShaLike("abcdefa")).toBe(false);
    expect(isShaLike("abc123g")).toBe(false);
  });
});

describe("knownNumbers and unknownNumbers", () => {
  const known = knownNumbers({ merged: 3, change: -7, coverage: 82.25, nested: [{ pr: 11 }], text: "run 501 at 9f8e7d6c5b4a39281706", url: "https://x/pull/12", ok: true, none: null });

  it("holds the data's numbers (sign dropped), the numbers written in its strings, and its SHAs", () => {
    expect([...known.numbers].sort()).toEqual(["11", "12", "3", "501", "7", "82.25"].sort());
    expect(known.shas).toEqual(["9f8e7d6c5b4a39281706"]);
  });

  it("passes prose whose every number is known", () => {
    expect(unknownNumbers("3 PRs merged, #11 and #12 settled; coverage 82.25% after run 501 (7 fewer smells).", known)).toEqual([]);
  });

  it("names every number or SHA that is not in the data", () => {
    expect(unknownNumbers("99 PRs, #13, 82.5% and deadbeef12", known)).toEqual(["99", "13", "82.5", "deadbeef12"]);
  });

  it("accepts a SHA that is the start of one in the data, and refuses one that is not", () => {
    expect(unknownNumbers("see 9f8e7d6c and 9f8e7d6c5b4a39281706", known)).toEqual([]);
    expect(unknownNumbers("see 9f8e7d7c", known)).toEqual(["9f8e7d7c"]);
  });
});
