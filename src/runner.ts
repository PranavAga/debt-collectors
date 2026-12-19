import {
  AgentWorkflowRunner,
  OmegaRuntime,
  requireToolJournal,
  toolJournalSource,
} from "@future-agi/omega-core";
import type {
  AgentWorkflow,
  AgentWorkflowRunOutput,
  JsonObject,
  SqliteOmegaDurableTaskJournalStore,
  ToolRegistry,
} from "@future-agi/omega-core";
import type { CheckpointStore } from "./checkpoints.ts";
import type { Logger } from "./log.ts";
import type { Job } from "./state.ts";

/** The text a refused (non-idempotent) tool's step error contains after a kill (amendment, spike of 19 Dec). */
export const INDETERMINATE_MARKER = "is started; its external effect is indeterminate";

export type JobRunnerOptions = {
  journalStore: SqliteOmegaDurableTaskJournalStore;
  checkpoints: CheckpointStore;
  tools: ToolRegistry;
  workflow: AgentWorkflow;
  logger: Logger;
};

export type JobRunner = {
  /** Where the tool journal came from (`explicit` when the runner passes its own); logged at start. */
  journalSource: string;
  /** Resumes the attempt's saved checkpoint when there is one, else starts the workflow. */
  runOrResume(job: RunnableJob, signal?: AbortSignal): Promise<AgentWorkflowRunOutput>;
};

/** What the runner needs to know of a job. `state` is optional: only a job in `RETRY` changes the run id. */
export type RunnableJob = Pick<Job, "key" | "attempt"> & { state?: Job["state"] };

/**
 * The journal run id and the checkpoint key of one fix attempt (amendment 3). Attempt 0 means "not
 * started yet", so a1. A job in `RETRY` is about to start the next attempt (a remote retry), so its run is
 * `a<attempt + 1>`: a new lineage, never a replay of the attempt that was rejected.
 */
export function runIdFor(job: RunnableJob): string {
  const attempt = job.state === "RETRY" ? job.attempt + 1 : Math.max(job.attempt, 1);
  return `job-${job.key}-a${attempt}`;
}

/**
 * True when a resume refused a step because a non-idempotent tool was killed mid-run: the run is
 * `failed` and a step's error says its external effect is indeterminate. The caller must look at the
 * real state (`gh pr view`, `git ls-remote`) before it retries. In M5 every tool is idempotent.
 */
export function isIndeterminate(result: Pick<AgentWorkflowRunOutput, "status" | "steps">): boolean {
  if (result.status !== "failed") return false;
  return result.steps.some((step) => step.error?.includes(INDETERMINATE_MARKER) === true);
}

/**
 * The job runner. Each fix attempt is its own workflow run with its own journal run id, so attempt 2
 * never replays attempt 1's journal (amendment 3). Only a crash within an attempt resumes, from that
 * attempt's checkpoint. `requireToolJournal()` runs here, once per process, so a run without a journal
 * throws instead of running unprotected.
 */
export function createJobRunner(options: JobRunnerOptions): JobRunner {
  const { journalStore, checkpoints, workflow, logger } = options;
  requireToolJournal();
  const runtime = new OmegaRuntime({ tools: options.tools });

  function runnerFor(job: RunnableJob): AgentWorkflowRunner {
    const runId = runIdFor(job);
    return new AgentWorkflowRunner({
      runtime,
      // Never `journal: false`: it turns the journal off and hides the OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT warning.
      journal: { store: journalStore, runId },
      // Awaited by the runner, so the checkpoint is on disk before the next step starts.
      onEvent: (event) => {
        if (event.kind === "workflow.checkpointed" && event.checkpoint !== undefined) checkpoints.save(runId, event.checkpoint);
      },
    });
  }

  return {
    journalSource: toolJournalSource(runnerFor({ key: "probe", attempt: 1 })),
    async runOrResume(job, signal) {
      const runId = runIdFor(job);
      const saved = checkpoints.load(runId);
      const signalPart = signal === undefined ? {} : { signal };
      if (saved !== undefined && saved.phase !== "finished") {
        logger.event("runner", job.key, "resume", `resuming ${runId} from superstep ${saved.superstep}, next: ${saved.nextNodeIds.join(", ") || "(retry the failed step)"}`);
        const input = { input: saved.state["input"] as JsonObject, ...signalPart };
        return runnerFor(job).resume(workflow, input, { checkpoint: saved });
      }
      return runnerFor(job).run(workflow, { input: { key: job.key }, ...signalPart });
    },
  };
}
