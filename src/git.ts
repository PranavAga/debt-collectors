import { existsSync, lstatSync, rmSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { CommandRunner, RunResult } from "./proc.ts";

/** Hand every git call this env so a missing credential fails at once instead of waiting for a prompt. */
const GIT_ENV = { GIT_TERMINAL_PROMPT: "0" } as const;
const GIT_TIMEOUT_MS = 60_000;
const NETWORK_TIMEOUT_MS = 180_000;
const NODE_MODULES = "node_modules";
/** Folders Tirion may create inside its working folder. They are not part of a fix. */
export const TOOL_FOLDERS: readonly string[] = [".tirion", ".agents"];

type ExitedResult = Extract<RunResult, { status: "exited" }>;

/** Why a git call failed: it ran and said no (`exit`), ran out of time, or never started. */
export class GitError extends Error {
  readonly kind: RunResult["status"];
  readonly args: readonly string[];

  constructor(kind: RunResult["status"], args: readonly string[], detail: string) {
    super(`git ${args.join(" ")}: ${detail}`);
    this.name = "GitError";
    this.kind = kind;
    this.args = args;
  }
}

/** The fixed worktree path for a job: `<worktreeDir>/<jobNumber>` (a short number, for Windows' path limit). */
export function worktreePath(worktreeDir: string, jobNumber: number | string): string {
  return join(worktreeDir, String(jobNumber));
}

/** The branch a job works on: `<prefix><issueKey>`, with `night/` as the prefix unless the config says otherwise. */
export function branchFor(issueKey: string, prefix = "night/"): string {
  return `${prefix}${issueKey}`;
}

function describeFailure(result: RunResult): string {
  switch (result.status) {
    case "exited":
      return `exit ${result.code}: ${result.stderr.trim() || result.stdout.trim()}`;
    case "timeout":
      return `timed out after ${result.timeoutMs} ms`;
    case "spawn-error":
      return `could not run: ${result.message}`;
  }
}

/** Runs git and returns its exit result, whatever the code. Throws only if git did not run to completion. */
async function tryGit(
  runner: CommandRunner,
  cwd: string,
  args: readonly string[],
  timeoutMs: number = GIT_TIMEOUT_MS,
): Promise<ExitedResult> {
  const result = await runner("git", args, { cwd, env: GIT_ENV, timeoutMs });
  if (result.status === "exited") return result;
  throw new GitError(result.status, args, describeFailure(result));
}

/** Runs git and throws unless it exits 0. */
async function git(
  runner: CommandRunner,
  cwd: string,
  args: readonly string[],
  timeoutMs?: number,
): Promise<string> {
  const result = await tryGit(runner, cwd, args, timeoutMs);
  if (result.code !== 0) throw new GitError("exited", args, describeFailure(result));
  return result.stdout;
}

function normalize(path: string): string {
  const full = resolve(path);
  return process.platform === "win32" ? full.toLowerCase() : full;
}

type WorktreeEntry = { path: string; prunable: boolean; branch?: string };

const BRANCH_REF = "branch refs/heads/";

function parseWorktrees(porcelain: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  for (const block of porcelain.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const head = lines.find((line) => line.startsWith("worktree "));
    if (head === undefined) continue;
    const branch = lines.find((line) => line.startsWith(BRANCH_REF));
    entries.push({
      path: head.slice("worktree ".length),
      prunable: lines.some((line) => line.startsWith("prunable")),
      ...(branch === undefined ? {} : { branch: branch.slice(BRANCH_REF.length) }),
    });
  }
  return entries;
}

async function findWorktree(runner: CommandRunner, targetDir: string, path: string): Promise<WorktreeEntry | undefined> {
  const out = await git(runner, targetDir, ["worktree", "list", "--porcelain"]);
  const wanted = normalize(path);
  return parseWorktrees(out).find((entry) => normalize(entry.path) === wanted);
}

async function branchExists(runner: CommandRunner, targetDir: string, branch: string): Promise<boolean> {
  const result = await tryGit(runner, targetDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  return result.code === 0;
}

async function mergeBase(runner: CommandRunner, cwd: string, left: string, right: string): Promise<string> {
  return (await git(runner, cwd, ["merge-base", left, right])).trim();
}

export type EnsureWorktreeOptions = {
  targetDir: string;
  worktreeDir: string;
  jobNumber: number | string;
  /** `night/<issueKey>`. */
  branch: string;
  /** For example `origin/master`. */
  baseRef: string;
};

export type WorktreeInfo = {
  path: string;
  /** The commit our diff is measured against. */
  baseSha: string;
  /** True when the worktree or its branch already existed. */
  reused: boolean;
  /** Set when a leftover `index.lock` of this worktree was removed on the way in. */
  staleLock?: string;
};

/** A lock that git leaves in the main repo (`target/.git/index.lock`) may belong to a person; the crew never removes it. */
export class MainRepoLockError extends Error {
  constructor(lock: string) {
    super(`git's lock ${lock} is outside the job's own worktree; the crew will not remove it. Remove it by hand if no git is running in the target.`);
    this.name = "MainRepoLockError";
  }
}

/**
 * Removes a leftover `index.lock` of this worktree's own git dir (`<target>/.git/worktrees/<n>/`). A
 * kill with `taskkill /F` while git ran leaves one behind, and every later git call in the worktree
 * then fails. Safe because the crew lock allows one crew, and only the crew runs git in `wt/<n>`.
 * The path comes from `git rev-parse --git-path index.lock`, run in the worktree. A lock anywhere
 * but under a `worktrees` folder throws MainRepoLockError instead of being removed. Returns the
 * removed path, or undefined when there was none.
 */
export async function removeStaleIndexLock(runner: CommandRunner, worktree: string): Promise<string | undefined> {
  const out = (await git(runner, worktree, ["rev-parse", "--git-path", "index.lock"])).trim();
  if (out === "") return undefined;
  const lock = resolve(worktree, out);
  if (basename(lock) !== "index.lock" || !existsSync(lock)) return undefined;
  if (basename(dirname(dirname(lock))) !== "worktrees") throw new MainRepoLockError(lock);
  rmSync(lock, { force: true });
  return lock;
}

function withLock(info: WorktreeInfo, staleLock: string | undefined): WorktreeInfo {
  return staleLock === undefined ? info : { ...info, staleLock };
}

/** A worktree path is taken by another branch: job numbers restart at 1 in every job store, so two stores can meet here. */
export class WorktreeBranchError extends Error {
  constructor(path: string, found: string | undefined, wanted: string) {
    super(
      `worktree ${path} is on ${found === undefined ? "a detached HEAD" : `branch ${found}`}, not ${wanted}; ` +
        "it belongs to another job store. Remove it or use another worktreeDir.",
    );
    this.name = "WorktreeBranchError";
  }
}

/**
 * Creates `<worktreeDir>/<jobNumber>` on `branch`, or reuses what exists (never a worktree that is on
 * another branch: that throws WorktreeBranchError). First creation fetches
 * `origin` and starts from `baseRef`'s SHA. A reuse takes `baseSha` from `git merge-base`, never from
 * the current tip of `baseRef`: the base branch moves during the night, and resetting to its new tip
 * would put its changes into our diff.
 */
export async function ensureWorktree(runner: CommandRunner, options: EnsureWorktreeOptions): Promise<WorktreeInfo> {
  const { targetDir, branch, baseRef } = options;
  const path = worktreePath(options.worktreeDir, options.jobNumber);
  const existing = await findWorktree(runner, targetDir, path);
  if (existing !== undefined && !existing.prunable) {
    if (existing.branch !== branch) throw new WorktreeBranchError(path, existing.branch, branch);
    // Every resumed job passes here: clear what a kill left behind before its first git command.
    const staleLock = await removeStaleIndexLock(runner, path);
    return withLock({ path, baseSha: await mergeBase(runner, path, "HEAD", baseRef), reused: true }, staleLock);
  }
  if (existing !== undefined) await git(runner, targetDir, ["worktree", "prune"]);
  if (await branchExists(runner, targetDir, branch)) {
    await git(runner, targetDir, ["worktree", "add", path, branch]);
    return { path, baseSha: await mergeBase(runner, path, "HEAD", baseRef), reused: true };
  }
  await git(runner, targetDir, ["fetch", "origin"], NETWORK_TIMEOUT_MS);
  const baseSha = (await git(runner, targetDir, ["rev-parse", "--verify", `${baseRef}^{commit}`])).trim();
  await git(runner, targetDir, ["worktree", "add", "-b", branch, path, baseSha]);
  return { path, baseSha, reused: false };
}

export type LinkState = "absent" | "link" | "directory";

/** What `path` is, without following it: nothing, a link or junction, or a real directory (or file). */
export function linkState(path: string): LinkState {
  try {
    return lstatSync(path).isSymbolicLink() ? "link" : "directory";
  } catch {
    return "absent";
  }
}

/**
 * Makes `<worktree>/node_modules` a junction to the target's `node_modules` (`cmd /c mklink /J`).
 * A no-op when something is already there. Returns whether it created the junction.
 */
export async function ensureJunction(
  runner: CommandRunner,
  worktree: string,
  targetNodeModules: string,
): Promise<boolean> {
  const link = join(worktree, NODE_MODULES);
  if (linkState(link) !== "absent") return false;
  return createJunction(runner, worktree, link, targetNodeModules);
}

async function createJunction(runner: CommandRunner, cwd: string, link: string, target: string): Promise<boolean> {
  const args = ["/c", "mklink", "/J", link, target];
  const result = await runner("cmd", args, { cwd, timeoutMs: GIT_TIMEOUT_MS });
  if (result.status === "exited" && result.code === 0) return true;
  throw new GitError(result.status, ["mklink", "/J", link, target], describeFailure(result));
}

/**
 * Removes the `node_modules` junction and nothing behind it: `unlink`, or a non-recursive `rmdir`.
 * Never a recursive delete, which could follow the link into the shared `node_modules`. A real
 * directory is left alone. Returns whether a link was removed.
 */
export function removeJunction(worktree: string): boolean {
  const link = join(worktree, NODE_MODULES);
  if (linkState(link) !== "link") return false;
  try {
    unlinkSync(link);
  } catch {
    rmdirSync(link);
  }
  if (linkState(link) === "link") throw new Error(`could not remove the junction ${link}`);
  return true;
}

/**
 * A hard reset to `sha`, then untracked files removed, so a retry starts clean. A stale `index.lock`
 * of the worktree is removed first; its path is returned when there was one.
 */
export async function resetTo(runner: CommandRunner, worktree: string, sha: string): Promise<string | undefined> {
  const staleLock = await removeStaleIndexLock(runner, worktree);
  await git(runner, worktree, ["reset", "--hard", sha]);
  // `-e node_modules` keeps `clean` away from the junction; it never gets `-x`.
  // `-e` also keeps Tirion's own folders, so a rerun of the same session finds it (the Gatekeeper ignores them).
  await git(runner, worktree, ["clean", "-fd", "-e", NODE_MODULES, ...TOOL_FOLDERS.flatMap((folder) => ["-e", folder])]);
  return staleLock;
}

function isNodeModules(path: string): boolean {
  return path === NODE_MODULES || path.startsWith(`${NODE_MODULES}/`);
}

/** Parses `git status --porcelain -z`. A rename or copy lists both paths. */
export function parseStatus(output: string): string[] {
  const files = new Set<string>();
  const parts = output.split("\0");
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i] ?? "";
    if (entry.length < 4) continue;
    files.add(entry.slice(3));
    if (entry[0] === "R" || entry[0] === "C" || entry[1] === "R" || entry[1] === "C") {
      i += 1;
      const original = parts[i];
      if (original !== undefined && original !== "") files.add(original);
    }
  }
  // localeCompare gives a stable, locale-aware order; callers treat the list as a set, so byte order is not needed.
  return [...files].filter((file) => !isNodeModules(file)).sort((a, b) => a.localeCompare(b));
}

/** Every changed file, untracked ones included (Tirion's `apply_patch` can create a file), minus the `node_modules` junction. */
export async function changedFiles(runner: CommandRunner, worktree: string): Promise<string[]> {
  const out = await git(runner, worktree, ["status", "--porcelain", "-z", "--untracked-files=all"]);
  return parseStatus(out);
}

export type DiffOptions = {
  /** The commit to compare against. */
  baseSha: string;
  /** `-w --ignore-blank-lines`. */
  ignoreWhitespace?: boolean;
  /** Limit the diff to this path. */
  file?: string;
};

function whitespaceFlags(options: DiffOptions): string[] {
  return options.ignoreWhitespace === true ? ["-w", "--ignore-blank-lines"] : [];
}

/** The tracked files' diff against `baseSha`. Untracked files are not in it: ask `changedFiles` for those. */
export async function diff(runner: CommandRunner, worktree: string, options: DiffOptions): Promise<string> {
  return git(runner, worktree, ["diff", "--no-color", ...whitespaceFlags(options), options.baseSha, "--", ...pathspec(options)]);
}

function pathspec(options: DiffOptions): string[] {
  return options.file === undefined ? [] : [options.file];
}

/** Lines added to `file` (or to everything) against `baseSha`; a changed line counts once, a binary file as one. */
export async function addedLineCount(runner: CommandRunner, worktree: string, options: DiffOptions): Promise<number> {
  const out = await git(runner, worktree, ["diff", "--numstat", ...whitespaceFlags(options), options.baseSha, "--", ...pathspec(options)]);
  let total = 0;
  for (const line of out.split(/\r?\n/)) {
    const added = line.split("\t")[0];
    if (added === undefined || added === "") continue;
    total += added === "-" ? 1 : Number(added);
  }
  return total;
}

function splitNul(output: string): string[] {
  return output.split("\0").filter((name) => name !== "");
}

function inToolFolder(path: string): boolean {
  return TOOL_FOLDERS.some((folder) => path === folder || path.startsWith(`${folder}/`));
}

/**
 * Every file that differs from `baseSha`: tracked changes (committed or not) and untracked files,
 * minus the `node_modules` junction and the untracked files under Tirion's `.tirion/` and `.agents/`.
 * Unlike `changedFiles` it still sees a fix after it is committed.
 */
export async function changedPaths(runner: CommandRunner, worktree: string, baseSha: string): Promise<string[]> {
  const tracked = await git(runner, worktree, ["diff", "--name-only", "-z", baseSha, "--"]);
  const untracked = await git(runner, worktree, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const files = new Set([...splitNul(tracked), ...splitNul(untracked).filter((path) => !inToolFolder(path))]);
  return [...files].filter((file) => !isNodeModules(file)).sort((a, b) => a.localeCompare(b));
}

/** Added plus removed lines against `baseSha`; a binary file counts as one. */
export async function changedLineCount(runner: CommandRunner, worktree: string, options: DiffOptions): Promise<number> {
  const out = await git(runner, worktree, ["diff", "--numstat", ...whitespaceFlags(options), options.baseSha, "--"]);
  let total = 0;
  for (const line of out.split(/\r?\n/)) {
    const [added, removed] = line.split("\t");
    if (added === undefined || removed === undefined) continue;
    total += added === "-" ? 1 : Number(added) + Number(removed);
  }
  return total;
}

export type Commit = { sha: string; committed: boolean };

/** Who a commit is made as. Passed with `-c`, so it never depends on the machine's git config. */
export type CommitAuthor = { readonly name: string; readonly email: string };

function identityArgs(author: CommitAuthor | undefined): string[] {
  return author === undefined ? [] : ["-c", `user.name=${author.name}`, "-c", `user.email=${author.email}`];
}

/**
 * Stages exactly `files` and commits them. Never `add -A`: the junction's `node_modules` is ignored by
 * the target's `.gitignore`, and git refuses a pathspec that names an ignored path. With nothing to
 * commit it returns HEAD with `committed: false`, so a repeated step is harmless.
 */
export async function commitFiles(
  runner: CommandRunner,
  worktree: string,
  files: readonly string[],
  message: string,
  author?: CommitAuthor,
): Promise<Commit> {
  if (files.length === 0) throw new Error("commitFiles needs at least one file");
  await git(runner, worktree, ["add", "--", ...files]);
  const staged = await tryGit(runner, worktree, ["diff", "--cached", "--quiet"]);
  if (staged.code === 0) return { sha: await headSha(runner, worktree), committed: false };
  await git(runner, worktree, [...identityArgs(author), "commit", "-m", message]);
  return { sha: await headSha(runner, worktree), committed: true };
}

/** The commit `HEAD` points at in `cwd`. */
export async function headSha(runner: CommandRunner, cwd: string): Promise<string> {
  return (await git(runner, cwd, ["rev-parse", "HEAD"])).trim();
}

/** The SHA of `branch` on `origin` (`ls-remote`), or undefined when the remote has no such branch. */
export async function remoteBranchSha(
  runner: CommandRunner,
  targetDir: string,
  branch: string,
): Promise<string | undefined> {
  const out = await git(runner, targetDir, ["ls-remote", "origin", `refs/heads/${branch}`], NETWORK_TIMEOUT_MS);
  const sha = out.trim().split(/\s+/)[0];
  return sha === undefined || sha === "" ? undefined : sha;
}

/**
 * Pushes the worktree's `HEAD` to `origin/<branch>` with a lease on what the remote is known to hold:
 * `remoteSha`, or nothing (the branch must not exist yet). A branch somebody else moved is refused by git.
 */
export async function pushBranch(runner: CommandRunner, worktree: string, branch: string, remoteSha: string | undefined): Promise<void> {
  const lease = `--force-with-lease=refs/heads/${branch}:${remoteSha ?? ""}`;
  await git(runner, worktree, ["push", lease, "origin", `HEAD:refs/heads/${branch}`], NETWORK_TIMEOUT_MS);
}

export type RemoveWorktreeOptions = { targetDir: string; worktreeDir: string; jobNumber: number | string };

/**
 * Cleanup, in this order: the `node_modules` junction, `git worktree remove --force`, then
 * `git worktree prune`. Each step is a no-op when already done. The worktree is only removed once
 * its junction is gone, so the shared `node_modules` is never reached.
 */
export async function removeWorktree(runner: CommandRunner, options: RemoveWorktreeOptions): Promise<void> {
  const { targetDir } = options;
  const path = worktreePath(options.worktreeDir, options.jobNumber);
  removeJunction(path); // throws if the junction is still there, so the worktree is never removed over it
  if ((await findWorktree(runner, targetDir, path)) !== undefined) {
    await git(runner, targetDir, ["worktree", "remove", "--force", path]);
  }
  await git(runner, targetDir, ["worktree", "prune"]);
}

/**
 * Deletes the local branch `branch` in the target repo (`git branch -D`). Call it once the branch's worktree
 * is gone: git refuses to delete a branch a worktree has checked out. `false` when the branch is already gone.
 */
export async function deleteLocalBranch(runner: CommandRunner, targetDir: string, branch: string): Promise<boolean> {
  if (!(await branchExists(runner, targetDir, branch))) return false;
  await git(runner, targetDir, ["branch", "-D", branch]);
  return true;
}
