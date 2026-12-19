import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runMain } from "../src/bootstrap.ts";
import type { MainEnv } from "../src/bootstrap.ts";
import { createFakeClock } from "./helpers/fakeClock.ts";
import { REAL_CONFIG, tempDir } from "./helpers/project.ts";
import { cpSync, mkdirSync } from "node:fs";

/** A project root holding a copy of the real config, with fake ports. */
function project(extra: Partial<MainEnv> = {}) {
  const cwd = tempDir();
  mkdirSync(join(cwd, "config"));
  cpSync(REAL_CONFIG, join(cwd, "config", "night.config.json"));
  const errors: string[] = [];
  const env: MainEnv = {
    cwd,
    stderr: (line) => errors.push(line),
    clock: createFakeClock(),
    isAlive: () => false,
    identity: { pid: 100, startedAt: 5000 },
    ...extra,
  };
  return { cwd, errors, env };
}

describe("runMain", () => {
  it("runs one pass in local mode and writes start and stop lines", async () => {
    const { cwd, errors, env } = project();
    const code = await runMain(["--mode", "local", "--once"], env);
    expect(code).toBe(0);
    expect(errors).toEqual([]);
    const log = readFileSync(join(cwd, "runs", "2026-12-19", "run.log"), "utf8");
    expect(log).toContain(" · crew · - · start · ");
    expect(log).toContain(" · crew · - · stop · ");
    expect(existsSync(join(cwd, "runs", "2026-12-19", "run.jsonl"))).toBe(true);
  });

  it("accepts a config path", async () => {
    const { cwd, env } = project();
    const code = await runMain(["--once", "--config", join(cwd, "config", "night.config.json")], env);
    expect(code).toBe(0);
  });

  it("prints every config problem and exits 2", async () => {
    const { errors, env } = project();
    const code = await runMain(["--mode", "merge", "--fixer", "stub", "--bogus"], env);
    expect(code).toBe(2);
    expect(errors).toEqual(["config: unknown argument: --bogus"]);
    const second = await runMain(["--mode", "merge", "--fixer", "stub"], env);
    expect(second).toBe(2);
    expect(errors.at(-1)).toBe('config: fixer: "stub" is only allowed with mode "local" (got mode "merge")');
  });

  it("reports a missing config file", async () => {
    const { errors, env } = project({ cwd: tempDir() });
    expect(await runMain(["--once"], env)).toBe(2);
    expect(errors[0]).toContain("cannot read");
  });

  it("exits 1 when another live crew holds the lock", async () => {
    const { cwd, errors, env } = project({ isAlive: () => true });
    mkdirSync(join(cwd, ".night"));
    writeFileSync(join(cwd, ".night", "crew.lock"), JSON.stringify({ pid: 9, startedAt: 1, token: "t" }));
    expect(await runMain(["--once"], env)).toBe(1);
    expect(errors[0]).toContain("another crew is running (pid 9");
  });

  it("exits 1 when the crew crashes", async () => {
    const { cwd, env } = project();
    // A directory where the job store file should be makes the crash happen after the log opens.
    mkdirSync(join(cwd, ".night", "jobs.sqlite"), { recursive: true });
    expect(await runMain(["--once"], env)).toBe(1);
    expect(readFileSync(join(cwd, "runs", "2026-12-19", "run.log"), "utf8")).toContain(" · crash · crew crashed: ");
  });

  it("stops on the abort signal", async () => {
    const abort = new AbortController();
    const { env } = project({ signal: abort.signal });
    abort.abort();
    expect(await runMain([], env)).toBe(0);
  });

  it("uses the real clock, liveness check and start time by default", async () => {
    const { cwd, errors } = project();
    const code = await runMain(["--once"], { cwd, stderr: (line) => errors.push(line) });
    expect(code).toBe(0);
    expect(errors).toEqual([]);
  });
});
