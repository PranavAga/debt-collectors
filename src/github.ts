import { ShapeError, asArray, asRecord, bool, num, optStr, str } from "./json.ts";
import type { JsonObject } from "./json.ts";
import type { CommandRunner, RunResult } from "./proc.ts";

const GH_TIMEOUT_MS = 60_000;
const ERROR_LINES = 3;
const REQUIRED_CHECKS = ["ci", "SonarCloud Code Analysis"] as const;
const PR_FIELDS = "number,state,url,headRefName,headRefOid,baseRefName,isCrossRepository,mergedAt,mergeCommit,labels";
const DEFAULT_LABEL_COLOR = "0E8A16";
const DEFAULT_LABEL_DESCRIPTION = "Fixed overnight by the debt-collectors crew; ready for a human to review";
/** The buckets worst first: the check that sets a name's overall state is the first one found. */
const BUCKET_ORDER: readonly CheckBucket[] = ["fail", "cancel", "pending", "pass", "skipping"];

export type CheckBucket = "pass" | "fail" | "pending" | "skipping" | "cancel";
export type PrStateName = "OPEN" | "CLOSED" | "MERGED";

export type GitHubOptions = {
  run: CommandRunner;
  /** `owner/name`. */
  repo: string;
  cwd: string;
  baseBranch: string;
};

export type GhErrorKind = RunResult["status"] | "parse";

/** Why a `gh` call failed: its exit code and the first lines of stderr, never a token. */
export class GhError extends Error {
  readonly kind: GhErrorKind;
  readonly args: readonly string[];
  readonly exitCode: number | undefined;
  readonly stderr: string;

  constructor(kind: GhErrorKind, args: readonly string[], detail: string, exitCode?: number, stderr = "") {
    super(`gh ${args.join(" ")}: ${detail}`);
    this.name = "GhError";
    this.kind = kind;
    this.args = args;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

export type PrRef = { number: number; state: PrStateName; url: string; headSha: string };
export type CreatedPr = PrRef & { created: boolean };

export type PrView = {
  number: number;
  state: PrStateName;
  url: string;
  headBranch: string;
  headSha: string;
  baseBranch: string;
  isCrossRepository: boolean;
  mergedAt?: string;
  mergeSha?: string;
  labels: string[];
};

export type Check = { name: string; bucket: CheckBucket; state: string; workflow?: string };
export type CheckSummary = {
  /** True only when every required check is `pass`. */
  pass: boolean;
  /** `fail` if a required check failed or was cancelled, `pass` if all passed, else `pending` (running, skipped or not reported yet). */
  state: "pass" | "fail" | "pending";
  required: Record<string, CheckBucket | "missing">;
};
export type PrChecks = { checks: Check[]; summary: CheckSummary };

export type MergeResult =
  | { merged: true; already: boolean; mergeSha?: string }
  | { merged: false; reason: "not-ours" | "not-open" | "head-changed" };

export type MasterRun = { id: number; headSha: string; status: string; conclusion: string | undefined; event: string };

export type LabelOptions = { color?: string; description?: string };

export type GitHub = {
  /** The PR for a head branch, in any state; an open one wins, else the newest. */
  findPr(branch: string): Promise<PrRef | undefined>;
  /** Finds the branch's PR first and creates one only when there is none, so never a duplicate. */
  findOrCreatePr(input: { branch: string; title: string; body: string }): Promise<CreatedPr>;
  prChecks(pr: number): Promise<PrChecks>;
  prState(pr: number): Promise<PrView>;
  /** The PR is in this repo, from a branch of this repo, and into the base branch. */
  isOurPr(view: PrView): boolean;
  /** Squash-merges a PR that is ours, open and still at `headSha`; otherwise says why it did not. */
  merge(pr: number, headSha: string): Promise<MergeResult>;
  /** `true` when it deleted the branch, `false` when it was already gone. */
  deleteRemoteBranch(branch: string): Promise<boolean>;
  ensureLabel(name: string, options?: LabelOptions): Promise<void>;
  addLabel(pr: number, name: string): Promise<void>;
  masterRuns(limit: number): Promise<MasterRun[]>;
};

/** Token shapes `gh` can print. Stripped from anything that goes into an error. */
const TOKEN_PATTERN = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;

function scrub(text: string): string {
  return text.replace(TOKEN_PATTERN, "***");
}

function firstLines(text: string): string {
  return scrub(text.trim().split(/\r?\n/).slice(0, ERROR_LINES).join(" | "));
}

type Exited = Extract<RunResult, { status: "exited" }>;

function describe(result: RunResult): string {
  switch (result.status) {
    case "exited":
      return `exit ${result.code}: ${firstLines(result.stderr || result.stdout)}`;
    case "timeout":
      return `timed out after ${result.timeoutMs} ms`;
    case "spawn-error":
      return `could not run: ${scrub(result.message)}`;
  }
}

/** Parses and checks a `gh --json` answer; unparseable or misshapen output is a `parse` error, whatever the exit code. */
function decode<T>(args: readonly string[], result: Exited, read: (data: unknown) => T): T {
  const stderr = firstLines(result.stderr);
  let data: unknown;
  try {
    data = JSON.parse(result.stdout);
  } catch {
    throw new GhError("parse", args, `output is not JSON (exit ${result.code}): ${firstLines(result.stdout || result.stderr)}`, result.code, stderr);
  }
  try {
    return read(data);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new GhError("parse", args, `unexpected output (exit ${result.code}): ${scrub(reason)}`, result.code, stderr);
  }
}

function readState(item: JsonObject, where: string): PrStateName {
  const state = str(item, "state", where);
  if (state === "OPEN" || state === "CLOSED" || state === "MERGED") return state;
  throw new ShapeError(`${where}.state is "${state}", expected OPEN, CLOSED or MERGED`);
}

function readBucket(item: JsonObject, where: string): CheckBucket {
  const bucket = str(item, "bucket", where);
  const known = BUCKET_ORDER.find((candidate) => candidate === bucket);
  if (known !== undefined) return known;
  throw new ShapeError(`${where}.bucket is "${bucket}", expected pass, fail, pending, skipping or cancel`);
}

function readCheck(item: JsonObject, where: string): Check {
  const check: Check = { name: str(item, "name", where), bucket: readBucket(item, where), state: str(item, "state", where) };
  const workflow = optStr(item, "workflow", where);
  if (workflow !== undefined && workflow !== "") check.workflow = workflow;
  return check;
}

type Listed = { ref: PrRef; fromThisRepo: boolean };

function readListedPr(item: JsonObject, where: string): Listed {
  const ref: PrRef = {
    number: num(item, "number", where),
    state: readState(item, where),
    url: str(item, "url", where),
    headSha: str(item, "headRefOid", where),
  };
  return { ref, fromThisRepo: !bool(item, "isCrossRepository", where) };
}

function readView(item: JsonObject): PrView {
  const where = "pr";
  const view: PrView = {
    number: num(item, "number", where),
    state: readState(item, where),
    url: str(item, "url", where),
    headBranch: str(item, "headRefName", where),
    headSha: str(item, "headRefOid", where),
    baseBranch: str(item, "baseRefName", where),
    isCrossRepository: bool(item, "isCrossRepository", where),
    labels: asArray(item["labels"], "pr.labels").map((label, index) => str(asRecord(label, `pr.labels[${index}]`), "name", "pr.labels")),
  };
  const mergedAt = optStr(item, "mergedAt", where);
  if (mergedAt !== undefined && mergedAt !== "") view.mergedAt = mergedAt;
  const mergeCommit = item["mergeCommit"];
  if (mergeCommit !== undefined && mergeCommit !== null) view.mergeSha = str(asRecord(mergeCommit, "pr.mergeCommit"), "oid", "pr.mergeCommit");
  return view;
}

function readRun(item: JsonObject, where: string): MasterRun {
  const conclusion = optStr(item, "conclusion", where);
  return {
    id: num(item, "databaseId", where),
    headSha: str(item, "headSha", where),
    status: str(item, "status", where),
    conclusion: conclusion === "" ? undefined : conclusion,
    event: str(item, "event", where),
  };
}

/** The worst bucket among the checks with this name, or `missing` when none reports. */
function worstBucket(checks: readonly Check[], name: string): CheckBucket | "missing" {
  const buckets = checks.filter((check) => check.name === name).map((check) => check.bucket);
  return BUCKET_ORDER.find((bucket) => buckets.includes(bucket)) ?? "missing";
}

function summarize(checks: readonly Check[]): CheckSummary {
  const required: Record<string, CheckBucket | "missing"> = {};
  for (const name of REQUIRED_CHECKS) required[name] = worstBucket(checks, name);
  const buckets = Object.values(required);
  const failed = buckets.some((bucket) => bucket === "fail" || bucket === "cancel");
  const pass = buckets.every((bucket) => bucket === "pass");
  return { pass, state: overallState(failed, pass), required };
}

function overallState(failed: boolean, pass: boolean): CheckSummary["state"] {
  if (failed) return "fail";
  return pass ? "pass" : "pending";
}

/** `gh pr list` can show a PR from a fork with the same branch name; only this repo's own count. */
function pickPr(listed: readonly Listed[]): PrRef | undefined {
  const byNewest = listed.filter((item) => item.fromThisRepo).map((item) => item.ref).sort((a, b) => b.number - a.number);
  return byNewest.find((pr) => pr.state === "OPEN") ?? byNewest[0];
}

const GONE_PATTERN = /\(HTTP (?:404|422)\)/;
const NO_CHECKS_PATTERN = /no checks reported/i;

function encodeRefPath(branch: string): string {
  return branch.split("/").map(encodeURIComponent).join("/");
}

export function isOurPrOf(repo: string, baseBranch: string, view: PrView): boolean {
  return view.url.startsWith(`https://github.com/${repo}/pull/`) && !view.isCrossRepository && view.baseBranch === baseBranch;
}

export function createGitHub(options: GitHubOptions): GitHub {
  const { run, repo, cwd, baseBranch } = options;

  /** Runs `gh` with the login it has stored: no token and no extra environment pass through here. */
  async function tryGh(args: readonly string[]): Promise<Exited> {
    const result = await run("gh", args, { cwd, timeoutMs: GH_TIMEOUT_MS });
    if (result.status === "exited") return result;
    throw new GhError(result.status, args, describe(result));
  }

  async function gh(args: readonly string[]): Promise<string> {
    const result = await tryGh(args);
    if (result.code !== 0) throw new GhError("exited", args, describe(result), result.code, firstLines(result.stderr));
    return result.stdout;
  }

  async function ghJson<T>(args: readonly string[], read: (data: unknown) => T): Promise<T> {
    const result = await tryGh(args);
    if (result.code !== 0) throw new GhError("exited", args, describe(result), result.code, firstLines(result.stderr));
    return decode(args, result, read);
  }

  async function findPr(branch: string): Promise<PrRef | undefined> {
    const args = ["pr", "list", "--repo", repo, "--head", branch, "--state", "all", "--json", "number,state,headRefOid,url,isCrossRepository", "--limit", "20"];
    const listed = await ghJson(args, (data) => asArray(data, "prs").map((item, index) => readListedPr(asRecord(item, `prs[${index}]`), `prs[${index}]`)));
    return pickPr(listed);
  }

  async function findOrCreatePr(input: { branch: string; title: string; body: string }): Promise<CreatedPr> {
    const existing = await findPr(input.branch);
    if (existing !== undefined) return { ...existing, created: false };
    await gh(["pr", "create", "--repo", repo, "--base", baseBranch, "--head", input.branch, "--title", input.title, "--body", input.body]);
    const created = await findPr(input.branch);
    if (created === undefined) {
      throw new GhError("parse", ["pr", "create", "--head", input.branch], "the PR was created but cannot be found by its head branch");
    }
    return { ...created, created: true };
  }

  async function prChecks(pr: number): Promise<PrChecks> {
    const args = ["pr", "checks", String(pr), "--repo", repo, "--json", "name,state,bucket,workflow"];
    const result = await tryGh(args);
    // `gh pr checks` exits non-zero while checks are pending or failing; the JSON is still the answer.
    if (result.stdout.trim() === "" && NO_CHECKS_PATTERN.test(result.stderr)) return { checks: [], summary: summarize([]) };
    const checks = decode(args, result, (data) => asArray(data, "checks").map((item, index) => readCheck(asRecord(item, `checks[${index}]`), `checks[${index}]`)));
    return { checks, summary: summarize(checks) };
  }

  async function prState(pr: number): Promise<PrView> {
    return ghJson(["pr", "view", String(pr), "--repo", repo, "--json", PR_FIELDS], (data) => readView(asRecord(data, "pr")));
  }

  function isOurPr(view: PrView): boolean {
    return isOurPrOf(repo, baseBranch, view);
  }

  async function merge(pr: number, headSha: string): Promise<MergeResult> {
    const view = await prState(pr);
    if (!isOurPr(view)) return { merged: false, reason: "not-ours" };
    if (view.state === "MERGED") return { merged: true, already: true, ...(view.mergeSha === undefined ? {} : { mergeSha: view.mergeSha }) };
    if (view.state !== "OPEN") return { merged: false, reason: "not-open" };
    if (view.headSha !== headSha) return { merged: false, reason: "head-changed" };
    // No --delete-branch: gh would also delete the local branch, which a worktree has checked out.
    await gh(["pr", "merge", String(pr), "--repo", repo, "--squash", "--match-head-commit", headSha]);
    return { merged: true, already: false };
  }

  async function deleteRemoteBranch(branch: string): Promise<boolean> {
    if (branch === baseBranch) throw new GhError("exited", ["api", "-X", "DELETE"], `refusing to delete the base branch ${baseBranch}`);
    // `gh api` takes no --repo: the repository is in the endpoint path.
    const args = ["api", "-X", "DELETE", `repos/${repo}/git/refs/heads/${encodeRefPath(branch)}`];
    const result = await tryGh(args);
    if (result.code === 0) return true;
    if (GONE_PATTERN.test(result.stderr)) return false;
    throw new GhError("exited", args, describe(result), result.code, firstLines(result.stderr));
  }

  async function ensureLabel(name: string, labelOptions: LabelOptions = {}): Promise<void> {
    const color = labelOptions.color ?? DEFAULT_LABEL_COLOR;
    const description = labelOptions.description ?? DEFAULT_LABEL_DESCRIPTION;
    await gh(["label", "create", name, "--repo", repo, "--color", color, "--description", description, "--force"]);
  }

  async function addLabel(pr: number, name: string): Promise<void> {
    await gh(["pr", "edit", String(pr), "--repo", repo, "--add-label", name]);
  }

  async function masterRuns(limit: number): Promise<MasterRun[]> {
    const args = ["run", "list", "--repo", repo, "--branch", baseBranch, "--workflow", "ci.yml", "--json", "databaseId,headSha,status,conclusion,event", "--limit", String(limit)];
    return ghJson(args, (data) => asArray(data, "runs").map((item, index) => readRun(asRecord(item, `runs[${index}]`), `runs[${index}]`)));
  }

  return { findPr, findOrCreatePr, prChecks, prState, isOurPr, merge, deleteRemoteBranch, ensureLabel, addLabel, masterRuns };
}
