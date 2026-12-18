import { z } from "zod";
import { checkpointReplySchema, runOptionsSchema, type StoredRun } from "../shared/run.ts";
import { delegateStepId, type Workflow } from "../shared/workflow.ts";
import type { Turn } from "./evidence.ts";
import { Runner, type AgentPort } from "./runner.ts";

export const simulationSchema = runOptionsSchema.pick({ stepId: true, objective: true, inputs: true, silent: true }).extend({
  outcomes: z.array(z.string().max(100)).max(200).default([]),
  turns: z.array(z.string().max(20000)).max(200).default([]),
  delegateTurns: z.record(z.string(), z.array(z.string().max(20000)).max(100)).default({}),
  checkpoints: z.array(checkpointReplySchema.pick({ choice: true, response: true, inputs: true })).max(200).default([]),
});

export async function simulate(workflow: Workflow, options: z.output<typeof simulationSchema>) {
  let state: StoredRun | undefined;
  let turn: Turn | null = null;
  let sent: { text: string; id: string } | undefined;
  const childMessages = new Map<string, { text: string; messageId: string }>();
  let decisionIndex = 0;
  let turnIndex = 0;
  let checkpointIndex = 0;
  let waitingFor: { stepId: string; outcomes: { id: string; label: string }[] } | undefined;
  const agent: AgentPort = {
    async snapshot() { return { blocked: false, turnId: null }; },
    async latestTurn() { return turn; },
    async send(text, id) { sent = { text, id }; },
    async launchDelegate(task) { childMessages.set(task.agentId, task); },
  };
  const runner = new Runner({
    get: () => structuredClone(state ?? null),
    put: (run) => { state = structuredClone(run); },
    archive: () => {},
  }, {
    async decide({ outcomes }) {
      const outcomeId = options.outcomes[decisionIndex++];
      if (outcomeId === undefined) {
        waitingFor = { stepId: state!.stepId, outcomes: outcomes.map(({ id, label }) => ({ id, label })) };
        throw new Error("Choose a simulated outcome to continue.");
      }
      if (!outcomes.some(({ id }) => id === outcomeId)) throw new Error(`No configured outcome has ID "${outcomeId}".`);
      return { outcomeId };
    },
    async corrections(message) { return message; },
  });
  const agentId = "preview";
  try {
    // Preview never claims a real run, even for a shared definition.
    let run = await runner.start({ ...workflow, visibility: "private" }, runOptionsSchema.parse({ ...options, workflowId: workflow.id, agentId }), agent);
    while (run.status === "waiting" || run.status === "awaiting-input") {
      if (run.status === "awaiting-input") {
        const answer = options.checkpoints[checkpointIndex++];
        if (!answer || !run.checkpoint) break;
        run = await runner.answerCheckpoint({ ...answer, agentId, runId: run.id, checkpointId: run.checkpoint.id }, agent, "simulation");
        continue;
      }
      const step = workflow.steps.find(({ id }) => id === run.stepId);
      const awaited = step?.kind === "await" ? step.delegates
        : step?.kind === "foreach" && step.parallel && step.each ? [step.each] : undefined;
      if (awaited) {
        const pending = Object.keys(run.delegates).find((key) =>
          awaited.includes(delegateStepId(key)) && run.delegates[key].status === "running");
        if (!pending) break;
        const task = run.delegates[pending];
        const message = childMessages.get(task.agentId)!;
        const delegate = workflow.steps.find((candidate) => candidate.id === delegateStepId(pending));
        const supplied = (options.delegateTurns[pending] ?? options.delegateTurns[delegateStepId(pending)])?.[task.attempt - 1];
        if (delegate?.kind === "delegate" && delegate.outputSchema && supplied === undefined) break;
        const names = delegate?.kind === "delegate" ? delegate.outputs ?? [] : [];
        const outputs = Object.fromEntries(names.map((name) => [name, `Simulated ${name}`]));
        const text = supplied
          ?? ["Simulated child turn.", "", "```json", JSON.stringify(outputs), "```"].join("\n");
        const childTurn: Turn = { id: `preview-${task.agentId}`, items: [
          { type: "user_message", text: message.text, clientMessageId: message.messageId },
          { type: "assistant_message", text },
        ] };
        await runner.delegateEnded(agentId, task.agentId, childTurn.id, "completed",
          { ...agent, async latestTurn() { return childTurn; } }, agent);
        run = runner.get(agentId)!;
        continue;
      }
      const id = `preview-turn-${++turnIndex}`;
      turn = { id, items: [
        ...(sent ? [{ type: "user_message" as const, text: sent.text, clientMessageId: sent.id, messageId: sent.id }] : []),
        { type: "assistant_message", text: options.turns[turnIndex - 1] ?? "Simulated agent turn." },
      ] };
      sent = undefined;
      await runner.turnEnded(agentId, id, "completed", agent);
      run = runner.get(agentId)!;
    }
    return {
      status: waitingFor ? "awaiting-outcome" : run.status,
      waitingFor, checkpoint: run.checkpoint,
      events: run.events.filter((event) => !waitingFor || event !== run.events.at(-1))
        .map(({ judgment, ...event }) => event),
    };
  } finally {
    runner.close();
  }
}
