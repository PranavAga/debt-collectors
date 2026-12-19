import { functionModel } from "@future-agi/omega-core/testing";
import { describe, expect, it } from "vitest";
import type { NightConfig } from "../src/config.ts";
import type { Logger, LogData } from "../src/log.ts";
import { createModelPort } from "../src/models.ts";
import type { AskJson, AskResult, JsonAgent, Validate } from "../src/models.ts";
import { createScout, hardFilter, issueFile, loadTriagePrompt, scan, snippet, triage } from "../src/scout.ts";
import type { FilterContext, ScanDeps, ScanGate } from "../src/scout.ts";
import { createFakeClock } from "./helpers/fakeClock.ts";
import type { FetchReply } from "./helpers/fakeFetch.ts";
import type { Reply } from "./helpers/fakeRunner.ts";
import { tempConfig, tempDir } from "./helpers/project.ts";
import { newLedger, newStore } from "./helpers/ledgerKit.ts";
import {
  NO_ELSE_RETURN,
  PARSE_MESSAGE,
  PREFER_TEMPLATE,
  S2699,
  S7773,
  S9383,
  SAFE,
  fakeSonar,
  gitRunner,
  localModel,
  rawIssue,
  repoWith,
  sourceText,
} from "./helpers/scoutKit.ts";
import type { RawIssue } from "./helpers/scoutKit.ts";

const A = "src/main/a.ts";
const B = "src/main/b.ts";
const C = "src/main/c.ts";
const D = "src/main/d.ts";

type Ev = { agent: string; job: string | undefined; step: string; msg: string; data: LogData | undefined };

function recorder(): Logger & { events: Ev[] } {
  const events: Ev[] = [];
  return {
    dir: "",
    events,
    event: (agent, job, step, msg, data) => {
      events.push({ agent, job, step, msg, data });
    },
    heartbeat: () => undefined,
    close: () => undefined,
  };
}

/** An ask port that answers every call with `reply` and remembers the inputs. */
function fakeAsk(inputs: string[], reply: string = SAFE, outputTokens = 50): AskJson {
  return <T>(_agent: JsonAgent, input: string, validate: Validate<T>): Promise<AskResult<T>> => {
    inputs.push(input);
    const value = validate(JSON.parse(reply));
    if (value === undefined) return Promise.resolve<AskResult<T>>({ ok: false, kind: "invalid", detail: "bad" });
    return Promise.resolve<AskResult<T>>({ ok: true, value, outputTokens, ms: 5 });
  };
}

function modelReplies(...turns: string[]): AskJson {
  return createModelPort(localModel(...turns));
}

type Options = {
  fixable?: RawIssue[];
  refused?: RawIssue[];
  files?: Record<string, string>;
  ask?: AskJson;
  config?: Partial<NightConfig>;
  git?: (line: string) => Reply | undefined;
  ruleNameReply?: FetchReply;
};

function setup(options: Options = {}) {
  const root = tempDir();
  const config: NightConfig = { ...tempConfig({}, root), ...options.config };
  const clock = createFakeClock();
  const store = newStore(config.nightDir, clock);
  const ledger = newLedger(config.nightDir, clock);
  const logger = recorder();
  const inputs: string[] = [];
  const runner = gitRunner(options.files ?? repoWith(A, B, C, D), options.git);
  const { sonar, fetch } = fakeSonar({
    fixable: options.fixable ?? [],
    refused: options.refused ?? [],
    ...(options.ruleNameReply === undefined ? {} : { ruleNameReply: options.ruleNameReply }),
  });
  const gate: ScanGate = { busy: false };
  const deps: ScanDeps = {
    config,
    logger,
    store,
    ledger,
    gate,
    sonar,
    run: runner,
    ask: options.ask ?? fakeAsk(inputs),
    prompt: "TRIAGE PROMPT",
  };
  return { deps, config, store, ledger, logger, inputs, runner, fetch, gate };
}

function steps(logger: { events: Ev[] }, step: string): Ev[] {
  return logger.events.filter((e) => e.step === step);
}

function ctxFor(files: string[], extra: Partial<FilterContext> = {}): FilterContext {
  return {
    config: tempConfig(),
    files: new Set(files),
    store: newStore(tempDir(), createFakeClock()),
    busyFiles: new Set(),
    read: () => Promise.resolve(sourceText("x")),
    ...extra,
  };
}

const FILES = [A, "src/main/a.test.ts", B];

describe("issueFile", () => {
  it("drops the project prefix", () => {
    expect(issueFile(rawIssue("k", A, 1), "PranavAga_prl-citizen-frontend")).toBe(A);
    expect(issueFile(rawIssue("k", A, 1), "Other_project")).toBe(`PranavAga_prl-citizen-frontend:${A}`);
  });
});

describe("snippet", () => {
  const text = "a\nb\nc\nd\ne\n";

  it("numbers the lines around the issue and marks its line", () => {
    expect(snippet(text, 3, 1)).toBe("  2 | b\n> 3 | c\n  4 | d");
  });

  it("stops at both ends of the file", () => {
    expect(snippet(text, 1, 2)).toBe("> 1 | a\n  2 | b\n  3 | c");
    expect(snippet(text, 5, 3)).toBe("  2 | b\n  3 | c\n  4 | d\n> 5 | e");
  });

  it("pads numbers to one width, reads CRLF and a missing final newline", () => {
    const lines = Array.from({ length: 12 }, (_, i) => `l${i + 1}`).join("\r\n");
    expect(snippet(lines, 10, 1)).toBe("   9 | l9\n> 10 | l10\n  11 | l11");
  });
});

describe("hardFilter", () => {
  it("lets a clean issue through", async () => {
    expect(await hardFilter(rawIssue("k", A, 5), ctxFor(FILES))).toEqual({ ok: true });
  });

  it("not-allowlisted: a rule that is not on the allowlist (recorded)", async () => {
    expect(await hardFilter(rawIssue("k", A, 5, S9383), ctxFor(FILES))).toEqual({ skip: "not-allowlisted", permanent: true });
  });

  it("test-file: the file is itself a test (recorded)", async () => {
    const files = [...FILES, "src/main/a.test.test.ts"];
    expect(await hardFilter(rawIssue("k", "src/main/a.test.ts", 5), ctxFor(files))).toEqual({ skip: "test-file", permanent: true });
  });

  it("protected-path: a prefix or a nested folder (recorded)", async () => {
    for (const file of ["config/x.ts", "src/main/generated/x.ts", "src/test/x.ts"]) {
      const files = [file, file.replace(".ts", ".test.ts")];
      expect(await hardFilter(rawIssue("k", file, 5), ctxFor(files))).toEqual({ skip: "protected-path", permanent: true });
    }
  });

  it("no-test-file: there is no sibling .test.ts (recorded)", async () => {
    expect(await hardFilter(rawIssue("k", A, 5), ctxFor([A, "src/main/other.test.ts"]))).toEqual({ skip: "no-test-file", permanent: true });
  });

  it("isnan-isfinite: S7773 about isNaN or isFinite, filtered by code (recorded)", async () => {
    for (const name of ["isNaN", "isFinite"]) {
      const issue = rawIssue("k", A, 5, S7773, `Prefer \`Number.${name}\` over \`${name}\`.`);
      expect(await hardFilter(issue, ctxFor(FILES))).toEqual({ skip: "isnan-isfinite", permanent: true });
    }
    const other = rawIssue("k", A, 5, PREFER_TEMPLATE, "a message that says isNaN");
    expect(await hardFilter(other, ctxFor(FILES))).toEqual({ ok: true });
  });

  it("already-attempted: the job is past DISCOVERED (not recorded again)", async () => {
    const ctx = ctxFor(FILES);
    ctx.store.upsert({ key: "k", rule: S7773, file: A, line: 5, message: "m" });
    expect(await hardFilter(rawIssue("k", A, 5), ctx)).toEqual({ ok: true });
    ctx.store.setState("k", "TRIAGED");
    expect(await hardFilter(rawIssue("k", A, 5), ctx)).toEqual({ skip: "already-attempted", permanent: false });
    ctx.store.setState("k", "SKIPPED", { reason: "x" });
    expect(await hardFilter(rawIssue("k", A, 5), ctx)).toEqual({ skip: "already-attempted", permanent: false });
  });

  it("file-busy: another live job, or an issue queued in this scan, is on the file (not recorded)", async () => {
    const ctx = ctxFor(FILES);
    ctx.store.upsert({ key: "other", rule: S7773, file: A, line: 1, message: "m" });
    expect(await hardFilter(rawIssue("k", A, 5), ctx)).toEqual({ skip: "file-busy", permanent: false });
    ctx.store.setState("other", "SKIPPED", { reason: "x" });
    expect(await hardFilter(rawIssue("k", A, 5), ctx)).toEqual({ ok: true });
    const busy = ctxFor(FILES, { busyFiles: new Set([A]) });
    expect(await hardFilter(rawIssue("k", A, 5), busy)).toEqual({ skip: "file-busy", permanent: false });
  });

  it("stale-line: the line is past the end, the file is gone or the issue has no line (not recorded)", async () => {
    const stale = { skip: "stale-line", permanent: false };
    expect(await hardFilter(rawIssue("k", A, 31), ctxFor(FILES))).toEqual(stale);
    expect(await hardFilter(rawIssue("k", A, 0), ctxFor(FILES))).toEqual(stale);
    expect(await hardFilter(rawIssue("k", A, 5), ctxFor(FILES, { read: () => Promise.resolve(undefined) }))).toEqual(stale);
    expect(await hardFilter({ ...rawIssue("k", A, 5), line: undefined }, ctxFor(FILES))).toEqual(stale);
    expect(await hardFilter(rawIssue("k", A, 30), ctxFor(FILES))).toEqual({ ok: true });
  });

  it("applies the checks in order", async () => {
    // A test file under a protected path, for a rule off the allowlist: the first check names it.
    expect(await hardFilter(rawIssue("k", "test/a.test.ts", 5, S9383), ctxFor([]))).toMatchObject({ skip: "not-allowlisted" });
    expect(await hardFilter(rawIssue("k", "test/a.test.ts", 5), ctxFor([]))).toMatchObject({ skip: "test-file" });
    expect(await hardFilter(rawIssue("k", "test/a.ts", 5), ctxFor([]))).toMatchObject({ skip: "protected-path" });
  });
});

describe("triage", () => {
  it("sends the rule, its name, the message, the file, the line and the snippet", async () => {
    const asked: Array<{ agent: JsonAgent; input: string }> = [];
    const ask: AskJson = (agent, input, validate) => {
      asked.push({ agent, input });
      return Promise.resolve({ ok: true, value: validate(JSON.parse(SAFE)) as never, outputTokens: 1, ms: 1 });
    };
    const { sonar } = fakeSonar();
    const issue = { rule: S7773, file: A, line: 4, message: "Prefer Number.parseInt" };
    const result = await triage(issue, "THE SNIPPET", { ask, sonar, prompt: "THE PROMPT" });
    expect(result.ok).toBe(true);
    expect(asked[0]?.agent).toMatchObject({ name: "scout", instructions: "THE PROMPT" });
    expect(asked[0]?.agent.schema).toMatchObject({ required: ["verdict", "reason", "est_lines"], additionalProperties: false });
    expect(asked[0]?.input).toBe(
      `Rule: ${S7773}\nRule name: Name of ${S7773}\nMessage: Prefer Number.parseInt\nFile: ${A}\nLine: 4\nCode:\nTHE SNIPPET`,
    );
  });

  it("falls back to the rule key when SonarQube cannot name the rule", async () => {
    const inputs: string[] = [];
    const { sonar } = fakeSonar({ ruleNameReply: { status: 500 } });
    await triage({ rule: S7773, file: A, line: 4, message: "m" }, "code", { ask: fakeAsk(inputs), sonar, prompt: "p" });
    expect(inputs[0]).toContain(`Rule name: ${S7773}\n`);
  });
});

describe("the triage prompt", () => {
  it("is a file judges can read, and says what SAFE means", () => {
    const prompt = loadTriagePrompt();
    expect(prompt).toContain("SAFE");
    expect(prompt).toContain("est_lines");
    expect(prompt).toContain("No behaviour change");
  });
});

describe("scan: triage outcomes", () => {
  it("queues a SAFE issue: TRIAGED in the store first, then the queue (amendment 7), and logs the call", async () => {
    const s = setup({ fixable: [rawIssue("K1", A, 5)] });
    const stateAtEnqueue: Array<string | undefined> = [];
    const enqueue = s.ledger.enqueue.bind(s.ledger);
    s.ledger.enqueue = (key, payload) => {
      stateAtEnqueue.push(s.store.get(key)?.state);
      return enqueue(key, payload);
    };
    const summary = await scan(s.deps);
    expect(summary).toMatchObject({ seen: 1, queued: 1, recovered: 0, skipped: {}, deferred: {}, triageCalls: 1 });
    expect(stateAtEnqueue).toEqual(["TRIAGED"]);
    expect(s.store.get("K1")).toMatchObject({ state: "TRIAGED", file: A, line: 5, rule: S7773 });
    expect(s.ledger.items("queued").map((i) => i.key)).toEqual(["K1"]);
    expect(steps(s.logger, "triage")[0]?.msg).toBe("SAFE in 5 ms, 50 output tokens: mechanical");
    expect(steps(s.logger, "triage")[0]?.job).toBe("K1");
    expect(steps(s.logger, "scan")[0]?.msg).toMatch(/^scan done: seen 1, queued 1, recovered 0, skipped none, deferred none, 1 triage call\(s\) in \d+\.\d s$/);
    expect(s.inputs[0]).toContain(`Rule name: Name of ${S7773}`);
    expect(s.inputs[0]).toContain(">  5 | const a.ts5");
  });

  it("makes a SAFE verdict over the line cap a too-large skip (amendment 17), and keeps one at the cap", async () => {
    const s = setup({
      fixable: [rawIssue("K1", A, 5), rawIssue("K2", B, 5)],
      ask: modelReplies('{"verdict":"SAFE","reason":"big","est_lines":20}', '{"verdict":"SAFE","reason":"fits","est_lines":19}'),
    });
    const summary = await scan(s.deps);
    expect(s.store.get("K1")).toMatchObject({ state: "SKIPPED", reason: "too-large" });
    expect(s.store.get("K2")?.state).toBe("TRIAGED");
    expect(summary).toMatchObject({ queued: 1, skipped: { "too-large": 1 } });
    expect(s.ledger.items().map((i) => i.key)).toEqual(["K2"]);
  });

  it("records a SKIP verdict with the model's reason", async () => {
    const s = setup({
      fixable: [rawIssue("K1", A, 5)],
      ask: modelReplies('{"verdict":"SKIP","reason":"changes behaviour","est_lines":0}'),
    });
    const summary = await scan(s.deps);
    expect(s.store.get("K1")).toMatchObject({ state: "SKIPPED", reason: "triage: changes behaviour" });
    expect(summary).toMatchObject({ queued: 0, skipped: { "triage-skip": 1 } });
    expect(s.ledger.items()).toEqual([]);
  });

  it("records malformed JSON, a wrong type and an extra key as triage-invalid", async () => {
    const s = setup({
      fixable: [rawIssue("K1", A, 5), rawIssue("K2", B, 5), rawIssue("K3", C, 5), rawIssue("K4", D, 5)],
      ask: modelReplies(
        "Sure! It is safe.",
        '{"verdict":"SAFE","reason":"x","est_lines":"1"}',
        '{"verdict":"SAFE","reason":"x","est_lines":1,"extra":true}',
        '{"verdict":"MAYBE","reason":"x","est_lines":1}',
      ),
    });
    const summary = await scan(s.deps);
    for (const key of ["K1", "K2", "K3", "K4"]) expect(s.store.get(key)).toMatchObject({ state: "SKIPPED", reason: "triage-invalid" });
    expect(summary).toMatchObject({ queued: 0, skipped: { "triage-invalid": 4 } });
    expect(steps(s.logger, "triage")[0]?.msg).toContain("invalid answer: not valid JSON");
  });

  it("rejects an array, a negative or fractional est_lines, and a non-text reason", async () => {
    const s = setup({
      fixable: [rawIssue("K1", A, 5), rawIssue("K2", B, 5), rawIssue("K3", C, 5), rawIssue("K4", D, 5)],
      ask: modelReplies(
        "[1,2,3]",
        '{"verdict":"SAFE","reason":"x","est_lines":-1}',
        '{"verdict":"SAFE","reason":"x","est_lines":1.5}',
        '{"verdict":"SAFE","reason":7,"est_lines":1}',
      ),
    });
    expect((await scan(s.deps))?.skipped).toEqual({ "triage-invalid": 4 });
  });

  it("leaves the job in DISCOVERED when the model is unreachable, stops triaging, and tries again next scan", async () => {
    const down = functionModel({ id: "local", respond: () => new Error("the endpoint is unreachable") });
    const s = setup({ fixable: [rawIssue("K1", A, 5), rawIssue("K2", B, 5), rawIssue("K3", C, 5)], ask: createModelPort(down) });
    const summary = await scan(s.deps);
    expect(down.calls).toBe(1);
    expect(s.store.get("K1")?.state).toBe("DISCOVERED");
    expect(s.store.get("K2")).toBeUndefined();
    expect(summary).toMatchObject({ queued: 0, triageCalls: 1, deferred: { "model-down": 2 } });
    const incident = steps(s.logger, "incident");
    expect(incident).toHaveLength(1);
    expect(incident[0]?.msg).toContain("model unreachable while triaging");

    const next = await scan({ ...s.deps, ask: fakeAsk(s.inputs) });
    expect(next).toMatchObject({ queued: 3, triageCalls: 3 });
    expect(s.store.get("K1")?.state).toBe("TRIAGED");
  });

  it("treats a model time-out the same way", async () => {
    const slow = functionModel({ id: "local", respond: () => new Error("request timed out after 900000 ms") });
    const s = setup({ fixable: [rawIssue("K1", A, 5), rawIssue("K2", B, 5)], ask: createModelPort(slow) });
    await scan(s.deps);
    expect(s.store.get("K1")?.state).toBe("DISCOVERED");
    expect(steps(s.logger, "incident")[0]?.msg).toContain("model timeout while triaging");
  });

  it("logs a warn when an answer used more than 500 output tokens, and not at 500", async () => {
    const heavy = setup({
      fixable: [rawIssue("K1", A, 5)],
      ask: createModelPort(localModel({ content: SAFE, usage: { outputTokens: 600 } })),
    });
    await scan(heavy.deps);
    expect(steps(heavy.logger, "warn")).toHaveLength(1);
    expect(steps(heavy.logger, "warn")[0]?.msg).toContain("600 output tokens");
    expect(heavy.store.get("K1")?.state).toBe("TRIAGED");

    const normal = setup({ fixable: [rawIssue("K1", A, 5)], ask: createModelPort(localModel({ content: SAFE, usage: { outputTokens: 500 } })) });
    await scan(normal.deps);
    expect(steps(normal.logger, "warn")).toHaveLength(0);
  });
});

describe("scan: ordering and filters", () => {
  it("takes the allowlist's order, then file, then line", async () => {
    const s = setup({
      fixable: [
        rawIssue("T1", B, 5, PREFER_TEMPLATE),
        rawIssue("P1", D, 5, S7773),
        rawIssue("P2", A, 9, S7773),
        rawIssue("P3", A, 3, S7773),
        rawIssue("E1", C, 5, NO_ELSE_RETURN),
      ],
    });
    await scan(s.deps);
    const files = s.inputs.map((input) => /File: (\S+)/.exec(input)?.[1]);
    expect(files).toEqual([A, D, B, C]);
    expect(s.store.get("P3")?.state).toBe("TRIAGED");
    expect(s.store.get("P2")).toBeUndefined();
  });

  it("file-busy: two issues in one file give one queued job and one deferred issue, not recorded", async () => {
    const s = setup({ fixable: [rawIssue("K1", A, 5), rawIssue("K2", A, 9)] });
    const summary = await scan(s.deps);
    expect(summary).toMatchObject({ queued: 1, deferred: { "file-busy": 1 }, skipped: {} });
    expect(s.store.get("K1")?.state).toBe("TRIAGED");
    expect(s.store.get("K2")).toBeUndefined();
    expect(s.ledger.items()).toHaveLength(1);
    expect(s.runner.lines().filter((line) => line.startsWith("git show"))).toHaveLength(1);
  });

  it("defers an issue whose file already has a live job from an earlier scan", async () => {
    const s = setup({ fixable: [rawIssue("K2", A, 9)] });
    s.store.upsert({ key: "K1", rule: S7773, file: A, line: 5, message: "m" });
    s.store.setState("K1", "TRIAGED");
    s.ledger.enqueue("K1", { key: "K1" });
    const summary = await scan(s.deps);
    expect(summary).toMatchObject({ queued: 0, deferred: { "file-busy": 1 } });
    expect(s.inputs).toEqual([]);
  });

  it("records a permanent skip once, as upsert then SKIPPED with the reason", async () => {
    const s = setup({
      fixable: [rawIssue("K1", "config/x.ts", 5), rawIssue("K2", "src/main/lonely.ts", 5), rawIssue("K3", A, 5, S7773, "Prefer `Number.isNaN` over `isNaN`.")],
      files: { ...repoWith(A), "src/main/lonely.ts": sourceText("l"), "config/x.ts": sourceText("c"), "config/x.test.ts": "" },
    });
    const first = await scan(s.deps);
    expect(first?.skipped).toEqual({ "protected-path": 1, "no-test-file": 1, "isnan-isfinite": 1 });
    expect(s.store.get("K1")).toMatchObject({ state: "SKIPPED", reason: "protected-path" });
    expect(s.store.get("K2")).toMatchObject({ state: "SKIPPED", reason: "no-test-file" });
    expect(s.store.get("K3")).toMatchObject({ state: "SKIPPED", reason: "isnan-isfinite" });
    expect(s.inputs).toEqual([]);
    const second = await scan(s.deps);
    expect(second).toMatchObject({ skipped: {}, deferred: { "already-attempted": 3 } });
    expect(s.store.list()).toHaveLength(3);
  });

  it("defers a stale line without recording it, including when git cannot show the file", async () => {
    const s = setup({
      fixable: [rawIssue("K1", A, 99), rawIssue("K2", B, 5)],
      git: (line) => (line === `git show origin/master:${B}` ? { code: 128, stderr: "fatal" } : undefined),
    });
    const summary = await scan(s.deps);
    expect(summary).toMatchObject({ queued: 0, deferred: { "stale-line": 2 }, triageCalls: 0 });
    expect(s.store.list()).toEqual([]);
  });
});

describe("scan: limits", () => {
  const four = [rawIssue("K1", A, 5), rawIssue("K2", B, 5), rawIssue("K3", C, 5), rawIssue("K4", D, 5)];

  it("makes at most triagePerScan model calls", async () => {
    const s = setup({ fixable: four, config: { triagePerScan: 2, maxQueued: 10 } });
    const summary = await scan(s.deps);
    expect(summary).toMatchObject({ queued: 2, triageCalls: 2, deferred: { "triage-limit": 2 } });
    expect(s.inputs).toHaveLength(2);
    expect(s.store.get("K3")).toBeUndefined();
    // The next scan carries on with the rest.
    const next = await scan(s.deps);
    expect(next).toMatchObject({ queued: 2, deferred: { "already-attempted": 2 } });
  });

  it("stops triaging once the queue holds maxQueued items, counting items already there", async () => {
    const s = setup({ fixable: four, config: { triagePerScan: 12, maxQueued: 2 } });
    const summary = await scan(s.deps);
    expect(summary).toMatchObject({ queued: 2, triageCalls: 2, deferred: { "queue-full": 2 } });
    const later = await scan(s.deps);
    expect(later).toMatchObject({ queued: 0, triageCalls: 0, deferred: { "queue-full": 2, "already-attempted": 2 } });
  });

  it("skips filtered issues without spending the triage budget", async () => {
    const s = setup({
      fixable: [rawIssue("K0", "config/x.ts", 5), ...four],
      config: { triagePerScan: 1 },
      files: { ...repoWith(A, B, C, D), "config/x.ts": "", "config/x.test.ts": "" },
    });
    const summary = await scan(s.deps);
    expect(summary).toMatchObject({ queued: 1, triageCalls: 1, skipped: { "protected-path": 1 } });
  });
});

describe("scan: re-running", () => {
  it("never duplicates a job: a second scan on the same issues triages and queues nothing", async () => {
    const s = setup({ fixable: [rawIssue("K1", A, 5), rawIssue("K2", B, 5)] });
    await scan(s.deps);
    const again = await scan(s.deps);
    expect(again).toMatchObject({ queued: 0, triageCalls: 0, deferred: { "already-attempted": 2 } });
    expect(s.inputs).toHaveLength(2);
    expect(s.store.list()).toHaveLength(2);
    expect(s.ledger.items()).toHaveLength(2);
  });

  it("gives the same result on fresh stores", async () => {
    const summaries = [];
    for (let run = 0; run < 2; run += 1) {
      const s = setup({ fixable: [rawIssue("K1", A, 5)] });
      summaries.push({ ...(await scan(s.deps)), triageMs: 0 });
      expect(s.store.list().map((j) => j.state)).toEqual(["TRIAGED"]);
    }
    expect(summaries[0]).toEqual(summaries[1]);
  });

  it("never revives a SKIPPED or an ABANDONED job", async () => {
    const s = setup({ fixable: [rawIssue("K1", A, 5), rawIssue("K2", B, 5)] });
    s.store.upsert({ key: "K1", rule: S7773, file: A, line: 5, message: "m" });
    s.store.setState("K1", "SKIPPED", { reason: "triage: no" });
    s.store.upsert({ key: "K2", rule: S7773, file: B, line: 5, message: "m" });
    s.store.setState("K2", "ABANDONED", { reason: "checks failed" });
    const summary = await scan(s.deps);
    expect(summary).toMatchObject({ queued: 0, deferred: { "already-attempted": 2 } });
    expect(s.store.get("K1")).toMatchObject({ state: "SKIPPED", reason: "triage: no" });
    expect(s.store.get("K2")).toMatchObject({ state: "ABANDONED", reason: "checks failed" });
    expect(s.inputs).toEqual([]);
    expect(s.ledger.items()).toEqual([]);
  });

  it("triages again a job left in DISCOVERED by a crash", async () => {
    const s = setup({ fixable: [rawIssue("K1", A, 5)] });
    s.store.upsert({ key: "K1", rule: S7773, file: A, line: 5, message: "old message" });
    const summary = await scan(s.deps);
    expect(summary).toMatchObject({ queued: 1, triageCalls: 1 });
    expect(s.store.get("K1")).toMatchObject({ state: "TRIAGED", message: "Prefer the `Number` namespace function over the global one." });
  });

  it("puts a TRIAGED job that is missing from the queue back (amendment 7), once", async () => {
    const s = setup();
    s.store.upsert({ key: "K1", rule: S7773, file: A, line: 5, message: "m" });
    s.store.setState("K1", "TRIAGED");
    const first = await scan(s.deps);
    expect(first).toMatchObject({ recovered: 1, queued: 0 });
    expect(s.ledger.items("queued").map((i) => i.key)).toEqual(["K1"]);
    expect(steps(s.logger, "recover")[0]?.msg).toBe("1 TRIAGED job(s) put back in the queue");
    const second = await scan(s.deps);
    expect(second?.recovered).toBe(0);
    expect(s.ledger.items()).toHaveLength(1);
  });
});

describe("scan: report-only rules", () => {
  const refused = [rawIssue("R1", A, 5, S9383), rawIssue("R2", B, 5, S9383), rawIssue("R3", C, 5, S2699)];

  it("records each as SKIPPED with refused-rule, without the model, and only once", async () => {
    const s = setup({ refused, files: {} });
    const first = await scan(s.deps);
    expect(first).toMatchObject({ seen: 3, queued: 0, skipped: { "refused-rule": 3 }, triageCalls: 0 });
    for (const key of ["R1", "R2", "R3"]) expect(s.store.get(key)).toMatchObject({ state: "SKIPPED", reason: "refused-rule" });
    const second = await scan(s.deps);
    expect(second).toMatchObject({ skipped: {}, deferred: { "already-attempted": 3 } });
    expect(s.store.list()).toHaveLength(3);
    expect(s.inputs).toEqual([]);
  });

  it("asks SonarQube for the report-only rules separately from the allowlist", async () => {
    const s = setup({ refused, files: {} });
    await scan(s.deps);
    const rules = s.fetch.calls.map((call) => new URL(call.url).searchParams.get("rules"));
    expect(rules).toEqual([s.config.allowlist.join(","), s.config.reportOnlyRules.join(",")]);
  });
});

describe("scan: git and overlap", () => {
  it("fetches the base branch once, lists its files once, and runs every command in the target dir", async () => {
    const s = setup({ fixable: [rawIssue("K1", A, 5), rawIssue("K2", B, 5)] });
    await scan(s.deps);
    expect(s.runner.lines().slice(0, 2)).toEqual(["git fetch origin master", "git -c core.quotePath=false ls-tree -r --name-only origin/master"]);
    expect(s.runner.lines().filter((line) => line.includes("fetch"))).toHaveLength(1);
    expect(s.runner.lines().filter((line) => line.includes("ls-tree"))).toHaveLength(1);
    expect(s.runner.calls.every((call) => call.options.cwd === s.config.targetDir)).toBe(true);
    expect(s.runner.lines()).toContain(`git show origin/master:${A}`);
  });

  it("returns at once when a scan is still running", async () => {
    const s = setup({ fixable: [rawIssue("K1", A, 5)] });
    const first = scan(s.deps);
    const second = await scan(s.deps);
    expect(second).toBeUndefined();
    expect(steps(s.logger, "scan")[0]?.msg).toBe("scan skipped: the previous scan is still running");
    expect(await first).toMatchObject({ queued: 1 });
    expect(s.runner.lines().filter((line) => line.includes("fetch"))).toHaveLength(1);
    expect(s.gate.busy).toBe(false);
    expect(await scan(s.deps)).toBeDefined();
  });

  it("reports a failed git command and lets the next scan run", async () => {
    const cases: Array<[Reply, RegExp]> = [
      [{ code: 1, stderr: "fatal: no network" }, /git fetch origin master exited 1: fatal: no network/],
      [{ status: "timeout", timeoutMs: 5 }, /git fetch origin master timed out after 5 ms/],
      [{ status: "spawn-error", message: "git is missing" }, /git fetch origin master git is missing/],
    ];
    for (const [reply, message] of cases) {
      const s = setup({ git: (line) => (line === "git fetch origin master" ? reply : undefined) });
      await expect(scan(s.deps)).rejects.toThrow(message);
      expect(s.gate.busy).toBe(false);
    }
  });

  it("reports a failed ls-tree", async () => {
    const s = setup({ git: (line) => (line.includes("ls-tree") ? { code: 128, stderr: "fatal: not a tree" } : undefined) });
    await expect(scan(s.deps)).rejects.toThrow(/exited 128: fatal: not a tree/);
  });
});

describe("scan: S7773 parseInt/parseFloat is safe by code", () => {
  it("queues a plain parseInt or parseFloat issue with no model call, and logs source rule", async () => {
    const s = setup({ fixable: [rawIssue("K1", A, 5, S7773, PARSE_MESSAGE), rawIssue("K2", B, 5, S7773, "Prefer `Number.parseFloat` over `parseFloat`.")] });
    const summary = await scan(s.deps);
    expect(summary).toMatchObject({ queued: 2, triageCalls: 0 });
    expect(s.inputs).toEqual([]);
    expect(s.store.get("K1")?.state).toBe("TRIAGED");
    expect(s.ledger.items("queued")).toHaveLength(2);
    expect(steps(s.logger, "triage")[0]).toMatchObject({ job: "K1", data: { verdict: "SAFE", est_lines: 1, source: "rule" } });
  });

  it("does not spend the triage budget, but still stops at a full queue", async () => {
    const s = setup({
      config: { triagePerScan: 1, maxQueued: 2 },
      fixable: [rawIssue("K1", A, 5, S7773, PARSE_MESSAGE), rawIssue("K2", B, 5, S7773, PARSE_MESSAGE), rawIssue("K3", C, 5, S7773, PARSE_MESSAGE)],
    });
    expect(await scan(s.deps)).toMatchObject({ queued: 2, triageCalls: 0, deferred: { "queue-full": 1 } });
  });

  it("leaves isNaN and isFinite out, and still sends other S7773 messages to the model", async () => {
    const s = setup({
      fixable: [rawIssue("K1", A, 5, S7773, "Prefer `Number.isNaN` over `isNaN`."), rawIssue("K2", B, 5, S7773, "Use the namespace function.")],
    });
    expect(await scan(s.deps)).toMatchObject({ queued: 1, triageCalls: 1, skipped: { "isnan-isfinite": 1 } });
  });

  it("treats a reason longer than 200 characters as an invalid answer", async () => {
    const long = JSON.stringify({ verdict: "SAFE", reason: "x".repeat(201), est_lines: 1 });
    const ok = JSON.stringify({ verdict: "SAFE", reason: "x".repeat(200), est_lines: 1 });
    const s = setup({ fixable: [rawIssue("K1", A, 5), rawIssue("K2", B, 5)], ask: modelReplies(long, ok) });
    expect(await scan(s.deps)).toMatchObject({ queued: 1, skipped: { "triage-invalid": 1 } });
  });
});

describe("createScout", () => {
  it("is a hook that runs one scan per call and never two at once", async () => {
    const s = setup({ fixable: [rawIssue("K1", A, 5)] });
    const hook = createScout({ sonar: s.deps.sonar, run: s.deps.run, ask: s.deps.ask, prompt: "p" });
    const ctx = { config: s.config, logger: s.logger, store: s.store, ledger: s.ledger };
    const first = hook(ctx);
    await hook(ctx);
    await first;
    expect(steps(s.logger, "scan").map((e) => e.msg.slice(0, 18))).toEqual(["scan skipped: the ", "scan done: seen 1,"]);
    expect(s.ledger.items("queued")).toHaveLength(1);
    await hook(ctx);
    expect(steps(s.logger, "scan")).toHaveLength(3);
  });
});
