import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { LocalSandbox } from "@future-agi/omega-core";
import type { Sandbox, SubagentRunInput, SubagentRunResult } from "@future-agi/omega-core";
import { describe, expect, it, vi } from "vitest";
import { createLogger } from "../src/log.ts";
import {
  PidReportingSandbox,
  classifyExit,
  isSessionHeld,
  readTirionResult,
  resolveTirionExe,
  runTirion,
  sessionIdFor,
  tirionArgs,
  tirionEnv,
  tirionProfile,
  tirionSandboxPolicy,
} from "../src/tirion.ts";
import type { SubagentRunnerPort } from "../src/tirion.ts";
import { createFakeClock } from "./helpers/fakeClock.ts";
import { tempConfig, tempDir } from "./helpers/project.ts";

const BAKEOFF = resolve(import.meta.dirname, "../runs/bakeoff/tirion");
const config = tempConfig();

describe("tirionArgs", () => {
  it("is the fix command, with every path absolute", () => {
    const root = tempDir();
    const args = tirionArgs({
      wt: join(root, "wt", "7"),
      promptFile: join(root, "prompts", "K1-a1.md"),
      resultFile: join(root, "runs", "tirion", "K1-a1.json"),
      key: "K1",
      attempt: 1,
      config,
    });
    expect(args).toEqual([
      "-C", join(root, "wt", "7"),
      "--prompt", "-",
      "--mode", "build",
      "--access", "workspace",
      "--in-process",
      "--no-subagents",
      "--allow-tool", "read_slice",
      "--allow-tool", "apply_patch",
      "--reasoning-effort", "off",
      "--max-model-requests", "15",
      "--timeout", "900",
      "--session-id", "fix-K1-a1",
      "--resume-existing",
      "--format", "jsonl",
      "--result-file", join(root, "runs", "tirion", "K1-a1.json"),
      "--prompt-permission-mode", "allow-and-record",
    ]);
  });

  it("makes a relative path absolute, and takes the limits and the attempt from its inputs", () => {
    const args = tirionArgs({ wt: "wt/7", promptFile: "p/K1-a2.md", resultFile: "r.json", key: "K1", attempt: 2, config });
    expect(isAbsolute(args[1] ?? "")).toBe(true);
    expect(args[3]).toBe("-");
    expect(args).toContain("fix-K1-a2");
    expect(isAbsolute(args[args.indexOf("--result-file") + 1] ?? "")).toBe(true);
    const tight = { tirion: { ...config.tirion, maxModelRequests: 3, timeoutSec: 60 } };
    const other = tirionArgs({ wt: "wt", promptFile: "p", resultFile: "r", key: "K", attempt: 1, config: tight });
    expect(other[other.indexOf("--max-model-requests") + 1]).toBe("3");
    expect(other[other.indexOf("--timeout") + 1]).toBe("60");
    expect(sessionIdFor("K", 3)).toBe("fix-K-a3");
  });
});

describe("resolveTirionExe", () => {
  const withExe = (exe: string | undefined) => ({ tirion: { ...config.tirion, ...(exe === undefined ? {} : { exe }) } });

  it("prefers the configured path", () => {
    expect(resolveTirionExe(withExe("C:/x/tirion.exe"), { LOCALAPPDATA: "C:/L" }, () => true)).toBe("C:/x/tirion.exe");
  });

  it("then %LOCALAPPDATA%\\Programs\\tirion\\tirion.exe when it exists", () => {
    const expected = join("C:/L", "Programs", "tirion", "tirion.exe");
    expect(resolveTirionExe(withExe(undefined), { LOCALAPPDATA: "C:/L" }, (path) => path === expected)).toBe(expected);
  });

  it("then plain tirion, found on PATH: no LOCALAPPDATA, an empty one, or no file there", () => {
    expect(resolveTirionExe(withExe(undefined), {}, () => true)).toBe("tirion");
    expect(resolveTirionExe(withExe(undefined), { LOCALAPPDATA: "" }, () => true)).toBe("tirion");
    expect(resolveTirionExe(withExe(undefined), { LOCALAPPDATA: "C:/L" }, () => false)).toBe("tirion");
    expect(resolveTirionExe(withExe(undefined), { LOCALAPPDATA: "C:/L" })).toBe("tirion");
  });
});

describe("the profile and its environment", () => {
  it("passes exactly the three Tirion variables from the config", () => {
    expect(tirionEnv(config)).toEqual({
      TIRION_BUILD_PROVIDER_PROFILE: "ollama",
      TIRION_BUILD_BASE_MODEL: "qwen3.5:9b-q4_K_M",
      OLLAMA_NUM_CTX: "24576",
    });
    const profile = tirionProfile("tirion", ["-C", "x"], config);
    expect(profile.env).toEqual(tirionEnv(config));
    expect(profile.timeoutMs).toBe((900 + 60) * 1000);
    expect(profile.command).toBe("tirion");
  });

  it("does not inherit the crew's environment, and roots the sandbox in the worktree", () => {
    expect(tirionSandboxPolicy("/wt/7")).toEqual({ mode: "local", root: "/wt/7", inheritEnv: false });
  });

  it("leaks no token to the child: a parent with GH_TOKEN, GITHUB_TOKEN and SONAR_TOKEN set adds none to the profile, and the sandbox inherits nothing", () => {
    const secrets = { GH_TOKEN: "gh-secret", GITHUB_TOKEN: "github-secret", SONAR_TOKEN: "sonar-secret" };
    const saved = Object.fromEntries(Object.keys(secrets).map((name) => [name, process.env[name]]));
    Object.assign(process.env, secrets);
    try {
      const profile = tirionProfile("tirion", [], config);
      expect(Object.keys(profile.env ?? {}).sort((a, b) => a.localeCompare(b))).toEqual(["OLLAMA_NUM_CTX", "TIRION_BUILD_BASE_MODEL", "TIRION_BUILD_PROVIDER_PROFILE"]);
      expect(JSON.stringify(profile)).not.toContain("secret");
      expect(JSON.stringify(tirionEnv(config))).not.toContain("secret");
      expect(tirionSandboxPolicy("/wt").inheritEnv).toBe(false);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("PidReportingSandbox hands the started command's pid to its watcher through Omega's spawn observer", async () => {
    const seen: Array<number | undefined> = [];
    const spy = vi.spyOn(LocalSandbox.prototype, "run").mockImplementation((command) => {
      const observer = (command as unknown as Record<symbol, (spawn: { pid?: number }) => void>)[Symbol.for("omega.sandbox.spawn-observer")];
      observer?.({ pid: 31337 });
      observer?.({});
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" } as never);
    });
    try {
      const sandbox = new PidReportingSandbox(tirionSandboxPolicy(tempDir()), (pid) => seen.push(pid));
      await sandbox.run({ command: "tirion", args: [] } as never);
      expect(seen).toEqual([31337]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("classifyExit", () => {
  it("maps every exit class", () => {
    expect(classifyExit(0, false)).toBe("done");
    expect(classifyExit(0, true)).toBe("done");
    expect(classifyExit(1, false)).toBe("failed");
    expect(classifyExit(75, false)).toBe("backoff");
    expect(classifyExit(75, true)).toBe("backoff");
    expect(classifyExit(130, true)).toBe("resume");
    expect(classifyExit(143, true)).toBe("resume");
    expect(classifyExit(130, false)).toBe("failed");
    expect(classifyExit(143, false)).toBe("failed");
    expect(classifyExit(2, false)).toBe("failed");
    expect(classifyExit(137, true)).toBe("failed");
  });

  it("spots a refused reopen by its text, in any case", () => {
    expect(isSessionHeld("error: session fix-K1-a1 is Held By Another Running Launch")).toBe(true);
    expect(isSessionHeld("some other failure")).toBe(false);
    expect(isSessionHeld("")).toBe(false);
  });
});

describe("readTirionResult", () => {
  it("reads the bake-off's exit 0 result", () => {
    expect(readTirionResult(join(BAKEOFF, "AaKJ6f8JxaliKM4HeQfY-a1.json"))).toMatchObject({
      exitCode: 0,
      classification: "success",
      sessionId: "sess_8a8d31e2c147bea8",
      turnIds: ["turn-1"],
      modelSteps: 4,
      toolCalls: 3,
      inputTokens: 39287,
      outputTokens: 461,
      provider: "ollama",
      model: "qwen3.5:9b-q4_K_M",
    });
  });

  it("reads the exit 1 result (ran out of model requests), falling back to the configured model", () => {
    const result = readTirionResult(join(BAKEOFF, "AaKJ6f2IxaliKM4HeQew-a2.json"));
    expect(result).toMatchObject({ exitCode: 1, classification: "incomplete", modelSteps: 15, toolCalls: 13, model: "qwen3.5:9b-q4_K_M" });
    expect(typeof result?.finalText).toBe("string");
  });

  it("reads the exit 143 result, which has no turn ids", () => {
    expect(readTirionResult(join(BAKEOFF, "AaKJ6gCSxaliKM4HeQgY-a2.json"))).toMatchObject({
      exitCode: 143,
      classification: "cancelled",
      turnIds: [],
      modelSteps: 13,
    });
  });

  it("is undefined for a missing file, a file that is not JSON, and JSON without an exit code", () => {
    const dir = tempDir();
    expect(readTirionResult(join(dir, "none.json"))).toBeUndefined();
    writeFileSync(join(dir, "bad.json"), "{ not json");
    expect(readTirionResult(join(dir, "bad.json"))).toBeUndefined();
    writeFileSync(join(dir, "no-exit.json"), JSON.stringify({ session_id: "x" }));
    expect(readTirionResult(join(dir, "no-exit.json"))).toBeUndefined();
    writeFileSync(join(dir, "array.json"), "[1]");
    expect(readTirionResult(join(dir, "array.json"))).toBeUndefined();
  });

  it("keeps only what it can read from a sparse file", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "s.json"), JSON.stringify({ exit_code: 0, turn_ids: ["t", 5], usage: "odd", tools: { calls: "many" } }));
    expect(readTirionResult(join(dir, "s.json"))).toEqual({ exitCode: 0, turnIds: ["t"] });
  });
});

// ---- runTirion, with a fake runner ------------------------------------------------------------------

function subagentResult(over: Partial<SubagentRunResult> = {}): SubagentRunResult {
  return {
    id: "r1",
    profileId: "tirion-fix",
    profileName: "Tirion fixer",
    runtime: "custom",
    status: "completed",
    command: "tirion",
    args: [],
    cwd: "/wt",
    startedAt: "",
    endedAt: "",
    durationMs: 98_000,
    exitCode: 0,
    stdout: "",
    stderr: "",
    timedOut: false,
    cancelled: false,
    timeoutMs: 960_000,
    summary: "",
    evidence: { commandLine: [], sandboxMode: "local", taskPreview: "", stdoutPreview: "", stderrPreview: "", stdoutBytes: 0, stderrBytes: 0 },
    ...over,
  } as SubagentRunResult;
}

function rig(answer: (input: SubagentRunInput, onPid: (pid: number) => void) => Promise<SubagentRunResult> | SubagentRunResult) {
  const root = tempDir();
  const nightDir = join(root, ".night");
  const logger = createLogger({ dir: join(root, "runs", "2026-12-19"), clock: createFakeClock() });
  const inputs: SubagentRunInput[] = [];
  const kills: Array<[string, readonly string[]]> = [];
  let report: (pid: number) => void = () => undefined;
  const runner: SubagentRunnerPort = {
    run: async (input) => {
      inputs.push(input);
      return answer(input, report);
    },
  };
  const deps = {
    config,
    env: { LOCALAPPDATA: join(root, "local") },
    logger,
    nightDir,
    runner,
    sandbox: (_wt: string, onPid: (pid: number) => void) => {
      report = onPid;
      return {} as Sandbox;
    },
    platform: "win32" as const,
    killer: (cmd: string, args: readonly string[]) => {
      kills.push([cmd, args]);
    },
  };
  const events = () =>
    readFileSync(join(logger.dir, "run.jsonl"), "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as { agent: string; step: string; msg: string; data?: Record<string, unknown> });
  const promptFile = join(nightDir, "prompts", "K1-a1.md");
  mkdirSync(dirname(promptFile), { recursive: true });
  writeFileSync(promptFile, "# Fix K1\n\nThe prompt text.\n");
  const input = { key: "K1", attempt: 1, wt: join(root, "wt", "1"), promptFile, signal: new AbortController().signal };
  return { root, nightDir, logger, inputs, kills, deps, events, input };
}

describe("runTirion", () => {
  it("runs the fix command under the runner with the profile, the sandbox and the abort signal, and logs the exit", async () => {
    const t = rig((input) => {
      mkdirSync(join(t.logger.dir, "tirion"), { recursive: true });
      writeFileSync(
        join(t.logger.dir, "tirion", "K1-a1.json"),
        JSON.stringify({ exit_code: 0, session_id: "sess_1", turn_ids: ["turn-1"], model_steps: 4, tools: { calls: 3 }, usage: { turn: { input_tokens: 39287, output_tokens: 461 } }, provider: "ollama", effective_model: "qwen3.5:9b-q4_K_M" }),
      );
      expect(input.signal).toBe(t.input.signal);
      return subagentResult();
    });
    const result = await runTirion(t.deps, t.input);
    expect(result).toMatchObject({ exitCode: 0, held: false, reopened: false });
    expect(result.summary?.sessionId).toBe("sess_1");
    expect(result.resultFile).toBe(join(t.logger.dir, "tirion", "K1-a1.json"));
    const [call] = t.inputs;
    const args = call?.profile.args ?? [];
    expect(call?.profile.command).toBe("tirion");
    expect(call?.profile.env).toEqual(tirionEnv(config));
    expect(call?.profile.args).toContain("fix-K1-a1");
    expect(call?.profile.args).toContain("--prompt");
    expect(call?.stdin).toBe(readFileSync(t.input.promptFile, "utf8"));
    expect(args.some((arg) => arg.includes(t.nightDir))).toBe(false);
    expect(args.some((arg) => arg.includes("debt-collectors"))).toBe(false);
    expect(args.some((arg) => arg.startsWith("@"))).toBe(false);
    expect(call?.traceValueFree).toBe(true);
    const lines = t.events().filter((e) => e.agent === "tirion");
    expect(lines.map((e) => e.msg)).toEqual([
      "tirion fix-K1-a1 started",
      "tirion fix-K1-a1: exit 0 in 98 s, 4 model requests, 3 tool calls, 39287 in / 461 out tokens (ollama qwen3.5:9b-q4_K_M)",
    ]);
    expect(t.kills).toEqual([]);
  });

  it("logs a second launch of the same session as reopened, and uses the installed exe when it exists", async () => {
    const t = rig(() => subagentResult());
    const exe = join(t.root, "local", "Programs", "tirion", "tirion.exe");
    mkdirSync(join(t.root, "local", "Programs", "tirion"), { recursive: true });
    writeFileSync(exe, "");
    await runTirion({ ...t.deps, exists: existsSync }, t.input);
    const second = await runTirion({ ...t.deps, exists: existsSync }, t.input);
    expect(second.reopened).toBe(true);
    const lines = t.events().filter((e) => e.agent === "tirion" && e.step !== "exit");
    expect(lines.map((e) => [e.step, e.msg])).toEqual([
      ["start", "tirion fix-K1-a1 started"],
      ["reopen", "tirion fix-K1-a1 reopened"],
    ]);
    expect(t.inputs.every((i) => i.profile.command === exe)).toBe(true);
    expect(t.inputs.every((i) => i.stdin === t.inputs[0]?.stdin)).toBe(true);
    const args = lines[1]?.data?.["args"] as string[];
    expect(args[args.indexOf("--session-id") + 1]).toBe("fix-K1-a1");
  });

  it("logs a missing result file as 'no result file', not an error", async () => {
    const t = rig(() => subagentResult({ exitCode: 1 }));
    const result = await runTirion(t.deps, t.input);
    expect(result.summary).toBeUndefined();
    expect(t.events().find((e) => e.step === "exit")?.msg).toBe("tirion fix-K1-a1: exit 1 in 98 s, no result file");
  });

  it("reports a refused reopen: exit non-zero and 'held by another running launch' on stderr", async () => {
    const t = rig(() => subagentResult({ exitCode: 1, stderr: "error: session fix-K1-a1 is held by another running launch" }));
    const result = await runTirion(t.deps, t.input);
    expect(result.held).toBe(true);
    expect(t.events().some((e) => e.step === "incident" && e.msg === "tirion session fix-K1-a1 still held after a kill")).toBe(true);
  });

  it("reports Omega's own time limit as 143 and sweeps the process tree", async () => {
    const t = rig((_input, onPid) => {
      onPid(777);
      return subagentResult({ exitCode: 1, timedOut: true });
    });
    const result = await runTirion(t.deps, t.input);
    expect(result.exitCode).toBe(143);
    expect(t.kills).toEqual([["taskkill", ["/T", "/F", "/PID", "777"]]]);
  });

  it("kills the whole process tree at once when the crew's signal aborts", async () => {
    const abort = new AbortController();
    const t = rig(
      (input, onPid) =>
        new Promise<SubagentRunResult>((resolveRun) => {
          onPid(4242);
          input.signal?.addEventListener("abort", () => resolveRun(subagentResult({ exitCode: 130, cancelled: true })), { once: true });
        }),
    );
    const running = runTirion(t.deps, { ...t.input, signal: abort.signal });
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
    expect(t.kills).toEqual([]);
    abort.abort();
    const result = await running;
    expect(result.exitCode).toBe(130);
    expect(classifyExit(result.exitCode, true)).toBe("resume");
    // The abort killed the tree once; the cancelled run's sweep does not start a second helper per listener.
    expect(t.kills[0]).toEqual(["taskkill", ["/T", "/F", "/PID", "4242"]]);
  });

  it("does not kill anything when no pid was reported", async () => {
    const t = rig(() => subagentResult({ exitCode: 130, cancelled: true }));
    await runTirion(t.deps, t.input);
    expect(t.kills).toEqual([]);
  });

  it("builds the real sandbox and runner when none is injected", async () => {
    const t = rig(() => subagentResult());
    const { runner, sandbox, ...bare } = t.deps;
    void runner;
    void sandbox;
    // A tirion that does not exist: the real runner reports a failed run instead of throwing.
    const missing = { ...bare, config: { tirion: { ...config.tirion, exe: join(t.root, "no-such-tirion.exe") } } };
    mkdirSync(join(t.root, "wt", "1"), { recursive: true });
    const result = await runTirion(missing, t.input);
    expect(result.exitCode).not.toBe(0);
  });
});
