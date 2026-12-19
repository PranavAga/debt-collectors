import { join, resolve } from "node:path";
import { systemClock } from "./clock.ts";
import type { Clock } from "./clock.ts";
import { SqliteOmegaDurableTaskJournalStore, ToolRegistry } from "@future-agi/omega-core";
import type { ModelProvider } from "@future-agi/omega-core";
import { openCheckpointStore } from "./checkpoints.ts";
import { ConfigError, DEFAULT_CONFIG_PATH, loadConfig, parseArgs } from "./config.ts";
import type { NightConfig } from "./config.ts";
import { startCrew } from "./crew.ts";
import type { CrewContext, CrewDeps, JobHooks } from "./crew.ts";
import { stubFixer } from "./fixer-stub.ts";
import { createJobTick } from "./jobs.ts";
import { createOwnedLock } from "./mutex.ts";
import { createJobRunner } from "./runner.ts";
import { abandonJob, buildJobWorkflow, createJobTools } from "./workflow.ts";
import type { WorkflowDeps } from "./workflow.ts";
import { createLocalProvider, createModelPort } from "./models.ts";
import { execRunner } from "./proc.ts";
import type { CommandRunner } from "./proc.ts";
import { selfStartedAt, systemIsAlive } from "./process-probe.ts";
import { CrewLockedError } from "./safety.ts";
import type { IsAlive } from "./safety.ts";
import { createScout, loadTriagePrompt } from "./scout.ts";
import { createSonar } from "./sonar.ts";
import type { FetchFn } from "./sonar.ts";

export type MainEnv = {
  cwd: string;
  stderr: (line: string) => void;
  signal?: AbortSignal;
  clock?: Clock;
  isAlive?: IsAlive;
  identity?: { pid: number; startedAt: number };
  /** The ports below default to the real ones (global `fetch`, `execFile`, the local Ollama model). */
  fetch?: FetchFn;
  runner?: CommandRunner;
  provider?: ModelProvider;
  /** Read from `process.env` when absent. Sent to SonarQube as a bearer token; optional. */
  sonarToken?: string;
};

function scoutHook(config: NightConfig, env: MainEnv, clock: Clock): NonNullable<CrewDeps["rescan"]> {
  const token = env.sonarToken ?? process.env["SONAR_TOKEN"];
  const sonar = createSonar({
    fetch: env.fetch ?? fetch,
    ...config.sonar,
    ...(token === undefined || token === "" ? {} : { token }),
    clock,
  });
  return createScout({
    sonar,
    run: env.runner ?? execRunner(),
    ask: createModelPort(env.provider ?? createLocalProvider(config.model)),
    prompt: loadTriagePrompt(),
  });
}

const TIRION_NOTICE =
  "fixer tirion is not built yet (M6): Scout fills the queue but no job runs; use --fixer stub with --mode local";

/** The job loop: the stub Fixer, the job tools, and the durable runner (journal and checkpoints in the night folder). */
async function jobHooks(config: NightConfig, env: MainEnv, clock: Clock, ctx: CrewContext): Promise<JobHooks> {
  if (config.fixer !== "stub") return { notice: TIRION_NOTICE };
  const run = env.runner ?? execRunner();
  const lock = createOwnedLock();
  const journalStore = await SqliteOmegaDurableTaskJournalStore.open(join(config.nightDir, "journal.sqlite"));
  const checkpoints = openCheckpointStore(join(config.nightDir, "checkpoints.sqlite"), () => clock.now());
  const fixer = stubFixer({ delayMs: config.stub.delayMs, signal: ctx.signal, clock, worktreeDir: config.worktreeDir, run });
  const tools = new ToolRegistry();
  const deps: WorkflowDeps = { config, store: ctx.store, logger: ctx.logger, run, fixer, lock, signal: ctx.signal };
  for (const tool of createJobTools(deps)) {
    tools.register(tool);
  }
  const workflow = buildJobWorkflow(config.mode);
  const runner = createJobRunner({ journalStore, checkpoints, tools, workflow, logger: ctx.logger });
  return {
    tick: createJobTick({ runner, lock, abandon: (key, reason) => abandonJob(deps, key, reason) }),
    journalSource: runner.journalSource,
    close: () => {
      checkpoints.close();
      journalStore.close();
    },
  };
}

/** Wires the real ports and runs the crew. Returns the process exit code. */
export async function runMain(argv: readonly string[], env: MainEnv): Promise<number> {
  try {
    const cli = parseArgs(argv);
    const configPath = resolve(env.cwd, cli.configPath ?? DEFAULT_CONFIG_PATH);
    const config = loadConfig(configPath, cli.overrides, env.cwd);
    const identity = env.identity ?? { pid: process.pid, startedAt: selfStartedAt() };
    const clock = env.clock ?? systemClock;
    const result = await startCrew({
      config,
      clock,
      rescan: scoutHook(config, env, clock),
      jobs: (ctx) => jobHooks(config, env, clock, ctx),
      pid: identity.pid,
      startedAt: identity.startedAt,
      isAlive: env.isAlive ?? systemIsAlive,
      ...(env.signal === undefined ? {} : { signal: env.signal }),
    });
    return result.exitCode;
  } catch (error) {
    if (error instanceof ConfigError) {
      for (const line of error.errors) env.stderr(`config: ${line}`);
      return 2;
    }
    if (error instanceof CrewLockedError) {
      env.stderr(error.message);
      return 1;
    }
    throw error;
  }
}
