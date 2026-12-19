import { runMain } from "./bootstrap.ts";

const stop = new AbortController();
process.once("SIGINT", () => stop.abort());
process.once("SIGTERM", () => stop.abort());
process.exitCode = await runMain(process.argv.slice(2), {
  cwd: process.cwd(),
  stderr: (line) => console.error(line),
  signal: stop.signal,
});
