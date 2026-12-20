import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { CHECK_NAMES, TIMEOUTS, countRules, errorLines, localChecks } from "../src/gatekeeper.ts";
import type { Certificate, LocalChecksInput } from "../src/gatekeeper.ts";
import { createFakeRunner } from "./helpers/fakeRunner.ts";
import type { Call, FakeRunner, Reply } from "./helpers/fakeRunner.ts";
import { tempDir } from "./helpers/project.ts";

const FILE = "src/a.ts";
const BASE = "base123";
const S7773 = "typescript:S7773";
const TEMPLATE = "external_eslint_repo:prefer-template";
const GOOD_TEXT = "const a = parseFloat(y);\nconst b = Number.parseInt(x);\n";
const RAW = `diff --git a/${FILE} b/${FILE}\nindex 1111111..2222222 100644\n--- a/${FILE}\n+++ b/${FILE}\n@@ -2 +2 @@\n-const b = parseInt(x);\n+const b = Number.parseInt(x);\n`;

type JestStep = { code: number; report?: unknown; reply?: Reply };

type Script = {
  names?: string;
  untracked?: string;
  numstat?: string;
  wsDiff?: string;
  eslint?: Reply;
  tsc?: Reply;
  jest?: JestStep[];
  report?: unknown;
  reportReply?: Reply;
  gitFailure?: boolean;
};

function reportOf(...ruleLines: Array<[string, number]>): unknown {
  return [{ filePath: FILE, messages: ruleLines.map(([ruleId, line]) => ({ ruleId, line, message: `${ruleId} here` })) }];
}

function outFile(call: Call, flag: string): string {
  const at = call.args.indexOf(flag);
  return call.args[at + 1] ?? "";
}

function write(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
}

function fakeTarget(script: Script): FakeRunner {
  const jest = [...(script.jest ?? [])];
  return createFakeRunner((line, call) => {
    if (script.gitFailure === true && line.startsWith("git ")) return { code: 128, stderr: "fatal: bad object" };
    if (line.startsWith("git diff --name-only")) return { stdout: script.names ?? `${FILE}\0` };
    if (line.startsWith("git ls-files")) return { stdout: script.untracked ?? "" };
    if (line.startsWith("git diff --numstat")) return { stdout: script.numstat ?? `1\t1\t${FILE}\n` };
    if (line.startsWith("git diff --no-color")) return { stdout: script.wsDiff ?? RAW };
    if (line.includes("typescript/bin/tsc")) return script.tsc ?? {};
    if (line.includes("eslint/bin/eslint.js")) return script.eslint ?? {};
    if (line.includes("jest.js")) {
      const step = jest.shift() ?? { code: 0 };
      if (step.reply !== undefined) return step.reply;
      if (step.report !== undefined) write(outFile(call, "--outputFile"), step.report);
      return { code: step.code, stderr: step.code === 0 ? "" : "Tests failed" };
    }
    if (line.includes("sonar-eslint-report.js")) {
      if (script.reportReply !== undefined) return script.reportReply;
      write(call.args[1] ?? "", script.report ?? reportOf([TEMPLATE.slice("external_eslint_repo:".length), 9]));
      return {};
    }
    return undefined;
  });
}

function setup(script: Script = {}, input: Partial<LocalChecksInput> = {}, text = GOOD_TEXT) {
  const wt = tempDir();
  mkdirSync(join(wt, "src"), { recursive: true });
  writeFileSync(join(wt, FILE), text);
  const checksDir = join(tempDir(), "checks", "K1-a1");
  mkdirSync(checksDir, { recursive: true });
  const run = fakeTarget(script);
  const full: LocalChecksInput = {
    wt,
    job: { rule: S7773, file: FILE, line: 2, baseCounts: { [S7773]: 1, [TEMPLATE]: 1 } },
    baseSha: BASE,
    rawDiff: RAW,
    run,
    checksDir,
    config: { maxAddedLines: 19, allowlist: [S7773, TEMPLATE] },
    ...input,
  };
  return { full, run, check: () => localChecks(full) };
}

function failedAt(cert: Certificate): string | undefined {
  return cert.failedCheck;
}

describe("localChecks: a clean fix", () => {
  it("runs every check in order, cheapest first, and passes", async () => {
    const s = setup();
    const cert = await s.check();
    expect(cert.verdict).toBe("pass");
    expect(cert.failedCheck).toBeUndefined();
    expect(cert.evidence.map((e) => e.check)).toEqual([...CHECK_NAMES]);
    expect(cert.evidence.every((e) => e.ok)).toBe(true);
    expect(Object.keys(cert.timings)).toEqual([...CHECK_NAMES]);
    expect(cert.flakySuites).toEqual([]);
    expect(errorLines(cert)).toEqual([]);
    expect(s.run.lines()).toEqual([
      `git diff --name-only -z ${BASE} --`,
      "git ls-files --others --exclude-standard -z",
      `git diff --numstat ${BASE} -- ${FILE}`,
      `git diff --no-color -w --ignore-blank-lines ${BASE} -- ${FILE}`,
      `node node_modules/eslint/bin/eslint.js ${FILE}`,
      "node node_modules/typescript/bin/tsc --noEmit -p tsconfig.eslint.json",
      expect.stringContaining(`node node_modules/jest/bin/jest.js --silent --findRelatedTests ${FILE} --json --outputFile `),
      expect.stringContaining(`node scripts/sonar-eslint-report.js `),
    ]);
  });

  it("runs the tools in the worktree with their time limits", async () => {
    const s = setup();
    await s.check();
    const limit = (needle: string) => s.run.calls.find((c) => c.args.join(" ").includes(needle))?.options;
    expect(limit("eslint.js")).toMatchObject({ cwd: s.full.wt, timeoutMs: TIMEOUTS.eslint });
    expect(limit("tsc")).toMatchObject({ cwd: s.full.wt, timeoutMs: 180_000 });
    expect(limit("jest.js")).toMatchObject({ timeoutMs: 600_000 });
    expect(limit("sonar-eslint-report")).toMatchObject({ timeoutMs: TIMEOUTS.report });
    expect(TIMEOUTS.eslint).toBe(120_000);
  });

  it("writes the reports under the checks folder, never in the worktree", async () => {
    const s = setup();
    await s.check();
    const outs = s.run.calls.flatMap((c) => c.args).filter((a) => a.endsWith(".json") && a !== "tsconfig.eslint.json");
    expect(outs.length).toBeGreaterThan(0);
    for (const out of outs) expect(out.startsWith(s.full.checksDir)).toBe(true);
  });
});

describe("localChecks: scope (amendment 13)", () => {
  it("fails on an empty set, with nothing run after it", async () => {
    const s = setup({ names: "" });
    const cert = await s.check();
    expect(failedAt(cert)).toBe("scope");
    expect(errorLines(cert)).toEqual(["nothing changed against the base", `exactly ${FILE} may change`]);
    expect(s.run.calls).toHaveLength(2);
  });

  it("fails on another changed file, and on an extra untracked file", async () => {
    const other = await setup({ names: `${FILE}\0src/b.ts\0` }).check();
    expect(errorLines(other)[0]).toBe("changed: src/a.ts, src/b.ts");
    const untracked = await setup({ untracked: "notes.txt\0" }).check();
    expect(failedAt(untracked)).toBe("scope");
    expect(errorLines(untracked)[0]).toBe("changed: notes.txt, src/a.ts");
  });

  it("ignores untracked files under .tirion/ and .agents/ (Tirion's own folders), but any other untracked file still fails", async () => {
    const tools = await setup({ untracked: ".tirion/session.json\0.agents/skills/x.md\0.tirion\0" }).check();
    expect(failedAt(tools)).toBeUndefined();
    const mixed = await setup({ untracked: ".tirion/session.json\0.tirionish/a.txt\0" }).check();
    expect(failedAt(mixed)).toBe("scope");
    expect(errorLines(mixed)[0]).toBe("changed: .tirionish/a.txt, src/a.ts");
  });

  it("passes a fix that is already committed, because it diffs against the base, not git status", async () => {
    const cert = await setup().check();
    expect(failedAt(cert)).toBeUndefined();
  });
});

describe("localChecks: size (amendment 17)", () => {
  it("allows 19 added lines and refuses 20", async () => {
    const passed = await setup({ numstat: `19\t3\t${FILE}\n` }).check();
    expect(passed.verdict).toBe("pass");
    expect(passed.addedLines).toBe(19);
    const cert = await setup({ numstat: `20\t0\t${FILE}\n` }).check();
    expect(failedAt(cert)).toBe("size");
    expect(errorLines(cert)).toEqual(["20 added lines; at most 19 are allowed"]);
  });
});

describe("localChecks: whitespace", () => {
  it("ignores differing index lines", async () => {
    const other = RAW.replace("index 1111111..2222222", "index aaaaaaa..bbbbbbb");
    expect((await setup({ wsDiff: other }).check()).verdict).toBe("pass");
  });

  it("fails when the diff has a change the Fixer did not make", async () => {
    const cert = await setup({ wsDiff: `${RAW}+extra\n` }).check();
    expect(failedAt(cert)).toBe("whitespace");
    expect(errorLines(cert)[0]).toContain("differs from the Fixer's own");
  });

  it("fails when the Fixer captured nothing", async () => {
    expect(failedAt(await setup({}, { rawDiff: "" }).check())).toBe("whitespace");
  });
});

describe("localChecks: eslint and tsc", () => {
  it("fails on eslint with its problem lines", async () => {
    const eslint = { code: 1, stdout: `/wt/${FILE}\n  3:7  error  Replace \`x\`  prettier/prettier\n  4:1  warning  Unused  no-unused\n\n✖ 2 problems\n` };
    const cert = await setup({ eslint }).check();
    expect(failedAt(cert)).toBe("eslint");
    expect(errorLines(cert)).toEqual(["  3:7  error  Replace `x`  prettier/prettier", "  4:1  warning  Unused  no-unused"]);
  });

  it("keeps all of eslint's lines when none looks like a problem", async () => {
    const cert = await setup({ eslint: { code: 2, stderr: "Oops! Something went wrong" } }).check();
    expect(errorLines(cert)).toEqual(["Oops! Something went wrong"]);
  });

  it("fails on tsc with its error lines, colour codes stripped", async () => {
    const tsc = { code: 2, stdout: `\u001b[31msrc/a.ts(3,1): error TS2322: bad\u001b[0m\nFound 1 error.\n` };
    const cert = await setup({ tsc }).check();
    expect(failedAt(cert)).toBe("tsc");
    expect(errorLines(cert)).toEqual(["src/a.ts(3,1): error TS2322: bad"]);
  });

  it("reports a timeout and a command that would not start", async () => {
    const slow = await setup({ eslint: { status: "timeout", timeoutMs: 120_000 } }).check();
    expect(errorLines(slow)).toEqual(["timed out after 120000 ms"]);
    const missing = await setup({ tsc: { status: "spawn-error", message: "spawn node ENOENT" } }).check();
    expect(errorLines(missing)).toEqual(["spawn node ENOENT"]);
  });
});

const FAILED_SUITES = {
  testResults: [
    { name: "/wt/src/a.test.ts", status: "failed", message: "\u001b[1m● a › works\u001b[0m\n\n  expected 1\n  received 2\n" },
    { name: "/wt/src/b.test.ts", status: "passed", message: "" },
  ],
};


describe("localChecks: jest", () => {
  it("passes a flaky suite that passes on the rerun, and records it", async () => {
    const s = setup({ jest: [{ code: 1, report: FAILED_SUITES }, { code: 0 }] });
    const cert = await s.check();
    expect(cert.verdict).toBe("pass");
    expect(cert.flakySuites).toEqual(["/wt/src/a.test.ts"]);
    const rerun = s.run.lines().find((line) => line.includes("--runTestsByPath"));
    expect(rerun).toContain("--runTestsByPath /wt/src/a.test.ts");
    expect(rerun).not.toContain("b.test.ts");
  });

  it("reruns by absolute path but records each flaky suite relative to the worktree, with forward slashes", async () => {
    const wt = tempDir();
    mkdirSync(join(wt, "src"), { recursive: true });
    writeFileSync(join(wt, FILE), GOOD_TEXT);
    const absolute = [join(wt, "src", "main", "a.test.ts"), join(wt, "src", "b.test.ts")];
    const report = { testResults: absolute.map((name) => ({ name, status: "failed", message: "boom" })) };
    const s = setup({ jest: [{ code: 1, report }, { code: 0 }] }, { wt });
    const cert = await s.check();
    expect(cert.verdict).toBe("pass");
    expect(cert.flakySuites).toEqual(["src/main/a.test.ts", "src/b.test.ts"]);
    expect(s.run.lines().find((line) => line.includes("--runTestsByPath"))).toContain(`--runTestsByPath ${absolute.join(" ")}`);
  });

  it("fails when the suite fails again, with the failure message lines", async () => {
    const again = { testResults: [{ name: "/wt/src/a.test.ts", status: "failed", message: "● a › works\n  expected 1\n  received 3" }] };
    const cert = await setup({ jest: [{ code: 1, report: FAILED_SUITES }, { code: 1, report: again }] }).check();
    expect(failedAt(cert)).toBe("jest");
    expect(cert.flakySuites).toEqual([]);
    expect(errorLines(cert)).toEqual(["FAIL /wt/src/a.test.ts", "● a › works", "  expected 1", "  received 3"]);
  });

  it("fails without a rerun when jest wrote no readable report", async () => {
    const cert = await setup({ jest: [{ code: 1 }] }).check();
    expect(errorLines(cert)).toEqual(["jest exit 1: Tests failed", "and wrote no readable report"]);
  });

  it("fails when jest exits non-zero but no suite failed", async () => {
    const cert = await setup({ jest: [{ code: 1, report: { testResults: [{ name: "x", status: "passed" }] } }] }).check();
    expect(errorLines(cert)).toEqual(["jest exit 1: Tests failed"]);
    const noList = await setup({ jest: [{ code: 1, report: {} }] }).check();
    expect(failedAt(noList)).toBe("jest");
  });

  it("fails on a timed-out run, first or rerun", async () => {
    const timeout = { status: "timeout" as const, timeoutMs: 600_000 };
    const first = await setup({ jest: [{ code: 0, reply: timeout }] }).check();
    expect(errorLines(first)).toEqual(["timed out after 600000 ms"]);
    const rerun = await setup({ jest: [{ code: 1, report: FAILED_SUITES }, { code: 0, reply: timeout }] }).check();
    expect(errorLines(rerun)).toEqual(["timed out after 600000 ms"]);
  });
});

describe("localChecks: rule counts and the target line", () => {
  it("fails when an allowlisted rule's count went up, naming before and after", async () => {
    const report = reportOf(["prefer-template", 9], ["prefer-template", 12]);
    const cert = await setup({ report }).check();
    expect(failedAt(cert)).toBe("counts");
    expect(errorLines(cert)).toEqual([`${TEMPLATE}: 1 before, 2 after`]);
  });

  it("fails when the S7773 count went up (a new bare call)", async () => {
    const cert = await setup({}, {}, "const a = parseFloat(y);\nconst b = Number.parseInt(x);\nconst c = isNaN(z);\n").check();
    expect(errorLines(cert)).toEqual([`${S7773}: 1 before, 2 after`]);
  });

  it("lets a count go down or stay", async () => {
    const cert = await setup({ report: [] }, { job: { rule: S7773, file: FILE, line: 2, baseCounts: { [S7773]: 3, [TEMPLATE]: 4 } } }).check();
    expect(cert.verdict).toBe("pass");
  });

  it("fails when the job has no stored base counts", async () => {
    const cert = await setup({}, { job: { rule: S7773, file: FILE, line: 2 } }).check();
    expect(errorLines(cert)).toEqual(["the job has no stored base counts to compare with"]);
  });

  it("fails when the report script does not finish, and says why", async () => {
    const cert = await setup({ reportReply: { code: 1, stderr: "Cannot find module" } }).check();
    expect(failedAt(cert)).toBe("counts");
    expect(errorLines(cert)[0]).toBe("counts could not run: rule report failed: exit 1: Cannot find module");
    expect(errorLines(await setup({ reportReply: { status: "timeout", timeoutMs: 5 } }).check())[0]).toContain("timed out after 5 ms");
    expect(errorLines(await setup({ reportReply: { status: "spawn-error", message: "no node" } }).check())[0]).toContain("no node");
  });

  it("S7773: the target line must have no bare parseInt/parseFloat; Number.parseInt and x.parseInt are not bare", async () => {
    const still = "const a = 1;\nconst b = parseInt(x);\n";
    const cert = await setup({}, { job: { rule: S7773, file: FILE, line: 2, baseCounts: { [S7773]: 1, [TEMPLATE]: 1 } } }, still).check();
    expect(failedAt(cert)).toBe("line");
    expect(errorLines(cert)).toEqual(["line 2 still has a bare call: const b = parseInt(x);"]);
    for (const fixed of ["const b = Number.parseInt(x);", "const b = x.parseInt(y);", "const b = Number.parseFloat(x);"]) {
      const ok = await setup({}, {}, `const a = parseFloat(y);\n${fixed}\n`).check();
      expect(ok.verdict).toBe("pass");
    }
  });

  it("an ESLint rule: no message with that ruleId on the target line", async () => {
    const job = { rule: TEMPLATE, file: FILE, line: 9, baseCounts: { [S7773]: 1, [TEMPLATE]: 2 } };
    const same = await setup({ report: reportOf(["prefer-template", 9]) }, { job }).check();
    expect(failedAt(same)).toBe("line");
    expect(errorLines(same)).toEqual(["line 9 still reports prefer-template: prefer-template here"]);
    const moved = await setup({ report: reportOf(["prefer-template", 11]) }, { job }).check();
    expect(moved.verdict).toBe("pass");
  });
});

describe("localChecks: a check that cannot run", () => {
  it("fails the check with the error, instead of throwing", async () => {
    const cert = await setup({ gitFailure: true }).check();
    expect(failedAt(cert)).toBe("scope");
    expect(errorLines(cert)[0]).toContain("scope could not run: git diff --name-only -z base123 --: exit 128: fatal: bad object");
  });
});

describe("errorLines", () => {
  it("returns at most 40 lines of the failing check", async () => {
    const lines = Array.from({ length: 70 }, (_, i) => `  ${i + 1}:1  error  problem ${i}  rule`).join("\n");
    const cert = await setup({ eslint: { code: 1, stdout: lines } }).check();
    expect(cert.evidence.at(-1)?.lines).toHaveLength(70);
    expect(errorLines(cert)).toHaveLength(40);
    expect(errorLines(cert)[0]).toBe("  1:1  error  problem 0  rule");
  });
});

describe("countRules", () => {
  it("counts each allowlisted rule: ESLint rules from the report, S7773 from the text", async () => {
    const s = setup({ report: reportOf(["prefer-template", 1], ["no-else-return", 2], ["prefer-template", 3]) });
    const report = await countRules({
      wt: s.full.wt,
      file: FILE,
      allowlist: [S7773, TEMPLATE, "external_eslint_repo:no-else-return", "typescript:S9999"],
      run: s.run,
      outFile: join(s.full.checksDir, "x.json"),
    });
    expect(report.counts).toEqual({ [S7773]: 1, [TEMPLATE]: 2, "external_eslint_repo:no-else-return": 1, "typescript:S9999": 0 });
  });

  it("copes with an empty report and a report that is not a list", async () => {
    const empty = setup({ report: [] });
    const out = (s: ReturnType<typeof setup>) => ({ wt: s.full.wt, file: FILE, allowlist: [TEMPLATE], run: s.run, outFile: join(s.full.checksDir, "x.json") });
    expect((await countRules(out(empty))).counts).toEqual({ [TEMPLATE]: 0 });
    const odd = setup({ report: { nope: true } });
    await expect(countRules(out(odd))).rejects.toThrow("not a list");
    const bare = setup({ report: [{ filePath: FILE }] });
    expect((await countRules(out(bare))).counts).toEqual({ [TEMPLATE]: 0 });
  });
});
