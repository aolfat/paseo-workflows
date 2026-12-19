import { z } from "zod";
import { decisionFields, inputSchema, inputValues, workflowSchema } from "./workflow.ts";

export const runOptionsSchema = z.object({
  workflowId: z.string().min(1).max(100),
  agentId: z.string().min(1).max(128),
  stepId: z.string().max(64).optional(),
  silent: z.boolean().default(false),
  objective: z.string().trim().max(12000).default(""),
  includeToolOutput: z.boolean().default(false),
  inputs: inputValues.default({}),
});

export const runStatusSchema = z.enum(["waiting", "judging", "awaiting-input", "completed", "exhausted", "paused", "stopped", "error"]);
export const checkpointChoice = z.enum(["approved", "declined"]);
export const runTargetSchema = z.object({
  agentId: z.string().min(1).max(128),
  runId: z.string().min(1).max(128),
});
export const checkpointReplySchema = runTargetSchema.extend({
  checkpointId: z.string().uuid(),
  choice: checkpointChoice,
  response: z.string().trim().max(4000).default(""),
  inputs: inputValues.optional(),
});
const decisionSnapshot = z.object({ ...decisionFields, prompt: z.string().max(50000) });
const judgmentSchema = z.object({ decision: decisionSnapshot, evidence: z.string() });
const pendingDecisionSchema = judgmentSchema.extend({ stepId: z.string(), turnId: z.string() });
const decisionTarget = pendingDecisionSchema.pick({ stepId: true, turnId: true });
export const retryDecisionSchema = runTargetSchema.extend(decisionTarget.shape);
const notificationProvider = z.enum(["slack"]);
const approvalReceiptSchema = z.object({
  source: z.union([z.enum(["paseo-client", "simulation"]), notificationProvider]),
  approver: z.string().optional(),
  approvedBy: z.array(z.string()).optional(),
  runId: z.string(),
  stepId: z.string(),
  checkpointId: z.string().uuid(),
  choice: checkpointChoice,
  scope: z.string(),
  response: z.string(),
});
export type ApprovalReceipt = z.output<typeof approvalReceiptSchema>;
export const runActionSchema = z.discriminatedUnion("action", [
  runTargetSchema.extend({ action: z.literal("checkpoint"), checkpointId: z.string().uuid() }),
  retryDecisionSchema.extend({ action: z.literal("retry-decision") }),
]);
export const pendingRunsInput = runTargetSchema.pick({ agentId: true }).partial();
export const pendingRunsSchema = z.object({
  runs: z.array(runActionSchema.and(z.object({ workflowId: z.string(), title: z.string(),
    agentTitle: z.string().optional(), stepId: z.string(), updatedAt: z.string() }))),
  total: z.number().int().nonnegative(),
});
const delegateSchema = z.object({
  agentId: z.string(),
  messageId: z.string(),
  attempt: z.number().int().positive(),
  status: z.enum(["running", "completed", "failed"]),
  outputs: inputValues.optional(),
  validationError: z.string().optional(),
});
export type DelegatedTask = z.output<typeof delegateSchema>;
export const runEventSchema = z.object({
  id: z.string().optional(),
  time: z.string(),
  text: z.string(),
  stepId: z.string().optional(),
  turnId: z.string().optional(),
  messageId: z.string().optional(),
  nextStepId: z.string().optional(),
  delegateAgentId: z.string().optional(),
  delegateAttempt: z.number().int().positive().optional(),
  outcome: z.object({ id: z.string(), label: z.string(), confidence: z.number().optional() }).optional(),
  prompt: z.string().optional(),
  bindings: z.record(z.string(), z.string()).optional(),
  outputs: inputValues.optional(),
  answer: z.string().optional(),
  judgment: judgmentSchema.optional(),
  checkpoint: z.object({ choice: checkpointChoice, response: z.string(), receipt: approvalReceiptSchema.optional() }).optional(),
});
const approvalProgress = z.object({
  required: z.array(z.string()).min(1),
  approved: z.array(z.string()),
});
const deliverySchema = z.object({
  approver: z.string(),
  provider: notificationProvider,
  address: z.record(z.string(), z.string()),
});
export type ApprovalDelivery = z.output<typeof deliverySchema>;
/** Human-readable names for notification sources in the run history. */
export const providerNames: Record<ApprovalDelivery["provider"], string> = { slack: "Slack" };
const checkpointStateSchema = z.object({
  id: z.string().uuid(),
  message: z.string(),
  inputSchema: inputSchema.optional(),
  approval: approvalProgress.optional(),
});
// Convert pending checkpoints written before notification delivery was separated from voting.
const storedCheckpointSchema = checkpointStateSchema.extend({
  deliveries: z.array(deliverySchema).optional(),
  slackApproval: approvalProgress.optional(),
  slackMessages: z.array(z.object({ approver: z.string(), channel: z.string(), ts: z.string() })).optional(),
}).transform(({ slackApproval, slackMessages, ...checkpoint }) => {
  if (slackApproval) checkpoint.approval ??= slackApproval;
  if (slackMessages) checkpoint.deliveries ??= slackMessages.map(({ approver, channel, ts }) => ({
    approver, provider: "slack", address: { channel, ts },
  }));
  return checkpoint;
});

export const runSummarySchema = z.object({
  handoff: z.enum(["available", "requested", "released", "pausing"]).optional(),
  id: z.string(),
  workflowId: z.string(),
  title: z.string(),
  agentId: z.string(),
  stepId: z.string(),
  status: runStatusSchema,
  retries: z.record(z.string(), z.number().int().nonnegative()),
  events: z.array(runEventSchema),
  checkpoint: checkpointStateSchema.nullable().optional(),
  decisionRetry: decisionTarget.optional(),
  delegates: z.record(z.string(), delegateSchema.omit({ messageId: true, outputs: true, validationError: true })).default({}),
});

const recoverySchema = z.object({
  at: z.string(), source: z.enum(["start", "partial", "agent", "legacy"]),
  stepId: z.string(), observed: z.boolean(), task: z.string().max(12000),
  workspace: z.string().optional(), progress: z.string().max(8000).optional(),
});
export const sharedRunInfoSchema = z.object({
  runId: z.string().uuid(), revision: z.string().uuid(), agentId: z.string(),
  agentTitle: z.string().optional(), step: z.string(), status: runStatusSchema,
  recovery: recoverySchema.optional(),
  updatedAt: z.string(), available: z.boolean(), interrupted: z.boolean(),
});
export type SharedRunInfo = z.output<typeof sharedRunInfoSchema>;
export const handoffInput = runTargetSchema.extend({ requested: z.boolean(), pause: z.boolean().optional() });
export const resumeInput = z.object({
  workflowId: runOptionsSchema.shape.workflowId, agentId: runOptionsSchema.shape.agentId,
  instructions: z.string().trim().min(1).max(12000).optional(), observe: z.boolean().optional(),
  runId: z.string().uuid(), revision: z.string().uuid(), confirmRetry: z.boolean().default(false),
});

export const storedRunSchema = runSummarySchema.extend({
  checkpoint: storedCheckpointSchema.nullable().optional(),
  agentTitle: z.string().optional(),
  workflow: workflowSchema,
  objective: z.string(),
  includeToolOutput: z.boolean(),
  turnId: z.string().nullable(),
  messageId: z.string().nullable(),
  nextStep: z.string().nullable(),
  transitions: z.number().int().nonnegative(),
  lastJudgedTurn: z.string().nullable(),
  inputs: inputValues.default({}),
  results: z.record(z.string(), inputValues).default({}),
  approvalReceipts: z.record(z.string(), approvalReceiptSchema).default({}),
  pendingDecision: pendingDecisionSchema.optional(),
  delegates: z.record(z.string(), delegateSchema).default({}),
  loops: z.record(z.string(), z.object({ items: z.array(z.json()), index: z.number().int().nonnegative() })).default({}),
  // Only shared runs carry a portable continuation. Never infer it from the redacted event log.
  shared: z.object({
    hostId: z.string().optional(),
    revision: z.string().uuid(), execution: z.string().uuid(), cursor: z.string().nullable(),
    evidence: z.string().optional(), review: z.string().optional(),
    prompt: z.string().optional(),
    recovery: recoverySchema.optional(), pauseId: z.string().uuid().optional(),
    workspace: z.string().optional(), continuing: z.boolean().optional(),
    silent: z.boolean().optional(), lastAnswer: z.string().optional(),
  }).optional(),
  loopIterations: z.number().int().nonnegative().default(0),
});

export const historyRunSchema = runSummarySchema.pick({ id: true, workflowId: true, agentId: true, status: true }).extend({
  agentTitle: z.string().optional(),
  startedAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export const historyPageSchema = z.object({ runs: z.array(historyRunSchema), nextCursor: z.string().nullable() });
export const historyLogSchema = historyRunSchema.extend({
  steps: z.array(z.object({ id: z.string(), title: z.string() })),
  events: z.array(runEventSchema),
  workflow: workflowSchema.optional(),
  inputs: inputValues.optional(),
  results: z.record(z.string(), inputValues).optional(),
  objective: z.string().optional(),
});

export type RunOptions = z.output<typeof runOptionsSchema>;
export type RunSummary = z.output<typeof runSummarySchema>;
export type StoredRun = z.output<typeof storedRunSchema>;
export type RunEvent = z.output<typeof runEventSchema>;
export const hasActiveDelegates = (run: StoredRun) => Object.values(run.delegates).some((task) => task.status === "running");
export const needsRecovery = (run: StoredRun) => hasActiveDelegates(run) || (!run.checkpoint && run.handoff !== "released");
export const isRunning = (status: RunSummary["status"]) => status === "waiting" || status === "judging" || status === "awaiting-input";
export const canRetryDecision = (run: StoredRun) => (run.status === "error" || run.status === "paused")
  && run.pendingDecision?.stepId === run.stepId;
export function pendingRunAction(run: StoredRun): z.output<typeof runActionSchema> | undefined {
  const target = { agentId: run.agentId, runId: run.id };
  if (run.status === "awaiting-input" && run.checkpoint) return { ...target, action: "checkpoint", checkpointId: run.checkpoint.id };
  if (canRetryDecision(run) && run.pendingDecision) {
    return { ...target, action: "retry-decision", stepId: run.stepId, turnId: run.pendingDecision.turnId };
  }
}

/** An open agent offered in the run panel. `location` names the folder it works in, and its branch when known. */
export type RunAgent = { id: string; label: string; running: boolean; location?: string };
const shorten = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
export function agentLocation(cwd: string, branch?: string | null) {
  const folder = cwd.split(/[\\/]/).filter(Boolean).pop();
  if (!folder) return undefined;
  return branch ? `${shorten(folder, 24)} (${shorten(branch, 24)})` : shorten(folder, 24);
}
export const agentOptionLabel = ({ label, location, running }: RunAgent) =>
  [shorten(label, 24), location, running ? "running" : ""].filter(Boolean).join(" · ");
