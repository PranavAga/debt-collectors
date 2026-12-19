import { execFile } from "node:child_process";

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

type ExecError = Error & { killed?: boolean; code?: string | number };

function toResult(error: ExecError | null, stdout: string, stderr: string, timeoutMs: number | undefined): RunResult {
  if (error === null) return { status: "exited", code: 0, stdout, stderr };
  if (typeof error.code === "number") return { status: "exited", code: error.code, stdout, stderr };
  if (error.killed === true && timeoutMs !== undefined) return { status: "timeout", timeoutMs, stdout, stderr };
  const errorCode = typeof error.code === "string" ? { errorCode: error.code } : {};
  return { status: "spawn-error", message: error.message, ...errorCode, stdout, stderr };
}

function spawnFailure(error: unknown): RunResult {
  return { status: "spawn-error", message: error instanceof Error ? error.message : String(error), stdout: "", stderr: "" };
}

/**
 * The real runner, on `execFile`: no shell, `windowsHide`, the allowlisted environment. A non-zero
 * exit resolves (never throws); a timeout or a spawn failure resolves as its own result. It only
 * rejects when called without a `cwd`.
 */
export function execRunner(parentEnv: () => Env = () => process.env): CommandRunner {
  return (cmd, args, options) => {
    const cwd = (options as Partial<RunOptions>).cwd;
    if (typeof cwd !== "string" || cwd === "") return Promise.reject(new MissingCwdError(cmd));
    return new Promise<RunResult>((resolve) => {
      try {
        execFile(
          cmd,
          [...args],
          {
            cwd,
            env: buildEnv(parentEnv(), options.env),
            windowsHide: true,
            encoding: "utf8",
            maxBuffer: MAX_BUFFER,
            ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
          },
          (error, stdout, stderr) => {
            resolve(toResult(error, stdout, stderr, options.timeoutMs));
          },
        );
      } catch (error) {
        resolve(spawnFailure(error));
      }
    });
  };
}
