import type { NightConfig } from "./config.ts";
import type { GitHub, MasterRun } from "./github.ts";
import type { Logger } from "./log.ts";
import { readNight, recordWatch } from "./night.ts";
import type { CommandRunner } from "./proc.ts";
import { isClosed } from "./sonar.ts";
import type { GateResult, Sonar } from "./sonar.ts";
import type { Closure, Job, JobStore } from "./state.ts";

/** How many of the base branch's newest CI runs the watch looks at. */
const RUN_LIMIT = 10;
const GIT_TIMEOUT_MS = 120_000;
const SHORT_SHA = 10;
/** Conclusions that make master red. `cancelled` is not one (`cancel-in-progress` cancels runs); the rest say nothing. */
const RED_CONCLUSIONS: ReadonlySet<string> = new Set(["failure", "timed_out", "startup_failure"]);

export type WatchDeps = {
  config: Pick<NightConfig, "targetDir" | "baseBranch" | "repo" | "nightDir">;
  github: Pick<GitHub, "masterRuns" | "prState">;
  sonar: Pick<Sonar, "branchGate" | "analysisRevision" | "issue">;
  store: JobStore;
  logger: Logger;
  run: CommandRunner;
};

/** `idle`: nothing new to judge (no settled run, already handled, or the run says nothing either way). */
export type WatchOutcome = "idle" | "green" | "red";

function short(sha: string): string {
  return sha.slice(0, SHORT_SHA);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The newest run that has finished and was not cancelled; a run still going, or cancelled, is not looked at. */
function newestSettled(runs: readonly MasterRun[]): MasterRun | undefined {
  return runs.find((run) => run.status === "completed" && run.conclusion !== "cancelled");
}

function runUrl(deps: WatchDeps, run: MasterRun): string {
  return `https://github.com/${deps.config.repo}/actions/runs/${run.id}`;
}

function mergedJobs(deps: WatchDeps): Job[] {
  return deps.store.list({ states: ["MERGED"] });
}

// ---- merges without a SHA ---------------------------------------------------------------------

/** The merges already reported as having no SHA on GitHub, so each is an incident once per process. */
const reportedNoSha = new WeakMap<JobStore, Set<string>>();

function reportOnce(deps: WatchDeps, job: Job, msg: string): void {
  const seen = reportedNoSha.get(deps.store) ?? new Set<string>();
  reportedNoSha.set(deps.store, seen);
  if (seen.has(job.key)) return;
  seen.add(job.key);
  deps.logger.event("master", job.key, "incident", msg, { prNumber: job.prNumber });
}

async function githubMergeSha(deps: WatchDeps, job: Job): Promise<string | undefined> {
  if (job.prNumber === undefined) return undefined;
  try {
    return (await deps.github.prState(job.prNumber)).mergeSha;
  } catch (error) {
    deps.logger.event("master", job.key, "merge-sha", `could not read PR #${job.prNumber} from GitHub: ${describeError(error)}`);
    return undefined;
  }
}

/**
 * A `MERGED` job with no `mergeSha` could never be verified. Reads the merge commit from GitHub and
 * stores it; when GitHub has none, says so once (an incident) and leaves the job alone.
 */
async function fillMergeShas(deps: WatchDeps): Promise<void> {
  for (const job of mergedJobs(deps)) {
    if (job.mergeSha !== undefined) continue;
    const mergeSha = await githubMergeSha(deps, job);
    if (mergeSha === undefined) {
      reportOnce(deps, job, `${job.key} is MERGED but has no merge SHA, and GitHub has none for PR #${job.prNumber ?? "?"}: it cannot be verified on master`);
      continue;
    }
    deps.store.patch(job.key, { mergeSha });
    deps.logger.event("master", job.key, "merge-sha", `stored merge SHA ${short(mergeSha)} from GitHub for PR #${job.prNumber ?? "?"}`, { mergeSha });
  }
}

// ---- red -------------------------------------------------------------------------------------

/** The merges no green run has covered yet: what a red master may have been caused by. Nothing is reverted. */
function suspectsOf(deps: WatchDeps): Job[] {
  return mergedJobs(deps).filter((job) => job.verifiedOnMaster !== true);
}

function goRed(deps: WatchDeps, run: MasterRun, why: string): WatchOutcome {
  const suspects = suspectsOf(deps);
  // Written before anything else is logged: from this moment no job merges, and a restart keeps it.
  recordWatch(deps.config.nightDir, { modeOverride: "label-only", handledRun: run.id });
  const names = suspects.map((job) => `${job.key} (PR #${job.prNumber ?? "?"}, ${job.mergeSha === undefined ? "no merge sha" : short(job.mergeSha)})`);
  const list = names.length === 0 ? "none" : names.join(", ");
  deps.logger.event(
    "master",
    undefined,
    "incident",
    `master is red (${why}): run ${run.id} ${runUrl(deps, run)} at ${short(run.headSha)}; the crew labels instead of merging from now on; suspects since the last green commit: ${list}`,
    { runId: run.id, url: runUrl(deps, run), headSha: run.headSha, why, suspects: suspects.map((job) => job.key) },
  );
  return "red";
}

// ---- green -----------------------------------------------------------------------------------

/** Whether `mergeSha` is `headSha` or one of its ancestors. `undefined` when git cannot tell (a commit it does not have). */
async function isAncestor(deps: WatchDeps, mergeSha: string, headSha: string): Promise<boolean | undefined> {
  const result = await deps.run("git", ["merge-base", "--is-ancestor", mergeSha, headSha], { cwd: deps.config.targetDir, timeoutMs: GIT_TIMEOUT_MS });
  if (result.status !== "exited") return undefined;
  if (result.code === 0) return true;
  return result.code === 1 ? false : undefined;
}

async function fetchBase(deps: WatchDeps): Promise<void> {
  const result = await deps.run("git", ["fetch", "origin", deps.config.baseBranch], { cwd: deps.config.targetDir, timeoutMs: GIT_TIMEOUT_MS });
  if (result.status !== "exited" || result.code !== 0) {
    throw new Error(`git fetch origin ${deps.config.baseBranch} failed: ${result.status === "exited" ? result.stderr.trim() : result.status}`);
  }
}

/** Closed on SonarQube, or still pending (also when SonarQube cannot be asked right now): rechecked on the next green run. */
async function closureOf(deps: WatchDeps, job: Job): Promise<Closure> {
  try {
    const issue = await deps.sonar.issue(job.key);
    return issue !== undefined && isClosed(issue) ? "closed" : "pending";
  } catch (error) {
    deps.logger.event("master", job.key, "closure", `could not ask SonarQube about the issue: ${describeError(error)}`);
    return "pending";
  }
}

/** The merged jobs a green run at `headSha` settles: not verified yet and covered by it, or verified with the closure still pending. */
async function settledBy(deps: WatchDeps, headSha: string): Promise<Array<{ job: Job; fresh: boolean }>> {
  const found: Array<{ job: Job; fresh: boolean }> = [];
  for (const job of mergedJobs(deps)) {
    if (job.mergeSha === undefined) continue;
    if (job.verifiedOnMaster === true) {
      if (job.closure !== "closed") found.push({ job, fresh: false });
      continue;
    }
    const covered = await isAncestor(deps, job.mergeSha, headSha);
    if (covered === undefined) deps.logger.event("master", job.key, "ancestor", `git could not tell whether ${short(job.mergeSha)} is in ${short(headSha)}; left for the next green run`);
    if (covered === true) found.push({ job, fresh: true });
  }
  return found;
}

async function goGreen(deps: WatchDeps, run: MasterRun): Promise<WatchOutcome> {
  await fetchBase(deps);
  let verified = 0;
  let closed = 0;
  for (const { job, fresh } of await settledBy(deps, run.headSha)) {
    const closure = await closureOf(deps, job);
    deps.store.patch(job.key, { verifiedOnMaster: true, closure });
    if (fresh) verified += 1;
    if (closure === "closed") closed += 1;
  }
  recordWatch(deps.config.nightDir, { lastGreenSha: run.headSha, handledRun: run.id });
  deps.logger.event("master", undefined, "green", `master green at ${short(run.headSha)}: ${verified} merge(s) verified, ${closed} issue(s) closed`, {
    runId: run.id,
    headSha: run.headSha,
    verified,
    closed,
  });
  return "green";
}

// ---- the gate ---------------------------------------------------------------------------------

/**
 * The base branch's gate, only when SonarQube analysed `run`'s commit: the gate of an older commit
 * says nothing about this run. `undefined` is pending (an older analysis, none, or the endpoint
 * failing): nothing is judged and the next tick looks again.
 */
async function gateOf(deps: WatchDeps, run: MasterRun): Promise<GateResult | undefined> {
  try {
    if ((await deps.sonar.analysisRevision(deps.config.baseBranch)) !== run.headSha) return undefined;
  } catch (error) {
    deps.logger.event("master", undefined, "gate", `could not tell which commit SonarQube analysed; the gate stays pending: ${describeError(error)}`);
    return undefined;
  }
  return deps.sonar.branchGate(deps.config.baseBranch);
}

// ---- the watch -------------------------------------------------------------------------------

/**
 * One look at the base branch (the crew's `masterWatchMs` timer, `merge` mode only). The newest finished,
 * not cancelled run is judged once: green CI and an OK gate verify every merge it covers; red CI or an
 * ERROR gate switches the crew to `label-only` at once and names the suspects. A run still going, a
 * cancelled one, one already handled, and one whose commit SonarQube has not analysed yet change
 * nothing (the last is looked at again on the next tick).
 */
export async function watchMaster(deps: WatchDeps): Promise<WatchOutcome> {
  await fillMergeShas(deps);
  const run = newestSettled(await deps.github.masterRuns(RUN_LIMIT));
  if (run === undefined) return "idle";
  if (readNight(deps.config.nightDir)?.handledRuns?.includes(run.id) === true) return "idle";
  if (run.conclusion !== undefined && RED_CONCLUSIONS.has(run.conclusion)) return goRed(deps, run, `CI ${run.conclusion}`);
  if (run.conclusion !== "success") return "idle";
  const gate = await gateOf(deps, run);
  if (gate === undefined) return "idle";
  if (gate.state === "error") {
    const failed = gate.conditions.filter((condition) => condition.status === "ERROR").map((condition) => condition.metric);
    return goRed(deps, run, `the quality gate is ERROR${failed.length === 0 ? "" : `: ${failed.join(", ")}`}`);
  }
  return goGreen(deps, run);
}
