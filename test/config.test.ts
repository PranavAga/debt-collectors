import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ConfigError, loadConfig, parseArgs } from "../src/config.ts";
import { REAL_CONFIG, tempDir } from "./helpers/project.ts";

type Json = Record<string, unknown>;

/** Writes a copy of the real config, changed by `mutate`, and returns its path. */
function configWith(mutate: (raw: Json) => void): { path: string; root: string } {
  const root = tempDir();
  const raw = JSON.parse(readFileSync(REAL_CONFIG, "utf8")) as Json;
  mutate(raw);
  mkdirSync(join(root, "config"));
  const path = join(root, "config", "night.config.json");
  writeFileSync(path, JSON.stringify(raw));
  return { path, root };
}

function errorsOf(action: () => unknown): readonly string[] {
  try {
    action();
  } catch (error) {
    if (error instanceof ConfigError) return error.errors;
    throw error;
  }
  throw new Error("expected a ConfigError");
}

describe("loadConfig", () => {
  it("loads the shipped config and resolves paths against the root", () => {
    const root = tempDir();
    const config = loadConfig(REAL_CONFIG, {}, root);
    expect(config.mode).toBe("local");
    expect(config.once).toBe(false);
    expect(config.nightDir).toBe(resolve(root, ".night"));
    expect(config.targetDir).toBe(resolve(root, "../target"));
    expect(config.allowlist).toContain("typescript:S7773");
    expect(config.leaseVisibilityMs).toBe(5 * 60_000);
    expect(config.leaseRenewMs).toBe(60_000);
    expect(config.nightMaxMs).toBe(16 * 3_600_000);
    expect(config.tirion.exe).toBeUndefined();
    expect(config.scoutOnly).toBe(false);
    expect(config.maxAddedLines).toBe(19);
    expect(config.reportOnlyRules).toEqual(["typescript:S9383", "typescript:S2699"]);
    expect(config.triagePerScan).toBe(12);
    expect(config.maxQueued).toBe(4);
    expect(config.snippetRadius).toBe(8);
    expect(config.model.timeoutMs).toBeGreaterThanOrEqual(900_000);
    expect(config.sonarWaitMs).toBe(30 * 60_000);
  });

  it("validates the Scout fields", () => {
    const { path, root } = configWith((raw) => {
      delete raw["reportOnlyRules"];
      raw["maxAddedLines"] = 0;
      raw["triagePerScan"] = 2.5;
      raw["maxQueued"] = "four";
      delete raw["snippetRadius"];
      (raw["model"] as Json)["timeoutMs"] = 600_000;
    });
    const errors = errorsOf(() => loadConfig(path, {}, root));
    expect(errors).toHaveLength(6);
    expect(errors).toEqual(
      expect.arrayContaining([
        "model.timeoutMs: must be an integer >= 900000",
        "reportOnlyRules: is missing",
        "maxAddedLines: must be an integer >= 1",
        "triagePerScan: must be an integer >= 1",
        "maxQueued: must be an integer >= 1",
        "snippetRadius: is missing",
      ]),
    );
  });

  it("refuses a rule that is both fixed and report-only", () => {
    const { path, root } = configWith((raw) => {
      raw["reportOnlyRules"] = ["typescript:S7773", "typescript:S9383"];
    });
    expect(errorsOf(() => loadConfig(path, {}, root))).toEqual(["reportOnlyRules: typescript:S7773 is also on the allowlist"]);
  });

  it("sets scoutOnly from the override", () => {
    const { path, root } = configWith(() => undefined);
    expect(loadConfig(path, { scoutOnly: true }, root).scoutOnly).toBe(true);
  });

  it("resolves relative paths against the current directory, not the config file's folder", () => {
    const { path } = configWith(() => undefined);
    const cwd = tempDir();
    const spy = vi.spyOn(process, "cwd").mockReturnValue(cwd);
    try {
      const config = loadConfig(path);
      expect(config.runsDir).toBe(resolve(cwd, "runs"));
      expect(config.targetDir).toBe(resolve(cwd, "../target"));
      expect(config.worktreeDir).toBe(resolve(cwd, "../wt"));
      expect(config.nightDir).toBe(resolve(cwd, ".night"));
    } finally {
      spy.mockRestore();
    }
  });

  it("reads the job-loop fields", () => {
    const { path, root } = configWith((raw) => {
      raw["branchPrefix"] = "plug/";
      raw["maxConcurrentJobs"] = 1;
      raw["stub"] = { delayMs: 5 };
    });
    const config = loadConfig(path, {}, root);
    expect([config.branchPrefix, config.maxConcurrentJobs, config.stub.delayMs]).toEqual(["plug/", 1, 5]);
    expect(loadConfig(REAL_CONFIG, {}, root)).toMatchObject({ branchPrefix: "night/", maxConcurrentJobs: 2, stub: { delayMs: 60_000 } });
  });

  it("validates the job-loop fields", () => {
    const { path, root } = configWith((raw) => {
      delete raw["branchPrefix"];
      raw["maxConcurrentJobs"] = 0;
      raw["stub"] = { delayMs: -1 };
    });
    expect(errorsOf(() => loadConfig(path, {}, root))).toEqual([
      "branchPrefix: is missing",
      "maxConcurrentJobs: must be an integer >= 1",
      "stub.delayMs: must be an integer >= 0",
    ]);
  });

  it("reads masterWatchMs, which defaults to 120 000 when the file does not name it", () => {
    const { path, root } = configWith((raw) => {
      delete raw["masterWatchMs"];
    });
    expect(loadConfig(path, {}, root).masterWatchMs).toBe(120_000);
    expect(loadConfig(REAL_CONFIG, {}, root).masterWatchMs).toBe(120_000);
    const set = configWith((raw) => {
      raw["masterWatchMs"] = 5000;
    });
    expect(loadConfig(set.path, {}, set.root).masterWatchMs).toBe(5000);
    const bad = configWith((raw) => {
      raw["masterWatchMs"] = 10;
    });
    expect(errorsOf(() => loadConfig(bad.path, {}, bad.root))).toEqual(["masterWatchMs: must be an integer >= 1000"]);
  });

  it("keeps an optional tirion.exe", () => {
    const { path, root } = configWith((raw) => {
      (raw["tirion"] as Json)["exe"] = "C:\\tools\\tirion.exe";
    });
    expect(loadConfig(path, {}, root).tirion.exe).toBe("C:\\tools\\tirion.exe");
  });

  it("reads the M6 fields: the Tirion limits and the crew's git identity", () => {
    const config = loadConfig(REAL_CONFIG, {}, tempDir());
    expect(config.tirion).toMatchObject({ timeoutSec: 900, maxModelRequests: 15, backoffMs: 120000, maxBackoffs: 15 });
    expect(config.commitAuthor).toEqual({ name: "Debt Collectors", email: "night-shift@debt-collectors.invalid" });
    expect(config.maxFixAttempts).toBe(2);
    const { path, root } = configWith((raw) => {
      Object.assign(raw["tirion"] as Json, { timeoutSec: 60, maxModelRequests: 3, backoffMs: 0, maxBackoffs: 1 });
      raw["commitAuthor"] = { name: "Judge", email: "judge@example.test" };
    });
    expect(loadConfig(path, {}, root)).toMatchObject({
      tirion: { timeoutSec: 60, maxModelRequests: 3, backoffMs: 0, maxBackoffs: 1 },
      commitAuthor: { name: "Judge", email: "judge@example.test" },
    });
  });

  it("validates the M6 fields, and says which are missing", () => {
    const bad = configWith((raw) => {
      Object.assign(raw["tirion"] as Json, { timeoutSec: 0, maxModelRequests: 1.5, backoffMs: -1, maxBackoffs: "many" });
      raw["commitAuthor"] = { name: "", email: 7 };
    });
    expect(errorsOf(() => loadConfig(bad.path, {}, bad.root))).toEqual([
      "tirion.timeoutSec: must be an integer >= 1",
      "tirion.maxModelRequests: must be an integer >= 1",
      "tirion.backoffMs: must be an integer >= 0",
      "tirion.maxBackoffs: must be an integer >= 1",
      "commitAuthor.name: must be a non-empty string",
      "commitAuthor.email: must be a non-empty string",
    ]);
    const missing = configWith((raw) => {
      delete (raw["tirion"] as Json)["timeoutSec"];
      delete raw["commitAuthor"];
    });
    expect(errorsOf(() => loadConfig(missing.path, {}, missing.root))).toEqual([
      "tirion.timeoutSec: is missing",
      "commitAuthor.name: is missing",
      "commitAuthor.email: is missing",
    ]);
  });

  it("lists every missing field", () => {
    const { path, root } = configWith((raw) => {
      delete raw["repo"];
      delete raw["allowlist"];
      delete (raw["sonar"] as Json)["host"];
      delete raw["leaseRenewMs"];
    });
    const errors = errorsOf(() => loadConfig(path, {}, root));
    expect(errors).toEqual(
      expect.arrayContaining([
        "repo: is missing",
        "allowlist: is missing",
        "sonar.host: is missing",
        "leaseRenewMs: is missing",
      ]),
    );
    expect(errors).toHaveLength(4);
  });

  it("lists every invalid field", () => {
    const { path, root } = configWith((raw) => {
      raw["mode"] = "yolo";
      raw["pollMs"] = -3;
      raw["nightMaxMs"] = 12;
      raw["maxPrsPerNight"] = 1.5;
      raw["allowlist"] = ["ok", ""];
      raw["tirion"] = { providerProfile: 7, baseModel: "m", numCtx: "big", exe: "" };
    });
    const errors = errorsOf(() => loadConfig(path, {}, root));
    expect(errors).toContain('mode: must be one of local, label-only, merge (got "yolo")');
    expect(errors).toContain("pollMs: must be an integer >= 1");
    expect(errors).toContain("nightMaxMs: must be an integer >= 1000");
    expect(errors).toContain("maxPrsPerNight: must be an integer >= 0");
    expect(errors).toContain("allowlist: must be a list of non-empty strings");
    expect(errors).toContain("tirion.providerProfile: must be a non-empty string");
    expect(errors).toContain("tirion.numCtx: must be an integer >= 1");
    expect(errors).toContain("tirion.exe: must be a non-empty string");
  });

  it("applies the CLI overrides before validating", () => {
    const { path, root } = configWith(() => undefined);
    expect(loadConfig(path, { mode: "label-only" }, root).mode).toBe("label-only");
    expect(loadConfig(path, { once: true }, root).once).toBe(true);
    const errors = errorsOf(() => loadConfig(path, { mode: "chaos" }, root));
    expect(errors[0]).toContain('mode: must be one of');
  });

  it("refuses the stub fixer unless the mode is local (amendment 5)", () => {
    const { path, root } = configWith(() => undefined);
    expect(loadConfig(path, { fixer: "stub", mode: "local" }, root).fixer).toBe("stub");
    for (const mode of ["merge", "label-only"]) {
      const errors = errorsOf(() => loadConfig(path, { fixer: "stub", mode }, root));
      expect(errors).toEqual([`fixer: "stub" is only allowed with mode "local" (got mode "${mode}")`]);
    }
  });

  it("refuses the stub fixer when the file's own mode is not local", () => {
    const { path, root } = configWith((raw) => {
      raw["mode"] = "merge";
      raw["fixer"] = "stub";
    });
    expect(errorsOf(() => loadConfig(path, {}, root))).toHaveLength(1);
  });

  it("reports an unknown fixer and a stub with a missing mode", () => {
    const { path, root } = configWith((raw) => {
      delete raw["mode"];
      raw["fixer"] = "stub";
    });
    const errors = errorsOf(() => loadConfig(path, {}, root));
    expect(errors).toContain("mode: is missing");
    expect(errors).toContain('fixer: "stub" is only allowed with mode "local" (got mode missing)');
    const bad = configWith((raw) => {
      raw["fixer"] = 3;
    });
    expect(errorsOf(() => loadConfig(bad.path, {}, bad.root))).toEqual(["fixer: must be one of tirion, stub"]);
  });

  it("requires the lease renewal to be shorter than the lease", () => {
    const { path, root } = configWith((raw) => {
      raw["leaseRenewMs"] = 300_000;
    });
    expect(errorsOf(() => loadConfig(path, {}, root))).toEqual(["leaseRenewMs: must be smaller than leaseVisibilityMs"]);
  });

  it("reports unreadable, unparsable and non-object files", () => {
    const root = tempDir();
    expect(errorsOf(() => loadConfig(join(root, "nope.json"), {}, root))[0]).toContain("cannot read");
    const bad = join(root, "bad.json");
    writeFileSync(bad, "{ not json");
    expect(errorsOf(() => loadConfig(bad, {}, root))[0]).toContain("is not valid JSON");
    const list = join(root, "list.json");
    writeFileSync(list, "[]");
    expect(errorsOf(() => loadConfig(list, {}, root))[0]).toContain("must hold a JSON object");
  });

  it("puts every error in the error message", () => {
    const error = new ConfigError(["a: is missing", "b: is wrong"]);
    expect(error.message).toBe("invalid configuration:\n - a: is missing\n - b: is wrong");
  });
});

describe("parseArgs", () => {
  it("reads flags with separate and inline values", () => {
    expect(parseArgs(["--mode", "local", "--once"])).toEqual({ overrides: { mode: "local", once: true } });
    expect(parseArgs(["--mode=merge", "--fixer=stub", "--config", "x.json"])).toEqual({
      configPath: "x.json",
      overrides: { mode: "merge", fixer: "stub" },
    });
  });

  it("reads --scout-only", () => {
    expect(parseArgs(["--scout-only", "--mode", "local"])).toEqual({ overrides: { scoutOnly: true, mode: "local" } });
  });

  it("reads --max-prs as a whole number, and it replaces maxPrsPerNight", () => {
    expect(parseArgs(["--max-prs", "1"])).toEqual({ overrides: { maxPrs: 1 } });
    expect(parseArgs(["--max-prs=0", "--once"])).toEqual({ overrides: { once: true, maxPrs: 0 } });
    const { path, root } = configWith(() => undefined);
    expect(loadConfig(path, { maxPrs: 1 }, root).maxPrsPerNight).toBe(1);
    expect(loadConfig(path, {}, root).maxPrsPerNight).toBe(10);
    expect(errorsOf(() => parseArgs(["--max-prs", "two", "--max-prs"]))).toEqual(["--max-prs needs a value", '--max-prs must be a whole number (got "two")']);
  });

  it("reads --max-hours as hours above 0, and it becomes maxRunMs (unset by default)", () => {
    expect(parseArgs(["--max-hours", "8"])).toEqual({ overrides: { maxRunMs: 8 * 3_600_000 } });
    expect(parseArgs(["--max-hours=7.5", "--once"])).toEqual({ overrides: { once: true, maxRunMs: 7.5 * 3_600_000 } });
    expect(parseArgs(["--max-hours", "0.001"])).toEqual({ overrides: { maxRunMs: 3600 } });
    const { path, root } = configWith(() => undefined);
    expect(loadConfig(path, { maxRunMs: 60_000 }, root).maxRunMs).toBe(60_000);
    expect(loadConfig(path, {}, root).maxRunMs).toBeUndefined();
    for (const bad of ["0", "eight", "-1", "0.0001", "8h"]) {
      expect(errorsOf(() => parseArgs(["--max-hours", bad]))).toEqual([`--max-hours must be a number of hours above 0, such as 8 or 7.5 (got "${bad}")`]);
    }
    expect(errorsOf(() => parseArgs(["--max-hours"]))).toEqual(["--max-hours needs a value"]);
  });

  it("returns empty overrides for no arguments", () => {
    expect(parseArgs([])).toEqual({ overrides: {} });
  });

  it("lists every bad argument", () => {
    const errors = errorsOf(() => parseArgs(["--bogus", "--mode", "--fixer", "stub", "stray", "--config"]));
    expect(errors).toEqual(["unknown argument: --bogus", "--mode needs a value", "unknown argument: stray", "--config needs a value"]);
  });
});
