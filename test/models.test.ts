import { functionModel } from "@future-agi/omega-core/testing";
import { describe, expect, it } from "vitest";
import { askJson, createLocalProvider, createModelPort, withModelLock } from "../src/models.ts";
import type { AskResult, JsonAgent } from "../src/models.ts";
import { localModel } from "./helpers/scoutKit.ts";
import { tempConfig } from "./helpers/project.ts";

const AGENT: JsonAgent = {
  name: "t",
  instructions: "answer",
  schema: { type: "object", properties: { n: { type: "integer" } }, required: ["n"], additionalProperties: false },
};

function validate(raw: unknown): number | undefined {
  const n = (raw as { n?: unknown } | null)?.n;
  return typeof n === "number" ? n : undefined;
}

function failure<T>(result: AskResult<T>): { kind: string; detail: string } {
  if (result.ok) throw new Error("expected a failure");
  return result;
}

describe("createLocalProvider", () => {
  it("builds a provider with id local from the config", () => {
    expect(createLocalProvider(tempConfig().model).id).toBe("local");
  });
});

describe("askJson", () => {
  it("returns the validated value with the output tokens and the time", async () => {
    const provider = localModel({ content: '{"n":7}', usage: { outputTokens: 55 } });
    const result = await askJson(provider, AGENT, "go", validate);
    expect(result).toMatchObject({ ok: true, value: 7, outputTokens: 55 });
    expect(result.ok && result.ms).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(provider.requests[0])).toContain("answer");
  });

  it("counts no tokens when the model reports none", async () => {
    const result = await askJson(localModel('{"n":1}'), AGENT, "go", validate);
    expect(result).toMatchObject({ ok: true, outputTokens: 0 });
  });

  it("uses the provider's own id, whatever it is", async () => {
    const provider = functionModel({ id: "elsewhere", respond: () => '{"n":2}' });
    expect(await askJson(provider, AGENT, "go", validate)).toMatchObject({ ok: true, value: 2 });
  });

  it("calls an answer that is not JSON, or has the wrong shape, invalid", async () => {
    const notJson = failure(await askJson(localModel("sure, here you go"), AGENT, "go", validate));
    expect(notJson.kind).toBe("invalid");
    expect(notJson.detail).toContain("not valid JSON");
    const wrong = failure(await askJson(localModel('{"n":"7"}'), AGENT, "go", validate));
    expect(wrong).toMatchObject({ kind: "invalid" });
    expect(wrong.detail).toContain("does not match the schema");
  });

  it("calls an answer that is not text invalid", async () => {
    const provider = localModel({ content: [{ type: "text", text: '{"n":1}' }] });
    expect(failure(await askJson(provider, AGENT, "go", validate)).detail).toBe("the answer is not text");
  });

  it("calls a refused connection unreachable and a slow one a timeout, without throwing", async () => {
    const down = functionModel({ id: "local", respond: () => new Error("the endpoint is unreachable") });
    expect(failure(await askJson(down, AGENT, "go", validate))).toMatchObject({ kind: "unreachable" });
    const slow = functionModel({ id: "local", respond: () => new Error("request timed out after 900000 ms") });
    expect(failure(await askJson(slow, AGENT, "go", validate))).toMatchObject({ kind: "timeout" });
    const named = functionModel({
      id: "local",
      respond: () => {
        const error = new Error("no answer");
        error.name = "AbortError";
        return error;
      },
    });
    expect(failure(await askJson(named, AGENT, "go", validate)).kind).toBe("timeout");
  });

  it("describes a failure that is not an Error", async () => {
    const odd = functionModel({
      id: "local",
      respond: () => {
        throw "boom";
      },
    });
    const result = failure(await askJson(odd, AGENT, "go", validate));
    expect(result.kind).toBe("unreachable");
    expect(result.detail).toContain("boom");
  });
});

describe("withModelLock", () => {
  it("runs calls one at a time, in the order they were made", async () => {
    const log: string[] = [];
    function job(name: string, ms: number) {
      return withModelLock(async () => {
        log.push(`start ${name}`);
        await new Promise((resolve) => setTimeout(resolve, ms));
        log.push(`end ${name}`);
        return name;
      });
    }
    const results = await Promise.all([job("a", 20), job("b", 1), job("c", 1)]);
    expect(results).toEqual(["a", "b", "c"]);
    expect(log).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
  });

  it("passes a failure to its caller and still lets the next call run", async () => {
    const failing = withModelLock(() => Promise.reject(new Error("model fell over")));
    const next = withModelLock(() => Promise.resolve("fine"));
    await expect(failing).rejects.toThrow("model fell over");
    expect(await next).toBe("fine");
  });
});

describe("createModelPort", () => {
  it("holds the model lock around every ask", async () => {
    let running = 0;
    let peak = 0;
    const provider = functionModel({
      id: "local",
      respond: async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running -= 1;
        return '{"n":3}';
      },
    });
    const ask = createModelPort(provider);
    const results = await Promise.all([ask(AGENT, "1", validate), ask(AGENT, "2", validate), ask(AGENT, "3", validate)]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(peak).toBe(1);
  });
});
