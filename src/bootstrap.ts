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
import { createFixer } from "./fixer.ts";
import { stubFixer } from "./fixer-stub.ts";
import type { Fixer } from "./fixer-stub.ts";
import { runTirion } from "./tirion.ts";
import type { TirionDeps } from "./tirion.ts";
import { createJobLoop } from "./jobs.ts";
import { createGitHub } from "./github.ts";
import { createMergeTools, resolveIndeterminateMerge } from "./merge.ts";
import type { MergeDeps } from "./merge.ts";
import { watchMaster } from "./master-watch.ts";
import { skepticFactory } from "./skeptic.ts";
import { createPublishTools } from "./publish.ts";
import type { PublishDeps } from "./publish.ts";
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
import { REPORT_MEASURES, createSonar } from "./sonar.ts";
import type { FetchFn, Sonar } from "./sonar.ts";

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

/** The SonarQube client: public reads work without a token; `SONAR_TOKEN` is sent when it is set. */
function buildSonar(config: NightConfig, env: MainEnv, clock: Clock): Sonar {
  const token = env.sonarToken ?? process.env["SONAR_TOKEN"];
  return createSonar({
    fetch: env.fetch ?? fetch,
    ...config.sonar,
    ...(token === undefined || token === "" ? {} : { token }),
    clock,
  });
}

function scoutHook(config: NightConfig, env: MainEnv, clock: Clock): NonNullable<CrewDeps["rescan"]> {
  return createScout({
    sonar: buildSonar(config, env, clock),
    run: env.runner ?? execRunner(),
    ask: createModelPort(env.provider ?? createLocalProvider(config.model)),
    prompt: loadTriagePrompt(),
  });
}

/** The Fixer the config names: the stub (local mode only), or Tirion with its prompt, back-off and prettier. */
function buildFixer(config: NightConfig, clock: Clock, ctx: CrewContext, run: CommandRunner): Fixer {
  if (config.fixer === "stub") {
    return stubFixer({ delayMs: config.stub.delayMs, signal: ctx.signal, clock, worktreeDir: config.worktreeDir, run });
  }
  const tirionDeps: TirionDeps = { config, env: process.env, logger: ctx.logger, nightDir: config.nightDir };
  return createFixer({
    config,
    logger: ctx.logger,
    run,
    signal: ctx.signal,
    clock,
    tirion: (input) => runTirion(tirionDeps, input),
  });
}

/** The `master` watch: the base branch's CI and gate, judged on the crew's `masterWatchMs` timer (`merge` mode only). */
function masterHook(config: NightConfig, env: MainEnv, clock: Clock): NonNullable<CrewDeps["masterWatch"]> {
  const run = env.runner ?? execRunner();
  const github = createGitHub({ run, repo: config.repo, cwd: config.targetDir, baseBranch: config.baseBranch });
  const sonar = buildSonar(config, env, clock);
  return async (ctx) => {
    await watchMaster({ config, github, sonar, store: ctx.store, logger: ctx.logger, run });
  };
}

/** The Skeptic judges every fix of a real Fixer; the stub's patch is never pushed, so it has none. */
function skepticPort(config: NightConfig, env: MainEnv, clock: Clock, ctx: CrewContext, run: CommandRunner): Pick<WorkflowDeps, "skeptic"> {
  if (config.fixer === "stub") return {};
  const ask = createModelPort(env.provider ?? createLocalProvider(config.model));
  return { skeptic: skepticFactory({ config, logger: ctx.logger, run, ask, clock }) };
}

/** The job loop: the Fixer, the job tools, and the durable runner (journal and checkpoints in the night folder). */
async function jobHooks(config: NightConfig, env: MainEnv, clock: Clock, ctx: CrewContext): Promise<JobHooks> {
  const run = env.runner ?? execRunner();
  const lock = createOwnedLock();
  const journalStore = await SqliteOmegaDurableTaskJournalStore.open(join(config.nightDir, "journal.sqlite"));
  const checkpoints = openCheckpointStore(join(config.nightDir, "checkpoints.sqlite"), () => clock.now());
  const fixer = buildFixer(config, clock, ctx, run);
  const tools = new ToolRegistry();
  const deps: WorkflowDeps = { config, store: ctx.store, logger: ctx.logger, run, fixer, lock, signal: ctx.signal, ...skepticPort(config, env, clock, ctx, run) };
  for (const tool of createJobTools(deps)) {
    tools.register(tool);
  }
  // `gh` keeps its own login: the crew hands it no token. It runs from the target clone, never from a worktree.
  const publish: PublishDeps = {
    ...deps,
    config,
    clock,
    sonar: buildSonar(config, env, clock),
    github: createGitHub({ run, repo: config.repo, cwd: config.targetDir, baseBranch: config.baseBranch }),
  };
  const workflow = buildJobWorkflow(config.mode);
  const merge: MergeDeps = { ...publish, config, mergeLock: createOwnedLock() };
  if (config.mode !== "local") {
    for (const tool of createPublishTools(publish)) tools.register(tool);
  }
  if (config.mode === "merge") {
    for (const tool of createMergeTools(merge)) tools.register(tool);
  }
  const runner = createJobRunner({ journalStore, checkpoints, tools, workflow, logger: ctx.logger });
  const loop = createJobLoop({
    runner,
    lock,
    abandon: (key, reason) => abandonJob(deps, key, reason),
    ...(config.mode === "merge" ? { resolveIndeterminate: (key: string) => resolveIndeterminateMerge(merge, key) } : {}),
  });
  return {
    tick: loop.tick,
    drain: loop.drain,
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
      measures: () => buildSonar(config, env, clock).measures(REPORT_MEASURES, config.baseBranch),
      ...(config.mode === "merge" ? { masterWatch: masterHook(config, env, clock) } : {}),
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
