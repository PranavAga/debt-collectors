import type { AskJson, AskResult, JsonAgent } from "./models.ts";
import type { ReportData } from "./report-data.ts";
import { fillPlaceholders, numberProblem, placeholderMeanings, placeholdersOf } from "./report-numbers.ts";
import type { Placeholders } from "./report-numbers.ts";
import { PARAGRAPHS, fallbackProse, renderReport, shownParagraphs } from "./report-render.ts";
import type { Paragraph, Prose } from "./report-render.ts";

export { LABEL_ONLY_SENTENCE, NONE } from "./report-render.ts";

/** Longest paragraph taken from the model; a longer one is a ramble, and the fallback replaces it. */
const MAX_PARAGRAPH_CHARS = 700;

/** Reports which paragraph the code replaced, and why (stderr in the CLI, a log line in a test). */
export type Notes = (line: string) => void;

const NO_NOTES: Notes = () => undefined;

const INSTRUCTIONS = `You are the Clerk of the Debt Collectors, a crew that pays down a code base's technical debt overnight. You write the short prose of the Morning Report. You are given JSON with "placeholders" (each name with its meaning) and the night's "data".
Rules:
- Write plain sentences only. Never write a table, a list, a heading or a code block: the report's tables are made by code.
- You never write a number. No digit, no number word (one, two, twice, dozen, hundred and so on), no PR number, no commit SHA. To say how many, write a placeholder from "placeholders" in braces, for example "{prsMerged} PRs were merged."; code fills in the real value. Use only the names given; any other name, digit or number word discards your paragraph.
- One or two sentences per paragraph. Only restate what that section's table shows. Give no causes and no judgements about the code. Do not write "duplicate", "unsafe" or a similar word unless that word is in the data.
- If something is unavailable, say it is unavailable.
- Tone: honest and readable, a little fun is welcome (a collection notice, a debt collector's letter), never spin a bad night.
Answer with JSON: "headline" (two or three sentences about the night), and one sentence each for "suspects" (the merges that may have broken master), "settled" (accounts settled), "inDefault" (accounts in default), "refused" (accounts the crew refused to touch), "incidents", and "needs" (what the human must do first).`;

const SCHEMA = {
  type: "object",
  properties: Object.fromEntries(PARAGRAPHS.map((name) => [name, { type: "string" }])),
  required: [...PARAGRAPHS],
  additionalProperties: false,
};

export const CLERK_AGENT: JsonAgent = { name: "clerk", instructions: INSTRUCTIONS, schema: SCHEMA };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Any object is accepted; each known key that holds a string is kept, and a missing one falls back to the code's sentence. */
function validateProse(raw: unknown): Partial<Prose> | undefined {
  if (!isRecord(raw)) return undefined;
  const found: Partial<Prose> = {};
  for (const name of PARAGRAPHS) {
    const value = raw[name];
    if (typeof value === "string") found[name] = value;
  }
  return found;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Why a paragraph from the model cannot go in the report, or `undefined` when it can. */
function problemWith(text: string, known: Placeholders): string | undefined {
  if (text === "") return "it is empty";
  if (text.length > MAX_PARAGRAPH_CHARS) return "it is too long";
  if (text.includes("|") || text.startsWith("#") || text.includes("```")) return "it holds markdown structure";
  return numberProblem(text, known);
}

/** The model's paragraphs that pass the guard, placeholders filled in; the others are noted and left for the fallback. */
function guarded(answer: Partial<Prose>, shown: readonly Paragraph[], known: Placeholders, note: Notes): Partial<Prose> {
  const kept: Partial<Prose> = {};
  for (const name of shown) {
    const offered = answer[name];
    if (offered === undefined) continue;
    const text = oneLine(offered);
    const problem = problemWith(text, known);
    if (problem === undefined) kept[name] = fillPlaceholders(text, known);
    else note(`clerk: paragraph "${name}" replaced by the code-written sentence: ${problem}`);
  }
  return kept;
}

async function modelProse(data: ReportData, ask: AskJson | undefined, note: Notes): Promise<Partial<Prose>> {
  if (ask === undefined) return {};
  const known = placeholdersOf(data);
  const answer = await ask(CLERK_AGENT, JSON.stringify({ placeholders: placeholderMeanings(known), data }), validateProse).catch((error: unknown): AskResult<Partial<Prose>> => ({ ok: false, kind: "unreachable", detail: error instanceof Error ? error.message : String(error) }));
  if (!answer.ok) {
    note(`clerk: the model answered ${answer.kind} (${answer.detail}); every paragraph uses the code-written sentence`);
    return {};
  }
  return guarded(answer.value, shownParagraphs(data), known, note);
}

/**
 * The Morning Report as Markdown. Code renders the title, headings, numbers, tables and links; the
 * model (when `ask` is given) writes only short prose with placeholders for every number; a paragraph
 * that holds a digit, a number word or an unknown placeholder is replaced by a sentence made from the
 * data, and the placeholders of the others are filled by code. The report is always written, with or
 * without a model.
 */
export async function writeMorningReport(data: ReportData, ask: AskJson | undefined, note: Notes = NO_NOTES): Promise<string> {
  const fallback = fallbackProse(data);
  const fromModel = await modelProse(data, ask, note);
  return renderReport(data, { ...fallback, ...fromModel });
}
