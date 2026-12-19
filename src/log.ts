import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "./clock.ts";

export type LogData = Readonly<Record<string, unknown>>;

export type Logger = {
  readonly dir: string;
  /** One event: `run.log` gets `time · agent · job · step · message`, `run.jsonl` the same as JSON. */
  event(agent: string, job: string | undefined, step: string, msg: string, data?: LogData): void;
  heartbeat(data?: LogData): void;
  /** Later events are ignored. */
  close(): void;
};

export type LoggerOptions = { dir: string; clock: Clock };

const SEPARATOR = " · ";

/** Each run of line breaks, with the whitespace around it, becomes one space. A single linear pass. */
function oneLine(text: string): string {
  let out = "";
  let inBreak = false;
  for (const ch of text) {
    if (ch === "\r" || ch === "\n") {
      if (!inBreak) out = out.trimEnd();
      inBreak = true;
    } else if (!inBreak || ch.trim() !== "") {
      if (inBreak) out += " ";
      inBreak = false;
      out += ch;
    }
  }
  return inBreak ? `${out} ` : out;
}

/** Appends to `run.log` and `run.jsonl` in `dir`. Each line is written at once, so a kill loses nothing. */
export function createLogger({ dir, clock }: LoggerOptions): Logger {
  mkdirSync(dir, { recursive: true });
  const textPath = join(dir, "run.log");
  const jsonPath = join(dir, "run.jsonl");
  let closed = false;

  function event(agent: string, job: string | undefined, step: string, msg: string, data?: LogData): void {
    if (closed) return;
    const time = new Date(clock.now()).toISOString();
    const jobId = job ?? "-";
    const fields = [time, agent, jobId, step, oneLine(msg)];
    appendFileSync(textPath, `${fields.join(SEPARATOR)}\n`);
    const record = { time, agent, job: jobId, step, msg, ...(data === undefined ? {} : { data }) };
    appendFileSync(jsonPath, `${JSON.stringify(record)}\n`);
  }

  return {
    dir,
    event,
    heartbeat(data) {
      event("crew", undefined, "heartbeat", "alive", data);
    },
    close() {
      closed = true;
    },
  };
}
