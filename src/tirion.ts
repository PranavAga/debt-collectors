import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CommandSubagentRunner, LocalSandbox, createShellSubagentProfile } from "@future-agi/omega-core";
import type {
  LocalSandboxPolicy,
  Sandbox,
  SandboxCommandResult,
  SandboxRunCommand,
  SubagentProfile,
  SubagentRunInput,
  SubagentRunResult,
} from "@future-agi/omega-core";
import type { NightConfig } from "./config.ts";
import type { Logger } from "./log.ts";
import { killPidTree, systemKiller } from "./proc.ts";
import type { Killer } from "./proc.ts";

/** Tirion's own `--timeout` fires first; the sandbox's limit is this much later, as a backstop. */
const TIMEOUT_MARGIN_SEC = 60;
/** What a refused reopen says on stderr (`tirion --help`: "An id held by another running launch is refused either way"). */
const HELD_TEXT = "held by another running launch";
const SPAWN_OBSERVER = Symbol.for("omega.sandbox.spawn-observer");

type TirionConfig = Pick<NightConfig, "tirion">;
type Env = Readonly<Record<string, string | undefined>>;

// ---- pure pieces ------------------------------------------------------------------------------

/** The Tirion session of a fix attempt. Every launch of the attempt (a rerun, a restart) uses this id. */
export function sessionIdFor(key: string, attempt: number): string {
  return `fix-${key}-a${attempt}`;
}

export type TirionArgsInput = {
  /** The job's worktree: Tirion's `-C`. */
  wt: string;
  promptFile: string;
  resultFile: string;
  key: string;
  attempt: number;
  config: TirionConfig;
};

/**
 * The fix command's arguments. The prompt is read from stdin (`--prompt -`), so the model's first message
 * holds the prompt text and nothing about the crew's own folders. Every other path is absolute.
 */
export function tirionArgs(input: TirionArgsInput): string[] {
  const { tirion } = input.config;
  return [
    "-C", resolve(input.wt),
    "--prompt", "-",
    "--mode", "build",
    "--access", "workspace",
    "--in-process",
    "--no-subagents",
    "--allow-tool", "read_slice",
    "--allow-tool", "apply_patch",
    "--reasoning-effort", "off",
    "--max-model-requests", String(tirion.maxModelRequests),
    "--timeout", String(tirion.timeoutSec),
    "--session-id", sessionIdFor(input.key, input.attempt),
    "--resume-existing",
    "--format", "jsonl",
    "--result-file", resolve(input.resultFile),
    "--prompt-permission-mode", "allow-and-record",
  ];
}

/**
 * Where `tirion` is: `config.tirion.exe` when set; else `%LOCALAPPDATA%\Programs\tirion\tirion.exe` when
 * it exists; else plain `tirion`, found on PATH. `env` is the crew's own environment.
 */
export function resolveTirionExe(config: TirionConfig, env: Env, exists: (path: string) => boolean = existsSync): string {
  if (config.tirion.exe !== undefined) return config.tirion.exe;
  const local = env["LOCALAPPDATA"];
  if (local !== undefined && local !== "") {
    const installed = join(local, "Programs", "tirion", "tirion.exe");
    if (exists(installed)) return installed;
  }
  return "tirion";
}

/** The only variables Tirion gets beyond Windows' basic ones. No `GH_TOKEN`, `GITHUB_TOKEN` or `SONAR_TOKEN` is ever among them. */
export function tirionEnv(config: TirionConfig): Record<string, string> {
  const { tirion } = config;
  return {
    TIRION_BUILD_PROVIDER_PROFILE: tirion.providerProfile,
    TIRION_BUILD_BASE_MODEL: tirion.baseModel,
    OLLAMA_NUM_CTX: String(tirion.numCtx),
  };
}

export function tirionProfile(exe: string, args: readonly string[], config: TirionConfig): SubagentProfile {
  return createShellSubagentProfile({
    id: "tirion-fix",
    name: "Tirion fixer",
    runtime: "custom",
    command: exe,
    args,
    env: tirionEnv(config),
    timeoutMs: (config.tirion.timeoutSec + TIMEOUT_MARGIN_SEC) * 1000,
  });
}

/** The sandbox's policy: rooted in the worktree, and the crew's own environment is not inherited. */
export function tirionSandboxPolicy(wt: string): LocalSandboxPolicy {
  return { mode: "local", root: wt, inheritEnv: false };
}

export type ExitClass = "done" | "failed" | "backoff" | "resume";

/**
 * What an exit code means. 0 is `done`, which is not proof the fix is right. 75 is the provider being
 * unreachable. 130 and 143 are an interruption (`resume` when the crew's own signal fired) or Tirion's
 * `--timeout` (a failed attempt).
 */
export function classifyExit(code: number, aborted: boolean): ExitClass {
  if (code === 0) return "done";
  if (code === 75) return "backoff";
  if (code === 130 || code === 143) return aborted ? "resume" : "failed";
  return "failed";
}

/** True when a refused reopen: the session id is still held by a launch that was killed. */
export function isSessionHeld(stderr: string): boolean {
  return stderr.toLowerCase().includes(HELD_TEXT);
}

// ---- the result file --------------------------------------------------------------------------

export type TirionSummary = {
  exitCode: number;
  classification?: string;
  sessionId?: string;
  turnIds: string[];
  modelSteps?: number;
  toolCalls?: number;
  inputTokens?: number;
  outputTokens?: number;
  provider?: string;
  model?: string;
  finalText?: string;
};

type Json = Record<string, unknown>;

function isJson(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function field(source: unknown, key: string): unknown {
  return isJson(source) ? source[key] : undefined;
}

function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

/** Reads `--result-file`. Undefined when it is missing or unreadable: a killed run writes none, and that is not an error. */
export function readTirionResult(path: string): TirionSummary | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
  const exitCode = num(field(parsed, "exit_code"));
  if (exitCode === undefined) return undefined;
  const turns = field(parsed, "turn_ids");
  const turn = field(field(parsed, "usage"), "turn");
  return {
    exitCode,
    turnIds: Array.isArray(turns) ? turns.filter((id): id is string => typeof id === "string") : [],
    ...optional("classification", text(field(parsed, "exit_classification"))),
    ...optional("sessionId", text(field(parsed, "session_id"))),
    ...optional("modelSteps", num(field(parsed, "model_steps"))),
    ...optional("toolCalls", num(field(field(parsed, "tools"), "calls"))),
    ...optional("inputTokens", num(field(turn, "input_tokens"))),
    ...optional("outputTokens", num(field(turn, "output_tokens"))),
    ...optional("provider", text(field(parsed, "provider"))),
    ...optional("model", text(field(parsed, "effective_model")) ?? text(field(parsed, "configured_model"))),
    ...optional("finalText", text(field(parsed, "final_text"))),
  };
}

function describeRun(session: string, exitCode: number, seconds: number, summary: TirionSummary | undefined): string {
  const head = `tirion ${session}: exit ${exitCode} in ${seconds} s`;
  if (summary === undefined) return `${head}, no result file`;
  const steps = summary.modelSteps ?? "?";
  const calls = summary.toolCalls ?? "?";
  const tokens = `${summary.inputTokens ?? "?"} in / ${summary.outputTokens ?? "?"} out tokens`;
  return `${head}, ${steps} model requests, ${calls} tool calls, ${tokens} (${summary.provider ?? "?"} ${summary.model ?? "?"})`;
}

// ---- the sandbox that reports its child's pid -------------------------------------------------

/**
 * A `LocalSandbox` that tells its caller the pid of the command it starts (Omega's spawn observer: a
 * function under `Symbol.for("omega.sandbox.spawn-observer")` on the run command). Omega's own cancel
 * sends a signal to that one process; with the pid the crew can kill the whole tree (amendment 14).
 */
export class PidReportingSandbox extends LocalSandbox {
  private readonly pidWatcher: (pid: number) => void;

  constructor(policy: LocalSandboxPolicy, pidWatcher: (pid: number) => void) {
    super(policy);
    this.pidWatcher = pidWatcher;
  }

  override run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
    const watcher = this.pidWatcher;
    const observer = (spawn: { pid?: number }): void => {
      if (spawn.pid !== undefined) watcher(spawn.pid);
    };
    return super.run({ ...command, [SPAWN_OBSERVER]: observer } as SandboxRunCommand);
  }
}

// ---- running Tirion ---------------------------------------------------------------------------

/** What `CommandSubagentRunner` offers; tests hand in a fake. */
export type SubagentRunnerPort = { run(input: SubagentRunInput): Promise<SubagentRunResult> };

export type TirionDeps = {
  config: TirionConfig;
  /** The crew's own environment (read for `LOCALAPPDATA` only). */
  env: Env;
  logger: Logger;
  /** Where the crew keeps its state: a launch marker per session is written under `<nightDir>/prompts`. */
  nightDir: string;
  runner?: SubagentRunnerPort;
  /** Makes the sandbox for a worktree; the default reports the child's pid to `onPid`. */
  sandbox?: (wt: string, onPid: (pid: number) => void) => Sandbox;
  exists?: (path: string) => boolean;
  platform?: NodeJS.Platform;
  killer?: Killer;
};

export type TirionRunInput = {
  key: string;
  attempt: number;
  wt: string;
  /** Absolute. */
  promptFile: string;
  /** The crew's abort signal: it stops Tirion at once, with its whole process tree. */
  signal: AbortSignal;
};

export type TirionRunResult = {
  /** The exit code to classify: Tirion's own, 130 when cancelled, 143 when the sandbox's time limit stopped it. */
  exitCode: number;
  held: boolean;
  reopened: boolean;
  resultFile: string;
  summary?: TirionSummary;
  durationMs: number;
};

/** Writes the launch marker of a session and tells whether an earlier launch had written it. */
function markLaunch(nightDir: string, key: string, attempt: number, session: string): boolean {
  const marker = join(resolve(nightDir), "prompts", `${key}-a${attempt}.session`);
  const seen = existsSync(marker);
  if (!seen) {
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, `${session}\n`);
  }
  return seen;
}

function effectiveExit(result: SubagentRunResult): number {
  return result.timedOut ? 143 : result.exitCode;
}

/**
 * One launch of Tirion on the job's worktree, under Omega's `CommandSubagentRunner` with
 * `createShellSubagentProfile` and a `LocalSandbox` that does not inherit the crew's environment.
 * An abort of `input.signal` kills the whole process tree at once (`taskkill /T /F`), then Omega's own
 * cancel runs; a run Omega timed out is swept the same way. Logs one line per launch and one per exit.
 */
export async function runTirion(deps: TirionDeps, input: TirionRunInput): Promise<TirionRunResult> {
  const { config, logger } = deps;
  const { key, attempt } = input;
  const session = sessionIdFor(key, attempt);
  const resultFile = join(logger.dir, "tirion", `${key}-a${attempt}.json`);
  mkdirSync(dirname(resultFile), { recursive: true });
  rmSync(resultFile, { force: true });
  const reopened = markLaunch(deps.nightDir, key, attempt, session);
  const args = tirionArgs({ wt: input.wt, promptFile: input.promptFile, resultFile, key, attempt, config });
  const exe = resolveTirionExe(config, deps.env, deps.exists);
  logger.event("tirion", key, reopened ? "reopen" : "start", `tirion ${session} ${reopened ? "reopened" : "started"}`, { session, reopened, exe, args });

  const platform = deps.platform ?? process.platform;
  const killer = deps.killer ?? systemKiller;
  let pid: number | undefined;
  const killTree = (): void => {
    if (pid !== undefined) killPidTree(pid, platform, killer);
  };
  const onPid = (found: number): void => {
    pid = found;
  };
  const sandbox = deps.sandbox?.(input.wt, onPid) ?? new PidReportingSandbox(tirionSandboxPolicy(input.wt), onPid);
  // Registered before Omega's own listener, so the tree dies first.
  input.signal.addEventListener("abort", killTree, { once: true });
  let run: SubagentRunResult;
  try {
    run = await (deps.runner ?? new CommandSubagentRunner()).run({
      task: `fix ${key} (attempt ${attempt})`,
      stdin: readFileSync(input.promptFile, "utf8"),
      profile: tirionProfile(exe, args, config),
      sandbox,
      signal: input.signal,
      traceValueFree: true,
    });
  } finally {
    input.signal.removeEventListener("abort", killTree);
  }
  if (run.timedOut || run.cancelled) killTree();
  return finishRun(deps, { key, attempt, session, resultFile, reopened, run });
}

type Finished = { key: string; attempt: number; session: string; resultFile: string; reopened: boolean; run: SubagentRunResult };

function finishRun(deps: TirionDeps, done: Finished): TirionRunResult {
  const { key, session, resultFile, run } = done;
  const exitCode = effectiveExit(run);
  const summary = readTirionResult(resultFile);
  const held = exitCode !== 0 && isSessionHeld(run.stderr);
  const seconds = Math.round(run.durationMs / 1000);
  deps.logger.event("tirion", key, "exit", describeRun(session, exitCode, seconds, summary), {
    session,
    exitCode,
    seconds,
    resultFile,
    timedOut: run.timedOut,
    cancelled: run.cancelled,
    result: summary ?? null,
  });
  if (held) deps.logger.event("tirion", key, "incident", `tirion session ${session} still held after a kill`);
  return { exitCode, held, reopened: done.reopened, resultFile, durationMs: run.durationMs, ...optional("summary", summary) };
}
