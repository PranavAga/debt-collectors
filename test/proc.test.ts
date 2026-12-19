import { realpathSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ENV_ALLOWLIST, MissingCwdError, buildEnv, execRunner } from "../src/proc.ts";
import type { RunOptions } from "../src/proc.ts";
import { tempDir } from "./helpers/project.ts";

const NODE = process.execPath;
const TOKENS = ["GITHUB_TOKEN", "GH_TOKEN", "SONAR_TOKEN"] as const;

async function node(script: string, options: Partial<RunOptions> = {}, args: string[] = []) {
  return execRunner()(NODE, ["-e", script, ...args], { cwd: tempDir(), ...options });
}

function exited(result: Awaited<ReturnType<typeof node>>) {
  if (result.status !== "exited") throw new Error(`expected an exit, got ${result.status}`);
  return result;
}

describe("buildEnv", () => {
  it("keeps only allowlisted variables and drops the tokens", () => {
    const env = buildEnv({
      PATH: "/bin",
      SystemRoot: "C:\\Windows",
      GITHUB_TOKEN: "ghp_secret",
      GH_TOKEN: "gh_secret",
      SONAR_TOKEN: "sq_secret",
      MY_OTHER_SECRET: "x",
    });
    expect(env).toEqual({ PATH: "/bin", SystemRoot: "C:\\Windows" });
  });

  it("matches names case-insensitively, as Windows does", () => {
    expect(buildEnv({ Path: "C:\\bin", SYSTEMROOT: "C:\\Windows" })).toEqual({ Path: "C:\\bin", SYSTEMROOT: "C:\\Windows" });
  });

  it("adds what the call passes, and lets it replace a parent variable of any case", () => {
    const env = buildEnv({ Path: "parent", TEMP: "t" }, { PATH: "call", GH_TOKEN: "fresh" });
    expect(env).toEqual({ TEMP: "t", PATH: "call", GH_TOKEN: "fresh" });
  });

  it("skips parent variables that are undefined", () => {
    expect(buildEnv({ PATH: undefined, TEMP: "t" })).toEqual({ TEMP: "t" });
  });

  it("allowlists the basic Windows variables and no token", () => {
    expect(ENV_ALLOWLIST).toEqual(expect.arrayContaining(["PATH", "SystemRoot", "ComSpec", "TEMP", "USERPROFILE"]));
    for (const token of TOKENS) expect(ENV_ALLOWLIST).not.toContain(token);
  });
});

describe("execRunner", () => {
  it("passes arguments as an array, with no shell to reinterpret them", async () => {
    const tricky = ["a b", '"quoted"', "x & y", "$HOME", "%PATH%", "semi;colon", ""];
    const result = exited(await node("process.stdout.write(JSON.stringify(process.argv.slice(1)))", {}, tricky));
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(tricky);
  });

  it("runs the child in the cwd it was given", async () => {
    const cwd = tempDir();
    const result = exited(await node("process.stdout.write(process.cwd())", { cwd }));
    expect(realpathSync(result.stdout)).toBe(realpathSync(cwd));
  });

  it("refuses a call with no cwd", async () => {
    const run = execRunner();
    await expect(run(NODE, ["-v"], {} as RunOptions)).rejects.toBeInstanceOf(MissingCwdError);
    await expect(run(NODE, ["-v"], { cwd: "" })).rejects.toThrow('refusing to run "' + NODE + '" without a cwd');
  });

  it("does not hand the parent's tokens to the child, but passes ones given for the call", async () => {
    for (const token of TOKENS) vi.stubEnv(token, `parent-${token}`);
    vi.stubEnv("UNLISTED_SETTING", "nope");
    try {
      const script = "process.stdout.write(JSON.stringify(process.env))";
      const plain = JSON.parse(exited(await node(script)).stdout) as Record<string, string>;
      for (const token of TOKENS) expect(plain).not.toHaveProperty(token);
      expect(plain).not.toHaveProperty("UNLISTED_SETTING");
      const given = JSON.parse(exited(await node(script, { env: { GH_TOKEN: "for-this-call" } })).stdout);
      expect(given.GH_TOKEN).toBe("for-this-call");
      expect(given).not.toHaveProperty("GITHUB_TOKEN");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reads the parent environment each call, from the injected source", async () => {
    let value = "one";
    const run = execRunner(() => ({ ...process.env, TEMP: value }));
    const script = "process.stdout.write(process.env.TEMP ?? '')";
    const first = await run(NODE, ["-e", script], { cwd: tempDir() });
    value = "two";
    const second = await run(NODE, ["-e", script], { cwd: tempDir() });
    expect([first, second].map((r) => r.stdout)).toEqual(["one", "two"]);
  });

  it("reports a non-zero exit as a result, with its output, and does not throw", async () => {
    const result = await node("process.stdout.write('out'); process.stderr.write('bad'); process.exit(3)");
    expect(result).toEqual({ status: "exited", code: 3, stdout: "out", stderr: "bad" });
  });

  it("reports a timeout as its own result", async () => {
    const result = await node("process.stdout.write('started'); setTimeout(() => {}, 60000)", { timeoutMs: 1500 });
    expect(result.status).toBe("timeout");
    expect(result).toMatchObject({ timeoutMs: 1500 });
  });

  it("reports a command that cannot be started as its own result", async () => {
    const missing = await execRunner()("definitely-not-a-real-command-xyz", [], { cwd: tempDir() });
    expect(missing).toMatchObject({ status: "spawn-error", errorCode: "ENOENT" });
    const badCwd = await execRunner()(NODE, ["-v"], { cwd: `${tempDir()}/no/such/dir` });
    expect(badCwd.status).toBe("spawn-error");
  });

  it("reports an argument that cannot be passed as a spawn failure, not a throw", async () => {
    const result = await execRunner()(NODE, ["bad\0arg"], { cwd: tempDir() });
    expect(result).toMatchObject({ status: "spawn-error", stdout: "", stderr: "" });
  });

  it("names a missing cwd instead of reporting `spawn git ENOENT`", async () => {
    const missing = `${tempDir()}${sep}no${sep}such`;
    const result = await execRunner()(NODE, ["-v"], { cwd: missing });
    expect(result).toEqual({ status: "spawn-error", message: `cwd does not exist: ${missing}`, stdout: "", stderr: "" });
  });

  it("does not take a file for a cwd", async () => {
    const file = join(tempDir(), "f.txt");
    writeFileSync(file, "x");
    expect(await execRunner()(NODE, ["-v"], { cwd: file })).toMatchObject({ status: "spawn-error" });
  });

  it("on timeout runs `taskkill /T /F /PID <pid>` on Windows, and resolves as a timeout", async () => {
    const killed: Array<{ cmd: string; args: readonly string[] }> = [];
    const run = execRunner(() => process.env, {
      platform: "win32",
      killer: (cmd, args) => {
        killed.push({ cmd, args });
        process.kill(Number(args[3])); // stands in for taskkill: the child dies, and the tree with it
      },
    });
    const result = await run(NODE, ["-e", "setTimeout(() => {}, 60000)"], { cwd: tempDir(), timeoutMs: 300 });
    expect(result).toMatchObject({ status: "timeout", timeoutMs: 300 });
    expect(killed).toHaveLength(1);
    expect(killed[0]?.cmd).toBe("taskkill");
    expect(killed[0]?.args.slice(0, 3)).toEqual(["/T", "/F", "/PID"]);
    expect(killed[0]?.args[3]).toMatch(/^\d+$/);
  });

  it("stops waiting after a grace period when the tree kill did not end the child", async () => {
    const run = execRunner(() => process.env, { platform: "win32", killer: () => undefined, killGraceMs: 200 });
    const result = await run(NODE, ["-e", "setTimeout(() => {}, 60000)"], { cwd: tempDir(), timeoutMs: 200 });
    expect(result).toEqual({ status: "timeout", timeoutMs: 200, stdout: "", stderr: "" });
    await new Promise((resolve) => setTimeout(resolve, 500)); // the child dies just after; Windows will not delete its cwd before
  });

  it("outside Windows kills the process group instead of calling taskkill", async () => {
    const killer = vi.fn();
    const run = execRunner(() => process.env, { platform: "linux", killer, killGraceMs: 200 });
    const result = await run(NODE, ["-e", "setTimeout(() => {}, 60000)"], { cwd: tempDir(), timeoutMs: 200 });
    expect(result.status).toBe("timeout");
    expect(killer).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 500));
  });

  it("tells a failed run from one that did not run", async () => {
    const failed = await node("process.exit(1)");
    const notRun = await execRunner()("definitely-not-a-real-command-xyz", [], { cwd: tempDir() });
    expect([failed.status, notRun.status]).toEqual(["exited", "spawn-error"]);
  });
});
