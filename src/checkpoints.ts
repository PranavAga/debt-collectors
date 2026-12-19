import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";

/** The latest workflow checkpoint of each run, keyed by run id (`job-<key>-a<N>`). */
export type CheckpointStore = {
  save(runId: string, checkpoint: AgentWorkflowCheckpoint): void;
  load(runId: string): AgentWorkflowCheckpoint | undefined;
  close(): void;
};

/** Opens (creating if needed) `.night/checkpoints.sqlite`. A save is one atomic upsert. */
export function openCheckpointStore(path: string, now: () => number = Date.now): CheckpointStore {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(
    "CREATE TABLE IF NOT EXISTS checkpoints (run_id TEXT PRIMARY KEY, checkpoint TEXT NOT NULL, updated_at INTEGER NOT NULL)",
  );
  return {
    save(runId, checkpoint) {
      db.prepare(
        `INSERT INTO checkpoints (run_id, checkpoint, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET checkpoint = excluded.checkpoint, updated_at = excluded.updated_at`,
      ).run(runId, JSON.stringify(checkpoint), now());
    },
    load(runId) {
      const row = db.prepare("SELECT checkpoint FROM checkpoints WHERE run_id = ?").get(runId);
      const text = row?.["checkpoint"];
      return typeof text === "string" ? (JSON.parse(text) as AgentWorkflowCheckpoint) : undefined;
    },
    close() {
      if (db.isOpen) db.close();
    },
  };
}
