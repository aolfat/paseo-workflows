import { z } from "zod";
import { decisionFields, inputValues, workflowSchema } from "./workflow.ts";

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
export const checkpointReplySchema = z.object({
  agentId: z.string().min(1).max(128),
  runId: z.string().min(1).max(128),
  checkpointId: z.string().uuid(),
  choice: checkpointChoice,
  response: z.string().trim().max(4000).default(""),
});
const decisionSnapshot = z.object({ ...decisionFields, prompt: z.string().max(50000) });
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
  judgment: z.object({ decision: decisionSnapshot, evidence: z.string() }).optional(),
  checkpoint: z.object({ choice: checkpointChoice, response: z.string() }).optional(),
});
export const runSummarySchema = z.object({
  id: z.string(),
  workflowId: z.string(),
  title: z.string(),
  agentId: z.string(),
  stepId: z.string(),
  status: runStatusSchema,
  retries: z.record(z.string(), z.number().int().nonnegative()),
  events: z.array(runEventSchema),
  checkpoint: z.object({ id: z.string().uuid(), message: z.string() }).nullable().optional(),
  delegates: z.record(z.string(), delegateSchema.omit({ messageId: true, outputs: true, validationError: true })).default({}),
});

export const storedRunSchema = runSummarySchema.extend({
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
  delegates: z.record(z.string(), delegateSchema).default({}),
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
export const isRunning = (status: RunSummary["status"]) => status === "waiting" || status === "judging" || status === "awaiting-input";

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
