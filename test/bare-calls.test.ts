import { describe, expect, it } from "vitest";
import { GLOBAL_NAMES, PARSE_NAMES, bareCallIndexes, countBareCalls } from "../src/bare-calls.ts";

describe("bareCallIndexes", () => {
  it("finds bare calls, in order, across names", () => {
    expect(bareCallIndexes("parseFloat(a) + parseInt(b)", PARSE_NAMES)).toEqual([0, 16]);
  });

  it("does not count a call on an object or with a longer identifier", () => {
    const text = "Number.parseInt(a); x.parseInt(b); myparseInt(c); $parseInt(d); _parseInt(e); a?.parseFloat(f)";
    expect(bareCallIndexes(text, PARSE_NAMES)).toEqual([]);
  });

  it("counts a call after punctuation or whitespace", () => {
    expect(countBareCalls("(parseInt(a), [parseFloat(b)], !isNaN(c), isFinite(d))", GLOBAL_NAMES)).toBe(4);
    expect(countBareCalls("parseInt (a)", GLOBAL_NAMES)).toBe(0);
  });
});
