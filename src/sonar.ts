import type { Clock } from "./clock.ts";
import { ShapeError, asRecord, mapRecords, num, optNum, optStr, str } from "./json.ts";
import type { JsonObject } from "./json.ts";

/** The slice of `fetch` the client uses. The real `fetch` fits; tests pass a fake. */
export type FetchFn = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<Response>;

/** The measures the Morning Report compares: technical debt in minutes, code smells, coverage in percent. */
export const REPORT_MEASURES = ["sqale_index", "code_smells", "coverage"] as const;

const PAGE_SIZE = 500;
/** SonarQube refuses to page past this many results. */
const MAX_RESULTS = 10_000;
const OPEN_STATUSES = "OPEN,CONFIRMED";
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 1000;
const DEFAULT_TIMEOUT_MS = 30_000;
const STILL_OPEN = new Set(["OPEN", "CONFIRMED", "REOPENED"]);

export type SonarOptions = {
  fetch: FetchFn;
  host: string;
  organization: string;
  project: string;
  /** Sent as `Authorization: Bearer` when present. Reads of a public project work without it. */
  token?: string;
  clock: Clock;
  /** Tries per request (the first one included) for a 429, a 5xx or a network failure. */
  maxAttempts?: number;
  /** Wait before the second try; it doubles for each one after. */
  retryDelayMs?: number;
  timeoutMs?: number;
};

export type SonarErrorKind = "http" | "network" | "json" | "limit";

/** Why a SonarQube call failed. The token never appears in `message`. */
export class SonarError extends Error {
  readonly kind: SonarErrorKind;
  readonly path: string;
  /** The HTTP status, for `http` errors. */
  readonly status: number | undefined;

  constructor(kind: SonarErrorKind, path: string, detail: string, status?: number) {
    super(`sonarqube ${path}: ${detail}`);
    this.name = "SonarError";
    this.kind = kind;
    this.path = path;
    this.status = status;
  }
}

export type SonarIssue = {
  key: string;
  rule: string;
  /** `<project>:<file path>`. */
  component: string;
  message: string;
  /** `issueStatus` when SonarQube sends it, else the older `status`: OPEN, CONFIRMED, FIXED, CLOSED, ... */
  status: string;
  line?: number;
  severity?: string;
  type?: string;
  effort?: string;
  creationDate?: string;
};

export type GateCondition = {
  metric: string;
  status: string;
  comparator?: string;
  threshold?: string;
  actual?: string;
};

export type GateResult = { state: "ok" | "error"; conditions: GateCondition[] };
export type PrGate = { state: "pending" } | GateResult;

export type Sonar = {
  /** Every OPEN or CONFIRMED issue of the given rules. No rules means no issues. */
  openIssues(rules: readonly string[]): Promise<SonarIssue[]>;
  /** One issue in any status, so a closed one shows as closed. `undefined` when SonarQube has no such issue. */
  issue(key: string): Promise<SonarIssue | undefined>;
  /** The quality gate for a PR, counted only for `headSha`: anything else is `pending`. */
  prGate(pr: number | string, headSha: string): Promise<PrGate>;
  /** Open issues of a PR's analysis; every one of them is new. */
  prNewIssues(pr: number | string): Promise<SonarIssue[]>;
  branchGate(branch: string): Promise<GateResult>;
  /** The commit of the newest analysis of a branch, or `undefined` when SonarQube has none (or none with a revision). */
  analysisRevision(branch: string): Promise<string | undefined>;
  /** Numeric values of the given metrics. A metric SonarQube has no value for is left out. */
  measures(keys: readonly string[], branch?: string): Promise<Record<string, number>>;
  ruleName(key: string): Promise<string>;
};

/** Anything that is not OPEN, CONFIRMED or REOPENED. */
export function isClosed(issue: SonarIssue): boolean {
  return !STILL_OPEN.has(issue.status);
}

type Params = ReadonlyArray<readonly [string, string]>;

type Transport = {
  get<T>(path: string, params: Params, read: (body: JsonObject) => T): Promise<T>;
  /** Like `get`, but a 404 answers `undefined`. */
  getIfFound<T>(path: string, params: Params, read: (body: JsonObject) => T): Promise<T | undefined>;
};

function redact(text: string, token: string | undefined): string {
  return token === undefined || token === "" ? text : text.split(token).join("***");
}

function isRetryable(status: number): boolean {
  return status === 429 || status >= 500;
}

function errorMessageOf(body: string): string | undefined {
  try {
    const first = asRecord(JSON.parse(body), "body");
    const errors = first["errors"];
    const entry = Array.isArray(errors) ? errors[0] : undefined;
    return entry === undefined ? undefined : str(asRecord(entry, "error"), "msg", "error");
  } catch {
    return undefined;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Cuts every trailing `/`. A plain loop: a regex for this backtracks (SonarQube typescript:S8786). */
function trimTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "/") end -= 1;
  return text.slice(0, end);
}

function createTransport(options: SonarOptions): Transport {
  const { fetch: doFetch, clock, token } = options;
  const host = trimTrailingSlashes(options.host);
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token !== undefined && token !== "") headers["Authorization"] = `Bearer ${token}`;

  async function httpError(path: string, response: Response): Promise<SonarError> {
    const body = await response.text().catch(() => "");
    const detail = errorMessageOf(body);
    const text = `HTTP ${response.status}${detail === undefined ? "" : `: ${detail}`}`;
    return new SonarError("http", path, redact(text, token), response.status);
  }

  async function attempt(path: string, url: string): Promise<Response | SonarError> {
    try {
      return await doFetch(url, { headers: { ...headers }, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      return new SonarError("network", path, redact(errorText(error), token));
    }
  }

  /** Retries a network failure, a 429 and a 5xx with back-off; any other response comes back as it is. */
  async function send(path: string, url: string): Promise<Response> {
    let failure: SonarError | undefined;
    for (let tried = 1; tried <= maxAttempts; tried += 1) {
      if (tried > 1) await clock.sleep(retryDelayMs * 2 ** (tried - 2));
      const outcome = await attempt(path, url);
      if (outcome instanceof SonarError) {
        failure = outcome;
      } else if (isRetryable(outcome.status)) {
        failure = await httpError(path, outcome);
      } else {
        return outcome;
      }
    }
    throw failure ?? new SonarError("network", path, "no attempt was made");
  }

  async function bodyText(path: string, response: Response): Promise<string> {
    try {
      return await response.text();
    } catch (error) {
      throw new SonarError("network", path, redact(errorText(error), token));
    }
  }

  function decode<T>(path: string, text: string, read: (body: JsonObject) => T): T {
    try {
      return read(asRecord(JSON.parse(text), "response"));
    } catch (error) {
      const reason = error instanceof ShapeError ? error.message : `not valid JSON (${errorText(error)})`;
      throw new SonarError("json", path, redact(reason, token));
    }
  }

  function request(path: string, params: Params): Promise<Response> {
    const query = new URLSearchParams(params.map(([name, value]) => [name, value])).toString();
    return send(path, `${host}${path}?${query}`);
  }

  async function finish<T>(path: string, response: Response, read: (body: JsonObject) => T): Promise<T> {
    if (!response.ok) throw await httpError(path, response);
    return decode(path, await bodyText(path, response), read);
  }

  async function get<T>(path: string, params: Params, read: (body: JsonObject) => T): Promise<T> {
    return finish(path, await request(path, params), read);
  }

  async function getIfFound<T>(path: string, params: Params, read: (body: JsonObject) => T): Promise<T | undefined> {
    const response = await request(path, params);
    return response.status === 404 ? undefined : finish(path, response, read);
  }

  return { get, getIfFound };
}

function readIssue(item: JsonObject, where: string): SonarIssue {
  const issue: SonarIssue = {
    key: str(item, "key", where),
    rule: str(item, "rule", where),
    component: str(item, "component", where),
    message: str(item, "message", where),
    status: optStr(item, "issueStatus", where) ?? str(item, "status", where),
  };
  const line = optNum(item, "line", where);
  if (line !== undefined) issue.line = line;
  for (const key of ["severity", "type", "effort", "creationDate"] as const) {
    const value = optStr(item, key, where);
    if (value !== undefined) issue[key] = value;
  }
  return issue;
}

type IssuePage = { issues: SonarIssue[]; total: number };

function readIssuePage(body: JsonObject): IssuePage {
  const paging = asRecord(body["paging"], "response.paging");
  return { issues: mapRecords(body, "issues", "response", readIssue), total: num(paging, "total", "response.paging") };
}

function readCondition(item: JsonObject, where: string): GateCondition {
  const condition: GateCondition = { metric: str(item, "metricKey", where), status: str(item, "status", where) };
  const comparator = optStr(item, "comparator", where);
  const threshold = optStr(item, "errorThreshold", where);
  const actual = optStr(item, "actualValue", where);
  if (comparator !== undefined) condition.comparator = comparator;
  if (threshold !== undefined) condition.threshold = threshold;
  if (actual !== undefined) condition.actual = actual;
  return condition;
}

function readGate(body: JsonObject): GateResult {
  const status = asRecord(body["projectStatus"], "response.projectStatus");
  const value = str(status, "status", "response.projectStatus");
  const conditions = status["conditions"] === undefined ? [] : mapRecords(status, "conditions", "response.projectStatus", readCondition);
  if (value === "OK") return { state: "ok", conditions };
  if (value === "ERROR") return { state: "error", conditions };
  throw new ShapeError(`response.projectStatus.status is "${value}", expected OK or ERROR`);
}

/** The commit SonarQube analysed for a PR, or `undefined` when it has not analysed the PR. */
function analysedCommit(body: JsonObject, pr: string): string | undefined {
  const found = mapRecords(body, "pullRequests", "response", (item, where) => ({
    key: str(item, "key", where),
    sha: item["commit"] === undefined ? undefined : optStr(asRecord(item["commit"], `${where}.commit`), "sha", `${where}.commit`),
  })).find((candidate) => candidate.key === pr);
  return found?.sha;
}

/** The `revision` of the newest analysis (SonarQube lists them newest first). */
function newestRevision(body: JsonObject): string | undefined {
  const [newest] = mapRecords(body, "analyses", "response", (item, where) => ({ revision: optStr(item, "revision", where) }));
  return newest?.revision;
}

function readMeasures(body: JsonObject): Record<string, number> {
  const component = asRecord(body["component"], "response.component");
  const result: Record<string, number> = {};
  for (const measure of mapRecords(component, "measures", "response.component", (item, where) => ({
    metric: str(item, "metric", where),
    value: optStr(item, "value", where),
  }))) {
    const value = Number(measure.value);
    if (measure.value !== undefined && measure.value !== "" && Number.isFinite(value)) result[measure.metric] = value;
  }
  return result;
}

function readRuleName(body: JsonObject): string {
  return str(asRecord(body["rule"], "response.rule"), "name", "response.rule");
}

export function createSonar(options: SonarOptions): Sonar {
  const transport = createTransport(options);
  const { project, organization } = options;
  const ruleNames = new Map<string, string>();

  /** Every page of an issue search. Fails loudly instead of cutting a result set that is too big to page. */
  async function allIssues(filters: Params): Promise<SonarIssue[]> {
    const collected: SonarIssue[] = [];
    for (let page = 1; ; page += 1) {
      const params: Params = [...filters, ["ps", String(PAGE_SIZE)], ["p", String(page)]];
      const result = await transport.get("/api/issues/search", params, readIssuePage);
      if (result.total > MAX_RESULTS) {
        throw new SonarError("limit", "/api/issues/search", `${result.total} issues is more than the ${MAX_RESULTS} SonarQube can page`);
      }
      collected.push(...result.issues);
      if (result.issues.length === 0 || collected.length >= result.total) return collected;
    }
  }

  async function openIssues(rules: readonly string[]): Promise<SonarIssue[]> {
    if (rules.length === 0) return [];
    return allIssues([
      ["componentKeys", project],
      ["rules", rules.join(",")],
      ["issueStatuses", OPEN_STATUSES],
    ]);
  }

  async function issue(key: string): Promise<SonarIssue | undefined> {
    const params: Params = [
      ["issues", key],
      ["componentKeys", project],
      ["ps", "1"],
    ];
    const page = await transport.get("/api/issues/search", params, readIssuePage);
    return page.issues.find((candidate) => candidate.key === key);
  }

  async function prGate(pr: number | string, headSha: string): Promise<PrGate> {
    const prKey = String(pr);
    const analysed = await transport.get("/api/project_pull_requests/list", [["project", project]], (body) => analysedCommit(body, prKey));
    if (analysed !== headSha) return { state: "pending" };
    const gate = await transport.getIfFound(
      "/api/qualitygates/project_status",
      [
        ["projectKey", project],
        ["pullRequest", prKey],
      ],
      readGate,
    );
    return gate ?? { state: "pending" };
  }

  async function prNewIssues(pr: number | string): Promise<SonarIssue[]> {
    return allIssues([
      ["componentKeys", project],
      ["pullRequest", String(pr)],
      ["issueStatuses", OPEN_STATUSES],
    ]);
  }

  async function branchGate(branch: string): Promise<GateResult> {
    return transport.get(
      "/api/qualitygates/project_status",
      [
        ["projectKey", project],
        ["branch", branch],
      ],
      readGate,
    );
  }

  async function analysisRevision(branch: string): Promise<string | undefined> {
    return transport.get(
      "/api/project_analyses/search",
      [
        ["project", project],
        ["branch", branch],
        ["ps", "1"],
      ],
      newestRevision,
    );
  }

  async function measures(keys: readonly string[], branch?: string): Promise<Record<string, number>> {
    const params: Array<readonly [string, string]> = [
      ["component", project],
      ["metricKeys", keys.join(",")],
    ];
    if (branch !== undefined) params.push(["branch", branch]);
    return transport.get("/api/measures/component", params, readMeasures);
  }

  async function ruleName(key: string): Promise<string> {
    const cached = ruleNames.get(key);
    if (cached !== undefined) return cached;
    const name = await transport.get(
      "/api/rules/show",
      [
        ["key", key],
        ["organization", organization],
      ],
      readRuleName,
    );
    ruleNames.set(key, name);
    return name;
  }

  return { openIssues, issue, prGate, prNewIssues, branchGate, analysisRevision, measures, ruleName };
}
