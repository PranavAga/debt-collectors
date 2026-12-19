import type { CommandRunner, RunOptions, RunResult } from "../../src/proc.ts";

export type Call = { cmd: string; args: readonly string[]; options: RunOptions };

/** What a fake command answers. A bare `{ stdout }` is an exit 0. */
export type Reply =
  | { code?: number; stdout?: string; stderr?: string }
  | { status: "timeout"; timeoutMs?: number }
  | { status: "spawn-error"; message?: string };

export type FakeRunner = CommandRunner & {
  readonly calls: Call[];
  /** Every call as one string, `git worktree list --porcelain`, in order. */
  lines(): string[];
};

function toResult(reply: Reply): RunResult {
  if ("status" in reply && reply.status === "timeout") {
    return { status: "timeout", timeoutMs: reply.timeoutMs ?? 1, stdout: "", stderr: "" };
  }
  if ("status" in reply) {
    return { status: "spawn-error", message: reply.message ?? "spawn failed", stdout: "", stderr: "" };
  }
  return { status: "exited", code: reply.code ?? 0, stdout: reply.stdout ?? "", stderr: reply.stderr ?? "" };
}

/** Records every call and answers with `answer(line, call)`; the default answer is an empty exit 0. */
export function createFakeRunner(answer: (line: string, call: Call) => Reply | undefined = () => undefined): FakeRunner {
  const calls: Call[] = [];
  const runner: CommandRunner = (cmd, args, options) => {
    const call: Call = { cmd, args: [...args], options };
    calls.push(call);
    return Promise.resolve(toResult(answer([cmd, ...args].join(" "), call) ?? {}));
  };
  return Object.assign(runner, { calls, lines: () => calls.map((c) => [c.cmd, ...c.args].join(" ")) });
}
