import { scriptedModel } from "@future-agi/omega-core/testing";
import type { Clock } from "../../src/clock.ts";
import { createSonar } from "../../src/sonar.ts";
import type { Sonar } from "../../src/sonar.ts";
import { createFakeFetch } from "./fakeFetch.ts";
import type { FakeFetch, FetchReply } from "./fakeFetch.ts";
import { createFakeRunner } from "./fakeRunner.ts";
import type { FakeRunner, Reply } from "./fakeRunner.ts";

export const PROJECT = "PranavAga_prl-citizen-frontend";
export const S7773 = "typescript:S7773";
export const PREFER_TEMPLATE = "external_eslint_repo:prefer-template";
export const NO_ELSE_RETURN = "external_eslint_repo:no-else-return";
export const S9383 = "typescript:S9383";
export const S2699 = "typescript:S2699";

/** An issue as SonarQube's search returns it. */
export type RawIssue = { key: string; rule: string; component: string; message: string; status: string; line?: number };

export function rawIssue(key: string, file: string, line: number, rule: string = S7773, message = "Prefer the `Number` namespace function over the global one."): RawIssue {
  return { key, rule, component: `${PROJECT}:${file}`, message, status: "OPEN", line };
}

/** Sleeps never wait. */
export const instantClock: Clock = { now: () => 0, sleep: () => Promise.resolve(), every: () => () => undefined };

export type SonarData = { fixable?: RawIssue[]; refused?: RawIssue[]; ruleNameReply?: FetchReply };

function pageOf(issues: RawIssue[]): FetchReply {
  return { body: { total: issues.length, issues, paging: { pageIndex: 1, pageSize: 500, total: issues.length } } };
}

/** A fake SonarQube: the report-only rules get `refused`, every other rule list gets `fixable`. */
export function sonarFetch(data: SonarData = {}): FakeFetch {
  return createFakeFetch((url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/api/rules/show") return data.ruleNameReply ?? { body: { rule: { name: `Name of ${searchParams.get("key")}` } } };
    if (pathname === "/api/measures/component") return { body: { component: { measures: [{ metric: "sqale_index", value: "600" }, { metric: "code_smells", value: "40" }, { metric: "coverage", value: "81.5" }] } } };
    if (pathname !== "/api/issues/search") return undefined;
    const refused = (searchParams.get("rules") ?? "").includes("S9383");
    return pageOf((refused ? data.refused : data.fixable) ?? []);
  });
}

export function fakeSonar(data: SonarData = {}): { sonar: Sonar; fetch: FakeFetch } {
  const fetch = sonarFetch(data);
  const sonar = createSonar({ fetch, host: "https://sonarcloud.io", organization: "pranavaga", project: PROJECT, clock: instantClock, maxAttempts: 1 });
  return { sonar, fetch };
}

/** Ten numbered lines of code, so a snippet has something to show. */
export function sourceText(name: string, lines = 30): string {
  return `${Array.from({ length: lines }, (_, i) => `const ${name}${i + 1} = parseInt("${i + 1}");`).join("\n")}\n`;
}

/** A target repo at `origin/master`: `files` maps path to text. Extra replies can override any command. */
export function gitRunner(files: Record<string, string>, override: (line: string) => Reply | undefined = () => undefined): FakeRunner {
  return createFakeRunner((line) => {
    const forced = override(line);
    if (forced !== undefined) return forced;
    if (line === "git fetch origin master") return {};
    if (line.includes("ls-tree")) return { stdout: Object.keys(files).join("\n") };
    const prefix = "git show origin/master:";
    const text = line.startsWith(prefix) ? files[line.slice(prefix.length)] : undefined;
    return text === undefined ? { code: 128, stderr: "fatal: path does not exist" } : { stdout: text };
  });
}

/** The source file and its sibling test, for each name. */
export function repoWith(...sources: string[]): Record<string, string> {
  const files: Record<string, string> = {};
  for (const source of sources) {
    files[source] = sourceText(source.split("/").pop() ?? "x");
    files[`${source.slice(0, -".ts".length)}.test.ts`] = "test('x', () => undefined);\n";
  }
  return files;
}

/** An S7773 message that names `parseInt`: Scout queues it by rule, with no model call. */
export const PARSE_MESSAGE = "Prefer `Number.parseInt` over `parseInt`.";

export const SAFE = '{"verdict":"SAFE","reason":"mechanical","est_lines":1}';

/** A scripted local model with the given replies (strings, or `{ content, usage }`). */
export function localModel(...turns: Parameters<typeof scriptedModel>[0]["turns"][number][]) {
  return scriptedModel({ id: "local", turns });
}
