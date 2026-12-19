/** The calls S7773 is about. `isNaN`/`isFinite` behave differently from `Number.*`, so Scout never fixes them. */
export const PARSE_NAMES: readonly string[] = ["parseInt", "parseFloat"];
export const GLOBAL_NAMES: readonly string[] = ["parseInt", "parseFloat", "isNaN", "isFinite"];

function isIdentifierChar(ch: string | undefined): boolean {
  return ch !== undefined && /^[\w$]$/.test(ch);
}

/**
 * Where each bare call starts: `name(` not preceded by `.` or an identifier character, so
 * `Number.parseInt(` and `x.parseInt(` and `myparseInt(` are not bare. It scans characters with
 * `indexOf`, with no backtracking pattern.
 */
export function bareCallIndexes(text: string, names: readonly string[]): number[] {
  const found: number[] = [];
  for (const name of names) {
    const needle = `${name}(`;
    for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
      const before = at === 0 ? undefined : text[at - 1];
      if (before !== "." && !isIdentifierChar(before)) found.push(at);
    }
  }
  return found.sort((a, b) => a - b);
}

export function countBareCalls(text: string, names: readonly string[]): number {
  return bareCallIndexes(text, names).length;
}
