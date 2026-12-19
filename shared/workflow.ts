import { z } from "zod";

const approverEmail = z.email().max(254);
const position = z.object({ x: z.number(), y: z.number() });
const node = z.object({
  id: z.string().uuid().or(z.string().regex(/^[a-z][a-z0-9-]{0,63}$/)),
  title: z.string().max(100),
  position,
});
const next = z.string().nullable();
const retries = z.number().int().min(0).max(100);
export const fieldName = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/);
export const fieldValues = z.record(fieldName, z.string().max(4000));
const inputValue = z.json();
export const inputValues = z.record(fieldName, inputValue);
export const inputSchema = z.object({
  type: z.literal("object"),
  properties: z.record(fieldName, inputValue).optional(),
}).catchall(inputValue);
export type InputValue = z.output<typeof inputValue>;
export type InputValues = z.output<typeof inputValues>;
const fields = z.array(fieldName).max(12).refine((names) => new Set(names).size === names.length, "Use distinct field names.");
const outputFields = { outputs: fields.optional(), outputSchema: inputSchema.optional() };
export const decisionFields = {
  prompt: z.string().max(20000),
  outcomes: z.array(z.object({
    id: z.string(), label: z.string().max(60), description: z.string().max(500).optional(), target: next,
  })).min(1).max(20),
};
export const workflowLayoutSchema = z.enum(["layered", "compact"]);
export type WorkflowLayout = z.infer<typeof workflowLayoutSchema>;
const variants = [
  node.extend({ kind: z.literal("start"), next }),
  node.extend({ kind: z.literal("agent"), next, mode: z.enum(["send", "observe"]), input: z.string().max(20000), ...outputFields }),
  node.extend({ kind: z.literal("delegate"), next, input: z.string().max(20000), ...outputFields, maxRetries: retries.optional() }),
  node.extend({ kind: z.literal("await"), next, delegates: z.array(node.shape.id).max(100) }),
  node.extend({
    kind: z.literal("decision"),
    ...decisionFields,
    primaryOutcome: z.string().optional(),
  }),
  node.extend({
    kind: z.literal("retry"), next, maxRetries: retries.nullable(),
    corrections: z.boolean(), message: z.string().max(20000), exhausted: next.optional(),
  }),
  node.extend({
    kind: z.literal("checkpoint"), message: z.string().max(4000), approved: next, declined: next, inputSchema: inputSchema.optional(),
    approvers: z.array(approverEmail).optional(), requireEveryone: z.boolean().optional(),
  }),
  node.extend({
    kind: z.literal("foreach"), items: z.string().max(120), each: next, next,
    parallel: z.boolean().optional(), concurrency: z.number().int().min(1).max(20).optional(),
  }),
  node.extend({ kind: z.literal("end") }),
] as const;
export const stepSchema = z.discriminatedUnion("kind", variants);
const workflowFields = {
  visibility: z.enum(["private", "shared"]).optional().describe("Defaults to private. Share the workflow and runs only when requested."),
  id: z.string().max(100),
  title: z.string().max(100),
  defaultRetries: retries,
  inputs: z.array(z.object({ name: fieldName, label: z.string().min(1).max(100), required: z.boolean().optional() })).max(12)
    .refine((inputs) => new Set(inputs.map(({ name }) => name)).size === inputs.length, "Use distinct input names.").optional(),
  inputSchema: inputSchema.optional(),
};
export const draftWorkflowSchema = z.object({
  ...workflowFields,
  steps: z.array(z.discriminatedUnion("kind", [
    variants[0].extend({ position: position.optional() }),
    variants[1].extend({ position: position.optional() }),
    variants[2].extend({ position: position.optional() }),
    variants[3].extend({ position: position.optional() }),
    variants[4].extend({ position: position.optional() }),
    variants[5].extend({ position: position.optional() }),
    variants[6].extend({ position: position.optional() }),
    variants[7].extend({ position: position.optional() }),
    variants[8].extend({ position: position.optional() }),
  ])).min(2).max(100),
});
export const workflowSchema = z.object({
  ...workflowFields,
  steps: z.array(stepSchema).min(2).max(100),
}).refine(({ steps }) => {
  const ids = new Set(steps.map(({ id }) => id));
  return ids.size === steps.length
    && steps.filter(({ kind }) => kind === "start").length === 1
    && steps.filter(({ kind }) => kind === "end").length === 1
    && steps.every((step) => {
      const links = routes(step);
      return new Set(links.map(({ id }) => id)).size === links.length
        && links.every(({ target }) => target === null || ids.has(target));
    });
}, "Workflow contains duplicate steps or invalid routes.");

export type Workflow = z.infer<typeof workflowSchema>;
export type Step = z.infer<typeof stepSchema>;
export type ResultStep = Extract<Step, { kind: "agent" | "delegate" }>;
export type CheckpointStep = Extract<Step, { kind: "checkpoint" }>;
export type ForeachStep = Extract<Step, { kind: "foreach" }>;
export type StepKind = Step["kind"];
export type StepPosition = Step["position"];

export function waitsForTurnOnEntry(workflow: Workflow, step?: Step) {
  const entry = step?.kind === "start" ? workflow.steps.find(({ id }) => id === step.next) : step;
  return entry?.kind === "decision" || (entry?.kind === "agent" && (entry.mode === "observe" || !entry.input.trim()));
}

interface StepType<K extends StepKind> {
  label: string;
  symbol: string;
  create: (base: z.infer<typeof node>) => Extract<Step, { kind: K }>;
}

export const stepTypes: { [K in StepKind]: StepType<K> } = {
  start: { label: "Start", symbol: "▶", create: (base) => ({ ...base, kind: "start", next: null }) },
  agent: { label: "Agent", symbol: "✦", create: (base) => ({ ...base, kind: "agent", next: null, mode: "send", input: "" }) },
  delegate: { label: "Delegate", symbol: "↗", create: (base) => ({ ...base, kind: "delegate", next: null, input: "" }) },
  await: { label: "Wait for results", symbol: "⇥", create: (base) => ({ ...base, kind: "await", next: null, delegates: [] }) },
  decision: {
    label: "Decision", symbol: "◇",
    create: (base) => ({
      ...base, kind: "decision", prompt: "",
      outcomes: [{ id: "pass", label: "Pass", target: "end" }, { id: "fail", label: "Fail", target: null }],
    }),
  },
  retry: {
    label: "Retry", symbol: "↻",
    create: (base) => ({ ...base, kind: "retry", next: null, maxRetries: null, corrections: false, message: "" }),
  },
  checkpoint: { label: "Checkpoint", symbol: "◇", create: (base) => ({ ...base, kind: "checkpoint", message: "", approved: null, declined: null }) },
  foreach: { label: "For each", symbol: "≡", create: (base) => ({ ...base, kind: "foreach", items: "", each: null, next: null }) },
  end: { label: "End", symbol: "■", create: (base) => ({ ...base, kind: "end" }) },
};

export const defaultRetryMessage = "Continue from your last turn. Address the remaining work and show the evidence before stopping.";
export const editableKinds = ["agent", "delegate", "await", "decision", "retry", "checkpoint", "foreach"] as const;
export const defaultConcurrency = 5;
/** A parallel loop keeps one child agent per item, keyed by its Delegate step and the item's position. */
export const delegateKey = (stepId: string, index: number) => `${stepId}#${index}`;
export const delegateStepId = (key: string) => key.split("#")[0];
export function loopFields(step: ForeachStep) {
  return step.parallel ? ["item", "index", "total", "results", "completed", "failed"] : ["item", "index", "total"];
}
export const maxLoopItems = 100;
/** Keep invalid entries in the draft so saving cannot silently omit an approver. */
export function approverEmails(text: string) {
  return text.split(/[\s,;]+/).filter(Boolean);
}

export function approvalError(step: CheckpointStep) {
  const emails = step.approvers ?? [];
  if (emails.some((email) => !approverEmail.safeParse(email).success)) return "Enter a valid email address for each approver.";
  if (new Set(emails.map((email) => email.toLowerCase())).size !== emails.length) return "Enter each approver only once.";
  if (step.requireEveryone && !emails.length) return "List at least one approver to require everyone.";
  if (step.requireEveryone && step.inputSchema) return "Turn off Require everyone before collecting extra fields.";
}

export function createWorkflow(id: string, title: string): Workflow {
  return {
    id, title, defaultRetries: 3,
    steps: [
      { ...stepTypes.start.create({ id: "start", title: "Start", position: { x: 0, y: 0 } }), next: "agent" },
      { ...stepTypes.agent.create({ id: "agent", title: "Work the task", position: { x: 285, y: 0 } }), next: "decision" },
      {
        ...stepTypes.decision.create({ id: "decision", title: "Check progress", position: { x: 570, y: 0 } }),
        outcomes: [{ id: "pass", label: "Pass", target: "end" }, { id: "fail", label: "Fail", target: "retry" }],
      },
      { ...stepTypes.end.create({ id: "end", title: "End", position: { x: 855, y: 0 } }) },
      { ...stepTypes.retry.create({ id: "retry", title: "Continue the task", position: { x: 570, y: 240 } }), next: "agent" },
    ],
  };
}

export function exampleWorkflow(): Workflow {
  const workflow = createWorkflow("evidence-loop", "Continue the experiment");
  return {
    ...workflow,
    steps: workflow.steps.map((step) => {
      if (step.kind === "agent") return {
        ...step,
        input: "Run the next experiment. Keep the comparison inputs fixed, inspect the results, and use the todo list to record the next decision after you see the evidence.",
      };
      if (step.kind === "decision") return {
        ...step,
        prompt: "Pass when the agent has made meaningful progress and shown evidence. Look for a completed experiment, measured results, and a decision that follows from those results.\n\nFail when the agent stops with a proposed experiment or unverified results while in-scope work can continue.",
      };
      if (step.kind === "retry") return { ...step, corrections: true };
      return step;
    }),
  };
}

export function routes(step: Step) {
  if (step.kind === "decision") return step.outcomes;
  if (step.kind === "checkpoint") return [
    { id: "approved", label: "Approve", target: step.approved },
    { id: "declined", label: "Decline", target: step.declined },
  ];
  if (step.kind === "foreach") return [
    { id: "each", label: "Each item", target: step.each },
    { id: "next", label: "Done", target: step.next },
  ];
  if (step.kind === "retry" && step.exhausted) return [
    { id: "next", label: "Retry", target: step.next },
    { id: "exhausted", label: "Retries exhausted", target: step.exhausted },
  ];
  return "next" in step ? [{ id: "next", label: step.kind === "retry" ? "Retry" : "", target: step.next }] : [];
}

export function setRoute(step: Step, route: string, target: string | null): Step {
  if (step.kind === "decision") {
    return { ...step, outcomes: step.outcomes.map((outcome) => outcome.id === route ? { ...outcome, target } : outcome) };
  }
  if (step.kind === "checkpoint" && (route === "approved" || route === "declined")) return { ...step, [route]: target };
  if (step.kind === "retry" && route === "exhausted") return { ...step, exhausted: target };
  if (step.kind === "foreach" && route === "each") return { ...step, each: target };
  return "next" in step && route === "next" ? { ...step, next: target } : step;
}

export function loopRoutes(workflow: Workflow) {
  const steps = new Map(workflow.steps.map((step) => [step.id, step]));
  const visited = new Set<string>();
  const active = new Set<string>();
  const loops = new Set<string>();
  function visit(step: Step) {
    if (visited.has(step.id)) return;
    visited.add(step.id);
    active.add(step.id);
    for (const route of routes(step)) {
      const target = route.target && steps.get(route.target);
      if (!target) continue;
      if (active.has(target.id)) loops.add(`${step.id}/${route.id}`);
      else visit(target);
    }
    active.delete(step.id);
  }
  const start = workflow.steps.find(({ kind }) => kind === "start");
  if (start) visit(start);
  workflow.steps.forEach(visit);
  return loops;
}

/** The steps a For each step repeats: everything its "Each item" route reaches before returning to it. */
export function loopBody(workflow: Workflow, loop: ForeachStep) {
  const steps = new Map(workflow.steps.map((step) => [step.id, step]));
  const body = new Set<string>();
  const pending = [loop.each];
  let returns = false;
  while (pending.length) {
    const id = pending.pop();
    if (id === loop.id) returns = true;
    const step = id && id !== loop.id && !body.has(id) ? steps.get(id) : undefined;
    if (!step) continue;
    body.add(step.id);
    pending.push(...routes(step).map(({ target }) => target));
  }
  return { body, returns };
}

export function removeStep(workflow: Workflow, id: string): Workflow {
  const step = workflow.steps.find((candidate) => candidate.id === id);
  if (!step || step.kind === "start" || step.kind === "end") return workflow;
  return {
    ...workflow,
    steps: workflow.steps.filter((candidate) => candidate.id !== id).map((candidate) => {
      const updated = candidate.kind === "await"
        ? { ...candidate, delegates: candidate.delegates.filter((delegate) => delegate !== id) } : candidate;
      return routes(updated).reduce((current, route) => route.target === id ? setRoute(current, route.id, null) : current, updated);
    }),
  };
}

export function retryLimit(workflow: Workflow, step: Extract<Step, { kind: "retry" }>) {
  return step.maxRetries ?? workflow.defaultRetries;
}
