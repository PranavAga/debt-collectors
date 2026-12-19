import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FIXER_PRODUCER, fixWithRetry } from "../src/fixer.ts";
import type { RetryDeps } from "../src/fixer.ts";
import type { Fixer } from "../src/fixer-stub.ts";
import { localChecks } from "../src/gatekeeper.ts";
import type { Certificate } from "../src/gatekeeper.ts";
import { worktreePath } from "../src/git.ts";
import { createLogger } from "../src/log.ts";
import type { AskFailure, AskJson, AskResult, JsonAgent, Validate } from "../src/models.ts";
import { MAX_DIFF_LINES, SKEPTIC_PRODUCER, createSkeptic, fixParagraph, skepticFactory, skippedRecord } from "../src/skeptic.ts";
import type { SkepticDeps } from "../src/skeptic.ts";
import { createFakeClock } from "./helpers/fakeClock.ts";
import { createFakeRunner } from "./helpers/fakeRunner.ts";
import type { Reply } from "./helpers/fakeRunner.ts";
import { newStore } from "./helpers/ledgerKit.ts";
import { tempConfig, tempDir } from "./helpers/project.ts";

vi.mock("../src/gatekeeper.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/gatekeeper.ts")>();
  return { ...actual, localChecks: vi.fn() };
});

const FILE = "src/a.ts";
const KEY = "K1";
const DIFF = "diff --git a/src/a.ts b/src/a.ts\n-const b = parseInt(x);\n+const b = Number.parseInt(x);";
const PASS: Certificate = { verdict: "pass", evidence: [], flakySuites: [], timings: { scope: 1 } };
const FAIL: Certificate = { verdict: "fail", failedCheck: "eslint", evidence: [{ check: "eslint", ok: false, ms: 5, lines: ["bad"] }], flakySuites: [], timings: { eslint: 5 } };

const checks = vi.mocked(localChecks);

beforeEach(() => {
  checks.mockReset();
});

type Asked = { agent: JsonAgent; input: string; validate: Validate<unknown> };

function answering(result: AskResult<unknown>, asked: Asked[] = []): AskJson {
  return ((agent: JsonAgent, input: string, validate: Validate<unknown>) => {
    asked.push({ agent, input, validate });
    return Promise.resolve(result);
  }) as AskJson;
}

const allow = (reason = "only the described fix"): AskResult<unknown> => ({ ok: true, value: { changes_behaviour: false, reason }, outputTokens: 20, ms: 50 });
const deny = (reason = "it also changes the default"): AskResult<unknown> => ({ ok: true, value: { changes_behaviour: true, reason }, outputTokens: 20, ms: 60 });
const failure = (kind: AskFailure): AskResult<unknown> => ({ ok: false, kind, detail: `the model said ${kind}` });

function rig(options: { diff?: Reply; maxFixAttempts?: number } = {}) {
  const root = tempDir();
  const config = { ...tempConfig({}, root), worktreeDir: join(root, "wt"), targetDir: join(root, "target"), maxFixAttempts: options.maxFixAttempts ?? 2 };
  const clock = createFakeClock();
  const store = newStore(config.nightDir, clock);
  const logger = createLogger({ dir: join(config.runsDir, "2026-12-19"), clock });
  const run = createFakeRunner((line) => {
    if (line.startsWith("git diff --no-color")) return options.diff ?? { stdout: DIFF };
    if (line === "git rev-parse --git-path index.lock") return { stdout: `${join(root, "no-such-lock")}\n` };
    return undefined;
  });
  store.upsert({ key: KEY, rule: "typescript:S7773", file: FILE, line: 2, message: "Prefer Number.parseInt" });
  store.setState(KEY, "TRIAGED");
  store.setState(KEY, "CLAIMED");
  store.setState(KEY, "WORKTREE_READY", { baseSha: "base1" });
  const wt = worktreePath(config.worktreeDir, store.get(KEY)?.number ?? 1);
  mkdirSync(dirname(join(wt, FILE)), { recursive: true });
  writeFileSync(join(wt, FILE), "const b = parseInt(x);\n");
  const retry: RetryDeps = {
    config,
    store,
    logger,
    run,
    fixer: () => Promise.reject(new Error("set per test")),
    signal: new AbortController().signal,
    enter: (state, msg, patch) => store.setState(KEY, state, patch),
  };
  const events = () =>
    existsSync(join(logger.dir, "run.jsonl"))
      ? readFileSync(join(logger.dir, "run.jsonl"), "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as { agent: string; step: string; msg: string })
      : [];
  const deps = (ask: AskJson): SkepticDeps => ({ config, logger, run, ask, clock });
  const job = () => {
    const found = store.get(KEY);
    if (found === undefined) throw new Error("job vanished");
    return found;
  };
  return { config, store, logger, run, retry, events, deps, job };
}

function counting(): { fixer: Fixer; calls: number[] } {
  const calls: number[] = [];
  const fixer: Fixer = (_job, attempt) => {
    calls.push(attempt);
    return Promise.resolve({ status: "done", rawDiff: "RAW" });
  };
  return { fixer, calls };
}

describe("the Skeptic as a gate on the fix's task tree", () => {
  it("allows a diff that only makes the described fix, and records the verdict with its reason", async () => {
    const t = rig();
    checks.mockResolvedValue(PASS);
    const asked: Asked[] = [];
    const skeptic = createSkeptic(t.deps(answering(allow(), asked)), t.job());
    const { fixer, calls } = counting();
    const result = await fixWithRetry(t.job(), { ...t.retry, fixer }, [skeptic.hook]);
    expect(result.verified).toBe(true);
    expect(calls).toEqual([1]);
    expect(skeptic.outcome()).toEqual({ verdict: "allow", reason: "only the described fix", ms: 50 });
    const log = t.events().find((e) => e.agent === "skeptic");
    expect(log).toMatchObject({ step: "allow", msg: "allow: only the described fix (50 ms)" });
  });

  it("asks with the rule, the message, the fix paragraph and the diff, and forces the JSON schema", async () => {
    const t = rig();
    checks.mockResolvedValue(PASS);
    const asked: Asked[] = [];
    const skeptic = createSkeptic(t.deps(answering(allow(), asked)), t.job());
    await fixWithRetry(t.job(), { ...t.retry, fixer: counting().fixer }, [skeptic.hook]);
    expect(asked).toHaveLength(1);
    const { agent, input } = asked[0] as Asked;
    expect(agent.name).toBe("skeptic");
    expect(agent.instructions).toContain("Does this diff change the program's behaviour beyond what the described fix does? A diff that only makes the described fix does not.");
    expect(agent.schema).toMatchObject({
      required: ["changes_behaviour", "reason"],
      additionalProperties: false,
      properties: { changes_behaviour: { type: "boolean" }, reason: { type: "string", maxLength: 200 } },
    });
    expect(input).toContain("Rule: typescript:S7773");
    expect(input).toContain("SonarQube message: Prefer Number.parseInt");
    expect(input).toContain("The fix: on line 2, change the global `parseInt(` to `Number.parseInt(`");
    expect(input).not.toContain("{{");
    expect(input).toContain(DIFF);
    expect(t.retry.run).toBe(t.run);
    expect(t.run.lines()).toContain(`git diff --no-color base1 -- ${FILE}`);
  });

  it("cuts the diff to 80 lines and says how many it left out", async () => {
    const long = Array.from({ length: MAX_DIFF_LINES + 40 }, (_, i) => `+line ${i + 1}`).join("\n");
    const t = rig({ diff: { stdout: long } });
    checks.mockResolvedValue(PASS);
    const asked: Asked[] = [];
    const skeptic = createSkeptic(t.deps(answering(allow(), asked)), t.job());
    await fixWithRetry(t.job(), { ...t.retry, fixer: counting().fixer }, [skeptic.hook]);
    const input = (asked[0] as Asked).input;
    expect(input).toContain(`+line ${MAX_DIFF_LINES}`);
    expect(input).not.toContain(`+line ${MAX_DIFF_LINES + 1}\n`);
    expect(input).toContain("(40 more line(s) not shown)");
  });

  it("denies a diff that changes behaviour, with its reason, and never retries", async () => {
    const t = rig({ maxFixAttempts: 2 });
    checks.mockResolvedValue(PASS);
    const skeptic = createSkeptic(t.deps(answering(deny())), t.job());
    const { fixer, calls } = counting();
    const result = await fixWithRetry(t.job(), { ...t.retry, fixer }, [skeptic.hook]);
    expect(result.verified).toBe(false);
    expect(result.reason).toContain("skeptic: it also changes the default");
    expect(skeptic.outcome()).toEqual({ verdict: "deny", reason: "it also changes the default", ms: 60 });
    expect(calls).toEqual([1]); // attempt 2 never starts
    expect(t.events().find((e) => e.agent === "skeptic")).toMatchObject({ step: "deny" });
  });

  it.each([
    ["invalid" as const, "invalid answer"],
    ["timeout" as const, "timeout"],
    ["unreachable" as const, "unreachable"],
  ])("denies when the model's answer is %s", async (kind, reason) => {
    const t = rig();
    checks.mockResolvedValue(PASS);
    const skeptic = createSkeptic(t.deps(answering(failure(kind))), t.job());
    const { fixer, calls } = counting();
    const result = await fixWithRetry(t.job(), { ...t.retry, fixer }, [skeptic.hook]);
    expect(result.verified).toBe(false);
    expect(skeptic.outcome()).toMatchObject({ verdict: "deny", reason });
    expect(calls).toEqual([1]);
  });

  it("denies when the diff cannot be read, or the rule has no fix paragraph's template", async () => {
    const unreadable = rig({ diff: { code: 128, stderr: "bad tree" } });
    checks.mockResolvedValue(PASS);
    const skeptic = createSkeptic(unreadable.deps(answering(allow())), unreadable.job());
    expect((await fixWithRetry(unreadable.job(), { ...unreadable.retry, fixer: counting().fixer }, [skeptic.hook])).verified).toBe(false);
    expect(skeptic.outcome()).toMatchObject({ verdict: "deny" });
    expect(skeptic.outcome()?.reason).toContain("no diff to judge");
    const noRule = rig();
    noRule.store.patch(KEY, { rule: "typescript:S0000" });
    const other = createSkeptic(noRule.deps(answering(allow())), noRule.job());
    await fixWithRetry(noRule.job(), { ...noRule.retry, fixer: counting().fixer }, [other.hook]);
    expect(other.outcome()?.verdict).toBe("deny");
  });

  it("can never approve a fix the checks rejected: it is not asked, and the tree is not verified", async () => {
    const t = rig({ maxFixAttempts: 2 });
    checks.mockResolvedValue(FAIL);
    const asked: Asked[] = [];
    const skeptic = createSkeptic(t.deps(answering(allow(), asked)), t.job());
    const { fixer, calls } = counting();
    const result = await fixWithRetry(t.job(), { ...t.retry, fixer }, [skeptic.hook]);
    expect(result.verified).toBe(false);
    expect(asked).toEqual([]);
    expect(skeptic.outcome()).toBeUndefined();
    expect(calls).toEqual([1, 2]); // the checks' own retry still runs, as without a Skeptic
  });

  it("is asked once per passing attempt: attempt 1 rejected by the checks, attempt 2 judged", async () => {
    const t = rig();
    checks.mockResolvedValueOnce(FAIL).mockResolvedValueOnce(PASS);
    const asked: Asked[] = [];
    const skeptic = createSkeptic(t.deps(answering(allow(), asked)), t.job());
    const result = await fixWithRetry(t.job(), { ...t.retry, fixer: counting().fixer }, [skeptic.hook]);
    expect(result.verified).toBe(true);
    expect(asked).toHaveLength(1);
  });

  it("has a lineage the Fixer's does not share, so the tree does not fail closed", async () => {
    expect(SKEPTIC_PRODUCER.lineage).toEqual(["skeptic"]);
    expect(FIXER_PRODUCER.lineage).not.toContain("skeptic");
    const t = rig();
    checks.mockResolvedValue(PASS);
    const clash = createSkeptic(t.deps(answering(allow())), t.job());
    const sharing = { ...clash.hook, producer: { id: "skeptic", lineage: ["fixer"] } };
    const result = await fixWithRetry(t.job(), { ...t.retry, fixer: counting().fixer }, [sharing]);
    expect(result.verified).toBe(false); // a gate that shares the Fixer's lineage is skipped, which denies
  });

  it("factory builds one Skeptic per job; the skipped record is for the stub", () => {
    const t = rig();
    const make = skepticFactory(t.deps(answering(allow())));
    expect(make(t.job()).hook.id).toBe("skeptic");
    expect(make(t.job()).hook).toMatchObject({ mode: "gate", points: ["verdict"] });
    expect(skippedRecord()).toEqual({ verdict: "skipped", reason: "stub fixer", ms: 0 });
  });
});

describe("the Skeptic's answer shape", () => {
  async function validator(): Promise<Validate<unknown>> {
    const t = rig();
    checks.mockResolvedValue(PASS);
    const asked: Asked[] = [];
    const skeptic = createSkeptic(t.deps(answering(allow(), asked)), t.job());
    await fixWithRetry(t.job(), { ...t.retry, fixer: counting().fixer }, [skeptic.hook]);
    return (asked[0] as Asked).validate;
  }

  it("accepts exactly { changes_behaviour: boolean, reason: string <= 200 }", async () => {
    const validate = await validator();
    expect(validate({ changes_behaviour: false, reason: "fine" })).toEqual({ changes_behaviour: false, reason: "fine" });
    expect(validate({ changes_behaviour: true, reason: "x".repeat(200) })).toBeDefined();
    for (const bad of [null, [], "text", {}, { changes_behaviour: "no", reason: "r" }, { changes_behaviour: false }, { changes_behaviour: false, reason: 3 }, { changes_behaviour: false, reason: "x".repeat(201) }, { changes_behaviour: false, reason: "r", extra: 1 }]) {
      expect(validate(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });
});

describe("fixParagraph", () => {
  it("is the 'The fix:' line and what follows it up to the next blank line", () => {
    const template = "Intro\n\nThe fix: do the thing.\nExample: a -> b\n\n- rule one\n";
    expect(fixParagraph(template)).toBe("The fix: do the thing.\nExample: a -> b");
    expect(fixParagraph("The fix: last line")).toBe("The fix: last line");
    expect(fixParagraph("a\r\nThe fix: x\r\n\r\nb")).toBe("The fix: x");
  });

  it("refuses a template with no such paragraph", () => {
    expect(() => fixParagraph("nothing here")).toThrow('no "The fix:" paragraph');
  });
});
