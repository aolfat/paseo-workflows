import { defineRpc } from "@getpaseo/plugin";
import { liveRunsInput, liveRunsSchema } from "./live-runs.ts";
import { z } from "zod";
import { handoffInput, resumeInput, sharedRunInfoSchema, checkpointReplySchema, historyLogSchema, historyPageSchema, pendingRunsInput, pendingRunsSchema, retryDecisionSchema, runOptionsSchema, runSummarySchema } from "./run.ts";
import { workflowSchema } from "./workflow.ts";
import { versionNumber, workflowRevision, workflowVersionSchema, workflowVersionsSchema } from "./versions.ts";
import { directoryInput, directoryResult } from "./people.ts";

export const searchApprovers = defineRpc({
  name: "approvals.search", input: directoryInput, output: directoryResult,
});
const agentInput = z.object({ agentId: z.string().min(1).max(128) });
export const verifyCredentials = defineRpc({
  name: "credentials.verify",
  input: z.object({ envFile: z.string().trim().min(1).max(4096) }),
  output: z.object({ daemonOverride: z.boolean() }),
});
const listedWorkflow = workflowSchema.safeExtend({ revision: workflowRevision });
export const listWorkflows = defineRpc({
  name: "workflows.list", input: z.object({}), output: z.array(listedWorkflow),
});
export const saveWorkflow = defineRpc({
  name: "workflows.save",
  input: z.object({ workflow: workflowSchema, previous: workflowSchema.nullable() }),
  output: listedWorkflow,
});
export const deleteWorkflow = defineRpc({
  name: "workflows.delete",
  input: z.object({ previous: workflowSchema, confirmed: z.literal(true) }),
  output: z.object({ id: z.string() }),
});
const versionTarget = z.object({ workflowId: z.string().min(1).max(100) });
export const listWorkflowVersions = defineRpc({
  name: "versions.list", input: versionTarget, output: workflowVersionsSchema,
});
export const getWorkflowVersion = defineRpc({
  name: "versions.get", input: versionTarget.extend({ version: versionNumber }), output: workflowVersionSchema,
});
export const restoreWorkflowVersion = defineRpc({
  name: "versions.restore",
  input: getWorkflowVersion.input.extend({ revision: workflowRevision, confirmed: z.literal(true) }),
  output: listedWorkflow,
});
export const startWorkflow = defineRpc({
  name: "runs.start", input: runOptionsSchema.extend({ revision: workflowRevision }), output: runSummarySchema,
});
export const getRun = defineRpc({
  name: "runs.get", input: agentInput, output: runSummarySchema.nullable(),
});
export const listPendingRuns = defineRpc({
  name: "runs.pending", input: pendingRunsInput, output: pendingRunsSchema,
});
export const stopRun = defineRpc({
  name: "runs.stop",
  input: agentInput.extend({ id: z.string().min(1).max(128) }),
  output: runSummarySchema,
});
export const answerCheckpoint = defineRpc({
  name: "runs.checkpoint", input: checkpointReplySchema, output: runSummarySchema,
});
export const retryWorkflowDecision = defineRpc({
  name: "runs.retry-decision", input: retryDecisionSchema, output: runSummarySchema,
});
export const listRunHistory = defineRpc({
  name: "history.list",
  input: z.object({ workflowId: z.string().min(1).max(100), cursor: z.string().min(1).max(128).optional() }),
  output: historyPageSchema,
});
export const getRunLog = defineRpc({
  name: "history.log",
  input: agentInput.extend({ workflowId: z.string().min(1).max(100), runId: z.string().min(1).max(128) }),
  output: historyLogSchema.nullable(),
});
export const reviewDecision = defineRpc({
  name: "history.review",
  input: getRunLog.input.extend({ eventId: z.string().uuid(), prompt: z.string().trim().min(1).max(20000).optional() }),
  output: z.object({ text: z.string(), confidence: z.number().optional() }),
});

export const listLiveRuns = defineRpc({
  name: "runs.live", input: liveRunsInput, output: liveRunsSchema,
});
export const listSharedRuns = defineRpc({
  name: "runs.shared", input: versionTarget.extend(liveRunsInput.shape), output: z.array(sharedRunInfoSchema),
});
export const resumeRun = defineRpc({
  name: "runs.resume", input: resumeInput, output: runSummarySchema,
});
export const requestHandoff = defineRpc({
  name: "runs.handoff", input: handoffInput, output: runSummarySchema,
});
