import type { FetchFn } from "../../src/sonar.ts";

export type FetchCall = { url: string; headers: Record<string, string> };

/** What a fake request answers: a body (JSON-encoded unless it is a string), or an error for a network failure. */
export type FetchReply = { status?: number; body?: unknown } | Error;

export type FakeFetch = FetchFn & {
  readonly calls: FetchCall[];
  /** Every requested URL minus the host, in order. */
  paths(): string[];
};

function toResponse(reply: { status?: number; body?: unknown }): Response {
  const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? {});
  return new Response(text, { status: reply.status ?? 200 });
}

/** Records every request and answers with `answer(url, call)`. An unanswered request is a network failure. */
export function createFakeFetch(answer: (url: string, call: FetchCall) => FetchReply | undefined): FakeFetch {
  const calls: FetchCall[] = [];
  const fake: FetchFn = (url, init) => {
    const call: FetchCall = { url, headers: { ...init.headers } };
    calls.push(call);
    const reply = answer(url, call) ?? new Error(`unexpected request ${url}`);
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(toResponse(reply));
  };
  return Object.assign(fake, { calls, paths: () => calls.map((c) => c.url.replace(/^https?:\/\/[^/]+/, "")) });
}
