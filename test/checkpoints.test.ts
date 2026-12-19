import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import { openCheckpointStore } from "../src/checkpoints.ts";
import { onCleanup, tempDir } from "./helpers/project.ts";

function checkpoint(superstep: number): AgentWorkflowCheckpoint {
  return {
    id: `c${superstep}`,
    phase: "after_superstep",
    superstep,
    createdAt: "2026-12-19T22:00:00.000Z",
    completedNodeIds: ["input"],
    scheduledNodeIds: [],
    matchedEdgeIds: [],
    nextNodeIds: ["fix"],
    state: { input: { key: "K1" } },
  };
}

describe("openCheckpointStore", () => {
  it("keeps the latest checkpoint of each run, across a reopen", () => {
    const path = join(tempDir(), "nested", "checkpoints.sqlite");
    const first = openCheckpointStore(path);
    expect(first.load("job-K1-a1")).toBeUndefined();
    first.save("job-K1-a1", checkpoint(0));
    first.save("job-K1-a1", checkpoint(1));
    first.save("job-K1-a2", checkpoint(5));
    first.close();
    first.close();
    const second = openCheckpointStore(path);
    onCleanup(() => {
      second.close();
    });
    expect(second.load("job-K1-a1")).toEqual(checkpoint(1));
    expect(second.load("job-K1-a2")?.superstep).toBe(5);
  });
});
