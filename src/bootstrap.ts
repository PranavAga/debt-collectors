import { resolve } from "node:path";
import { systemClock } from "./clock.ts";
import type { Clock } from "./clock.ts";
import type { ModelProvider } from "@future-agi/omega-core";
import { ConfigError, DEFAULT_CONFIG_PATH, loadConfig, parseArgs } from "./config.ts";
import type { NightConfig } from "./config.ts";
import { startCrew } from "./crew.ts";
import type { CrewDeps } from "./crew.ts";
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

/** Wires the real ports and runs the crew. Returns the process exit code. */
export async function runMain(argv: readonly string[], env: MainEnv): Promise<number> {
  try {
    const cli = parseArgs(argv);
    const configPath = resolve(env.cwd, cli.configPath ?? DEFAULT_CONFIG_PATH);
    const config = loadConfig(configPath, cli.overrides);
    const identity = env.identity ?? { pid: process.pid, startedAt: selfStartedAt() };
    const clock = env.clock ?? systemClock;
    const result = await startCrew({
      config,
      clock,
      rescan: scoutHook(config, env, clock),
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
