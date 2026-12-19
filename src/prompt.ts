import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export const RULES_DIR = resolve(import.meta.dirname, "../prompts/rules");

const OPEN = "{{";
const CLOSE = "}}";

/** The four values every rule template uses. */
export type PromptFields = { file: string; line: number | string; message: string; snippet: string };

/**
 * The template file name of a rule: `typescript:S7773` is `S7773.md`; `external_eslint_repo:prefer-template`
 * is `prefer-template.md`; `external_eslint_repo:@typescript-eslint/no-unnecessary-type-assertion` is
 * `no-unnecessary-type-assertion.md`. The part before the first `:` goes, and so does any `@scope/`.
 */
export function templateName(rule: string): string {
  const afterPrefix = rule.slice(rule.indexOf(":") + 1);
  return `${basename(afterPrefix)}.md`;
}

/** The text of the rule's template in `prompts/rules/`. A missing template is an error: the job is abandoned. */
export function templateFor(rule: string, dir: string = RULES_DIR): string {
  const path = join(dir, templateName(rule));
  if (!existsSync(path)) throw new Error(`no prompt template for rule ${rule} (expected ${path})`);
  return readFileSync(path, "utf8");
}

/**
 * Fills `{{file}}`, `{{line}}`, `{{message}}` and `{{snippet}}`. One pass over the template's characters,
 * so a value that itself holds `{{` (a snippet of template code) is never read as a placeholder. Throws
 * on any other `{{name}}`, and on a `{{` that never closes.
 */
export function fillTemplate(template: string, fields: PromptFields): string {
  const values: Readonly<Record<string, string>> = {
    file: fields.file,
    line: String(fields.line),
    message: fields.message,
    snippet: fields.snippet,
  };
  let out = "";
  let at = 0;
  for (;;) {
    const open = template.indexOf(OPEN, at);
    if (open < 0) return out + template.slice(at);
    const close = template.indexOf(CLOSE, open + OPEN.length);
    if (close < 0) throw new Error(`the template has an unclosed ${OPEN} at character ${open}`);
    const name = template.slice(open + OPEN.length, close).trim();
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    if (value === undefined) throw new Error(`the template has an unfilled placeholder ${OPEN}${name}${CLOSE}`);
    out += template.slice(at, open) + value;
    at = close + CLOSE.length;
  }
}

/** A fence longer than any run of backticks in the lines, so they cannot close it early. */
function fenceFor(lines: readonly string[]): string {
  let fence = "```";
  while (lines.some((line) => line.includes(fence))) fence += "`";
  return fence;
}

/**
 * The retry prompt: the filled template, then what the checks said. Never the previous diff and never
 * Tirion's own output (the bake-off's full-diff feedback made both retries worse).
 */
export function retryPrompt(filled: string, errorLines: readonly string[], line: number | string): string {
  const fence = fenceFor(errorLines);
  return [
    filled.trimEnd(),
    "",
    "Your previous attempt was rejected. The file is back to its original state. The checks reported:",
    fence,
    ...errorLines,
    fence,
    "",
    `Fix line ${line} again, following the instructions above.`,
    "",
  ].join("\n");
}

/**
 * Writes `<nightDir>/prompts/<key>-a<N>.md` and returns its absolute path. A file that is already there
 * (a resumed attempt) is returned as it is: attempt 2's feedback lived only in memory, and the file is
 * its durable copy.
 */
export function writeJobPrompt(nightDir: string, key: string, attempt: number, text: string): string {
  const dir = resolve(nightDir, "prompts");
  const path = join(dir, `${key}-a${attempt}.md`);
  if (existsSync(path)) return path;
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, text);
  return path;
}
