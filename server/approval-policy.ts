import { randomUUID } from "node:crypto";
import type { ApprovalReceipt, StoredRun } from "../shared/run.ts";
import type { CheckpointStep } from "../shared/workflow.ts";

type Checkpoint = NonNullable<StoredRun["checkpoint"]>;
type Vote = Pick<ApprovalReceipt, "choice" | "source" | "approver">;

/** Each visit to a checkpoint starts a fresh vote, including visits inside a loop. */
export function openCheckpoint(step: CheckpointStep, message: string): Checkpoint {
  return {
    id: randomUUID(), message, inputSchema: step.inputSchema,
    approval: step.requireEveryone ? { required: step.approvers ?? [], approved: [] } : undefined,
    deliveries: step.approvers?.length ? [] : undefined,
  };
}

/** Check a vote against the pinned request without mutating it while the agent is being checked. */
export function evaluateVote(step: CheckpointStep, checkpoint: Checkpoint, vote: Vote) {
  const { choice, source, approver } = vote;
  if (source === "simulation") return { status: "resolved" } as const;
  if (source === "paseo-client") {
    if (step.requireEveryone) throw new Error("Each listed approver must answer their own request.");
    return { status: "resolved" } as const;
  }
  if (!approver || !step.approvers?.includes(approver)) throw new Error("You are not an approver for this step.");
  if (step.inputSchema) throw new Error("This checkpoint collects extra details. Answer it in Paseo.");
  if (!step.requireEveryone) return { status: "resolved" } as const;

  const progress = checkpoint.approval;
  if (!progress?.required.includes(approver)) throw new Error("This approval request is unavailable.");
  if (progress.approved.includes(approver)) return { status: "duplicate" } as const;
  if (choice === "declined") return { status: "resolved", approvedBy: progress.approved } as const;

  const approvedBy = [...progress.approved, approver];
  const votes = new Set(approvedBy);
  if (progress.required.every((email) => votes.has(email))) {
    return { status: "resolved", approvedBy } as const;
  }
  return { status: "pending", approvedBy, required: progress.required } as const;
}
