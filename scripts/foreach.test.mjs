import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { arrangeWorkflow, preflight, renderText } from "../shared/authoring.ts";
import { runOptionsSchema } from "../shared/run.ts";
import { loopRoutes, removeStep, routes, setRoute, stepTypes, workflowSchema } from "../shared/workflow.ts";
import { Runner } from "../server/runner.ts";
import { simulate, simulationSchema } from "../server/simulate.ts";
import { WorkspaceStore } from "../server/workspace-store.ts";
import { Store } from "../server/store.ts";

const agentId = "loop-agent";

function patchWorkflow(extra = {}) {
  return arrangeWorkflow({
    id: "patch-services", title: "Patch services", defaultRetries: 3,
    inputs: [{ name: "services", label: "Services", required: true }],
    steps: [
      { kind: "start", id: "start", title: "Start", next: "loop" },
      { kind: "foreach", id: "loop", title: "Each service", items: "input.services", each: "patch", next: "end" },
      { kind: "agent", id: "patch", title: "Patch", mode: "send", next: "approve",
        input: "Patch {{step.loop.item}} ({{step.loop.index}} of {{step.loop.total}})." },
      { kind: "checkpoint", id: "approve", title: "Approve merge", message: "Merge {{step.loop.item}}?",
        approved: "merge", declined: "loop" },
      { kind: "agent", id: "merge", title: "Merge", mode: "send", next: "loop", input: "Merge {{step.loop.item}}." },
      { kind: "end", id: "end", title: "End" },
    ],
    ...extra,
  });
}

function fixture(t, workflow = patchWorkflow()) {
  const directory = mkdtempSync(join(tmpdir(), "workflows-foreach-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const messages = [];
  const stops = [];
  const launches = [];
  let latest = null;
  const agent = {
    async snapshot() { return { turnId: null, blocked: false, title: "Loop session" }; },
    async latestTurn() { return latest; },
    async send(text, id) { messages.push({ text, id }); },
    async launchDelegate(request) { launches.push(request); },
    async stopDelegate(id) { stops.push(id); },
  };
  const judge = { async decide() { return { outcomeId: "pass" }; }, async corrections(message) { return message; } };
  let store;
  const open = () => {
    store = new Store(directory);
    store.restore();
    const runner = new Runner(store, judge);
    t.after(() => runner.close());
    return runner;
  };
  let runner = open();
  return {
    workflow, messages, stops, launches, agent,
    async finish(task, outputs, outcome = "completed") {
      const id = `${task.agentId}-turn`;
      const turn = { id, items: [
        { type: "user_message", text: task.text, clientMessageId: task.messageId },
        { type: "assistant_message", text: ["```json", JSON.stringify(outputs), "```"].join("\n") },
      ] };
      await runner.delegateEnded(agentId, task.agentId, id, outcome, { async latestTurn() { return turn; } }, agent);
      return runner.get(agentId);
    },
    get runner() { return runner; },
    get store() { return store; },
    restart() { runner.close(); runner = open(); },
    start(inputs) {
      return runner.start(workflow, runOptionsSchema.parse({ workflowId: workflow.id, agentId, inputs }), agent);
    },
    async complete(id, text = "Done.") {
      const message = messages.at(-1);
      latest = { id, items: [
        { type: "user_message", text: message.text, clientMessageId: message.id },
        { type: "assistant_message", text },
      ] };
      await runner.turnEnded(agentId, id, "completed", agent);
      return runner.get(agentId);
    },
    answer(choice) {
      const run = runner.get(agentId);
      return runner.answerCheckpoint({ agentId, runId: run.id, checkpointId: run.checkpoint.id, choice, response: "" }, agent, "paseo-client");
    },
  };
}

test("repeats its steps for each item and records one approval per item", async () => {
  const result = await simulate(patchWorkflow(), simulationSchema.parse({
    inputs: { services: "api, billing\nsearch" },
    checkpoints: [{ choice: "approved" }, { choice: "declined" }, { choice: "approved" }],
  }));
  assert.equal(result.status, "completed");
  const receipts = result.events.flatMap(({ checkpoint }) => checkpoint?.receipt ? [checkpoint.receipt] : []);
  assert.deepEqual(receipts.map(({ scope, choice }) => [scope, choice]), [
    ["Merge api?", "approved"], ["Merge billing?", "declined"], ["Merge search?", "approved"],
  ]);
  const prompts = result.events.flatMap(({ prompt }) => prompt ?? []).join("\n");
  assert.match(prompts, /Patch api \(1 of 3\)\.[\s\S]+Merge api\.[\s\S]+Patch billing \(2 of 3\)\.[\s\S]+Patch search \(3 of 3\)\.[\s\S]+Merge search\./);
  assert.doesNotMatch(prompts, /Merge billing\./);
  assert(result.events.some(({ text, stepId, outputs }) => text === "Item 2 of 3." && stepId === "loop" && outputs.item === "billing"));
  assert(result.events.some(({ text, nextStepId }) => text === "Finished all 3 items." && nextStepId === "end"));
});

test("clears the previous item's approval, results and retries before the next item", async (t) => {
  const f = fixture(t);
  await f.start({ services: "api\nbilling" });
  await f.complete("patch-api");
  let run = f.runner.get(agentId);
  run.retries.patch = 2;
  f.store.put(run);
  await f.answer("approved");
  assert.equal(f.runner.get(agentId).approvalReceipts.approve.scope, "Merge api?");
  run = await f.complete("merge-api");
  assert.equal(run.stepId, "patch");
  assert.deepEqual(run.results.loop, { item: "billing", index: 2, total: 2 });
  assert.equal(run.approvalReceipts.approve, undefined);
  assert.equal(run.results.approve, undefined);
  assert.equal(run.retries.patch, undefined);
  assert.match(f.messages.at(-1).text, /Patch billing \(2 of 2\)\./);
});

test("continues from the saved item after the daemon restarts", async (t) => {
  const f = fixture(t);
  await f.start({ services: "api\nbilling\nsearch" });
  await f.complete("patch-api");
  await f.answer("declined");
  assert.equal((await f.complete("patch-billing")).status, "awaiting-input");
  f.restart();
  const run = f.runner.get(agentId);
  assert.equal(run.checkpoint.message, "Merge billing?");
  assert.deepEqual(run.loops.loop, { items: ["api", "billing", "search"], index: 1 });
  await f.answer("declined");
  assert.match(f.messages.at(-1).text, /Patch search \(3 of 3\)\./);
  await f.complete("patch-search");
  assert.equal((await f.answer("declined")).status, "completed");
});

test("reads a typed list, skips an empty one, and rejects values it cannot repeat over", async (t) => {
  const typed = (type, extra = {}) => patchWorkflow({
    inputs: undefined, inputSchema: { type: "object", properties: { services: { type, ...extra } } },
  });
  const array = fixture(t, typed("array"));
  await array.start({ services: [{ name: "api" }, "billing"] });
  assert.match(array.messages[0].text, /Patch \{"name":"api"\} \(1 of 2\)\./);

  const empty = await simulate(typed("array"), simulationSchema.parse({ inputs: { services: [] } }));
  assert.equal(empty.status, "completed");
  assert(empty.events.some(({ text }) => text === "The list is empty. Skipping its steps."));
  assert.equal((await simulate(typed("array"), simulationSchema.parse({}))).status, "completed");

  const number = await simulate(typed("integer"), simulationSchema.parse({ inputs: { services: 3 } }));
  assert.equal(number.status, "error");
  assert.match(number.events.at(-1).text, /"Each service" needs a list/);
  const long = await simulate(typed("array"), simulationSchema.parse({ inputs: { services: Array.from({ length: 101 }, (_, i) => i) } }));
  assert.equal(long.status, "error");
  assert.match(long.events.at(-1).text, /at most 100 items/);
});

test("repeats over a list that an earlier step produced and relaunches delegates per item", async () => {
  const workflow = arrangeWorkflow({
    id: "audit", title: "Audit", defaultRetries: 3,
    steps: [
      { kind: "start", id: "start", title: "Start", next: "find" },
      { kind: "agent", id: "find", title: "Find", mode: "send", input: "List the services.", next: "loop",
        outputSchema: { type: "object", properties: { services: { type: "array" } }, required: ["services"] } },
      { kind: "foreach", id: "loop", title: "Each service", items: "step.find.services", each: "check", next: "end" },
      { kind: "delegate", id: "check", title: "Check", input: "Check {{step.loop.item}}.", outputs: ["status"], next: "wait" },
      { kind: "await", id: "wait", title: "Wait", delegates: ["check"], next: "report" },
      { kind: "agent", id: "report", title: "Report", mode: "send", input: "{{step.loop.item}}: {{step.check.status}}", next: "loop" },
      { kind: "end", id: "end", title: "End" },
    ],
  });
  assert.deepEqual(preflight(workflow), []);
  const result = await simulate(workflow, simulationSchema.parse({ turns: ['```json\n{"services":["api","billing"]}\n```'] }));
  assert.equal(result.status, "completed");
  const launches = result.events.filter(({ text }) => text.startsWith('Started delegate "Check"'));
  assert.deepEqual(launches.map(({ prompt }) => prompt.split("\n")[0]), ["Check api.", "Check billing."]);
  assert.match(result.events.findLast(({ prompt }) => prompt).prompt, /billing: Simulated status/);
});

test("stops a delegate the previous item left running", async (t) => {
  const f = fixture(t, arrangeWorkflow({
    id: "fire", title: "Fire", defaultRetries: 3, inputs: [{ name: "services", label: "Services" }],
    steps: [
      { kind: "start", id: "start", title: "Start", next: "loop" },
      { kind: "foreach", id: "loop", title: "Each service", items: "input.services", each: "notify", next: "end" },
      { kind: "delegate", id: "notify", title: "Notify", input: "Notify {{step.loop.item}}.", next: "work" },
      { kind: "agent", id: "work", title: "Work", mode: "send", input: "Work on {{step.loop.item}}.", next: "loop" },
      { kind: "end", id: "end", title: "End" },
    ],
  }));
  await f.start({ services: "api\nbilling" });
  const first = f.runner.get(agentId).delegates.notify.agentId;
  const run = await f.complete("work-api");
  assert.deepEqual(f.stops, [first]);
  assert.notEqual(run.delegates.notify.agentId, first);
  assert.equal(run.delegates.notify.status, "running");
});

test("ends a run whose loops never wait for an agent", async () => {
  const workflow = patchWorkflow();
  workflow.steps = workflow.steps.map((step) => step.id === "loop" ? { ...step, each: "loop", next: "loop" } : step);
  const result = await simulate(workflow, simulationSchema.parse({ inputs: { services: "a\nb" } }));
  assert.equal(result.status, "exhausted");
  assert.match(result.events.at(-1).text, /loop limit/);
});

test("routes, arranges and preflights a For each step", () => {
  const workflow = patchWorkflow();
  const loop = workflow.steps.find(({ id }) => id === "loop");
  assert.deepEqual(routes(loop), [
    { id: "each", label: "Each item", target: "patch" }, { id: "next", label: "Done", target: "end" },
  ]);
  assert.equal(setRoute(loop, "each", "merge").each, "merge");
  assert.deepEqual([...loopRoutes(workflow)].sort(), ["approve/declined", "merge/next"]);
  assert.deepEqual(preflight(workflow), []);
  const place = (id) => workflow.steps.find((step) => step.id === id).position;
  assert.equal(place("end").y, 0);
  assert.notEqual(place("patch").y, 0);
  assert.equal(routes(removeStep(workflow, "patch").steps.find(({ id }) => id === "loop"))[0].target, null);
  const created = stepTypes.foreach.create({ id: "new", title: "For each", position: { x: 0, y: 0 } });
  assert.equal(workflowSchema.safeParse({ ...workflow, steps: [...workflow.steps, created] }).success, true);

  const errors = (change) => preflight({ ...workflow, steps: workflow.steps.map((step) => ({ ...step, ...change(step) })) })
    .filter(({ severity }) => severity === "error").map(({ message }) => message);
  assert.deepEqual(errors((step) => step.id === "loop" ? { items: "" } : {}), ['Choose the list that "Each service" repeats over.']);
  assert.deepEqual(errors((step) => step.id === "loop" ? { items: "input.repos" } : {}),
    ['"Each service" repeats over undeclared value input.repos.']);
  assert.deepEqual(errors((step) => step.id === "merge" ? { next: "end" } : step.id === "approve" ? { declined: "end" } : {}),
    ['Connect the last step for each item back to "Each service".']);
  assert.deepEqual(errors((step) => step.id === "merge" ? { input: "Merge {{step.loop.name}}." } : {}),
    ['"Merge" refers to undeclared value step.loop.name.']);
});

function fanOutWorkflow(change = {}) {
  return arrangeWorkflow({
    id: "fan-out", title: "Patch in parallel", defaultRetries: 3,
    inputs: [{ name: "services", label: "Services", required: true }],
    steps: [
      { kind: "start", id: "start", title: "Start", next: "fan" },
      { kind: "foreach", id: "fan", title: "Patch each service", items: "input.services", parallel: true, concurrency: 2,
        each: "patch", next: "review", ...change },
      { kind: "delegate", id: "patch", title: "Patch", outputs: ["branch"], maxRetries: 1, next: "fan",
        input: "Patch {{step.fan.item}} ({{step.fan.index}} of {{step.fan.total}})." },
      { kind: "foreach", id: "review", title: "Review each patch", items: "step.fan.results", each: "approve", next: "end" },
      { kind: "checkpoint", id: "approve", title: "Approve merge", approved: "review", declined: "review",
        message: "Merge {{step.review.item.value}} from {{step.review.item.branch}}? ({{step.review.item.status}})" },
      { kind: "end", id: "end", title: "End" },
    ],
  });
}

test("runs items in parallel up to the limit, retries a failed item, and keeps results in list order", async (t) => {
  const f = fixture(t, fanOutWorkflow());
  assert.deepEqual(preflight(f.workflow), []);
  const started = await f.start({ services: "api\nbilling\nsearch" });
  assert.equal(started.status, "waiting");
  assert.equal(started.stepId, "fan");
  assert.deepEqual(f.launches.map(({ text }) => text.split("\n")[0]), ["Patch api (1 of 3).", "Patch billing (2 of 3)."]);

  await f.finish(f.launches[1], {}, "failed");
  assert.equal(f.launches.length, 3);
  assert.equal(f.launches[2].text.split("\n")[0], "Patch billing (2 of 3).");
  assert.equal(f.runner.get(agentId).delegates["patch#1"].attempt, 2);

  await f.finish(f.launches[0], { branch: "fix-api" });
  assert.equal(f.launches[3].text.split("\n")[0], "Patch search (3 of 3).");
  await f.finish(f.launches[3], { branch: "fix-search" });
  assert.equal(f.runner.get(agentId).status, "waiting");
  const run = await f.finish(f.launches[2], {}, "failed");
  assert.equal(f.launches.length, 4);
  assert.deepEqual(run.results.fan, { total: 3, completed: 2, failed: 1, results: [
    { branch: "fix-api", value: "api", status: "completed" },
    { value: "billing", status: "failed" },
    { branch: "fix-search", value: "search", status: "completed" },
  ] });
  assert.equal(run.status, "awaiting-input");
  assert.equal(run.checkpoint.message, "Merge api from fix-api? (completed)");
  assert.equal((await f.answer("approved")).checkpoint.message, "Merge billing from ? (failed)");
});

test("Live Runs reports local loop progress without counting retries as completed items", async (t) => {
  const f = fixture(t, fanOutWorkflow());
  const live = new WorkspaceStore(f.store);
  const run = await f.start({ services: "api\nbilling\nsearch" });
  const initial = await live.listLive();
  assert.equal(initial.redis, "unconfigured");
  assert.equal(initial.runs[0].progress, "0 of 3 succeeded");
  await f.finish(f.launches[1], {}, "failed");
  await f.finish(f.launches[0], { branch: "fix-api" });
  assert.equal((await live.listLive()).runs[0].progress, "1 of 3 succeeded");
  await f.finish(f.launches[3], { branch: "fix-search" });
  await f.finish(f.launches[2], {}, "failed");
  assert.equal((await live.listLive()).runs[0].progress, "Item 1 of 3");
  f.runner.stop(agentId, run.id);
  assert.deepEqual((await live.listLive()).runs, []);
});

test("stops the running items when the run is stopped", async (t) => {
  const f = fixture(t, fanOutWorkflow());
  const run = await f.start({ services: "api\nbilling\nsearch" });
  const stopped = f.runner.stop(agentId, run.id);
  await f.runner.stopDelegates(stopped, f.agent);
  assert.deepEqual(f.stops, f.launches.map((task) => task.agentId));
  await f.finish(f.launches[0], { branch: "late" });
  assert.equal(f.launches.length, 2);
  assert.equal(f.runner.get(agentId).status, "stopped");
});

test("simulates a parallel loop followed by one approval per result", async () => {
  const result = await simulate(fanOutWorkflow(), simulationSchema.parse({
    inputs: { services: "api\nbilling\nsearch" }, checkpoints: [{ choice: "approved" }, { choice: "declined" }, { choice: "approved" }],
  }));
  assert.equal(result.status, "completed");
  assert(result.events.some(({ text }) => text === "Running 3 items, up to 2 at a time."));
  assert(result.events.some(({ text }) => text === "Finished all 3 items: 3 completed, 0 failed."));
  assert.deepEqual(result.events.flatMap(({ checkpoint }) => checkpoint?.receipt ? [checkpoint.receipt.scope] : []), [
    "Merge api from Simulated branch? (completed)", "Merge billing from Simulated branch? (completed)",
    "Merge search from Simulated branch? (completed)",
  ]);
  const empty = await simulate(fanOutWorkflow(), simulationSchema.parse({ inputs: { services: "," } }));
  assert.equal(empty.status, "completed");
  assert.equal(empty.events.filter(({ text }) => text === "The list is empty. Skipping its steps.").length, 2);
});

test("preflights a parallel loop and reads nested values from an item", () => {
  const errors = (workflow) => preflight(workflow).filter(({ severity }) => severity === "error").map(({ message }) => message);
  const shape = 'To run "Patch each service" in parallel, connect Each item to one Delegate step that routes back to it.';
  assert.deepEqual(errors(fanOutWorkflow({ each: "approve" })), [shape]);
  const chained = fanOutWorkflow();
  chained.steps.find(({ id }) => id === "patch").next = "review";
  assert.deepEqual(errors(chained), [shape]);
  assert.deepEqual(errors(fanOutWorkflow({ parallel: false })), ['"Review each patch" repeats over undeclared value step.fan.results.']);
  assert.throws(() => fanOutWorkflow({ concurrency: 21 }), /expected number to be <=20/);
  assert.equal(renderText("{{step.l.item.name}}/{{step.l.item.owner.team}}/{{step.l.item.missing}}", {},
    { l: { item: { name: "api", owner: { team: "core" } } } }), "api/core/");
});
