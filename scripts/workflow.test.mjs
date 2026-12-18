import assert from "node:assert/strict";
import { test } from "node:test";
import { arrangeWorkflow, preflight, workflowDiagram } from "../shared/authoring.ts";
import { simulate, simulationSchema } from "../server/simulate.ts";
import { compactSubagentPositions, groupSubagents } from "../editor/subagents.ts";
import {
  createWorkflow, exampleWorkflow, loopRoutes, removeStep, retryLimit, routes, setRoute, stepTypes, workflowSchema,
} from "../shared/workflow.ts";

test("groups only consecutive launches with no alternate entry and keeps shared columns", () => {
  const workflow = createWorkflow("parallel", "Parallel");
  const position = (x, y = 0) => ({ x, y });
  const delegate = (id, next, x) => ({ kind: "delegate", id, title: id, next, input: "Read.", position: position(x) });
  workflow.steps = [
    { kind: "start", id: "start", title: "Start", next: "a", position: position(0) },
    delegate("c", "end", 855), delegate("b", "c", 570), delegate("a", "b", 285),
    { kind: "end", id: "end", title: "End", position: position(1140) },
  ];
  const groups = groupSubagents(workflow);
  assert.deepEqual(groups.map(({ members }) => members.map(({ id }) => id)), [["a", "b", "c"]]);
  assert.equal(groups[0].joinsNext, false);
  assert.deepEqual(compactSubagentPositions(workflow.steps, groups).get("end"), position(570));
  workflow.steps.push(delegate("other", "b", 570));
  const withAlternateEntry = groupSubagents(workflow);
  assert.deepEqual(withAlternateEntry.map(({ members }) => members.map(({ id }) => id)), [["b", "c"]]);
  workflow.steps.push({ ...delegate("detour", "end", 855), position: position(855, 240) });
  assert.deepEqual(compactSubagentPositions(workflow.steps, withAlternateEntry).get("end"), position(1140));
});

test("starts with one end, Pass reaches End, and Fail retries the current agent", () => {
  const workflow = workflowSchema.parse(exampleWorkflow());
  const decision = workflow.steps.find(({ kind }) => kind === "decision");
  assert.deepEqual(routes(decision).map(({ target }) => target), ["end", "retry"]);
  const retry = workflow.steps.find(({ kind }) => kind === "retry");
  assert.equal(retry.next, "agent");
  assert.equal(retryLimit(workflow, retry), 3);
  assert.equal(retryLimit(workflow, { ...retry, maxRetries: 0 }), 0);
});

test("labels the routes that close cycles, including self-loops", () => {
  const workflow = createWorkflow("loops", "Loops");
  assert.deepEqual([...loopRoutes(workflow)], ["retry/next"]);
  workflow.steps = workflow.steps.map((step) => step.id === "decision" ? setRoute(step, "pass", "agent") : step);
  assert.deepEqual([...loopRoutes(workflow)], ["decision/pass", "retry/next"]);
  workflow.steps = workflow.steps.map((step) => step.id === "agent" ? setRoute(step, "next", "agent") : step);
  assert.deepEqual([...loopRoutes(workflow)], ["agent/next"]);
  assert(workflowSchema.safeParse(workflow).success);
});

test("can route Pass to a new Agent and clears the route when the Agent is removed", () => {
  const workflow = createWorkflow("test", "Test workflow");
  const step = stepTypes.agent.create({ id: "review", title: "Review", position: { x: 0, y: 0 } });
  workflow.steps.push(step);
  workflow.steps = workflow.steps.map((candidate) => setRoute(candidate, "pass", step.id));
  assert.equal(workflowSchema.safeParse(workflow).success, true);
  assert.equal(workflowSchema.safeParse({ ...workflow, steps: workflow.steps.slice(0, -1) }).success, false);
  const updated = workflowSchema.parse(removeStep(workflow, step.id));
  assert.equal(routes(updated.steps.find(({ kind }) => kind === "decision"))[0].target, null);
  assert.equal(removeStep(updated, "end"), updated);
});

test("arranges agent-authored steps and reports actionable draft diagnostics", () => {
  const example = exampleWorkflow();
  const draft = { ...example, steps: example.steps.map(({ position, ...step }) => step) };
  draft.steps[0].position = { x: -200, y: 30 };
  const workflow = arrangeWorkflow(draft, true);
  assert.deepEqual(workflow.steps[0].position, draft.steps[0].position);
  assert.equal(new Set(workflow.steps.map(({ position }) => JSON.stringify(position))).size, workflow.steps.length);
  assert.deepEqual(preflight(workflow), []);
  assert.match(workflowDiagram(workflow), /Pass/);
  workflow.steps.find(({ kind }) => kind === "decision").outcomes[0].target = null;
  assert(preflight(workflow).some(({ severity, stepId, message }) =>
    severity === "error" && stepId === "decision" && message.includes("Pass")));
});

test("packs rejoining detours off the main route and honors the preferred outcome", () => {
  const workflow = exampleWorkflow();
  const decision = workflow.steps.find(({ id }) => id === "decision");
  decision.primaryOutcome = "pass";
  decision.outcomes.push({ id: "ask", label: "Ask first", target: "ask" });
  const pass = decision.outcomes.find(({ id }) => id === "pass");
  pass.target = "report";
  const position = { x: 0, y: 0 };
  for (const [id, next] of [["ask", "verify"], ["verify", "report"], ["report", "end"]]) {
    workflow.steps.push({ id, kind: "agent", title: id, position, input: "Continue", mode: "send", next });
  }
  const layered = arrangeWorkflow(workflow, false, "layered");
  const compact = arrangeWorkflow(workflow);
  const unpositioned = { ...workflow, steps: workflow.steps.map(({ position, ...step }) => step) };
  assert.deepEqual(arrangeWorkflow(unpositioned, true), compact);
  const place = (id) => compact.steps.find((step) => step.id === id).position;
  assert.equal(place("report").y, 0);
  assert.equal(place("ask").x, place("verify").x);
  assert.notEqual(place("ask").y, place("verify").y);
  assert(place("retry").y > 0);
  assert(place("end").x < layered.steps.find(({ id }) => id === "end").position.x);
  assert.deepEqual(compact.steps.map(routes), workflow.steps.map(routes));
  delete decision.primaryOutcome;
  assert.deepEqual(arrangeWorkflow(workflow, false, "compact").steps.map(({ position }) => position),
    compact.steps.map(({ position }) => position));
});

test("simulates retry exhaustion and human decisions through the real runner", async () => {
  const workflow = exampleWorkflow();
  workflow.steps.find(({ kind }) => kind === "decision").outcomes[0].target = "handoff";
  Object.assign(workflow.steps.find(({ kind }) => kind === "retry"), {
    maxRetries: 1, exhausted: "handoff", corrections: false,
  });
  workflow.steps.push({
    ...stepTypes.checkpoint.create({ id: "handoff", title: "Ready for review?", position: { x: 0, y: 0 } }),
    message: "Check the draft report.", approved: "end", declined: "end",
  });
  const waiting = await simulate(workflow, simulationSchema.parse({}));
  assert.equal(waiting.status, "awaiting-outcome");
  assert.deepEqual(waiting.waitingFor.outcomes.map(({ id }) => id), ["pass", "fail"]);
  const result = await simulate(workflow, simulationSchema.parse({
    outcomes: ["fail", "fail"], checkpoints: [{ choice: "declined" }],
  }));
  assert.equal(result.status, "completed");
  assert(result.events.some(({ text, nextStepId }) => /exhaustion route/.test(text) && nextStepId === "handoff"));
  assert(result.events.some(({ checkpoint }) => checkpoint?.choice === "declined"));
});
