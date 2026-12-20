/**
 * The Clerk's number guard. A "number" is a run of digits (with one decimal point between digits) or a
 * hex commit SHA of 7+ characters; `#123`, `82%` and `S7773` all yield their digits. Plain scans: no
 * regex with nested quantifiers.
 */

const MIN_SHA = 7;

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

function isLetter(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z");
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && (isDigit(ch) || isLetter(ch));
}

function isHex(ch: string): boolean {
  return isDigit(ch) || (ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F");
}

/** Seven or more hex characters, with at least one digit and one letter: a commit SHA, not a word. */
export function isShaLike(word: string): boolean {
  if (word.length < MIN_SHA) return false;
  let digit = false;
  let letter = false;
  for (const ch of word) {
    if (!isHex(ch)) return false;
    if (isDigit(ch)) digit = true;
    else letter = true;
  }
  return digit && letter;
}

/** `007` and `7.0` both read as `7`, so a number matches however it was written. */
function canonical(token: string): string {
  return String(Number(token));
}

/** The digit runs of one word, as `[start, end)` pairs. */
function digitRuns(word: string): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  let i = 0;
  while (i < word.length) {
    if (!isDigit(word[i])) {
      i += 1;
      continue;
    }
    let end = i;
    while (isDigit(word[end])) end += 1;
    runs.push([i, end]);
    i = end;
  }
  return runs;
}

/** The end of the digits after a `.` that follows a number ending at `at`, or `at` when it has no decimals. */
function decimalEnd(text: string, at: number): number {
  if (text[at] !== "." || !isDigit(text[at + 1])) return at;
  let end = at + 1;
  while (isDigit(text[end])) end += 1;
  return end;
}

/** Every number and SHA in `text`: numbers in their canonical form, SHAs lower-cased. */
export function extractNumbers(text: string): string[] {
  const found: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (!isWordChar(text[i])) {
      i += 1;
      continue;
    }
    let end = i;
    while (isWordChar(text[end])) end += 1;
    const word = text.slice(i, end);
    i = end;
    if (isShaLike(word)) {
      found.push(word.toLowerCase());
      continue;
    }
    for (const [from, to] of digitRuns(word)) {
      const stop = to === word.length ? decimalEnd(text, end) : to;
      if (stop > end) i = stop;
      found.push(canonical(stop > end ? `${word.slice(from)}${text.slice(end, stop)}` : word.slice(from, to)));
    }
  }
  return found;
}

/** What the data holds: its numbers (signs dropped, as in prose), and every number or SHA written in its strings. */
export type KnownNumbers = { numbers: Set<string>; shas: string[] };

function collect(value: unknown, known: KnownNumbers): void {
  if (typeof value === "number") {
    known.numbers.add(canonical(String(Math.abs(value))));
  } else if (typeof value === "string") {
    for (const token of extractNumbers(value)) {
      if (isShaLike(token)) known.shas.push(token);
      else known.numbers.add(token);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) collect(item, known);
  } else if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) collect(item, known);
  }
}

export function knownNumbers(data: unknown): KnownNumbers {
  const known: KnownNumbers = { numbers: new Set(), shas: [] };
  collect(data, known);
  return known;
}

/** The numbers and SHAs of `prose` that `known` does not hold: a SHA may be a prefix of one the data has. */
export function unknownNumbers(prose: string, known: KnownNumbers): string[] {
  return extractNumbers(prose).filter((token) => (isShaLike(token) ? !known.shas.some((sha) => sha.startsWith(token)) : !known.numbers.has(token)));
}
