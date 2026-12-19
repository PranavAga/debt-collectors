import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach } from "vitest";
import { loadConfig } from "../../src/config.ts";
import type { ConfigOverrides, NightConfig } from "../../src/config.ts";

export const REAL_CONFIG = resolve(import.meta.dirname, "../../config/night.config.json");

const made: string[] = [];
const closers: Array<() => void> = [];

/** Runs `fn` after the test, before the temporary folders go (open SQLite files lock them on Windows). */
export function onCleanup(fn: () => void): void {
  closers.push(fn);
}

/** A fresh temporary folder, removed after the test. */
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-"));
  made.push(dir);
  return dir;
}

afterEach(() => {
  for (const close of closers.splice(0).reverse()) close();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The real config file, rooted in a temporary folder so every path stays inside it. */
export function tempConfig(overrides: ConfigOverrides = {}, root: string = tempDir()): NightConfig {
  return loadConfig(REAL_CONFIG, overrides, root);
}
