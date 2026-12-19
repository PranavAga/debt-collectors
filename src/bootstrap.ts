import { resolve } from "node:path";
import { systemClock } from "./clock.ts";
import type { Clock } from "./clock.ts";
import { ConfigError, DEFAULT_CONFIG_PATH, loadConfig, parseArgs } from "./config.ts";
import { startCrew } from "./crew.ts";
import { selfStartedAt, systemIsAlive } from "./process-probe.ts";
import { CrewLockedError } from "./safety.ts";
import type { IsAlive } from "./safety.ts";

export type MainEnv = {
  cwd: string;
  stderr: (line: string) => void;
  signal?: AbortSignal;
  clock?: Clock;
  isAlive?: IsAlive;
  identity?: { pid: number; startedAt: number };
};

/** Wires the real ports and runs the crew. Returns the process exit code. */
export async function runMain(argv: readonly string[], env: MainEnv): Promise<number> {
  try {
    const cli = parseArgs(argv);
    const configPath = resolve(env.cwd, cli.configPath ?? DEFAULT_CONFIG_PATH);
    const config = loadConfig(configPath, cli.overrides);
    const identity = env.identity ?? { pid: process.pid, startedAt: selfStartedAt() };
    const result = await startCrew({
      config,
      clock: env.clock ?? systemClock,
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
