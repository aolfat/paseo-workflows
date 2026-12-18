import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { exampleWorkflow } from "../shared/workflow.ts";
import { agentLocation, agentOptionLabel, runOptionsSchema } from "../shared/run.ts";
import { deleteWorkflow, restoreWorkflowVersion } from "../shared/contracts.ts";
import { evidence } from "../server/evidence.ts";
import { Runner } from "../server/runner.ts";
import { simulate, simulationSchema } from "../server/simulate.ts";
import { Store } from "../server/store.ts";
import { preflight } from "../shared/authoring.ts";
import { openai, verifyOpenAIFile } from "../server/openai.ts";

const agentId = "sandbox-agent";

function fixture(t, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), "workflows-runner-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new Store(directory);
  const workflow = exampleWorkflow();
  const messages = [];
  let latest = null;
  let active = null;
  const agent = {
    async snapshot() { return { turnId: active, blocked: false, title: "Test session" }; },
    async latestTurn() { return latest; },
    async send(text, id) { messages.push({ text, id }); },
  };
  const judge = {
    async decide(_step, input) { return { outcomeId: input.includes("MEASURED_RESULT") ? "pass" : "fail" }; },
    async corrections() { return "Run the experiment and report the result."; },
    ...overrides,
  };
  const runner = new Runner(store, judge);
  t.after(() => runner.close());
  function record(id, text, message = messages.at(-1)) {
    active = null;
    latest = { id, items: [
      { type: "user_message", text: message?.text ?? "Report evidence from the experiment.", clientMessageId: message?.id },
      { type: "assistant_message", text },
    ] };
    return latest;
  }
  return {
    directory, store, workflow, judge, agent, runner, messages, record,
    activate(turnId) { active = turnId; },
    start(extra = {}) {
      return runner.start(workflow, runOptionsSchema.parse({ workflowId: workflow.id, agentId, ...extra }), agent);
    },
    async complete(id, text) {
      record(id, text);
      await runner.turnEnded(agentId, id, "completed", agent);
      return runner.get(agentId);
    },
  };
}

test("judges a completed turn, retries with corrections, and stops on Pass", async (t) => {
  const f = fixture(t);
  assert.equal((await f.start()).status, "waiting");
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0].text, /^Continue the experiment · Work the task\n\nRun the next experiment/);
  assert.equal(f.runner.get(agentId).events.at(-1).prompt, f.messages[0].text);
  assert.equal((await f.complete("t1", "I will run it later.")).status, "waiting");
  assert.equal(f.messages[1].text, "Continue the experiment · Work the task\n\nRun the experiment and report the result.");
  const result = await f.complete("t2", "MEASURED_RESULT: 12 of 12.");
  assert.equal(result.status, "completed");
  assert.deepEqual(result.retries, { retry: 1 });
  assert.match(result.events.map(({ text }) => text).join("\n"), /Fail[\s\S]+Retry 1 of 3[\s\S]+Pass/);
  assert.equal(f.messages.length, 2);
});

test("retries a failed decision after restart without replaying the completed agent step", async (t) => {
  const requests = [];
  const f = fixture(t, { async decide(decision, input) {
    requests.push({ decision, input });
    if (requests.length === 1) throw new Error("The judge credential is unavailable.");
    return { outcomeId: "pass" };
  } });
  const started = await f.start();
  const failed = await f.complete("completed-work", "MEASURED_RESULT: publication already verified.");
  assert.equal(failed.status, "error");
  assert.equal(failed.pendingDecision.turnId, "completed-work");
  assert.match(failed.events.at(-1).text, /credential is unavailable/);
  f.runner.close();
  const restored = new Store(f.directory);
  restored.restore();
  const runner = new Runner(restored, f.judge);
  t.after(() => runner.close());
  const target = { agentId, runId: started.id, stepId: failed.stepId, turnId: failed.pendingDecision.turnId };
  f.activate("unrelated-turn");
  await assert.rejects(runner.retryDecision(target, f.agent), /idle agent/);
  f.activate(null);
  const retries = await Promise.allSettled([runner.retryDecision(target, f.agent), runner.retryDecision(target, f.agent)]);
  assert.deepEqual(retries.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
  const done = runner.get(agentId);
  assert.equal(done.id, started.id);
  assert.equal(done.status, "completed");
  assert.equal(done.pendingDecision, undefined);
  assert.equal(f.messages.length, 1);
  assert.deepEqual(requests, [requests[0], requests[0]]);
});

test("ignores a canceled judge reply while retrying the same decision", async (t) => {
  const startedFirst = Promise.withResolvers();
  const startedRetry = Promise.withResolvers();
  const first = Promise.withResolvers();
  const retry = Promise.withResolvers();
  let calls = 0;
  const f = fixture(t, { decide() {
    if (++calls === 1) {
      startedFirst.resolve();
      return first.promise;
    }
    startedRetry.resolve();
    return retry.promise;
  } });
  const run = await f.start();
  const original = f.complete("decision-evidence", "MEASURED_RESULT");
  await startedFirst.promise;
  f.runner.agentUnavailable(agentId);
  const resumed = f.runner.retryDecision({ agentId, runId: run.id, stepId: "decision", turnId: "decision-evidence" }, f.agent);
  await startedRetry.promise;
  first.resolve({ outcomeId: "fail" });
  assert.equal((await original).status, "judging");
  retry.resolve({ outcomeId: "pass" });
  assert.equal((await resumed).status, "completed");
  assert.equal(f.messages.length, 1);
});

const riskOutput = {
  type: "object",
  properties: {
    merge_risk: { type: "string", enum: ["low", "medium", "high"] },
    evidence: { type: "object", properties: { checks: { type: "integer" } }, required: ["checks"] },
  },
  required: ["merge_risk", "evidence"],
  additionalProperties: false,
};
const outputBlock = (value, indent) => ["```json", JSON.stringify(value, null, indent), "```"].join("\n");
const reportedRisk = { merge_risk: "medium", evidence: { checks: 2 } };

test("retries invalid output with the exact schema before the report decision", async (t) => {
  let decisions = 0;
  const f = fixture(t, { async decide(step) {
    decisions++;
    assert.equal(step.prompt, 'Verify medium and {"checks":2}.');
    return { outcomeId: "pass" };
  } });
  f.workflow.defaultRetries = 2;
  const report = f.workflow.steps.find(({ kind }) => kind === "agent");
  const decision = f.workflow.steps.find(({ kind }) => kind === "decision");
  decision.prompt = "Verify {{step.agent.merge_risk}} and {{step.agent.evidence}}.";
  report.outputSchema = { ...riskOutput, properties: { ...riskOutput.properties, merge_risk: { type: "typo" } } };
  assert.throws(() => f.store.saveDefinition(f.workflow, null), /Invalid output schema for/);
  await assert.rejects(f.start(), /Invalid output schema for/);
  report.outputSchema = riskOutput;
  assert.equal((await f.start()).status, "waiting");
  const schema = outputBlock(riskOutput, 2);
  assert(f.messages[0].text.endsWith(schema));

  const missing = await f.complete("missing-risk", "Hold merge. The lease can expire before another worker takes over.");
  assert.equal(missing.status, "waiting");
  assert.deepEqual(missing.results, {});
  assert.match(f.messages[1].text, /Output validation failed: End the reply with a fenced JSON block/);
  assert(f.messages[1].text.endsWith(schema));

  const invalid = await f.complete("invalid-risk", outputBlock({ ...reportedRisk, merge_risk: "hold" }));
  assert.equal(invalid.stepId, report.id);
  assert.deepEqual(invalid.results, {});
  assert.match(f.messages[2].text, /\/merge_risk must be equal to one of the allowed values/);
  assert(f.messages[2].text.endsWith(schema));
  assert.equal(decisions, 0);

  const done = await f.complete("valid-risk", outputBlock(reportedRisk));
  assert.equal(done.status, "completed");
  assert.equal(decisions, 1);
  assert.deepEqual(done.results[report.id], reportedRisk);
  assert.deepEqual(done.retries, { [report.id]: 2 });
});

test("exhausts the output retry limit without reaching a decision", async (t) => {
  const f = fixture(t, { async decide() { assert.fail("The decision must wait for valid output."); } });
  f.workflow.defaultRetries = 1;
  f.workflow.steps.find(({ kind }) => kind === "agent").outputSchema = riskOutput;
  await f.start();
  await f.complete("missing-first", outputBlock({}));
  const exhausted = await f.complete("missing-second", outputBlock({}));
  assert.equal(exhausted.status, "exhausted");
  assert.equal(f.messages.length, 2);
  assert.deepEqual(exhausted.results, {});
});

function delegationFixture(t) {
  const f = fixture(t);
  const launches = [];
  const stops = [];
  const position = { x: 0, y: 0 };
  const step = (id, kind, next, data = {}) => ({ id, title: id, kind, position, next, ...data });
  f.workflow.steps = [
    step("start", "start", "tests"),
    step("tests", "delegate", "comments", { input: "Run tests.", outputs: ["result"], maxRetries: 1 }),
    step("comments", "delegate", "review", { input: "Read comments.", outputs: ["result"] }),
    step("review", "agent", "collect", { input: "Review the changes.", mode: "send" }),
    step("collect", "await", "report", { delegates: ["tests", "comments"] }),
    step("report", "agent", "end", { input: "{{step.tests.result}} and {{step.comments.result}}", mode: "send" }),
    { id: "end", kind: "end", title: "End", position },
  ];
  f.agent.launchDelegate = async (request) => launches.push(request);
  f.agent.stopDelegate = async (id) => stops.push(id);
  async function finish(task, result, outcome = "completed") {
    const id = `${task.agentId}-turn`;
    const turn = {
      id, items: [
        { type: "user_message", text: task.text, clientMessageId: task.messageId },
        { type: "assistant_message", text: outputBlock({ result }) },
      ],
    };
    await f.runner.delegateEnded(agentId, task.agentId, id, outcome, { async latestTurn() { return turn; } }, f.agent);
  }
  return { ...f, launches, stops, finish };
}

test("a delegated output retry includes its schema and validation error", async (t) => {
  const f = delegationFixture(t);
  const tests = f.workflow.steps.find(({ id }) => id === "tests");
  tests.outputSchema = { type: "object", properties: { result: { type: "boolean" } }, required: ["result"] };
  const schema = JSON.stringify(tests.outputSchema, null, 2);
  await f.start();
  assert(f.launches[0].text.includes(schema));
  await f.finish(f.launches[0], "passed");
  await f.finish(f.launches[1], "No comments");
  await f.complete("review-turn", "Review complete.");
  assert.match(f.launches[2].text, /previous attempt failed output validation: \/result must be boolean/);
  assert(f.launches[2].text.includes(schema));
  await f.finish(f.launches[2], true);
  assert.match(f.messages[1].text, /true and No comments/);
  assert.equal((await f.complete("report-turn", "Done")).status, "completed");
});

test("launches both delegates before review and collects each result once", async (t) => {
  const f = delegationFixture(t);
  assert.deepEqual(preflight(f.workflow), []);
  assert.equal((await f.start()).stepId, "review");
  assert.equal(f.launches.length, 2);
  assert.match(f.messages[0].text, /Review the changes/);

  const reading = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const latest = f.agent.latestTurn;
  f.agent.latestTurn = async () => {
    reading.resolve();
    await resume.promise;
    return latest();
  };
  const reviewing = f.complete("review-turn", "Review complete.");
  await reading.promise;
  await f.finish(f.launches[1], "No comments");
  assert.equal(f.runner.get(agentId).stepId, "review");
  resume.resolve();
  assert.equal((await reviewing).stepId, "collect");
  assert.equal(f.messages.length, 1);

  await Promise.all([f.finish(f.launches[0], "Tests passed"), f.finish(f.launches[0], "Tests passed")]);
  assert.equal(f.messages.length, 2);
  assert.match(f.messages[1].text, /Tests passed and No comments/);
  const done = await f.complete("report-turn", "Done");
  assert.equal(done.status, "completed");
  assert.equal(done.events.filter(({ text }) => text === 'Delegate "tests" completed.').length, 1);
  assert.equal(done.events.filter(({ text }) => text === 'Delegate "comments" completed.').length, 1);
});

test("retries only the failed delegate and stops owned children on request", async (t) => {
  const f = delegationFixture(t);
  await f.start();
  await f.finish(f.launches[0], "", "failed");
  await f.finish(f.launches[1], "No comments");
  assert.equal((await f.complete("review-turn", "Review complete.")).stepId, "collect");
  assert.equal(f.launches.length, 3);
  assert.equal(f.launches[2].title, "tests");
  assert.equal(f.runner.get(agentId).delegates.tests.attempt, 2);
  await f.finish(f.launches[0], "Late result");
  assert.equal(f.messages.length, 1);
  const stopped = f.runner.stop(agentId, f.runner.get(agentId).id);
  await f.runner.stopDelegates(stopped, f.agent);
  assert.deepEqual(f.stops, [f.launches[2].agentId]);
  await f.finish(f.launches[2], "Tests passed");
  assert.equal(f.runner.get(agentId).status, "stopped");
  assert.equal(f.messages.length, 1);
});

test("validates delegate dependencies and simulates them without real agents", async (t) => {
  const f = delegationFixture(t);
  const result = await simulate(f.workflow, simulationSchema.parse({}));
  assert.equal(result.status, "completed");
  assert.match(result.events.findLast(({ prompt }) => prompt)?.prompt, /Simulated result and Simulated result/);

  assert(preflight(f.workflow, "comments").some(({ message }) => message.includes('Launch "tests"')));
  f.workflow.steps.find(({ id }) => id === "review").input = "{{step.tests.result}}";
  assert(preflight(f.workflow).some(({ message }) => message.includes('Wait for "tests"')));
});

test("keeps the step and turn log after another run in the same session", async (t) => {
  const f = fixture(t);
  const first = await f.start();
  await f.complete("t1", "Plan only.");
  await f.complete("t2", "MEASURED_RESULT");
  const decision = f.workflow.steps.find(({ id }) => id === "decision");
  const originalTitle = decision.title;
  decision.title = "Renamed decision";
  const second = await f.start({ stepId: "end" });
  const restored = new Store(f.directory);
  assert.deepEqual(restored.history(f.workflow.id).runs.map(({ id }) => id).sort(), [first.id, second.id].sort());
  assert.equal(restored.history("other-workflow").runs.length, 0);
  assert.equal(restored.historyLog("other-workflow", agentId, first.id), null);
  const log = restored.historyLog(f.workflow.id, agentId, first.id);
  assert.equal(log.agentTitle, "Test session");
  assert.equal(log.status, "completed");
  assert.equal(log.steps.find(({ id }) => id === "decision").title, originalTitle);
  assert.deepEqual(log.events.filter(({ outcome }) => outcome).map((event) =>
    [event.stepId, event.turnId, event.outcome.id, event.nextStepId]), [
    ["decision", "t1", "fail", "retry"], ["decision", "t2", "pass", "end"],
  ]);
  assert.equal(log.events.find(({ text, turnId }) => text === "Agent turn completed." && turnId === "t1").messageId,
    f.messages[0].id);
  assert(log.events.some(({ stepId, nextStepId }) => stepId === "retry" && nextStepId === "agent"));
  assert(log.events.every(({ id }) => id));
  assert.equal(new Set(log.events.map(({ id }) => id)).size, log.events.length);
});

test("deletes only the confirmed workflow revision and keeps its history", async (t) => {
  const f = fixture(t);
  const previous = f.workflow;
  const other = { ...previous, id: "other", title: "Other workflow" };
  f.store.saveDefinition(previous, null);
  f.store.saveDefinition(other, null);
  const run = await f.start({ stepId: "end" });
  assert.equal(deleteWorkflow.input.safeParse({ previous }).success, false);
  assert.equal(deleteWorkflow.input.safeParse({ previous, confirmed: false }).success, false);
  assert.equal(deleteWorkflow.input.safeParse({ previous, confirmed: true }).success, true);
  const current = f.store.saveDefinition({ ...previous, title: "Renamed" }, previous);
  assert.throws(() => f.store.deleteDefinition(previous), /changed in another editor/);
  assert.deepEqual(f.store.deleteDefinition(current), { id: previous.id });
  const reopened = new Store(f.directory);
  assert.deepEqual(reopened.definitions(() => []), [other]);
  assert.equal(reopened.historyLog(previous.id, agentId, run.id).status, "completed");
});

test("versions saved edits and restores the full definition without changing a pinned run", async (t) => {
  const f = fixture(t);
  const baseline = f.workflow;
  writeFileSync(join(f.directory, "definitions.json"), JSON.stringify([baseline]));
  const original = f.store.definition(baseline.id);
  assert.equal(original.version, 1);
  assert.equal(f.store.workflowVersion(baseline.id, 1).savedAt, null);
  const active = await f.start();
  const edited = { ...baseline, title: "Edited workflow", steps: baseline.steps.map((step) => ({
    ...step, position: { ...step.position, y: step.position.y + 200 },
  })) };
  f.store.saveDefinition(edited, baseline);
  f.store.saveDefinition(edited, edited);
  const versions = f.store.workflowVersions(baseline.id);
  assert.deepEqual(versions.versions.map(({ version }) => version), [2, 1]);
  assert.equal(restoreWorkflowVersion.input.safeParse({ workflowId: baseline.id, version: 1, revision: versions.revision }).success, false);
  assert.throws(() => f.store.restoreDefinition(baseline.id, 1, original.revision), /changed/);
  assert.throws(() => f.store.restoreDefinition(baseline.id, 42, versions.revision), /does not exist/);
  assert.deepEqual(f.store.restoreDefinition(baseline.id, 1, versions.revision), baseline);
  const reopened = new Store(f.directory);
  assert.deepEqual(reopened.definition(baseline.id).workflow, baseline);
  assert.notEqual(reopened.definition(baseline.id).revision, original.revision);
  assert.deepEqual(reopened.workflowVersions(baseline.id).versions.map(({ version, restoredFrom }) => [version, restoredFrom]),
    [[3, 1], [2, undefined], [1, undefined]]);
  assert.deepEqual(reopened.workflowVersion(baseline.id, 2).workflow, edited);
  assert.equal(reopened.get(agentId).id, active.id);
  assert.deepEqual(reopened.get(agentId).workflow, baseline);
});

test("validates OpenAPI input schemas and keeps JSON values through execution and history", async (t) => {
  const f = fixture(t);
  const schema = {
    $schema: "https://spec.openapis.org/oas/3.1/dialect/base",
    type: "object", additionalProperties: false, required: ["pr", "publish", "options"],
    properties: {
      pr: { type: "integer", minimum: 1 },
      publish: { type: "boolean", default: false },
      options: { $ref: "#/$defs/options" },
      note: { type: "string" },
    },
    $defs: { options: { type: "object", properties: {
      url: { type: "string", format: "uri" },
      paths: { type: "array", items: { type: "string" } },
      token: { type: "string" },
      depth: { type: ["integer", "null"] },
    } } },
  };
  f.workflow.inputSchema = { ...schema, properties: { pr: { type: "typo" } } };
  assert.throws(() => f.store.saveDefinition(f.workflow, null), /Invalid workflow input schema/);
  assert.deepEqual(f.store.definitions(() => []), []);
  f.workflow.inputSchema = schema;
  f.workflow.steps.find(({ kind }) => kind === "agent").input =
    "Review {{input.pr}}. Publish {{input.publish}}. Options {{input.options}}. Note {{input.note}}.";
  const saved = f.store.saveDefinition(f.workflow, null);
  assert.deepEqual(f.store.definition(saved.id).workflow.inputSchema, schema);
  await assert.rejects(f.start(), /must have required property 'pr'/);
  await assert.rejects(f.start({ inputs: { pr: "123", publish: false, options: {} } }), /\/pr must be integer/);
  await assert.rejects(f.start({ inputs: { pr: 123, publish: null, options: {} } }), /\/publish must be boolean/);
  await assert.rejects(f.start({ inputs: { pr: 0, publish: false, options: { url: "bad" }, extra: true } }),
    /does not allow 'extra'.*\/pr must be >= 1.*\/options\/url must match format/);
  assert.equal(f.runner.get(agentId), null);
  assert.deepEqual(f.messages, []);

  const inputs = { pr: 123, options: { depth: null, paths: ["src"], token: "typed-fixture-token" } };
  const run = await f.start({ inputs });
  assert.equal(run.inputs.publish, false);
  assert.equal(f.messages[0].text, `Continue the experiment · Work the task\n\nReview 123. Publish false. Options ${JSON.stringify(inputs.options)}. Note .`);
  await f.complete("typed", "MEASURED_RESULT typed-fixture-token");
  const log = new Store(f.directory).historyLog(f.workflow.id, agentId, run.id);
  assert.deepEqual(log.inputs, { ...inputs, publish: false, options: { ...inputs.options, token: "[redacted]" } });
  assert.equal(log.events.find(({ bindings }) => bindings).bindings["input.publish"], "false");
  assert.doesNotMatch(JSON.stringify(log), /typed-fixture-token/);
  const explicit = await f.start({ inputs: { ...inputs, publish: true } });
  assert.equal(explicit.inputs.publish, true);
  assert.match(f.messages.at(-1).text, /Publish true\./);
  assert.equal((await f.complete("explicit", "MEASURED_RESULT")).status, "completed");
});

test("observes the already-running turn or the next turn without sending input", async (t) => {
  const f = fixture(t);
  f.activate("t1");
  await assert.rejects(f.start(), /agent is busy/);
  assert.equal((await f.start({ stepId: "decision" })).turnId, "t1");
  await f.runner.turnEnded(agentId, "old", "completed", f.agent);
  assert.equal(f.runner.get(agentId).status, "waiting");
  assert.equal(f.messages.length, 0);
  assert.equal((await f.complete("t1", "MEASURED_RESULT")).status, "completed");
  assert.equal((await f.start({ silent: true })).turnId, null);
  f.runner.turnStarted(agentId, "t2");
  assert.equal(f.runner.get(agentId).turnId, "t2");
  assert.equal((await f.complete("t2", "MEASURED_RESULT")).status, "completed");
  assert.equal(f.messages.length, 0);
  f.workflow.steps.find(({ kind }) => kind === "agent").mode = "observe";
  f.activate("t3");
  assert.equal((await f.start()).turnId, "t3");
  assert.equal((await f.complete("t3", "MEASURED_RESULT")).status, "completed");
  assert.equal(f.messages.length, 0);
});

test("enforces inherited and explicit retry limits including zero", async (t) => {
  const f = fixture(t);
  await f.start();
  for (const turn of ["first", "second", "third"]) assert.equal((await f.complete(turn, "Plan only")).status, "waiting");
  assert.equal((await f.complete("fourth", "Plan only")).status, "exhausted");
  assert.equal(f.messages.length, 4);
  f.workflow.steps.find(({ kind }) => kind === "retry").maxRetries = 0;
  await f.start();
  assert.equal((await f.complete("fifth", "Plan only")).status, "exhausted");
  assert.equal(f.messages.length, 5);
});

test("uses configured text when corrections are off or fail", async (t) => {
  let calls = 0;
  const f = fixture(t, { async corrections() { calls++; throw new Error("Network"); } });
  const retry = f.workflow.steps.find(({ kind }) => kind === "retry");
  retry.corrections = false;
  retry.message = "My exact instructions.";
  const first = await f.start();
  await f.complete("t1", "Plan only");
  assert.equal(f.messages.at(-1).text, `Continue the experiment · Work the task\n\n${retry.message}`);
  assert.equal(calls, 0);
  f.runner.stop(agentId, first.id);
  retry.corrections = true;
  await f.start();
  await f.complete("t2", "Plan only");
  assert.equal(calls, 1);
  assert.equal(f.messages.at(-1).text, `Continue the experiment · Work the task\n\n${retry.message}`);
});

test("drops duplicate events and pauses if a newer turn starts during judging", async (t) => {
  let calls = 0;
  const entered = Promise.withResolvers();
  const model = Promise.withResolvers();
  const f = fixture(t, {
    async decide() { calls++; entered.resolve(); return model.promise; },
  });
  await f.start();
  f.record("t1", "Plan only");
  const judgment = f.runner.turnEnded(agentId, "t1", "completed", f.agent);
  await entered.promise;
  await f.runner.turnEnded(agentId, "t1", "completed", f.agent);
  f.activate("t2");
  f.runner.turnStarted(agentId, "t2");
  model.resolve({ outcomeId: "fail" });
  await judgment;
  assert.equal(calls, 1);
  assert.equal(f.messages.length, 1);
  assert.equal(f.runner.get(agentId).status, "paused");
});

test("ignores an unrelated message and pauses on cancellation", async (t) => {
  const f = fixture(t);
  await f.start();
  f.record("t1", "Plan only", { text: "A different message.", id: "other-id" });
  await f.runner.turnEnded(agentId, "t1", "completed", f.agent);
  assert.equal(f.runner.get(agentId).status, "paused");
  await f.start();
  f.record("t2", "Partial response.");
  await f.runner.turnEnded(agentId, "t2", "canceled", f.agent);
  assert.equal(f.runner.get(agentId).status, "paused");
  assert.equal(f.runner.get(agentId).events.at(-1).answer, "Partial response.");
  assert.equal(f.messages.length, 2);
});

test("restores interrupted runs without resending and rejects stale saves", async (t) => {
  const f = fixture(t);
  const first = await f.start();
  f.store.put({ ...first, events: first.events.map(({ time, text }) => ({ time, text })) });
  f.runner.close();
  const restored = new Store(f.directory);
  assert.equal(restored.restore().length, 1);
  const restarted = new Runner(restored, f.judge);
  t.after(() => restarted.close());
  f.record("t1", "Plan only");
  await restarted.turnEnded(agentId, "t1", "completed", f.agent);
  assert.equal(restarted.get(agentId).status, "paused");
  assert.equal(restarted.get(agentId).id, first.id);
  assert.equal(restored.historyLog(f.workflow.id, agentId, first.id).events[0].text, "Started workflow.");
  assert.equal(f.messages.length, 1);
  const [base] = restored.definitions(() => [f.workflow]);
  const { revision } = restored.definition(base.id);
  restored.saveDefinition({ ...base, title: "Renamed" }, base);
  assert.throws(() => restored.saveDefinition({ ...base, title: "Stale" }, base), /changed in another editor/);
  assert.throws(() => restored.updateDefinition({ ...base, title: "Stale tool edit" }, revision), /changed/);
  const current = restored.definition(base.id);
  assert.notEqual(current.revision, revision);
  assert.equal(restored.updateDefinition({ ...current.workflow, title: "Updated by tool" }, current.revision).workflow.title, "Updated by tool");
});

test("archives checkpoint history with the captured inputs and outputs", async (t) => {
  const f = fixture(t);
  f.workflow.inputs = [
    { name: "pr", label: "Pull request", required: true },
    { name: "api_token", label: "API token" },
  ];
  const prepare = f.workflow.steps.find(({ id }) => id === "agent");
  Object.assign(prepare, { input: "Prepare {{input.pr}} using {{input.api_token}}.", outputs: ["sha"] });
  const decision = f.workflow.steps.find(({ id }) => id === "decision");
  decision.outcomes[0].target = "approve";
  f.workflow.steps.push(
    { id: "approve", kind: "checkpoint", title: "Approve", position: { x: 900, y: 0 },
      message: "Publish {{input.pr}} at {{step.agent.sha}}?", approved: "publish", declined: "end" },
    { id: "publish", kind: "agent", title: "Publish", position: { x: 1200, y: 0 },
      input: "Publish {{step.agent.sha}}. User note {{step.approve.response}}.", mode: "send", next: "end" },
  );
  await assert.rejects(f.start(), /Enter Pull request/);
  const started = await f.start({ inputs: { pr: "#123", api_token: "private-fixture-value" } });
  assert.match(f.messages[0].text, /Prepare #123 using private-fixture-value/);
  const parked = await f.complete("prepared", 'MEASURED_RESULT\n```json\n{"sha":"abc123"}\n```');
  assert.equal(parked.status, "awaiting-input");
  assert.equal(parked.checkpoint.message, "Publish #123 at abc123?");
  assert.equal(parked.events.find(({ judgment }) => judgment).judgment.evidence.includes("MEASURED_RESULT"), true);
  f.runner.close();
  const restored = new Store(f.directory);
  assert.equal(restored.restore().length, 0);
  const runner = new Runner(restored, f.judge);
  t.after(() => runner.close());
  const answer = { agentId, runId: started.id, checkpointId: parked.checkpoint.id, choice: "approved", response: "Proceed" };
  const attempts = await Promise.allSettled([
    runner.answerCheckpoint(answer, f.agent, "paseo-client"), runner.answerCheckpoint(answer, f.agent, "paseo-client"),
  ]);
  assert.equal(attempts.filter(({ status }) => status === "fulfilled").length, 1);
  assert.equal(f.messages.length, 2);
  assert.equal(f.messages[1].text, "Continue the experiment · Publish\n\nPublish abc123. User note Proceed.");
  assert.equal(runner.get(agentId).id, started.id);
  assert.equal(runner.get(agentId).events.find(({ checkpoint }) => checkpoint).checkpoint.response, "Proceed");
  assert.equal(runner.get(agentId).events.at(-1).prompt, f.messages[1].text);
  assert.deepEqual(runner.get(agentId).events.at(-1).bindings, { "step.agent.sha": "abc123", "step.approve.response": "Proceed" });
  f.record("published", "Finished.");
  await runner.turnEnded(agentId, "published", "completed", f.agent);
  await runner.start(f.workflow, runOptionsSchema.parse({ workflowId: f.workflow.id, agentId,
    stepId: "end", inputs: { pr: "#456" } }), f.agent);
  const log = restored.historyLog(f.workflow.id, agentId, started.id);
  assert.deepEqual(log.inputs, { pr: "#123", api_token: "[redacted]" });
  assert.deepEqual(log.results.agent, { sha: "abc123" });
  assert.equal(log.workflow.steps.find(({ id }) => id === "approve").approved, "publish");
  const request = log.events.find(({ bindings }) => bindings?.["input.pr"] === "#123");
  assert.match(request.prompt, /using \[redacted\]/);
  assert.equal(request.bindings["input.api_token"], "[redacted]");
  const finish = log.events.find(({ turnId, outputs }) => turnId === "prepared" && outputs);
  assert.deepEqual(finish.outputs, { sha: "abc123" });
  assert.equal(finish.messageId, request.messageId);
  assert.match(finish.answer, /MEASURED_RESULT/);
  assert.doesNotMatch(JSON.stringify(log), /private-fixture-value/);
});

test("validates a typed checkpoint reply before advancing and records its values", async (t) => {
  const f = fixture(t);
  f.workflow.steps.push({
    id: "consent", title: "Schedule", kind: "checkpoint", position: { x: 0, y: 0 }, message: "When?",
    approved: "agent", declined: "end", inputSchema: {
      type: "object", required: ["when"], additionalProperties: false,
      properties: { when: { type: "string", format: "date-time" }, notify: { type: "boolean", default: false } },
    },
  });
  f.workflow.steps.find(({ id }) => id === "agent").input = "Schedule for {{step.consent.when}}. Notify: {{step.consent.notify}}. {{approval.consent}}";
  const run = await f.start({ stepId: "consent" });
  assert.equal(run.status, "awaiting-input");
  assert.deepEqual(run.checkpoint.inputSchema, f.workflow.steps.at(-1).inputSchema);
  const reply = { agentId, runId: run.id, checkpointId: run.checkpoint.id, choice: "approved", response: "" };
  await assert.rejects(f.runner.answerCheckpoint({ ...reply, inputs: { when: "2026-12-14T18:00" } }, f.agent, "paseo-client"), /date-time/);
  assert.equal(f.runner.get(agentId).checkpoint.id, run.checkpoint.id);
  assert.equal(f.messages.length, 0);
  const when = "2026-12-14T18:00:00Z";
  const resumed = await f.runner.answerCheckpoint({ ...reply, inputs: { when } }, f.agent, "paseo-client");
  assert.equal(resumed.status, "waiting");
  assert.match(f.messages[0].text, /Schedule for 2026-12-14T18:00:00Z\. Notify: false\./);
  assert.deepEqual(resumed.events.find(({ checkpoint }) => checkpoint).outputs, { when, notify: false, choice: "approved", response: "" });
  const receipt = { source: "paseo-client", runId: run.id, stepId: "consent", checkpointId: run.checkpoint.id,
    choice: "approved", scope: "When?", response: "" };
  assert.deepEqual(resumed.approvalReceipts.consent, receipt);
  assert.deepEqual(resumed.events.find(({ checkpoint }) => checkpoint).checkpoint.receipt, receipt);
  assert(f.messages[0].text.endsWith(JSON.stringify(receipt)));
});

test("checks the key from the chosen env file and distinguishes file and authentication errors", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "workflows-credentials-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "test.env");
  await assert.rejects(verifyOpenAIFile(file, assert.fail), /could not read/);
  writeFileSync(file, "OTHER_TOKEN=fixture-value\n");
  await assert.rejects(verifyOpenAIFile(file, assert.fail), /needs a value for OPENAI_API_KEY/);
  writeFileSync(file, "OTHER_TOKEN=fixture-value\nOPENAI_API_KEY='fixture-key'\n");
  await assert.rejects(verifyOpenAIFile(file, async () => new Response("fixture-key", { status: 401 })),
    /OpenAI rejected the API key \(HTTP 401\)/);
  await verifyOpenAIFile(file, async (url, options) => {
    assert.equal(url, "https://api.openai.com/v1/decisions");
    assert.equal(options.headers.Authorization, "Bearer fixture-key");
    assert.equal(options.redirect, "error");
    assert.equal(JSON.parse(options.body).input, "Connection test");
    assert.doesNotMatch(options.body, /fixture-value|fixture-key/);
    return Response.json({ answers: [{ name: "workflow_outcome", type: "choice", choice: "Pass" }] });
  });
});

test("routes a custom outcome to another step and rejects disconnected reachable routes", async (t) => {
  const f = fixture(t, { async decide() { return { outcomeId: "review" }; } });
  const node = f.workflow.steps.find(({ kind }) => kind === "decision");
  node.outcomes.push({ id: "review", label: "Review", target: null });
  await assert.rejects(f.start(), /Connect "Review"/);
  node.outcomes.at(-1).target = "end";
  await f.start();
  const result = await f.complete("t1", "Reviewed.");
  assert.equal(result.status, "completed");
  assert.match(result.events.map(({ text }) => text).join("\n"), /→ Review/);
});

test("limits the evidence sent to the judge and scrubs common credential formats", () => {
  const turn = { id: "t1", items: [
    { type: "assistant_message", text: "Authorization: Bearer secret-value" },
    { type: "tool_call", name: "shell", status: "completed", detail: { type: "shell", command: "hidden command", output: "check passed" } },
    { type: "tool_call", name: "read", status: "completed", detail: { type: "read", content: "hidden file" } },
    { type: "reasoning", text: "hidden reasoning" },
  ] };
  const brief = evidence("test objective", turn, false);
  const extended = evidence("test objective", turn, true);
  assert.doesNotMatch(brief, /check passed/);
  assert.match(extended, /check passed/);
  assert.doesNotMatch(extended, /hidden|secret-value/);
});

test("sends a choice request to Decisions and validates the returned value", async () => {
  let choice = "Fail";
  const judge = openai(() => "test-key", async (url, options) => {
    assert.equal(url, "https://api.openai.com/v1/decisions");
    const body = JSON.parse(options.body);
    assert.equal(body.model, "gpt-6-luna");
    assert.deepEqual(body.questions[0].choices.map(({ value }) => value), ["Pass", "Fail"]);
    return Response.json({ answers: [{ type: "choice", name: "workflow_outcome", choice, confidence: 0.9 }] });
  });
  const step = exampleWorkflow().steps.find(({ kind }) => kind === "decision");
  const { signal } = new AbortController();
  assert.deepEqual(await judge.decide(step, "A plan.", signal), { outcomeId: "fail", confidence: 0.9 });
  choice = "Unexpected";
  await assert.rejects(judge.decide(step, "A plan.", signal), /did not return a configured workflow outcome/);
});

test("labels run agents with their folder and branch", () => {
  assert.equal(agentLocation("/Users/me/code/pr-review-sandbox/", "feat/refunds"), "pr-review-sandbox (feat/refunds)");
  assert.equal(agentLocation("C:\\code\\notes", null), "notes");
  assert.equal(agentLocation("/", "main"), undefined);
  assert.equal(agentOptionLabel({ id: "a", label: "Review run", location: "pr-review-sandbox (feat/refunds)", running: true }),
    "Review run · pr-review-sandbox (feat/refunds) · running");
  assert.equal(agentOptionLabel({ id: "a", label: "paseo plugin install git:example/paseo-workflows", running: false }),
    "paseo plugin install gi…");
  assert.equal(agentLocation("/code/a-very-long-checkout-folder-name-here", "fix/a-very-long-branch-name-for-the-layout"),
    "a-very-long-checkout-fo… (fix/a-very-long-branch-…)");
});
