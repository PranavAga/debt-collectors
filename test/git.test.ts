import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative as relativePath, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  GitError,
  WorktreeBranchError,
  addedLineCount,
  branchFor,
  changedPaths,
  changedFiles,
  changedLineCount,
  commitFiles,
  diff,
  ensureJunction,
  ensureWorktree,
  linkState,
  parseStatus,
  remoteBranchSha,
  removeJunction,
  removeWorktree,
  deleteLocalBranch,
  MainRepoLockError,
  removeStaleIndexLock,
  resetTo,
  worktreePath,
} from "../src/git.ts";
import { createFakeRunner } from "./helpers/fakeRunner.ts";
import type { Reply } from "./helpers/fakeRunner.ts";
import { tempDir } from "./helpers/project.ts";

const BASE_REF = "origin/master";
const BRANCH = "night/AZabc123";
const GIT_ENV = { GIT_TERMINAL_PROMPT: "0" };

function layout() {
  const root = tempDir();
  const targetDir = join(root, "target");
  const worktreeDir = join(root, "wt");
  mkdirSync(targetDir, { recursive: true });
  mkdirSync(worktreeDir, { recursive: true });
  return { root, targetDir, worktreeDir, path: worktreePath(worktreeDir, 7) };
}

/** The `worktree list --porcelain` of a repo with the given extra worktrees (git prints forward slashes). */
function listing(targetDir: string, ...extra: Array<{ path: string; prunable?: boolean }>): Reply {
  const blocks = [`worktree ${targetDir.replaceAll("\\", "/")}\nHEAD aaa\nbranch refs/heads/master`];
  for (const { path, prunable } of extra) {
    blocks.push(`worktree ${path.replaceAll("\\", "/")}\nHEAD bbb\nbranch refs/heads/${BRANCH}${prunable ? "\nprunable gitdir file points to non-existent location" : ""}`);
  }
  return { stdout: `${blocks.join("\n\n")}\n` };
}

describe("ensureWorktree", () => {
  it("creates the worktree on first use: fetch origin, then base SHA, then add -b", async () => {
    const { targetDir, worktreeDir, path } = layout();
    const runner = createFakeRunner((line) => {
      if (line === "git worktree list --porcelain") return listing(targetDir);
      if (line.startsWith("git rev-parse --verify --quiet")) return { code: 1 };
      if (line.startsWith("git rev-parse --verify origin")) return { stdout: "c0ffee\n" };
      return undefined;
    });
    const info = await ensureWorktree(runner, { targetDir, worktreeDir, jobNumber: 7, branch: BRANCH, baseRef: BASE_REF });
    expect(info).toEqual({ path, baseSha: "c0ffee", reused: false });
    expect(runner.lines()).toEqual([
      "git worktree list --porcelain",
      `git rev-parse --verify --quiet refs/heads/${BRANCH}`,
      "git fetch origin",
      "git rev-parse --verify origin/master^{commit}",
      `git worktree add -b ${BRANCH} ${path} c0ffee`,
    ]);
    for (const call of runner.calls) {
      expect(call.options.cwd).toBe(targetDir);
      expect(call.options.env).toEqual(GIT_ENV);
      expect(call.options.timeoutMs).toBeGreaterThan(0);
    }
  });

  it("reuses an existing worktree, and takes baseSha from merge-base, not from the moved tip of the base", async () => {
    const { targetDir, worktreeDir, path } = layout();
    const runner = createFakeRunner((line) => {
      if (line === "git worktree list --porcelain") return listing(targetDir, { path });
      if (line === "git merge-base HEAD origin/master") return { stdout: "oldbase\n" };
      if (line.startsWith("git rev-parse")) return { stdout: "newtip\n" };
      return undefined;
    });
    const info = await ensureWorktree(runner, { targetDir, worktreeDir, jobNumber: 7, branch: BRANCH, baseRef: BASE_REF });
    expect(info).toEqual({ path, baseSha: "oldbase", reused: true });
    expect(runner.lines()).toEqual([
      "git worktree list --porcelain",
      "git rev-parse --git-path index.lock",
      "git merge-base HEAD origin/master",
    ]);
    expect(runner.calls[1]?.options.cwd).toBe(path);
    expect(runner.calls[2]?.options.cwd).toBe(path);
  });

  it("reuses the branch when its worktree folder is gone", async () => {
    const { targetDir, worktreeDir, path } = layout();
    const runner = createFakeRunner((line) => {
      if (line === "git worktree list --porcelain") return listing(targetDir);
      if (line === "git merge-base HEAD origin/master") return { stdout: "oldbase\n" };
      return undefined;
    });
    const info = await ensureWorktree(runner, { targetDir, worktreeDir, jobNumber: 7, branch: BRANCH, baseRef: BASE_REF });
    expect(info).toEqual({ path, baseSha: "oldbase", reused: true });
    expect(runner.lines()).toEqual([
      "git worktree list --porcelain",
      `git rev-parse --verify --quiet refs/heads/${BRANCH}`,
      `git worktree add ${path} ${BRANCH}`,
      "git merge-base HEAD origin/master",
    ]);
  });

  it("prunes a registered worktree whose folder is gone before making it again", async () => {
    const { targetDir, worktreeDir, path } = layout();
    const runner = createFakeRunner((line) => {
      if (line === "git worktree list --porcelain") return listing(targetDir, { path, prunable: true });
      if (line.startsWith("git rev-parse --verify --quiet")) return { code: 1 };
      if (line.startsWith("git rev-parse --verify origin")) return { stdout: "c0ffee\n" };
      return undefined;
    });
    const info = await ensureWorktree(runner, { targetDir, worktreeDir, jobNumber: "7", branch: BRANCH, baseRef: BASE_REF });
    expect(info.reused).toBe(false);
    expect(runner.lines()[1]).toBe("git worktree prune");
  });

  it("tells apart a git that said no, one that timed out and one that never started", async () => {
    const { targetDir, worktreeDir } = layout();
    const options = { targetDir, worktreeDir, jobNumber: 7, branch: BRANCH, baseRef: BASE_REF };
    const failing = (reply: Reply) =>
      createFakeRunner((line) => {
        if (line === "git worktree list --porcelain") return listing(targetDir);
        if (line.startsWith("git rev-parse --verify --quiet")) return { code: 1 };
        return line === "git fetch origin" ? reply : undefined;
      });
    const no = ensureWorktree(failing({ code: 128, stderr: "fatal: no network" }), options);
    await expect(no).rejects.toMatchObject({ name: "GitError", kind: "exited" });
    await expect(no).rejects.toThrow("exit 128: fatal: no network");
    await expect(ensureWorktree(failing({ status: "timeout", timeoutMs: 5 }), options)).rejects.toMatchObject({
      kind: "timeout",
    });
    await expect(ensureWorktree(failing({ status: "spawn-error", message: "ENOENT" }), options)).rejects.toMatchObject({
      kind: "spawn-error",
    });
  });

  it("names the worktree path and branch for a job", () => {
    expect(worktreePath("/wt", 12)).toBe(join("/wt", "12"));
    expect(branchFor("AZabc123")).toBe(BRANCH);
  });
});

describe("junction", () => {
  it("creates it with cmd /c mklink /J inside the worktree", async () => {
    const { path, root } = layout();
    mkdirSync(path, { recursive: true });
    const nodeModules = join(root, "target", "node_modules");
    const runner = createFakeRunner();
    expect(await ensureJunction(runner, path, nodeModules)).toBe(true);
    expect(runner.calls).toEqual([
      { cmd: "cmd", args: ["/c", "mklink", "/J", join(path, "node_modules"), nodeModules], options: expect.objectContaining({ cwd: path }) },
    ]);
  });

  it("does nothing when the junction, or any node_modules, is already there", async () => {
    const { path, root } = layout();
    const shared = join(root, "target", "node_modules");
    mkdirSync(shared, { recursive: true });
    mkdirSync(path, { recursive: true });
    symlinkSync(shared, join(path, "node_modules"), "junction");
    const runner = createFakeRunner();
    expect(await ensureJunction(runner, path, shared)).toBe(false);
    const other = join(root, "wt", "8");
    mkdirSync(join(other, "node_modules"), { recursive: true });
    expect(await ensureJunction(runner, other, shared)).toBe(false);
    expect(runner.calls).toHaveLength(0);
  });

  it("fails loudly when mklink fails", async () => {
    const { path, root } = layout();
    mkdirSync(path, { recursive: true });
    const runner = createFakeRunner(() => ({ code: 1, stderr: "denied" }));
    await expect(ensureJunction(runner, path, join(root, "x"))).rejects.toBeInstanceOf(GitError);
  });

  it("removes only the link: the shared node_modules and its files stay", () => {
    const { path, root } = layout();
    const shared = join(root, "target", "node_modules");
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, "marker.txt"), "keep me");
    mkdirSync(path, { recursive: true });
    const link = join(path, "node_modules");
    symlinkSync(shared, link, "junction");
    expect(linkState(link)).toBe("link");
    expect(removeJunction(path)).toBe(true);
    expect(linkState(link)).toBe("absent");
    expect(existsSync(join(shared, "marker.txt"))).toBe(true);
    expect(removeJunction(path)).toBe(false);
  });

  it("leaves a real node_modules directory alone", () => {
    const { path } = layout();
    mkdirSync(join(path, "node_modules", "pkg"), { recursive: true });
    expect(removeJunction(path)).toBe(false);
    expect(existsSync(join(path, "node_modules", "pkg"))).toBe(true);
  });
});

describe("resetTo", () => {
  it("hard-resets, then cleans untracked files but keeps node_modules out of it", async () => {
    const runner = createFakeRunner();
    await resetTo(runner, "/wt/7", "abc");
    expect(runner.calls.map((c) => [c.cmd, c.args, c.options.cwd])).toEqual([
      ["git", ["rev-parse", "--git-path", "index.lock"], "/wt/7"],
      ["git", ["reset", "--hard", "abc"], "/wt/7"],
      ["git", ["clean", "-fd", "-e", "node_modules", "-e", ".tirion", "-e", ".agents"], "/wt/7"],
    ]);
  });

  it("does not clean when the reset fails", async () => {
    const runner = createFakeRunner((line) => (line.startsWith("git reset") ? { code: 128, stderr: "bad object" } : undefined));
    await expect(resetTo(runner, "/wt/7", "nope")).rejects.toThrow("bad object");
    expect(runner.calls).toHaveLength(2); // the lock lookup, then the failed reset
  });
});

describe("a stale index.lock in the worktree's own git dir", () => {
  /** A fake git that reports `lock` as the worktree's index.lock. */
  function withLockPath(targetDir: string, path: string, lock: string) {
    return createFakeRunner((line) => {
      if (line === "git worktree list --porcelain") return listing(targetDir, { path });
      if (line === "git rev-parse --git-path index.lock") return { stdout: `${lock.replaceAll("\\", "/")}\n` };
      if (line === "git merge-base HEAD origin/master") return { stdout: "oldbase\n" };
      return undefined;
    });
  }

  function lockIn(gitDir: string): string {
    mkdirSync(gitDir, { recursive: true });
    const lock = join(gitDir, "index.lock");
    writeFileSync(lock, "");
    return lock;
  }

  it("is removed when a resumed job reuses its worktree, and reported", async () => {
    const { targetDir, worktreeDir, path } = layout();
    const lock = lockIn(join(targetDir, ".git", "worktrees", "7"));
    const runner = withLockPath(targetDir, path, lock);
    const info = await ensureWorktree(runner, { targetDir, worktreeDir, jobNumber: 7, branch: BRANCH, baseRef: BASE_REF });
    expect(existsSync(lock)).toBe(false);
    expect(info).toEqual({ path, baseSha: "oldbase", reused: true, staleLock: resolve(lock) });
  });

  it("is resolved against the worktree when git prints a relative path", async () => {
    const { targetDir, worktreeDir, path } = layout();
    const gitDir = join(targetDir, ".git", "worktrees", "7");
    const lock = lockIn(gitDir);
    mkdirSync(path, { recursive: true });
    const relative = relativePath(path, lock);
    const runner = withLockPath(targetDir, path, relative);
    await ensureWorktree(runner, { targetDir, worktreeDir, jobNumber: 7, branch: BRANCH, baseRef: BASE_REF });
    expect(existsSync(lock)).toBe(false);
  });

  it("does nothing, and reports nothing, when there is no lock", async () => {
    const { targetDir, worktreeDir, path } = layout();
    const lock = join(targetDir, ".git", "worktrees", "7", "index.lock");
    const runner = withLockPath(targetDir, path, lock);
    const info = await ensureWorktree(runner, { targetDir, worktreeDir, jobNumber: 7, branch: BRANCH, baseRef: BASE_REF });
    expect(info).toEqual({ path, baseSha: "oldbase", reused: true });
    expect(await removeStaleIndexLock(createFakeRunner(), "/wt/7")).toBeUndefined(); // an empty answer from git
    expect(await removeStaleIndexLock(createFakeRunner(() => ({ stdout: "somewhere/else.txt" })), "/wt/7")).toBeUndefined();
  });

  it("is removed by resetTo before the reset, which returns its path", async () => {
    const { targetDir, path } = layout();
    const lock = lockIn(join(targetDir, ".git", "worktrees", "7"));
    const runner = withLockPath(targetDir, path, lock);
    expect(await resetTo(runner, path, "abc")).toBe(resolve(lock));
    expect(existsSync(lock)).toBe(false);
    expect(runner.lines().slice(0, 2)).toEqual(["git rev-parse --git-path index.lock", "git reset --hard abc"]);
  });

  it("never removes the main repo's lock: it fails with a message naming the file", async () => {
    const { targetDir, worktreeDir, path } = layout();
    const lock = lockIn(join(targetDir, ".git"));
    const runner = withLockPath(targetDir, path, lock);
    const options = { targetDir, worktreeDir, jobNumber: 7, branch: BRANCH, baseRef: BASE_REF };
    await expect(ensureWorktree(runner, options)).rejects.toBeInstanceOf(MainRepoLockError);
    await expect(resetTo(runner, path, "abc")).rejects.toThrow(`${resolve(lock)} is outside the job's own worktree`);
    expect(existsSync(lock)).toBe(true);
    expect(runner.lines().some((line) => line.startsWith("git reset"))).toBe(false);
  });
});

describe("changedFiles", () => {
  it("lists modified, added and untracked files from git status, without the node_modules junction", async () => {
    const status = [" M src/a.ts", "?? src/new file.ts", "A  src/b.ts", "?? node_modules", "?? node_modules/x/y.js", ""].join("\0");
    const runner = createFakeRunner(() => ({ stdout: status }));
    expect(await changedFiles(runner, "/wt/7")).toEqual(["src/a.ts", "src/b.ts", "src/new file.ts"]);
    expect(runner.calls[0]).toMatchObject({
      cmd: "git",
      args: ["status", "--porcelain", "-z", "--untracked-files=all"],
      options: { cwd: "/wt/7" },
    });
  });

  it("lists both paths of a rename, and nothing for a clean tree", () => {
    expect(parseStatus(["R  new.ts", "old.ts", " M other.ts", ""].join("\0"))).toEqual(["new.ts", "old.ts", "other.ts"]);
    expect(parseStatus("")).toEqual([]);
    expect(parseStatus("R  dangling.ts\0")).toEqual(["dangling.ts"]);
  });
});

describe("diff and changedLineCount", () => {
  it("diffs against the base SHA, optionally ignoring whitespace", async () => {
    const runner = createFakeRunner(() => ({ stdout: "diff text" }));
    expect(await diff(runner, "/wt/7", { baseSha: "abc" })).toBe("diff text");
    await diff(runner, "/wt/7", { baseSha: "abc", ignoreWhitespace: true });
    expect(runner.calls.map((c) => c.args)).toEqual([
      ["diff", "--no-color", "abc", "--"],
      ["diff", "--no-color", "-w", "--ignore-blank-lines", "abc", "--"],
    ]);
    expect(runner.calls.every((c) => c.options.cwd === "/wt/7")).toBe(true);
  });

  it("counts added plus removed lines, a binary file as one", async () => {
    const runner = createFakeRunner(() => ({ stdout: "3\t1\tsrc/a.ts\n-\t-\timg.png\n0\t2\tsrc/b.ts\n\n" }));
    expect(await changedLineCount(runner, "/wt/7", { baseSha: "abc" })).toBe(7);
    await changedLineCount(runner, "/wt/7", { baseSha: "abc", ignoreWhitespace: true });
    expect(runner.calls[1]?.args).toEqual(["diff", "--numstat", "-w", "--ignore-blank-lines", "abc", "--"]);
  });

  it("counts nothing for an empty diff", async () => {
    expect(await changedLineCount(createFakeRunner(), "/wt/7", { baseSha: "abc" })).toBe(0);
  });
});

describe("commitFiles", () => {
  it("stages exactly the named files and commits", async () => {
    const runner = createFakeRunner((line) => {
      if (line === "git diff --cached --quiet") return { code: 1 };
      if (line === "git rev-parse HEAD") return { stdout: "newsha\n" };
      return undefined;
    });
    expect(await commitFiles(runner, "/wt/7", ["src/a.ts"], "fix: S7773")).toEqual({ sha: "newsha", committed: true });
    expect(runner.calls.map((c) => c.args)).toEqual([
      ["add", "--", "src/a.ts"],
      ["diff", "--cached", "--quiet"],
      ["commit", "-m", "fix: S7773"],
      ["rev-parse", "HEAD"],
    ]);
    expect(runner.calls.every((c) => c.options.cwd === "/wt/7")).toBe(true);
  });

  it("carries the crew's git identity as -c options, so a machine without user.name still commits", async () => {
    const runner = createFakeRunner((line) => {
      if (line === "git diff --cached --quiet") return { code: 1 };
      if (line === "git rev-parse HEAD") return { stdout: "newsha\n" };
      return undefined;
    });
    const author = { name: "Debt Collectors", email: "night-shift@debt-collectors.invalid" };
    await commitFiles(runner, "/wt/7", ["src/a.ts"], "fix: S7773", author);
    expect(runner.calls.map((c) => c.args)).toContainEqual([
      "-c",
      "user.name=Debt Collectors",
      "-c",
      "user.email=night-shift@debt-collectors.invalid",
      "commit",
      "-m",
      "fix: S7773",
    ]);
  });

  it("commits nothing, and says so, when there is nothing staged", async () => {
    const runner = createFakeRunner((line) => (line === "git rev-parse HEAD" ? { stdout: "headsha\n" } : undefined));
    expect(await commitFiles(runner, "/wt/7", ["src/a.ts"], "again")).toEqual({ sha: "headsha", committed: false });
    expect(runner.lines().some((line) => line.startsWith("git commit"))).toBe(false);
  });

  it("surfaces a failed commit", async () => {
    const runner = createFakeRunner((line) => {
      if (line === "git diff --cached --quiet") return { code: 1 };
      return line.startsWith("git commit") ? { code: 1, stderr: "Please tell me who you are" } : undefined;
    });
    await expect(commitFiles(runner, "/wt/7", ["src/a.ts"], "m")).rejects.toThrow("Please tell me who you are");
  });

  it("refuses an empty file list rather than staging nothing", async () => {
    const runner = createFakeRunner();
    await expect(commitFiles(runner, "/wt/7", [], "m")).rejects.toThrow("needs at least one file");
    expect(runner.calls).toEqual([]);
  });
});

describe("remoteBranchSha", () => {
  it("asks origin for the one branch and returns its SHA", async () => {
    const runner = createFakeRunner(() => ({ stdout: `deadbeef\trefs/heads/${BRANCH}\n` }));
    expect(await remoteBranchSha(runner, "/target", BRANCH)).toBe("deadbeef");
    expect(runner.calls[0]).toMatchObject({
      cmd: "git",
      args: ["ls-remote", "origin", `refs/heads/${BRANCH}`],
      options: { cwd: "/target" },
    });
  });

  it("returns undefined when the remote has no such branch", async () => {
    expect(await remoteBranchSha(createFakeRunner(), "/target", BRANCH)).toBeUndefined();
  });

  it("throws when the remote cannot be reached", async () => {
    const runner = createFakeRunner(() => ({ code: 128, stderr: "unable to access" }));
    await expect(remoteBranchSha(runner, "/target", BRANCH)).rejects.toThrow("unable to access");
  });
});

describe("removeWorktree", () => {
  it("removes the junction before the worktree, then prunes, and never touches the shared node_modules", async () => {
    const { targetDir, worktreeDir, path, root } = layout();
    const shared = join(root, "target", "node_modules");
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, "marker.txt"), "keep me");
    mkdirSync(path, { recursive: true });
    symlinkSync(shared, join(path, "node_modules"), "junction");
    const seen: string[] = [];
    const runner = createFakeRunner((line) => {
      seen.push(`${line} [junction ${linkState(join(path, "node_modules"))}]`);
      return line === "git worktree list --porcelain" ? listing(targetDir, { path }) : undefined;
    });
    await removeWorktree(runner, { targetDir, worktreeDir, jobNumber: 7 });
    expect(seen).toEqual([
      "git worktree list --porcelain [junction absent]",
      `git worktree remove --force ${path} [junction absent]`,
      "git worktree prune [junction absent]",
    ]);
    expect(runner.calls.every((c) => c.options.cwd === targetDir)).toBe(true);
    expect(existsSync(join(shared, "marker.txt"))).toBe(true);
  });

  it("is a no-op when the junction and the worktree are already gone (prune still runs)", async () => {
    const { targetDir, worktreeDir } = layout();
    const runner = createFakeRunner((line) => (line === "git worktree list --porcelain" ? listing(targetDir) : undefined));
    await removeWorktree(runner, { targetDir, worktreeDir, jobNumber: 7 });
    expect(runner.lines()).toEqual(["git worktree list --porcelain", "git worktree prune"]);
  });

  it("does not remove the worktree when git cannot list worktrees", async () => {
    const { targetDir, worktreeDir } = layout();
    const runner = createFakeRunner(() => ({ status: "timeout" }));
    await expect(removeWorktree(runner, { targetDir, worktreeDir, jobNumber: 7 })).rejects.toMatchObject({ kind: "timeout" });
    expect(runner.calls).toHaveLength(1);
  });
});

describe("deleteLocalBranch", () => {
  it("checks that the branch exists, then deletes it with git branch -D", async () => {
    const { targetDir } = layout();
    const runner = createFakeRunner();
    expect(await deleteLocalBranch(runner, targetDir, "night/K1")).toBe(true);
    expect(runner.lines()).toEqual(["git rev-parse --verify --quiet refs/heads/night/K1", "git branch -D night/K1"]);
    expect(runner.calls.every((c) => c.options.cwd === targetDir)).toBe(true);
  });

  it("is a no-op when the branch is already gone", async () => {
    const { targetDir } = layout();
    const runner = createFakeRunner((line) => (line.startsWith("git rev-parse") ? { code: 1 } : undefined));
    expect(await deleteLocalBranch(runner, targetDir, "night/K1")).toBe(false);
    expect(runner.lines()).toEqual(["git rev-parse --verify --quiet refs/heads/night/K1"]);
  });

  it("throws when git refuses the delete", async () => {
    const { targetDir } = layout();
    const runner = createFakeRunner((line) => (line === "git branch -D night/K1" ? { code: 1, stderr: "checked out" } : undefined));
    await expect(deleteLocalBranch(runner, targetDir, "night/K1")).rejects.toMatchObject({ kind: "exited" });
  });
});

describe("branch prefix and worktrees on another branch", () => {
  it("builds the branch from the configured prefix", () => {
    expect(branchFor("K1", "plug/")).toBe("plug/K1");
    expect(branchFor("K1")).toBe("night/K1");
  });

  it("refuses to reuse a worktree that is on another branch (two job stores share wt\\1)", async () => {
    const { targetDir, worktreeDir, path } = layout();
    const runner = createFakeRunner((line) => {
      if (line === "git worktree list --porcelain") return listing(targetDir, { path });
      return undefined;
    });
    const options = { targetDir, worktreeDir, jobNumber: 7, branch: "plug/AZabc123", baseRef: BASE_REF };
    await expect(ensureWorktree(runner, options)).rejects.toBeInstanceOf(WorktreeBranchError);
    await expect(ensureWorktree(runner, options)).rejects.toThrow(`is on branch ${BRANCH}, not plug/AZabc123`);
    expect(runner.lines().every((line) => line === "git worktree list --porcelain")).toBe(true);
  });

  it("says so for a detached worktree too", async () => {
    const { targetDir, worktreeDir, path } = layout();
    const detached = `worktree ${targetDir.replaceAll("\\", "/")}\nHEAD a\nbranch refs/heads/master\n\nworktree ${path.replaceAll("\\", "/")}\nHEAD b\ndetached\n`;
    const runner = createFakeRunner((line) => (line === "git worktree list --porcelain" ? { stdout: detached } : undefined));
    await expect(ensureWorktree(runner, { targetDir, worktreeDir, jobNumber: 7, branch: BRANCH, baseRef: BASE_REF })).rejects.toThrow(
      "is on a detached HEAD",
    );
  });
});

describe("diff against a base, by path", () => {
  const WT = "/wt/1";

  it("limits a diff to one file", async () => {
    const runner = createFakeRunner(() => ({ stdout: "the diff" }));
    expect(await diff(runner, WT, { baseSha: "abc", ignoreWhitespace: true, file: "src/a.ts" })).toBe("the diff");
    expect(runner.lines()).toEqual(["git diff --no-color -w --ignore-blank-lines abc -- src/a.ts"]);
  });

  it("counts only added lines: a changed line once, a binary file as one", async () => {
    const runner = createFakeRunner(() => ({ stdout: "3\t5\tsrc/a.ts\n-\t-\timg.png\n\n" }));
    expect(await addedLineCount(runner, WT, { baseSha: "abc", file: "src/a.ts" })).toBe(4);
    expect(runner.lines()).toEqual(["git diff --numstat abc -- src/a.ts"]);
    expect(await addedLineCount(createFakeRunner(), WT, { baseSha: "abc" })).toBe(0);
  });

  it("lists tracked and untracked files against the base, without node_modules, sorted and once each", async () => {
    const runner = createFakeRunner((line) => {
      if (line.startsWith("git diff --name-only")) return { stdout: "src/b.ts\0src/a.ts\0" };
      return { stdout: "src/a.ts\0notes.txt\0node_modules/x/y.js\0node_modules\0" };
    });
    expect(await changedPaths(runner, WT, "abc")).toEqual(["notes.txt", "src/a.ts", "src/b.ts"]);
    expect(runner.lines()).toEqual(["git diff --name-only -z abc --", "git ls-files --others --exclude-standard -z"]);
    expect(await changedPaths(createFakeRunner(), WT, "abc")).toEqual([]);
  });
});