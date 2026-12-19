import type { LiveRun } from "../shared/live-runs.ts";
import { needsRecovery, type StoredRun } from "../shared/run.ts";
import { delegateKey } from "../shared/workflow.ts";

function progress(run: StoredRun) {
  const approval = run.checkpoint?.approval;
  if (approval) return `${approval.approved.length} of ${approval.required.length} approved`;
  const loop = Object.entries(run.loops).at(-1);
  if (loop) {
    const [id, { items, index }] = loop;
    const step = run.workflow.steps.find((s) => s.id === id);
    if (step?.kind === "foreach" && step.parallel && step.each) {
      const child = step.each;
      const done = items.filter((_, i) => run.delegates[delegateKey(child, i)]?.status === "completed");
      return `${done.length} of ${items.length} succeeded`;
    }
    if (items.length) return `Item ${index + 1} of ${items.length}`;
  }
  const tasks = Object.values(run.delegates);
  if (tasks.length) return `${tasks.filter((t) => t.status === "completed").length} of ${tasks.length} delegates done`;
  // Branches and retries make a percentage of all graph nodes misleading.
  return `${run.transitions} transition${run.transitions === 1 ? "" : "s"}`;
}

function state(run: StoredRun, leased: boolean, resumable: boolean): LiveRun["state"] {
  if (run.shared && !leased && resumable) {
    if (needsRecovery(run)) return "Interrupted";
    if (run.handoff === "released") return "Ready for handoff";
  }
  if (run.status === "awaiting-input") return "Awaiting approval";
  if (run.status === "error") return "Error";
  if (run.status === "paused") return "Paused";
  if (run.handoff === "pausing") return "Pausing";
  if (run.handoff === "requested") return "Handoff requested";
  return run.status === "judging" ? "Judging" : "Running";
}

export function liveSummary(run: StoredRun, host: string | undefined, local: boolean, leased: boolean, resumable: boolean): LiveRun {
  const stepId = run.shared?.cursor ?? run.stepId;
  return {
    id: run.id, workflowId: run.workflowId, title: run.title,
    agentId: run.agentId, agentTitle: run.agentTitle, host, local, shared: !!run.shared, leased, resumable,
    stepId, step: run.workflow.steps.find((s) => s.id === stepId)?.title || stepId,
    status: run.status, state: state(run, leased, resumable), progress: progress(run),
    updatedAt: run.events.at(-1)?.time ?? "",
  };
}
