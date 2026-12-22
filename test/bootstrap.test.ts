import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runMain } from "../src/bootstrap.ts";
import type { MainEnv } from "../src/bootstrap.ts";
import { createFakeClock } from "./helpers/fakeClock.ts";
import { REAL_CONFIG, tempDir } from "./helpers/project.ts";
import { SAFE, gitRunner, localModel, rawIssue, repoWith, sonarFetch } from "./helpers/scoutKit.ts";
import { cpSync, mkdirSync } from "node:fs";

/** Ports that never touch the network, git or a model. */
function fakePorts() {
  return { fetch: sonarFetch(), runner: gitRunner({}), provider: localModel(SAFE), sonarToken: "" };
}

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
    ...fakePorts(),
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
    expect(log).toContain(" · crew · - · measures · ");
    const night = JSON.parse(readFileSync(join(cwd, ".night", "night.json"), "utf8")) as { measuresBefore?: unknown };
    expect(night.measuresBefore).toEqual({ sqale_index: 600, code_smells: 40, coverage: 81.5 });
  });

  it("wires the stub Fixer's job loop: the journal, the checkpoints and the tool journal source on the start line", async () => {
    const { cwd, errors, env } = project();
    expect(await runMain(["--mode", "local", "--fixer", "stub", "--once"], env)).toBe(0);
    expect(errors).toEqual([]);
    const log = readFileSync(join(cwd, "runs", "2026-12-19", "run.log"), "utf8");
    expect(log).toContain("crew started (mode local, fixer stub, tool journal explicit)");
    expect(existsSync(join(cwd, ".night", "journal.sqlite"))).toBe(true);
    expect(existsSync(join(cwd, ".night", "checkpoints.sqlite"))).toBe(true);
  });

  it("wires the tirion Fixer's job loop too, in local mode, with no 'not built yet' notice", async () => {
    const { cwd, errors, env } = project();
    expect(await runMain(["--once"], env)).toBe(0);
    expect(errors).toEqual([]);
    const log = readFileSync(join(cwd, "runs", "2026-12-19", "run.log"), "utf8");
    expect(log).toContain("crew started (mode local, fixer tirion, tool journal explicit)");
    expect(log).not.toContain("not built yet");
    expect(existsSync(join(cwd, ".night", "journal.sqlite"))).toBe(true);
  });

  it("wires label-only mode: the publish tools, gh and SonarQube ports, and --max-prs", async () => {
    const { cwd, errors, env } = project();
    expect(await runMain(["--mode", "label-only", "--max-prs", "1", "--once"], env)).toBe(0);
    expect(errors).toEqual([]);
    const log = readFileSync(join(cwd, "runs", "2026-12-19", "run.log"), "utf8");
    expect(log).toContain("crew started (mode label-only, fixer tirion, tool journal explicit)");
    expect(log).not.toContain(" · crash · ");
  });

  it("rejects a --max-prs that is not a whole number", async () => {
    const { errors, env } = project();
    expect(await runMain(["--max-prs", "lots"], env)).toBe(2);
    expect(errors).toEqual(['config: --max-prs must be a whole number (got "lots")']);
  });

  it("rejects a --max-hours that is not a number of hours above 0", async () => {
    const { errors, env } = project();
    expect(await runMain(["--max-hours", "0"], env)).toBe(2);
    expect(errors).toEqual(['config: --max-hours must be a number of hours above 0, such as 8 or 7.5 (got "0")']);
  });

  it("--scout-only boots, scans once through the injected ports, and stops cleanly", async () => {
    const ports = { fetch: sonarFetch({ fixable: [rawIssue("K1", "src/main/a.ts", 5)] }), runner: gitRunner(repoWith("src/main/a.ts")), provider: localModel(SAFE) };
    const { cwd, errors, env } = project({ ...ports, sonarToken: "secret-token" });
    expect(await runMain(["--mode", "local", "--scout-only"], env)).toBe(0);
    expect(errors).toEqual([]);
    const log = readFileSync(join(cwd, "runs", "2026-12-19", "run.log"), "utf8");
    expect(log).toContain("scan done: seen 1, queued 1");
    expect(log).toContain("crew stopped (scout-only)");
    expect(ports.fetch.calls.length).toBeGreaterThan(0);
    expect(ports.fetch.calls.every((call) => call.headers["Authorization"] === "Bearer secret-token")).toBe(true);
    expect(ports.provider.calls).toBe(1);
  });

  it("--scout-only exits 1 when the boot scan fails", async () => {
    const failing = { fetch: sonarFetch(), runner: gitRunner({}, (line) => (line === "git fetch origin master" ? { code: 128, stderr: "no network" } : undefined)) };
    const { env } = project(failing);
    expect(await runMain(["--scout-only"], env)).toBe(1);
  });

  it("sends no Authorization header without a SonarQube token", async () => {
    const fetch = sonarFetch();
    const { env } = project({ fetch, sonarToken: "" });
    expect(await runMain(["--scout-only"], env)).toBe(0);
    expect(fetch.calls.length).toBeGreaterThan(0);
    expect(fetch.calls.some((call) => "Authorization" in call.headers)).toBe(false);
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
    const code = await runMain(["--once"], { cwd, stderr: (line) => errors.push(line), ...fakePorts() });
    expect(code).toBe(0);
    expect(errors).toEqual([]);
  });
});
