import { loopRoutes, routes, type Step, type Workflow } from "../shared/workflow.ts";
import { isRunning, type RunEvent, type RunSummary } from "../shared/run.ts";

type Delegate = Extract<Step, { kind: "delegate" }>;
export type SubagentGroup = { members: Delegate[]; first: Delegate; last: Delegate; joinsNext: boolean };
export type SubagentRun = Pick<RunSummary, "delegates"> & { status?: RunSummary["status"] };

export function groupSubagents(workflow: Workflow) {
  const byId = new Map(workflow.steps.map((step) => [step.id, step]));
  const incoming = new Map<string, number>();
  for (const step of workflow.steps) {
    for (const { target } of routes(step)) {
      if (target) incoming.set(target, (incoming.get(target) ?? 0) + 1);
    }
  }
  const loops = loopRoutes(workflow);
  const next = new Map<string, Delegate>();
  for (const step of workflow.steps) {
    if (step.kind !== "delegate" || !step.next || loops.has(`${step.id}/next`)) continue;
    const target = byId.get(step.next);
    if (target?.kind === "delegate" && incoming.get(target.id) === 1) next.set(step.id, target);
  }
  const continuations = new Set(next.values());
  const groups: SubagentGroup[] = [];
  for (const first of workflow.steps) {
    if (first.kind !== "delegate" || !next.has(first.id) || continuations.has(first)) continue;
    const members = [first];
    for (let step = next.get(first.id); step; step = next.get(step.id)) members.push(step);
    const last = members[members.length - 1];
    const following = last.next ? byId.get(last.next) : undefined;
    groups.push({ members, first, last, joinsNext: following?.kind === "await" && members.every(({ id }) => following.delegates.includes(id)) });
  }
  return groups;
}

export function compactSubagentPositions(steps: Step[], groups: SubagentGroup[]) {
  const gaps = groups.flatMap(({ first, last, members }) => {
    const { x, y } = first.position;
    const end = last.position.x;
    const straight = members.every((step, i) => step.position.y === y && (i === 0 || step.position.x > members[i - 1].position.x));
    const group = new Set<Step>(members);
    const shared = steps.some((step) => step.position.x > x && step.position.x <= end && !group.has(step));
    return straight && !shared ? [{ end, width: end - x }] : [];
  });
  return new Map(steps.map(({ id, position }) => [id, {
    x: gaps.reduce((x, gap) => position.x > gap.end ? x - gap.width : x, position.x), y: position.y,
  }]));
}

export function subagentHistory(events: RunEvent[], index: number, status: RunSummary["status"]): SubagentRun {
  const delegates: SubagentRun["delegates"] = Object.create(null);
  for (const event of events.slice(0, index + 1)) {
    if (!event.stepId || !event.delegateAgentId || !event.delegateAttempt) continue;
    delegates[event.stepId] = {
      agentId: event.delegateAgentId, attempt: event.delegateAttempt,
      status: event.outputs ? "completed" : event.prompt ? "running" : "failed",
    };
  }
  return { delegates, status: index === events.length - 1 ? status : undefined };
}

export function subagentStatus(run: SubagentRun, id: string) {
  const task = Object.hasOwn(run.delegates, id) ? run.delegates[id] : undefined;
  if (!task) return "Pending";
  if (task.status === "completed") return "Done";
  if (task.status === "failed") return "Failed";
  if (run.status && !isRunning(run.status)) return "Interrupted";
  return task.attempt > 1 ? "Retrying" : "Running";
}
