import { execFile } from "node:child_process";
import type { ChildProcess, ExecFileOptionsWithStringEncoding } from "node:child_process";
import { statSync } from "node:fs";

/** What a call needs. `cwd` is mandatory: the crew's own working directory is never used. */
export type RunOptions = {
  readonly cwd: string;
  /** Extra variables for this call only, on top of the allowlist. The one way to hand a child a token. */
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
};

/**
 * How a command ended. `exited` covers every exit code, so "git said no" is `exited` with a
 * non-zero code; `timeout` and `spawn-error` mean "git didn't run to completion".
 */
export type RunResult =
  | { readonly status: "exited"; readonly code: number; readonly stdout: string; readonly stderr: string }
  | { readonly status: "timeout"; readonly timeoutMs: number; readonly stdout: string; readonly stderr: string }
  | {
      readonly status: "spawn-error";
      readonly message: string;
      readonly errorCode?: string;
      readonly stdout: string;
      readonly stderr: string;
    };

/** The port every external command goes through. Argument arrays only: there is no shell. */
export type CommandRunner = (cmd: string, args: readonly string[], options: RunOptions) => Promise<RunResult>;

export class MissingCwdError extends Error {
  constructor(cmd: string) {
    super(`refusing to run "${cmd}" without a cwd`);
    this.name = "MissingCwdError";
  }
}

/** Basic variables a child needs to start at all (names compared case-insensitively on Windows). */
export const ENV_ALLOWLIST: readonly string[] = [
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "SystemDrive",
  "windir",
  "ComSpec",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "USERPROFILE",
  "USERNAME",
  "USERDOMAIN",
  "COMPUTERNAME",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "ProgramW6432",
  "CommonProgramFiles",
  "CommonProgramFiles(x86)",
  "CommonProgramW6432",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
  "LANG",
  "LC_ALL",
  "TERM",
];

const MAX_BUFFER = 64 * 1024 * 1024;
/** After a tree kill, how long to wait for the child to report its exit before resolving anyway. */
const KILL_GRACE_MS = 5000;

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The child's environment: the allowlisted parent variables, then `extra`. Anything else in the
 * parent (`GITHUB_TOKEN`, `GH_TOKEN`, `SONAR_TOKEN`, ...) is dropped. `extra` wins over a parent
 * variable of the same name, whatever its case.
 */
export function buildEnv(parent: Env, extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  const allowed = new Set(ENV_ALLOWLIST.map((name) => name.toLowerCase()));
  const overridden = new Set(Object.keys(extra).map((name) => name.toLowerCase()));
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(parent)) {
    const key = name.toLowerCase();
    if (value !== undefined && allowed.has(key) && !overridden.has(key)) env[name] = value;
  }
  return { ...env, ...extra };
}

type ExecError = Error & { code?: string | number };

function toResult(error: ExecError | null, stdout: string, stderr: string): RunResult {
  if (error === null) return { status: "exited", code: 0, stdout, stderr };
  if (typeof error.code === "number") return { status: "exited", code: error.code, stdout, stderr };
  const errorCode = typeof error.code === "string" ? { errorCode: error.code } : {};
  return { status: "spawn-error", message: error.message, ...errorCode, stdout, stderr };
}

function spawnFailure(error: unknown): RunResult {
  return { status: "spawn-error", message: error instanceof Error ? error.message : String(error), stdout: "", stderr: "" };
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Starts a helper command (such as `taskkill`) and forgets it. */
export type Killer = (cmd: string, args: readonly string[]) => void;

export type RunnerOptions = {
  /** Defaults to `process.platform`. Windows kills a timed-out tree with `taskkill`. */
  platform?: NodeJS.Platform;
  killer?: Killer;
  killGraceMs?: number;
};

/** The real `Killer`: starts the helper and forgets it. */
export function systemKiller(cmd: string, args: readonly string[]): void {
  execFile(cmd, [...args], { windowsHide: true }, () => undefined);
}

/**
 * Kills a process and everything it started, given only its pid (amendment 14): `taskkill /T /F` on
 * Windows, the process group elsewhere (the child leads its own). Returns false when the group kill
 * failed, so the caller can fall back to killing the one process.
 */
export function killPidTree(pid: number, platform: NodeJS.Platform, killer: Killer): boolean {
  if (platform === "win32") {
    killer("taskkill", ["/T", "/F", "/PID", String(pid)]);
    return true;
  }
  try {
    process.kill(-pid, "SIGKILL");
    return true;
  } catch {
    return false;
  }
}

/**
 * Kills the child and everything it started (amendment 14). `execFile`'s own `timeout` reaches only
 * the direct child, and once the parent is dead `taskkill /T` can no longer find its children, so
 * the tree is killed first, from the parent down. Elsewhere the child leads its own process group.
 */
function killTree(child: ChildProcess, platform: NodeJS.Platform, killer: Killer): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (!killPidTree(pid, platform, killer)) child.kill("SIGKILL");
}

type Settings = { platform: NodeJS.Platform; killer: Killer; graceMs: number };

function launch(
  cmd: string,
  args: readonly string[],
  cwd: string,
  options: RunOptions,
  env: Record<string, string>,
  settings: Settings,
): Promise<RunResult> {
  return new Promise<RunResult>((resolve) => {
    let finished = false;
    let timedOut = false;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const finish = (result: RunResult): void => {
      if (finished) return;
      finished = true;
      for (const timer of timers) clearTimeout(timer);
      resolve(result);
    };
    const timeoutResult = (stdout: string, stderr: string): RunResult => ({
      status: "timeout",
      timeoutMs: options.timeoutMs ?? 0,
      stdout,
      stderr,
    });
    // Outside Windows the child leads its own process group, so a timeout can kill the group. (`detached` works on
    // `execFile` at run time, but its typings omit it.)
    const spawnOptions: ExecFileOptionsWithStringEncoding = { cwd, env, windowsHide: true, encoding: "utf8", maxBuffer: MAX_BUFFER };
    if (settings.platform !== "win32") Object.assign(spawnOptions, { detached: true });
    let child: ChildProcess;
    try {
      child = execFile(
        cmd,
        [...args],
        spawnOptions,
        (error, stdout, stderr) => {
          finish(timedOut ? timeoutResult(stdout, stderr) : toResult(error, stdout, stderr));
        },
      );
    } catch (error) {
      finish(spawnFailure(error));
      return;
    }
    if (options.timeoutMs === undefined) return;
    timers.push(
      setTimeout(() => {
        timedOut = true;
        killTree(child, settings.platform, settings.killer);
        // If the tree kill fails the child may never report; stop waiting after a grace period.
        timers.push(
          setTimeout(() => {
            child.kill("SIGKILL");
            finish(timeoutResult("", ""));
          }, settings.graceMs),
        );
      }, options.timeoutMs),
    );
  });
}

/**
 * The real runner, on `execFile`: no shell, `windowsHide`, the allowlisted environment. A non-zero
 * exit resolves (never throws); a timeout (the whole process tree is killed), a missing `cwd` or a
 * spawn failure resolves as its own result. It only rejects when called without a `cwd`.
 */
export function execRunner(parentEnv: () => Env = () => process.env, runnerOptions: RunnerOptions = {}): CommandRunner {
  const settings: Settings = {
    platform: runnerOptions.platform ?? process.platform,
    killer: runnerOptions.killer ?? systemKiller,
    graceMs: runnerOptions.killGraceMs ?? KILL_GRACE_MS,
  };
  return (cmd, args, options) => {
    const cwd = (options as Partial<RunOptions>).cwd;
    if (typeof cwd !== "string" || cwd === "") return Promise.reject(new MissingCwdError(cmd));
    // Without this check a missing folder surfaces as `spawn git ENOENT`, which reads like "git is not installed".
    if (!isDirectory(cwd)) return Promise.resolve(spawnFailure(new Error(`cwd does not exist: ${cwd}`)));
    return launch(cmd, args, cwd, options, buildEnv(parentEnv(), options.env), settings);
  };
}
