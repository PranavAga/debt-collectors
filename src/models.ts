import { chatCompletionsModel, runAgent, structuredOutput } from "@future-agi/omega-core";
import type { JsonObject, ModelProvider } from "@future-agi/omega-core";
import type { NightConfig } from "./config.ts";

export const LOCAL_PROVIDER_ID = "local";

/** An agent that must answer in JSON. `askJson` adds the model, so the agent always names this provider. */
export type JsonAgent = { name: string; instructions: string; schema: JsonObject };

/** Returns the typed value, or `undefined` when `raw` is not exactly the expected shape. */
export type Validate<T> = (raw: unknown) => T | undefined;

export type AskFailure = "invalid" | "unreachable" | "timeout";

export type AskResult<T> =
  | { ok: true; value: T; outputTokens: number; ms: number }
  | { ok: false; kind: AskFailure; detail: string };

/** The port the crew's agents ask through: the model lock is already applied. */
export type AskJson = <T>(agent: JsonAgent, input: string, validate: Validate<T>) => Promise<AskResult<T>>;

/**
 * The local model (Ollama's OpenAI-compatible endpoint). Thinking is off, and the agent's schema is
 * sent as `response_format` (`nativeStructuredOutput`, which is off by default for a custom URL).
 * The timeout is long on purpose: a call can wait behind a running Tirion fix.
 */
export function createLocalProvider(model: NightConfig["model"]): ModelProvider {
  return chatCompletionsModel({
    id: LOCAL_PROVIDER_ID,
    baseUrl: model.baseUrl,
    model: model.model,
    reasoningEffort: "none",
    timeoutMs: model.timeoutMs,
    nativeStructuredOutput: true,
  });
}

let lockTail: Promise<unknown> = Promise.resolve();

/** Runs `fn` after every earlier call has settled, so one crew step at a time uses the model. */
export function withModelLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = lockTail.then(() => fn());
  lockTail = run.catch(() => undefined);
  return run;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function classify(error: unknown): "timeout" | "unreachable" {
  const name = error instanceof Error ? error.name : "";
  const text = `${name} ${describeError(error)}`.toLowerCase();
  return text.includes("timeout") || text.includes("timed out") || text.includes("abort") ? "timeout" : "unreachable";
}

async function callModel(provider: ModelProvider, agent: JsonAgent, input: string): Promise<{ content: unknown; outputTokens: number }> {
  const output = await runAgent(
    { name: agent.name, instructions: agent.instructions, model: provider.id, output: structuredOutput(agent.schema) },
    input,
    { providers: [provider], maxTurns: 1 },
  );
  return { content: output.content, outputTokens: output.usage?.outputTokens ?? 0 };
}

function parse<T>(content: unknown, validate: Validate<T>): { value: T } | { detail: string } {
  if (typeof content !== "string") return { detail: "the answer is not text" };
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    return { detail: `not valid JSON: ${content.slice(0, 200)}` };
  }
  const value = validate(raw);
  return value === undefined ? { detail: `does not match the schema: ${content.slice(0, 200)}` } : { value };
}

/**
 * One model call with the agent's schema forced. It never throws for model trouble: a bad answer is
 * `invalid`, a refused connection or an HTTP error `unreachable`, a time-out `timeout`. The answer is
 * checked by `validate` whatever the endpoint promised.
 */
export async function askJson<T>(provider: ModelProvider, agent: JsonAgent, input: string, validate: Validate<T>): Promise<AskResult<T>> {
  const started = Date.now();
  let reply: { content: unknown; outputTokens: number };
  try {
    reply = await callModel(provider, agent, input);
  } catch (error) {
    return { ok: false, kind: classify(error), detail: describeError(error) };
  }
  const parsed = parse(reply.content, validate);
  if ("detail" in parsed) return { ok: false, kind: "invalid", detail: parsed.detail };
  return { ok: true, value: parsed.value, outputTokens: reply.outputTokens, ms: Date.now() - started };
}

/** `askJson` on `provider`, behind the model lock. */
export function createModelPort(provider: ModelProvider): AskJson {
  return (agent, input, validate) => withModelLock(() => askJson(provider, agent, input, validate));
}
