import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  changedFiles,
  changedLineCount,
  commitFiles,
  diff,
  ensureJunction,
  ensureWorktree,
  MainRepoLockError,
  linkState,
  remoteBranchSha,
  removeStaleIndexLock,
  removeWorktree,
  resetTo,
} from "../src/git.ts";
import { execRunner } from "../src/proc.ts";
import { tempDir } from "./helpers/project.ts";

const hasGit = process.env["NIGHT_SKIP_GIT_INTEGRATION"] !== "1" && spawnSync("git", ["--version"]).status === 0;
const runner = execRunner();
const BRANCH = "night/AZintegration";
const BASE_REF = "origin/master";
const ORIGINAL = "const a = 1;\nconst b = 2;\n";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await runner("git", args, { cwd, timeoutMs: 60_000 });
  if (result.status !== "exited" || result.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${JSON.stringify(result)}`);
  return result.stdout.trim();
}

/** A local repo with a bare repo as its `origin`. Nothing here touches the network. */
async function makeRepos() {
  const root = tempDir();
  const origin = join(root, "origin.git");
  const targetDir = join(root, "target");
  mkdirSync(origin);
  mkdirSync(targetDir);
  await git(origin, "init", "--bare", "-b", "master");
  await git(targetDir, "init", "-b", "master");
  await git(targetDir, "config", "user.name", "Night Test");
  await git(targetDir, "config", "user.email", "night@example.invalid");
  await git(targetDir, "config", "core.autocrlf", "false");
  mkdirSync(join(targetDir, "src"));
  writeFileSync(join(targetDir, "src", "a.ts"), ORIGINAL);
  await git(targetDir, "add", "-A");
  await git(targetDir, "commit", "-m", "initial");
  await git(targetDir, "remote", "add", "origin", origin);
  await git(targetDir, "push", "origin", "master");
  return { root, targetDir, worktreeDir: join(root, "wt") };
}

async function moveMaster(targetDir: string): Promise<string> {
  writeFileSync(join(targetDir, "src", "later.ts"), "export const later = true;\n");
  await git(targetDir, "add", "-A");
  await git(targetDir, "commit", "-m", "master moves on");
  await git(targetDir, "push", "origin", "master");
  await git(targetDir, "fetch", "origin");
  return git(targetDir, "rev-parse", BASE_REF);
}

describe.skipIf(!hasGit)("git helpers against a real temporary repo", () => {
  it("creates, reuses, edits, diffs, resets, commits and removes a worktree, and never touches the shared node_modules", async () => {
    const { root, targetDir, worktreeDir } = await makeRepos();
    const options = { targetDir, worktreeDir, jobNumber: 999, branch: BRANCH, baseRef: BASE_REF };

    // Create, then reuse. The base moves on; the reused baseSha must not.
    const first = await ensureWorktree(runner, options);
    expect(first).toEqual({ path: join(worktreeDir, "999"), baseSha: await git(targetDir, "rev-parse", BASE_REF), reused: false });
    expect(existsSync(join(first.path, "src", "a.ts"))).toBe(true);
    expect(await ensureWorktree(runner, options)).toEqual({ ...first, reused: true });
    const newTip = await moveMaster(targetDir);
    expect(newTip).not.toBe(first.baseSha);
    expect(await ensureWorktree(runner, options)).toEqual({ ...first, reused: true });
    expect(await git(first.path, "branch", "--show-current")).toBe(BRANCH);

    // The node_modules junction, to a temporary folder holding a marker file (Windows only).
    const shared = join(root, "shared-node-modules");
    mkdirSync(shared);
    writeFileSync(join(shared, "marker.txt"), "still here");
    if (process.platform === "win32") {
      expect(await ensureJunction(runner, first.path, shared)).toBe(true);
      expect(linkState(join(first.path, "node_modules"))).toBe("link");
      expect(readFileSync(join(first.path, "node_modules", "marker.txt"), "utf8")).toBe("still here");
      expect(await ensureJunction(runner, first.path, shared)).toBe(false);
    }

    // A whitespace-only edit, a real edit and an untracked file.
    writeFileSync(join(first.path, "src", "a.ts"), "const a = 1;\n\nconst b  =  2;\nconst c = 3;\n");
    writeFileSync(join(first.path, "src", "new.ts"), "export {};\n");
    expect(await changedFiles(runner, first.path)).toEqual(["src/a.ts", "src/new.ts"]);
    const raw = await diff(runner, first.path, { baseSha: first.baseSha });
    const quiet = await diff(runner, first.path, { baseSha: first.baseSha, ignoreWhitespace: true });
    expect(raw).toContain("const b  =  2;");
    expect(quiet).toContain("+const c = 3;");
    expect(quiet).not.toMatch(/^[+-]const b/m);
    expect(raw).not.toContain("later.ts");
    expect(await changedLineCount(runner, first.path, { baseSha: first.baseSha })).toBe(4);
    // Git keeps a blank line that sits in a hunk with a real change, so the count is 1 or 2, never the raw 4.
    const quietCount = await changedLineCount(runner, first.path, { baseSha: first.baseSha, ignoreWhitespace: true });
    expect(quietCount).toBeGreaterThanOrEqual(1);
    expect(quietCount).toBeLessThan(4);

    // Reset: tracked edits and untracked files go, the junction and its target stay.
    await resetTo(runner, first.path, first.baseSha);
    expect(await changedFiles(runner, first.path)).toEqual([]);
    expect(readFileSync(join(first.path, "src", "a.ts"), "utf8")).toBe(ORIGINAL);
    expect(existsSync(join(first.path, "src", "new.ts"))).toBe(false);
    if (process.platform === "win32") expect(linkState(join(first.path, "node_modules"))).toBe("link");
    expect(existsSync(join(shared, "marker.txt"))).toBe(true);

    // Commit (never staging the junction), push, and find the branch on the remote.
    expect(await remoteBranchSha(runner, targetDir, BRANCH)).toBeUndefined();
    writeFileSync(join(first.path, "src", "a.ts"), "const a = 1;\nconst b = 3;\n");
    const commit = await commitFiles(runner, first.path, ["src/a.ts"], "fix a");
    expect(commit.committed).toBe(true);
    expect(await commitFiles(runner, first.path, ["src/a.ts"], "fix a")).toEqual({ sha: commit.sha, committed: false });
    expect(await git(first.path, "ls-files", "node_modules")).toBe("");
    await git(first.path, "push", "origin", BRANCH);
    expect(await remoteBranchSha(runner, targetDir, BRANCH)).toBe(commit.sha);
    expect((await ensureWorktree(runner, options)).baseSha).toBe(first.baseSha);

    // Cleanup: the junction first, then the worktree. The shared node_modules survives.
    await removeWorktree(runner, options);
    expect(existsSync(first.path)).toBe(false);
    expect(await git(targetDir, "worktree", "list", "--porcelain")).not.toContain("999");
    expect(existsSync(join(shared, "marker.txt"))).toBe(true);
    await removeWorktree(runner, options);
  }, 120_000);

  it("clears a stale index.lock left in the worktree's git dir by a kill, but never the main repo's", async () => {
    const { targetDir, worktreeDir } = await makeRepos();
    const options = { targetDir, worktreeDir, jobNumber: 997, branch: BRANCH, baseRef: BASE_REF };
    const wt = await ensureWorktree(runner, options);
    const lockPath = resolve(wt.path, await git(wt.path, "rev-parse", "--git-path", "index.lock"));
    expect(lockPath).toContain(join(".git", "worktrees"));
    writeFileSync(lockPath, "");
    writeFileSync(join(wt.path, "src", "a.ts"), "const a = 9;\n");
    // With the lock in place git itself refuses, which is what stranded the job.
    const blocked = await runner("git", ["reset", "--hard", wt.baseSha], { cwd: wt.path, timeoutMs: 60_000 });
    expect(blocked).toMatchObject({ status: "exited", code: 128 });
    expect(await resetTo(runner, wt.path, wt.baseSha)).toBe(lockPath);
    expect(existsSync(lockPath)).toBe(false);
    expect(readFileSync(join(wt.path, "src", "a.ts"), "utf8")).toBe(ORIGINAL);
    // The reuse path clears it too, and says which file it removed.
    writeFileSync(lockPath, "");
    const again = await ensureWorktree(runner, options);
    expect(again).toMatchObject({ reused: true, staleLock: lockPath });
    expect(existsSync(lockPath)).toBe(false);
    // The main repo's lock is a person's business: refused, and left in place.
    const mainLock = join(targetDir, ".git", "index.lock");
    writeFileSync(mainLock, "");
    const mainRepo = await runner("git", ["rev-parse", "--git-path", "index.lock"], { cwd: targetDir, timeoutMs: 60_000 });
    expect(mainRepo).toMatchObject({ status: "exited", code: 0 });
    await expect(removeStaleIndexLock(runner, targetDir)).rejects.toBeInstanceOf(MainRepoLockError);
    expect(existsSync(mainLock)).toBe(true);
    rmSync(mainLock);
    await removeWorktree(runner, options);
  }, 120_000);

  it("commits the job's file when the target's .gitignore ignores node_modules, which the worktree holds", async () => {
    const { targetDir, worktreeDir } = await makeRepos();
    writeFileSync(join(targetDir, ".gitignore"), "node_modules/\n");
    await git(targetDir, "add", ".gitignore");
    await git(targetDir, "commit", "-m", "ignore node_modules");
    await git(targetDir, "push", "origin", "master");
    const options = { targetDir, worktreeDir, jobNumber: 998, branch: BRANCH, baseRef: BASE_REF };
    const wt = await ensureWorktree(runner, options);
    mkdirSync(join(wt.path, "node_modules"));
    writeFileSync(join(wt.path, "node_modules", "pkg.js"), "x");
    writeFileSync(join(wt.path, "src", "a.ts"), "const a = 1;\nconst b = 3;\n");
    // The old pathspec, which names the ignored directory, is an error in git.
    const old = await runner("git", ["add", "-A", "--", ".", ":(exclude)node_modules"], { cwd: wt.path, timeoutMs: 60_000 });
    expect(old).toMatchObject({ status: "exited", code: 1 });
    await git(wt.path, "reset");
    const commit = await commitFiles(runner, wt.path, ["src/a.ts"], "fix a");
    expect(commit.committed).toBe(true);
    expect((await git(wt.path, "show", "--name-only", "--format=", "HEAD")).split(/\r?\n/)).toEqual(["src/a.ts"]);
    await removeWorktree(runner, options);
  }, 120_000);
});
