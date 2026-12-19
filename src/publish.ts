import type { JsonObject, ToolDefinition } from "@future-agi/omega-core";
import type { Clock } from "./clock.ts";
import type { NightConfig } from "./config.ts";
import type { GitHub, PrChecks } from "./github.ts";
import { headSha, pushBranch, remoteBranchSha, removeWorktree } from "./git.ts";
import { readNight } from "./night.ts";
import type { Sonar, SonarIssue, GateCondition, PrGate } from "./sonar.ts";
import type { Job, JobStore } from "./state.ts";
import { isTerminal } from "./state.ts";
import { sessionIdFor } from "./tirion.ts";
import { TOOL_NAMES, abandon, describeError, enter, finished, jobTool, mustGet, reached, worktreeOf } from "./workflow.ts";
import type { WorkflowDeps } from "./workflow.ts";

/**
 * The publish steps of `label-only` mode: push, PR, SonarQube wait, label. Every one is idempotent
 * (journaled `idempotent: true`) on purpose. The plan journaled `push` as non-idempotent and resolved a
 * refused resume with `ls-remote`, but a refused step fails the whole run, and `push` sits mid-workflow,
 * so the crew would need a second run (a new lineage) for the same attempt just to get past it. `push`
 * already checks before acting, so running it again is safe. `isIndeterminate` stays for M8's merge.
 */

export const READY_LABEL = "ready-for-morning";
/** The longest wait between two polls of SonarQube and GitHub. */
export const MAX_POLL_MS = 60_000;

const COVERAGE_METRIC = "new_coverage";
const SONAR_CHECK = "SonarCloud Code Analysis";
const REQUIRED_CI = "ci";
const SHORT_SHA = 10;

export type PublishDeps = WorkflowDeps & {
  config: WorkflowDeps["config"] & Pick<NightConfig, "sonar" | "pollMs" | "sonarWaitMs" | "maxPrsPerNight">;
  github: GitHub;
  sonar: Sonar;
  clock: Clock;
};

function short(sha: string | undefined): string {
  return sha === undefined ? "nothing" : sha.slice(0, SHORT_SHA);
}

// ---- the pass condition (brief §6, amendments 16 and 17) --------------------------------------

/** What GitHub and SonarQube say about the PR's current head commit. */
export type Snapshot = { checks: PrChecks; gate: PrGate; issues: readonly SonarIssue[] };

export type Verdict =
  | { kind: "pending"; detail: string }
  | { kind: "pass" }
  /** SonarQube found something Tirion can act on: one line per new issue and per failed condition. */
  | { kind: "retry"; lines: string[] }
  /** Nothing Tirion can act on: the job is abandoned with `reason`, and the PR stays open. */
  | { kind: "incident"; reason: string };

export type FinalVerdict = Exclude<Verdict, { kind: "pending" }>;

export function issueLine(issue: SonarIssue): string {
  const where = issue.line === undefined ? "" : ` line ${issue.line}`;
  return `${issue.rule}${where}: ${issue.message}`;
}

export function conditionLine(condition: GateCondition): string {
  return `${condition.metric} ${condition.actual ?? "?"} (threshold ${condition.threshold ?? "?"})`;
}

function failedCheckNames(checks: PrChecks): string[] {
  const names = checks.checks
    .filter((check) => (check.bucket === "fail" || check.bucket === "cancel") && check.name !== SONAR_CHECK)
    .map((check) => check.name);
  const unique = [...new Set(names)].sort((a, b) => a.localeCompare(b));
  return unique.length === 0 ? [REQUIRED_CI] : unique;
}

/** The `ci` check: failed is an incident, anything but passed is still pending. */
function ciVerdict(checks: PrChecks): Verdict | undefined {
  const ci = checks.summary.required[REQUIRED_CI];
  if (ci === "fail" || ci === "cancel") return { kind: "incident", reason: `pr-ci-failed: ${failedCheckNames(checks).join(", ")}` };
  if (ci !== "pass") return { kind: "pending", detail: `ci ${ci ?? "missing"}` };
  return undefined;
}

function gateVerdict(gate: PrGate, issues: readonly SonarIssue[]): Verdict {
  if (gate.state === "pending") return { kind: "pending", detail: "the quality gate is not final for the PR's head yet" };
  const failed = gate.conditions.filter((condition) => condition.status === "ERROR");
  // `new_coverage` is no feedback Tirion can act on (amendment 17): only the other conditions go to the retry.
  const lines = [...issues.map(issueLine), ...failed.filter((condition) => condition.metric !== COVERAGE_METRIC).map(conditionLine)];
  if (lines.length > 0) return { kind: "retry", lines };
  if (gate.state === "ok") return { kind: "pass" };
  if (failed.some((condition) => condition.metric === COVERAGE_METRIC)) return { kind: "incident", reason: "gate-coverage-only" };
  return { kind: "retry", lines: ["the quality gate failed without naming a condition"] };
}

/**
 * The remote pass condition: the PR's `ci` check passed, the PR gate is `ok` and the PR has no new
 * issues. Rule counts and the target line were checked locally. Pending until both are final.
 */
export function passCondition(snapshot: Snapshot): Verdict {
  return ciVerdict(snapshot.checks) ?? gateVerdict(snapshot.gate, snapshot.issues);
}

// ---- push --------------------------------------------------------------------------------------

/** Only a branch of ours (`night/…`, `plug/…`) is ever pushed, and only with a lease. */
function assertOurBranch(prefix: string, branch: string | undefined): string {
  if (branch === undefined || !branch.startsWith(prefix)) {
    throw new Error(`refusing to push ${branch ?? "(no branch)"}: it does not start with the branch prefix ${prefix}`);
  }
  return branch;
}

async function pushStep(deps: PublishDeps, key: string): Promise<JsonObject> {
  const job = mustGet(deps, key);
  if (isTerminal(job.state)) return finished(job);
  if (reached(job, "PUSHED")) return { status: job.state, resumed: true };
  // Amendment 10: nothing is pushed before the Skeptic has reviewed the fix.
  if (!reached(job, "REVIEWED")) throw new Error(`job ${key} has not passed its local checks and the Skeptic (state ${job.state})`);
  const branch = assertOurBranch(deps.config.branchPrefix, job.branch);
  const wt = worktreeOf(deps, job);
  const head = await headSha(deps.run, wt);
  const before = await remoteBranchSha(deps.run, deps.config.targetDir, branch);
  if (before === head) {
    enter(deps, key, "PUSHED", `${branch} is already on origin at ${short(head)}; nothing to push`);
    return { status: "PUSHED", branch, sha: head, pushed: false };
  }
  await pushBranch(deps.run, wt, branch, before);
  const after = await remoteBranchSha(deps.run, deps.config.targetDir, branch);
  if (after !== head) throw new Error(`pushed ${branch}, but origin has ${short(after)} and HEAD is ${short(head)}`);
  enter(deps, key, "PUSHED", `pushed ${branch}: origin ${short(before)} -> ${short(after)}`);
  return { status: "PUSHED", branch, sha: head, pushed: true };
}

// ---- pr ----------------------------------------------------------------------------------------

/** The PRs opened tonight: jobs with a PR number that were touched since the night began. */
export function prsTonight(store: JobStore, nightDir: string): number {
  const since = readNight(nightDir)?.startedAt ?? 0;
  return store.list().filter((job) => job.prNumber !== undefined && job.updatedAt >= since).length;
}

function trimSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "/") end -= 1;
  return text.slice(0, end);
}

/** Where the issue is on SonarQube Cloud. */
export function issueUrl(sonar: PublishDeps["config"]["sonar"], key: string): string {
  const query = `id=${encodeURIComponent(sonar.project)}&open=${encodeURIComponent(key)}`;
  return `${trimSlashes(sonar.host)}/project/issues?${query}`;
}

function describeTimings(timings: Job["timings"]): string {
  const parts = Object.entries(timings).map(([name, ms]) => `${name} ${ms} ms`);
  return parts.length === 0 ? "none recorded" : parts.join(", ");
}

/** The PR body. Repo-relative paths and public links only: no token and no local path goes in. */
export function prBody(deps: Pick<PublishDeps, "config">, job: Job): string {
  const attempt = Math.max(job.attempt, 1);
  return [
    `**SonarQube issue:** \`${job.rule}\`: ${job.message}`,
    `**Where:** \`${job.file}:${job.line}\``,
    `**On SonarQube Cloud:** ${issueUrl(deps.config.sonar, job.key)}`,
    `**Attempt:** ${attempt} of ${deps.config.maxFixAttempts}`,
    `**Tirion session:** \`${sessionIdFor(job.key, attempt)}\``,
    `**Local checks:** ${describeTimings(job.timings)}`,
    "",
    "Opened by Debt Collectors: fixed by Tirion, checked by the Gatekeeper, waiting for SonarQube.",
  ].join("\n");
}

async function prStep(deps: PublishDeps, key: string): Promise<JsonObject> {
  const job = mustGet(deps, key);
  if (isTerminal(job.state)) return finished(job);
  if (reached(job, "PR_OPEN")) return { status: job.state, pr: job.prNumber ?? 0, resumed: true };
  if (!reached(job, "PUSHED")) throw new Error(`job ${key} has not been pushed (state ${job.state})`);
  const branch = assertOurBranch(deps.config.branchPrefix, job.branch);
  // A job that already has its PR is never blocked by the cap (a retry finds the same PR).
  if (job.prNumber === undefined && prsTonight(deps.store, deps.config.nightDir) >= deps.config.maxPrsPerNight) {
    return abandon(deps, job, `pr-cap: ${deps.config.maxPrsPerNight} PR(s) already opened tonight`);
  }
  const title = `Fix ${job.rule} in ${job.file}`;
  const pr = await deps.github.findOrCreatePr({ branch, title, body: prBody(deps, job) });
  const view = await deps.github.prState(pr.number);
  if (!deps.github.isOurPr(view)) throw new Error(`PR #${pr.number} is not ours (${view.url}); refusing to use it`);
  if (view.state !== "OPEN") throw new Error(`PR #${pr.number} is ${view.state}; refusing to push to it`);
  enter(deps, key, "PR_OPEN", `${pr.created ? "opened" : "found"} PR #${pr.number} ${pr.url}`, { prNumber: pr.number });
  return { status: "PR_OPEN", pr: pr.number, created: pr.created };
}

// ---- sonar -------------------------------------------------------------------------------------

/** One look at the PR: ours and open, at our commit, then checks, gate and new issues. */
async function evaluate(deps: PublishDeps, pr: number, expected: string): Promise<Verdict> {
  const view = await deps.github.prState(pr);
  if (!deps.github.isOurPr(view)) return { kind: "incident", reason: `pr-not-ours: #${pr}` };
  if (view.state !== "OPEN") return { kind: "incident", reason: `pr-${view.state.toLowerCase()}: #${pr}` };
  if (view.headSha !== expected) return { kind: "pending", detail: `the PR head is ${short(view.headSha)}, ours is ${short(expected)}` };
  const checks = await deps.github.prChecks(pr);
  const gate = await deps.sonar.prGate(pr, view.headSha);
  const issues = gate.state === "pending" ? [] : await deps.sonar.prNewIssues(pr);
  return passCondition({ checks, gate, issues });
}

/** A failed look (a network blip, a rate limit) is not the PR's verdict: it counts as pending. */
async function poll(deps: PublishDeps, pr: number, expected: string): Promise<Verdict> {
  try {
    return await evaluate(deps, pr, expected);
  } catch (error) {
    return { kind: "pending", detail: `poll failed: ${describeError(error)}` };
  }
}

/**
 * Polls until the verdict is final, backing off from `pollMs`, doubling to at most 60 s, on the
 * injected clock. Gives up after `sonarWaitMs`.
 */
export async function waitForVerdict(deps: PublishDeps, job: Job, pr: number, expected: string): Promise<FinalVerdict> {
  const { pollMs, sonarWaitMs } = deps.config;
  const started = deps.clock.now();
  let delay = pollMs;
  let last = "";
  for (;;) {
    const verdict = await poll(deps, pr, expected);
    if (verdict.kind !== "pending") return verdict;
    if (verdict.detail !== last) deps.logger.event("sonar", job.key, "waiting", `PR #${pr}: ${verdict.detail}`);
    last = verdict.detail;
    const left = sonarWaitMs - (deps.clock.now() - started);
    if (left <= 0) return { kind: "incident", reason: "sonar-timeout" };
    await deps.clock.sleep(Math.min(delay, left), deps.signal);
    if (deps.signal.aborted) throw new Error("the crew was stopped while waiting for SonarQube");
    delay = Math.min(delay * 2, Math.max(MAX_POLL_MS, pollMs));
  }
}

function incident(deps: PublishDeps, job: Job, reason: string): Promise<JsonObject> {
  deps.logger.event("job", job.key, "incident", `${reason}; PR #${job.prNumber ?? "?"} stays open for a human`);
  return abandon(deps, job, reason);
}

/** A remote failure with an attempt left starts a retry (the run ends `retry`); otherwise the job is abandoned with SonarQube's words. */
function remoteFailure(deps: PublishDeps, job: Job, lines: string[]): Promise<JsonObject> | JsonObject {
  if (job.attempt >= deps.config.maxFixAttempts) return abandon(deps, job, lines.join(" | "));
  deps.store.setState(job.key, "RETRY", { remoteFeedback: lines });
  deps.logger.event("job", job.key, "RETRY", `SonarQube rejected attempt ${job.attempt}: ${lines.join(" | ")}; starting attempt ${job.attempt + 1}`);
  return { status: "RETRY", outcome: "retry", attempt: job.attempt };
}

function settle(deps: PublishDeps, job: Job, verdict: FinalVerdict): Promise<JsonObject> | JsonObject {
  switch (verdict.kind) {
    case "pass":
      enter(deps, job.key, "GATE_PASSED", `PR #${job.prNumber ?? "?"}: ci passed, the gate is OK, no new issues`);
      return { status: "GATE_PASSED", pr: job.prNumber ?? 0 };
    case "retry":
      return remoteFailure(deps, job, verdict.lines);
    case "incident":
      return incident(deps, job, verdict.reason);
  }
}

async function sonarStep(deps: PublishDeps, key: string): Promise<JsonObject> {
  const job = mustGet(deps, key);
  if (isTerminal(job.state)) return finished(job);
  if (job.state === "RETRY") return { status: "RETRY", outcome: "retry" };
  if (reached(job, "GATE_PASSED")) return { status: job.state, resumed: true };
  const pr = job.prNumber;
  if (pr === undefined) throw new Error(`job ${key} has no PR to wait for`);
  const expected = await headSha(deps.run, worktreeOf(deps, job));
  enter(deps, key, "SONAR_PENDING", `waiting for CI and SonarQube on PR #${pr} at ${short(expected)}`);
  const verdict = await waitForVerdict(deps, job, pr, expected);
  return settle(deps, mustGet(deps, key), verdict);
}

// ---- label -------------------------------------------------------------------------------------

/** Removes the worktree (junction first); the branch stays, locally and on the remote. A failure is logged, not fatal. */
export async function dropWorktree(deps: PublishDeps, job: Job): Promise<void> {
  try {
    await removeWorktree(deps.run, { targetDir: deps.config.targetDir, worktreeDir: deps.config.worktreeDir, jobNumber: job.number });
  } catch (error) {
    deps.logger.event("job", job.key, "cleanup", `could not remove the worktree: ${describeError(error)}`);
  }
}

export async function labelStep(deps: PublishDeps, key: string): Promise<JsonObject> {
  const job = mustGet(deps, key);
  if (isTerminal(job.state)) return finished(job);
  if (job.state === "RETRY") return { status: "RETRY", outcome: "retry" };
  if (!reached(job, "GATE_PASSED") || job.prNumber === undefined) throw new Error(`job ${key} has not passed the gate (state ${job.state})`);
  await deps.github.ensureLabel(READY_LABEL);
  await deps.github.addLabel(job.prNumber, READY_LABEL);
  await dropWorktree(deps, job);
  const done = deps.store.setState(key, "LABELLED");
  deps.logger.event("job", key, "LABELLED", `PR #${job.prNumber} labelled ${READY_LABEL}; branch ${job.branch ?? "?"} kept`);
  return finished(done);
}

/** The four publish tools of `label-only` mode, ready for a `ToolRegistry`. All are idempotent. */
export function createPublishTools(deps: PublishDeps): ToolDefinition[] {
  return [
    jobTool(TOOL_NAMES.push, "Push the job's commit to its branch (a lease on what the remote holds); a no-op when the remote has it.", (key) => pushStep(deps, key)),
    jobTool(TOOL_NAMES.pr, "Find or open the job's PR (found by head branch first, so never a duplicate).", (key) => prStep(deps, key)),
    jobTool(TOOL_NAMES.sonar, "Wait for the PR's CI and SonarQube gate, then pass, retry or abandon.", (key) => sonarStep(deps, key)),
    jobTool(TOOL_NAMES.label, "Label the PR ready-for-morning, remove the worktree, end the job LABELLED.", (key) => labelStep(deps, key)),
  ];
}
