import { z } from "zod";
import { runStatusSchema } from "./run.ts";
import { workflowSchema } from "./workflow.ts";

export const liveRunsInput = z.object({ runId: z.string().uuid().optional() });
const liveRun = z.object({
  id: z.string().uuid(), workflowId: z.string(), title: z.string(),
  agentId: z.string(), agentTitle: z.string().optional(), host: z.string().optional(),
  shared: z.boolean(), local: z.boolean(), leased: z.boolean(), resumable: z.boolean(),
  status: runStatusSchema, stepId: z.string(), step: z.string(), updatedAt: z.string(),
  state: z.enum(["Running", "Judging", "Awaiting approval", "Interrupted", "Ready for handoff",
    "Handoff requested", "Pausing", "Paused", "Error"]),
  progress: z.string(),
});
export const liveRunsSchema = z.object({
  redis: z.enum(["connected", "offline", "unconfigured"]),
  runs: z.array(liveRun),
  // Only the selected run includes its original graph.
  workflow: workflowSchema.optional(),
});
export type LiveRun = z.output<typeof liveRun>;
export type LiveRunsResult = z.output<typeof liveRunsSchema>;
