import { ApprovalService } from "../server/approvals.ts";
import { SlackChannel } from "../server/slack.ts";
import { fakeSlack } from "./fake-slack.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createClient } from "redis";
import { RedisBackend } from "../server/redis-store.ts";
import { Store } from "../server/store.ts";
import { WorkspaceStore } from "../server/workspace-store.ts";
import { Runner } from "../server/runner.ts";
import { arrangeWorkflow } from "../shared/authoring.ts";
import { liveRunsSchema } from "../shared/live-runs.ts";
import { runOptionsSchema } from "../shared/run.ts";
import { exampleWorkflow } from "../shared/workflow.ts";

const url = process.env.WORKFLOWS_TEST_REDIS_URL;
if (!url) throw new Error("Set WORKFLOWS_TEST_REDIS_URL to a Redis you can write test keys to, such as redis://127.0.0.1:6390.");

/** A key prefix of this test's own, deleted when the test ends. */
function isolatedPrefix(t) {
  const prefix = `paseo-workflows-test:${randomUUID()}:`;
  t.after(async () => {
    const client = createClient({ url });
    await client.connect();
    for await (const keys of client.scanIterator({ MATCH: `${prefix}*`, COUNT: 500 })) {
      if (keys.length) await client.del(keys);
    }
    await client.close();
  });
  return prefix;
}

async function open(t, prefix, options = {}) {
  const backend = new RedisBackend({ url, prefix, hostId: "host-a", log: () => {}, ...options });
  await backend.open();
  t.after(() => backend.close());
  return backend;
}

async function until(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) assert.fail("Timed out waiting for the change to arrive.");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("keeps saved workflows and their versions across restarts", async (t) => {
  const prefix = isolatedPrefix(t);
  const first = await open(t, prefix);
  const store = new Store(first);
  const workflow = store.saveDefinition(exampleWorkflow(), null);
  store.saveDefinition({ ...workflow, title: "Renamed experiment" }, workflow);
  await first.close();

  const reopened = new Store(await open(t, prefix));
  assert.equal(reopened.definition(workflow.id).workflow.title, "Renamed experiment");
  assert.deepEqual(reopened.workflowVersions(workflow.id).versions.map(({ version, title }) => [version, title]),
    [[2, "Renamed experiment"], [1, workflow.title]]);
});

test("shares saved workflows between hosts on the same prefix", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = new Store(await open(t, prefix, { hostId: "host-a" }));
  const b = new Store(await open(t, prefix, { hostId: "host-b" }));
  assert.deepEqual(b.definitions(() => []), []);

  const saved = a.saveDefinition(exampleWorkflow(), null);
  await until(() => b.definitions(() => []).some(({ id }) => id === saved.id));

  const { revision } = b.definition(saved.id);
  b.updateDefinition({ ...saved, title: "Edited on host B" }, revision);
  await until(() => a.definition(saved.id).workflow.title === "Edited on host B");
  assert.equal(a.workflowVersions(saved.id).versions.length, 2);
});

test("keeps each host's runs apart and shares run history", async (t) => {
  const prefix = isolatedPrefix(t);
  const run = `run-${"a".repeat(64)}.json`;
  const archive = `history-${"b".repeat(64)}-${"c".repeat(64)}.json`;
  const hostA = await open(t, prefix, { hostId: "host-a" });
  const hostB = await open(t, prefix, { hostId: "host-b" });
  hostA.write(run, { marker: "host-a run" });
  hostA.write(archive, { marker: "shared archive" });
  await hostA.flush();

  await until(() => hostB.list().includes(archive));
  assert.equal(hostB.list().includes(run), false);
  assert.equal(hostB.read(run), undefined);

  const hostAAgain = await open(t, prefix, { hostId: "host-a" });
  assert.deepEqual(hostAAgain.read(run), { marker: "host-a run" });
  assert.deepEqual(hostAAgain.read(archive), { marker: "shared archive" });
});

function workflow(visibility = "shared") {
  return arrangeWorkflow({
    id: "report", title: "Weekly report", visibility, defaultRetries: 1,
    steps: [
      { id: "start", kind: "start", title: "Start", next: "research" },
      { id: "research", kind: "agent", title: "Research", mode: "send", input: "Find facts.", outputs: ["summary"], next: "check" },
      { id: "check", kind: "checkpoint", title: "Sign off", message: "Use {{step.research.summary}}?", approved: "write", declined: "end" },
      { id: "write", kind: "agent", title: "Write", mode: "send", input: "Report on {{step.research.summary}}.", next: "end" },
      { id: "end", kind: "end", title: "End" },
    ],
  });
}

async function host(t, prefix, agentId, leaseMs = 30000, judge = {}) {
  const directory = mkdtempSync(join(tmpdir(), "workflows-host-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const backend = await open(t, prefix, { hostId: agentId, leaseMs });
  const store = new WorkspaceStore(new Store(directory), backend);
  const runner = new Runner(store, judge);
  t.after(() => { runner.close(); store.close(); });
  const messages = [];
  let latest;
  const agent = {
    async snapshot() { return { turnId: null, blocked: false, title: agentId }; },
    async send(text, id) { messages.push({ text, id }); },
    async latestTurn() { return latest; },
  };
  return {
    runner, store, backend, messages, agent, directory,
    start(w) { return runner.start(w, runOptionsSchema.parse({ workflowId: w.id, agentId }), agent); },
    async complete(text = '```json\n{"summary":"Four ships"}\n```') {
      const id = randomUUID();
      latest = { id, items: [
        { type: "user_message", text: messages.at(-1).text, clientMessageId: messages.at(-1).id },
        { type: "assistant_message", text },
      ] };
      await runner.turnEnded(agentId, id, "completed", agent);
      return runner.get(agentId);
    },
    resume(run, confirmRetry = false, options = {}) {
      return runner.resume({ agentId, runId: run.id, workflowId: run.workflowId, revision: run.shared.revision, confirmRetry, ...options }, agent);
    },
    approve(run) {
      return runner.answerCheckpoint({ agentId, runId: run.id, checkpointId: run.checkpoint.id,
        choice: "approved", response: "Looks good" }, agent, "paseo-client");
    },
  };
}

test("a stale private selection cannot start a shared workflow with the same ID", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "a");
  const b = await host(t, prefix, "b");
  const local = a.store.saveDefinition(workflow("private"), null);
  const [selection] = a.store.definitions(() => []);
  assert.deepEqual(await a.store.forStart(local.id, selection.revision), local);
  b.store.saveDefinition(workflow(), null);
  await b.backend.flush();
  a.store.local.deleteDefinition(local);
  await assert.rejects(a.store.forStart(local.id, selection.revision), /changed/);
  const [shared] = a.store.definitions(() => []);
  assert.equal((await a.store.forStart(local.id, shared.revision)).visibility, "shared");
  const remote = b.store.catalog(shared.id).definition(shared.id).workflow;
  b.store.saveDefinition({ ...remote, title: "Updated" }, remote);
  await b.backend.flush();
  await assert.rejects(a.store.forStart(shared.id, shared.revision), /changed/);
});

test("a failed notification refresh is retried when listing runs", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "a");
  const b = await host(t, prefix, "b");
  const run = await a.start(workflow());
  const name = `shared-${run.id}.json`;
  await until(() => b.backend.read(name)?.shared.revision === run.shared.revision);
  const get = b.backend.client.get.bind(b.backend.client);
  let failed = false;
  b.backend.client.get = async (key) => {
    const raw = await get(key);
    if (!failed && JSON.parse(raw).status === "awaiting-input") {
      failed = true;
      throw new Error("Transient read failure");
    }
    return raw;
  };
  const waiting = await a.complete();
  await until(() => failed);
  const [entry] = await b.store.listShared(run.workflowId);
  assert.equal(entry.revision, waiting.shared.revision);
  assert.equal((await b.resume(waiting)).checkpoint.id, waiting.checkpoint.id);
});

test("the saved evidence drives corrections on a fresh agent after handoff", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "a");
  let correction;
  const b = await host(t, prefix, "b", 30000, {
    async decide() { return { outcomeId: "fail" }; },
    async corrections(_message, review, evidence) {
      correction = { review, evidence };
      return "Run the missing measurements.";
    },
  });
  const run = await a.start({ ...exampleWorkflow(), visibility: "shared" });
  await a.runner.handoff({ agentId: "a", runId: run.id, requested: true });
  await b.resume(await a.complete("Only one sample."));
  assert.match(correction.evidence, /Only one sample/);
  assert.match(correction.review, /Selected outcome: Fail/);
  assert.match(b.messages[0].text, /Run the missing measurements/);
});

test("an exhausted delegate cannot be offered or claimed as a retry", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "a");
  const b = await host(t, prefix, "b");
  a.agent.launchDelegate = async () => {};
  const run = await a.start(arrangeWorkflow({ ...workflow(), steps: [
    { kind: "start", id: "start", title: "Start", next: "child" },
    { kind: "delegate", id: "child", title: "Child", input: "Research", next: "collect" },
    { kind: "await", id: "collect", title: "Collect", delegates: ["child"], next: "end" },
    { kind: "end", id: "end", title: "End" },
  ] }));
  await a.runner.delegateEnded("a", run.delegates.child.agentId, null, "canceled", {}, a.agent);
  const paused = a.runner.get("a");
  assert.equal(paused.status, "paused");
  assert.deepEqual(await a.store.listShared(run.workflowId), []);
  await assert.rejects(b.resume(paused, true), /changed/);
});

async function observe(a, turn, objective = "") {
  a.agent.snapshot = async () => ({ turnId: turn?.id ?? null, blocked: false, workspace: "/original" });
  a.agent.latestTurn = async () => turn;
  const w = workflow();
  return a.runner.start(w, runOptionsSchema.parse({ workflowId: w.id, agentId: "a", silent: true, objective }), a.agent);
}

test("an abrupt crash keeps the initial observed task and never silently dispatches the configured prompt", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "a", 150);
  const b = await host(t, prefix, "b");
  const run = await observe(a, { id: "current", items: [
    { type: "user_message", text: "Check latency. password=secret123" },
  ] });
  a.store.close();
  a.runner.close();
  await new Promise((resolve) => setTimeout(resolve, 300));
  const [entry] = await b.store.listShared(run.workflowId);
  assert.equal(entry.recovery.source, "start");
  assert.equal(entry.recovery.task, "Check latency. password=[redacted]");
  assert.equal(entry.recovery.workspace, "/original");
  await assert.rejects(b.resume(run, true), /instructions/);
  const resumed = await b.resume(run, true, { observe: true });
  assert.equal(resumed.status, "waiting");
  assert.equal(resumed.nextStep, "check");
  assert.equal(b.messages.length, 0);
});

async function removeRecovery(a, run) {
  const before = await a.backend.snapshot(run.id);
  delete run.shared.recovery;
  run.shared.revision = randomUUID();
  await a.backend.commit(run.id, before, JSON.stringify(run), randomUUID(), false, true);
}

test("a legacy snapshot with no prompt requires explicit instructions", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "a");
  const b = await host(t, prefix, "b");
  await observe(a, null);
  a.runner.agentUnavailable("a");
  await a.store.drain();
  const run = a.runner.get("a");
  await removeRecovery(a, run);
  assert.equal((await a.store.listShared(run.workflowId))[0].recovery.source, "legacy");
  await assert.rejects(b.resume(run, true), /instructions/);
  await b.resume(run, true, { observe: true });
  assert.deepEqual(b.messages, []);
});

test("a legacy observation that failed to read the completed turn cannot replay the configured prompt", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "a");
  const b = await host(t, prefix, "b");
  await observe(a, { id: "lost", items: [] });
  a.agent.latestTurn = async () => { throw new Error("Turn unavailable"); };
  await a.runner.turnEnded("a", "lost", "completed", a.agent);
  await a.store.drain();
  const run = a.runner.get("a");
  assert.equal(run.status, "error");
  await removeRecovery(a, run);
  await assert.rejects(b.resume(run, true), /instructions/);
  assert.deepEqual(b.messages, []);
  assert.equal((await a.store.listShared(run.workflowId))[0].recovery.source, "legacy");
  await b.resume(run, true, { instructions: "Review the draft." });
  assert.match(b.messages[0].text, /Review the draft/);
  assert.doesNotMatch(b.messages[0].text, /Find facts/);
});

test("a pause captures user corrections before steering, even with an agent checkpoint", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "a");
  const b = await host(t, prefix, "b");
  const turn = { id: "editing", items: [{ type: "user_message", text: "Send the report." }] };
  const run = await observe(a, turn);
  turn.items.push({ type: "user_message", text: "Draft only. Do not send." });
  a.agent.steer = async (text) => { turn.items.push({ type: "user_message", text }); };
  const pause = await a.runner.handoff({ agentId: "a", runId: run.id, requested: true, pause: true }, a.agent);
  await a.runner.checkpoint("a", pause.shared.pauseId, "Prepared report.md");
  await a.runner.turnEnded("a", turn.id, "completed", a.agent);
  await a.store.drain();
  const [entry] = await a.store.listShared(run.workflowId);
  assert.equal(entry.recovery.task, "Send the report.\nDraft only. Do not send.");
  await b.resume(a.runner.get("a"), true, { instructions: entry.recovery.task });
  assert.match(b.messages[0].text, /Current assignment:\nSend the report\.\nDraft only\. Do not send\./);
  assert.doesNotMatch(b.messages[0].text, /workflows_checkpoint|pauseId/);
});

test("a long observation keeps the latest correction and preserves an explicit judge objective", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "a");
  const b = await host(t, prefix, "b");
  const turn = { id: "long", items: [{ type: "user_message", text: "x".repeat(12000) }] };
  const run = await observe(a, turn, "Check accuracy.");
  turn.items.push({ type: "user_message", text: "Do not publish. token=hidden" });
  a.agent.steer = async (text) => { turn.items.push({ type: "user_message", text }); };
  await a.runner.handoff({ agentId: "a", runId: run.id, requested: true, pause: true }, a.agent);
  await a.runner.turnEnded("a", turn.id, "completed", a.agent);
  await a.store.drain();
  const paused = a.runner.get("a");
  const { task } = paused.shared.recovery;
  assert.equal(task.length, 12000);
  assert.match(task, /Do not publish\. token=\[redacted\]$/);
  const resumed = await b.resume(paused, true, { instructions: task });
  assert.equal(resumed.objective, "Check accuracy.");
  assert.doesNotMatch(b.messages[0].text, /hidden|workflows_checkpoint/);
});

test("a pause acknowledgment preserves earlier progress without an agent checkpoint", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "a");
  const b = await host(t, prefix, "b");
  const turn = { id: "draft", items: [{ type: "user_message", text: "Prepare the draft." }] };
  const run = await observe(a, turn);
  turn.items.push({ type: "assistant_message", text: "Saved report.md. token=hidden" });
  a.agent.steer = async (text) => { turn.items.push({ type: "user_message", text }); };
  await a.runner.handoff({ agentId: "a", runId: run.id, requested: true, pause: true }, a.agent);
  turn.items.push({ type: "assistant_message", text: "Paused." });
  await a.runner.turnEnded("a", turn.id, "completed", a.agent);
  await a.store.drain();
  const paused = a.runner.get("a");
  const { task, progress } = paused.shared.recovery;
  assert.equal(progress, "Saved report.md. token=[redacted]\nPaused.");
  assert.equal(task, "Prepare the draft.");
  await b.resume(paused, true, { instructions: task });
  assert.match(b.messages[0].text, /Saved report\.md/);
  assert.doesNotMatch(b.messages[0].text, /hidden|workflows_checkpoint/);
});

test("a rejected pause leaves a scheduled handoff in place", async (t) => {
  const a = await host(t, isolatedPrefix(t), "a");
  const turn = { id: "busy", items: [{ type: "user_message", text: "Count ships." }] };
  const run = await observe(a, turn);
  const request = { agentId: "a", runId: run.id, requested: true };
  await a.runner.handoff(request);
  a.agent.steer = async () => { throw new Error("Steering unsupported"); };
  await assert.rejects(a.runner.handoff({ ...request, pause: true }, a.agent), /could not accept/);
  const waiting = a.runner.get("a");
  assert.equal(waiting.handoff, "requested");
  assert.equal(waiting.shared.pauseId, undefined);
  turn.items.push({ type: "assistant_message", text: '```json\n{"summary":"Four ships"}\n```' });
  await a.runner.turnEnded("a", turn.id, "completed", a.agent);
  await a.store.drain();
  assert.equal(a.runner.get("a").handoff, "released");
  assert.equal(await a.backend.leased(run.id), false);
});

test("a requested pause saves a single agent note and releases only when the turn ends", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "a");
  const b = await host(t, prefix, "b");
  const turn = { id: "current", items: [{ type: "user_message", text: "Count ships." }] };
  const run = await observe(a, turn);
  let id;
  a.agent.steer = async (text) => {
    id = text.match(/pauseId ([a-f0-9-]{36})/)[1];
    assert.equal(JSON.parse(await a.backend.snapshot(run.id)).shared.pauseId, id);
  };
  await a.runner.handoff({ agentId: "a", runId: run.id, requested: true, pause: true }, a.agent);
  await assert.rejects(a.runner.checkpoint("a", randomUUID(), "wrong"), /no longer active/);
  await a.runner.checkpoint("a", id, "Counted two. token=hidden");
  const saved = JSON.parse(await a.backend.snapshot(run.id));
  assert.equal(saved.shared.recovery.progress, "Counted two. token=[redacted]");
  assert.equal(await a.backend.leased(run.id), true);
  await assert.rejects(b.resume(saved, true, { instructions: "Continue" }), /lease/);
  turn.items.push({ type: "assistant_message", text: "Handoff complete." });
  await a.runner.turnEnded("a", turn.id, "completed", a.agent);
  await a.store.drain();
  const paused = a.runner.get("a");
  assert.equal(paused.status, "paused");
  assert.equal(paused.shared.recovery.source, "agent");
  assert.equal(await a.backend.leased(run.id), false);
  await b.resume(paused, true, { instructions: "Count the remaining ships." });
  assert.match(b.messages[0].text, /Counted two/);
  assert.match(b.messages[0].text, /Count the remaining ships/);
  assert.doesNotMatch(b.messages[0].text, /Find facts|hidden/);
  await assert.rejects(a.runner.checkpoint("a", id, "late"), /no longer active/);
  assert.equal((await b.complete()).status, "awaiting-input");
});

test("an idle observer records the next matching turn and captures partial work on cancellation", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "a");
  await observe(a, null);
  const turn = { id: "attached", items: [{ type: "user_message", text: "Inspect the report." }] };
  a.agent.latestTurn = async () => turn;
  await a.runner.turnStarted("a", turn.id, a.agent);
  assert.equal(a.runner.get("a").shared.recovery.task, "Inspect the report.");
  turn.items.push({ type: "assistant_message", text: "Checked section one." });
  await a.runner.turnEnded("a", turn.id, "canceled", a.agent);
  await a.store.drain();
  const [item] = await a.store.listShared("report");
  assert.equal(item.recovery.progress, "Checked section one.");
  assert.equal(item.recovery.source, "partial");
});

test("private files, versions, results and history never enter Redis even on an empty prefix", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "a");
  const w = a.store.saveDefinition(workflow("private"), null);
  a.store.saveDefinition({ ...w, title: "Confidential" }, w);
  await a.start(w);
  const run = await a.complete();
  a.store.archive(run);
  await a.backend.flush();
  const b = await host(t, prefix, "b");
  assert.deepEqual(b.store.definitions(() => []), []);
  assert.equal(new Store(a.directory).get("a").results.research.summary, "Four ships");
  assert.equal(a.store.local.workflowVersions(w.id).versions.length, 2);
  assert.throws(() => a.store.saveDefinition(workflow(), w), /visibility/);
  const client = createClient({ url });
  await client.connect();
  try {
    for await (const keys of client.scanIterator({ MATCH: prefix + "*" })) assert.equal(keys.length, 0);
  } finally { await client.close(); }
});

test("a shared checkpoint moves to a fresh host without skipping approval or replaying finished steps", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "a");
  const w = a.store.saveDefinition(workflow(), null);
  await a.backend.flush();
  const b = await host(t, prefix, "b");
  assert.equal(b.store.definitions(() => [])[0].visibility, "shared");
  const start = await a.start(w);
  assert.equal(await a.backend.leased(start.id), true);
  await assert.rejects(b.resume(start, true), /changed|lease/);
  assert.equal(b.messages.length, 0);
  const waiting = await a.complete();
  assert.equal(await a.backend.leased(start.id), false);
  await until(() => b.backend.read(`shared-${start.id}.json`)?.status === "awaiting-input");
  assert.equal((await b.store.listShared(w.id))[0].available, true);
  const moved = await b.resume(waiting);
  assert.equal(moved.id, start.id);
  assert.equal(moved.checkpoint.id, waiting.checkpoint.id);
  assert.equal(moved.checkpoint.message, "Use Four ships?");
  assert.equal(b.messages.length, 0);
  await assert.rejects(a.approve(waiting), /waiting|changed|lease/);
  assert.equal(a.messages.length, 1);
  const writing = await b.approve(moved);
  assert.match(b.messages[0].text, /Report on Four ships/);
  assert.equal(writing.approvalReceipts.check.choice, "approved");
  const done = await b.complete("Written.");
  assert.equal(done.status, "completed");
  assert.equal(await b.backend.leased(start.id), false);
  assert.equal(b.store.catalog(w.id).history(w.id).runs.length, 1);
  assert.equal(b.store.catalog(w.id).historyLog(w.id, "b", done.id).status, "completed");
  await assert.rejects(a.resume(done, true), /changed/);
});

test("lease expiry enables only one confirmed retry and fences late results from the old host", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "a", 250);
  const b = await host(t, prefix, "b");
  const c = await host(t, prefix, "c");
  const w = a.store.saveDefinition(workflow(), null);
  await a.start(w);
  const writing = await a.approve(await a.complete());
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(await a.backend.leased(writing.id), true, "active workers renew leases");
  a.store.close();
  await new Promise((resolve) => setTimeout(resolve, 400));
  await assert.rejects(b.resume(writing), /unfinished/);
  const claims = await Promise.allSettled([b.resume(writing, true), c.resume(writing, true)]);
  assert.equal(claims.filter((claim) => claim.status === "fulfilled").length, 1);
  assert.equal(b.messages.length + c.messages.length, 1);
  const winner = b.messages.length ? b : c;
  assert.match(winner.messages[0].text, /Report on Four ships/);
  await assert.rejects(a.complete("Late answer"), /lease|changed/);
  await assert.rejects(a.store.sync(writing), /lease|changed/);
  assert.equal(JSON.parse(await a.backend.snapshot(writing.id)).agentId, winner === b ? "b" : "c");
  const done = await winner.complete("Finished.");
  assert.equal(done.status, "completed");
  assert.equal(done.approvalReceipts.check.choice, "approved");
  assert.equal(done.events.filter(({ text }) => text === "Agent turn completed.").length, 2);
});

test("an intentional handoff releases after the current step and preserves the pinned definition", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "a");
  const b = await host(t, prefix, "b");
  const w = workflow();
  w.steps.find((step) => step.id === "research").next = "write";
  w.steps = w.steps.filter((step) => step.id !== "check");
  a.store.saveDefinition(w, null);
  const start = await a.start(w);
  assert.equal(start.handoff, "available");
  await a.runner.handoff({ agentId: "a", runId: start.id, requested: true });
  assert.equal(await a.backend.leased(start.id), true);
  const released = await a.complete();
  assert.equal(released.handoff, "released");
  const releasedView = await a.store.listLive(start.id);
  assert.equal(releasedView.runs[0].state, "Ready for handoff");
  assert.equal(releasedView.runs[0].step, "Write");
  assert.equal(a.messages.length, 1);
  assert.equal(await a.backend.leased(start.id), false);
  const changed = structuredClone(w);
  changed.steps.find((step) => step.id === "write").input = "New instructions.";
  a.store.saveDefinition(changed, w);
  const pinned = await a.store.listLive(start.id);
  assert.equal(pinned.workflow.steps.find((step) => step.id === "write").input, "Report on {{step.research.summary}}.");
  const writing = await b.resume(released);
  assert.equal(writing.stepId, "write");
  assert.match(b.messages[0].text, /Report on Four ships/);
  assert.equal((await b.complete("Ready.")).status, "completed");
});

test("closing the agent pauses a shared run while Stop permanently ends it", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "a");
  const b = await host(t, prefix, "b");
  const w = a.store.saveDefinition(workflow(), null);
  const start = await a.start(w);
  a.runner.agentUnavailable("a");
  await a.store.sync(start);
  const paused = a.runner.get("a");
  assert.equal(paused.status, "paused");
  await b.resume(paused, true);
  assert.equal(b.messages.length, 1);
  const stopped = b.runner.stop("b", start.id);
  await b.store.sync(stopped);
  assert.deepEqual(await b.store.listShared(w.id), []);
  await assert.rejects(a.resume(stopped, true), /changed/);
});

test("a restarted host can judge saved evidence without the original agent or conversation", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "a");
  const w = a.store.saveDefinition({ ...exampleWorkflow(), visibility: "shared" }, null);
  const start = await a.start(w);
  await a.runner.handoff({ agentId: "a", runId: start.id, requested: true });
  const released = await a.complete("Measured 42 samples.");
  a.runner.close();
  a.store.close();
  await a.backend.close();
  let evidence;
  const b = await host(t, prefix, "b", 30000, {
    async decide(_decision, saved) { evidence = saved; return { outcomeId: "pass" }; },
  });
  const [entry] = await b.store.listShared(w.id);
  assert.equal(entry.runId, released.id);
  const done = await b.resume(released);
  assert.match(evidence, /Measured 42 samples/);
  assert.equal(done.status, "completed");
  assert.equal(b.messages.length, 0);
});

test("existing Redis definitions stay shared and can be edited without uploading local workflows", async (t) => {
  const prefix = isolatedPrefix(t);
  const backend = await open(t, prefix);
  const legacy = new Store(backend);
  const w = legacy.saveDefinition(exampleWorkflow(), null);
  await backend.flush();
  const b = await host(t, prefix, "b");
  const saved = b.store.catalog(w.id).definition(w.id).workflow;
  assert.equal(saved.visibility, "shared");
  assert.equal(b.store.saveDefinition({ ...saved, title: "Updated shared workflow" }, saved).visibility, "shared");
  assert.equal(b.store.catalog(w.id).workflowVersions(w.id).versions.length, 2);
});

test("two hosts saving from the same catalog cannot silently overwrite one another", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "a");
  const b = await host(t, prefix, "b");
  a.store.saveDefinition({ ...workflow(), id: "one" }, null);
  b.store.saveDefinition({ ...workflow(), id: "two" }, null);
  const results = await Promise.allSettled([a.backend.flush(), b.backend.flush()]);
  assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1);
  const rejected = results.find(({ status }) => status === "rejected");
  assert.match(rejected.reason.message, /changed/);
  const [winner, loser, missing] = results[0].status === "fulfilled" ? [a, b, "two"] : [b, a, "one"];
  assert.deepEqual(loser.store.definitions(() => []), winner.store.definitions(() => []));
  loser.store.saveDefinition({ ...workflow(), id: missing }, null);
  await loser.backend.flush();
  await until(() => winner.store.definitions(() => []).length === 2);
});

function connectSlack(t, host, api) {
  const slack = new SlackChannel({
    tokens: () => ({ app: "test-app", bot: "test-bot" }),
    request: api.request, socket: api.socket,
  });
  const approvals = new ApprovalService(host.store, slack, ({ source, approver, ...reply }) =>
    host.runner.answerCheckpoint({ ...reply, response: "" }, host.agent, source, approver));
  host.runner.onSaved = (run) => approvals.observe(run);
  approvals.start(host.store.currentRuns());
  t.after(() => approvals.close());
  return approvals;
}

test("Slack votes and original buttons survive a shared checkpoint handoff", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "a");
  const b = await host(t, prefix, "b");
  const api = fakeSlack();
  const first = connectSlack(t, a, api);
  const w = workflow();
  const check = w.steps.find((step) => step.kind === "checkpoint");
  check.approvers = ["ada@example.com", "bob@example.com"];
  check.requireEveryone = true;
  await a.start(w);
  const waiting = await a.complete();
  await first.idle();
  await a.store.drain();
  const [ada, bob] = api.named("chat.postMessage");
  api.click(ada, "workflows_approve", "U-ADA");
  await first.idle();
  const voted = JSON.parse(await a.backend.snapshot(waiting.id));
  assert.deepEqual(voted.checkpoint.approval.approved, ["ada@example.com"]);
  assert.equal(voted.checkpoint.deliveries.length, 2);
  const dashboard = liveRunsSchema.parse(await a.store.listLive());
  assert.equal(dashboard.runs[0].progress, "1 of 2 approved");
  assert.doesNotMatch(JSON.stringify(dashboard), /example.com|deliveries|U-ADA/);
  assert.deepEqual(JSON.parse(await a.backend.snapshot(waiting.id)), voted);
  assert.equal(a.messages.length, 1);
  first.close();
  a.runner.close();
  a.store.close();

  const second = connectSlack(t, b, api);
  const moved = await b.resume(voted);
  await second.idle();
  assert.equal(moved.checkpoint.id, waiting.checkpoint.id);
  assert.equal(api.named("chat.postMessage").length, 2);
  await assert.rejects(b.approve(moved), /each listed approver/i);
  api.click(ada, "workflows_approve", "U-ADA");
  api.click(bob, "workflows_approve", "U-MALLORY");
  await second.idle();
  assert.equal(b.messages.length, 0);
  assert.deepEqual(b.runner.get("b").checkpoint.approval.approved, ["ada@example.com"]);
  assert.match(api.named("chat.postMessage").at(-1).args.text, /not an approver/);
  api.click(bob, "workflows_approve", "U-BOB");
  api.click(bob, "workflows_approve", "U-BOB");
  await second.idle();
  assert.equal(api.named("chat.postMessage").length, 3, "a duplicate click must not send a spurious rejection");
  assert.equal(b.messages.length, 1);
  assert.match(b.messages[0].text, /Report on Four ships/);
  const saved = JSON.parse(await b.backend.snapshot(waiting.id));
  assert.equal(saved.agentId, "b");
  assert.deepEqual(saved.approvalReceipts.check.approvedBy, check.approvers);
  assert.equal(saved.approvalReceipts.check.source, "slack");
  assert.equal((await b.complete("Written.")).status, "completed");
});

test("a stale Slack listener cannot close a moved checkpoint or apply its decline", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "a");
  const b = await host(t, prefix, "b");
  const oldApi = fakeSlack();
  const newApi = fakeSlack();
  const first = connectSlack(t, a, oldApi);
  const second = connectSlack(t, b, newApi);
  const w = workflow();
  w.steps.find((step) => step.kind === "checkpoint").approvers = ["ada@example.com"];
  await a.start(w);
  await a.complete();
  await first.idle();
  const [request] = oldApi.named("chat.postMessage");
  const moved = await b.resume(a.runner.get("a"));
  await second.idle();
  await until(() => !a.runner.get("a"));
  oldApi.click(request, "workflows_decline", "U-ADA");
  await first.idle();
  assert.equal(oldApi.named("chat.update").length, 0);
  assert.equal(b.runner.get("b").checkpoint.id, moved.checkpoint.id);
  assert.equal(newApi.named("chat.postMessage").length, 0);
  newApi.click(request, "workflows_decline", "U-ADA");
  await second.idle();
  const done = b.runner.get("b");
  assert.equal(done.status, "completed");
  assert.equal(done.approvalReceipts.check.choice, "declined");
  assert.equal(done.approvalReceipts.check.approver, "ada@example.com");
  assert.equal(b.messages.length, 0);
});

test("Live Runs isolates private data and follows a shared checkpoint to its new host", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "alpha");
  const b = await host(t, prefix, "beta");
  const c = await host(t, prefix, "gamma");
  const local = await c.start({ ...workflow("private"), title: "Local notes" });
  const run = await a.start(workflow());
  const key = `shared-${run.id}.json`;
  await until(() => [b, c].every((h) => h.backend.read(key)?.shared.revision === run.shared.revision));
  const before = await a.backend.snapshot(run.id);
  const own = liveRunsSchema.parse(await a.store.listLive());
  assert.equal(own.runs.length, 1);
  assert.equal(own.runs[0].local, true);
  assert.equal(own.runs[0].leased, true);
  assert.equal(own.runs[0].step, "Research");
  assert.equal(own.runs[0].host, "alpha");
  const remote = await b.store.listLive(local.id);
  assert.equal(remote.runs.length, 1);
  assert.equal(remote.runs[0].local, false);
  assert.equal(remote.workflow, undefined);
  assert.doesNotMatch(JSON.stringify(remote), /Find facts|Local notes|execution|recovery|inputs|events/);
  const combined = await c.store.listLive(local.id);
  assert.deepEqual(combined.runs.map((entry) => entry.title).sort(), ["Local notes", "Weekly report"]);
  assert.equal(combined.workflow.title, "Local notes");
  assert.equal(await a.backend.snapshot(run.id), before);
  const waiting = await a.complete();
  await until(() => b.backend.read(key)?.shared.revision === waiting.shared.revision);
  const checkpoint = liveRunsSchema.parse(await b.store.listLive(run.id));
  assert.equal(checkpoint.runs[0].state, "Awaiting approval");
  assert.equal(checkpoint.runs[0].leased, false);
  assert.equal(checkpoint.workflow.steps.find((s) => s.id === "check").title, "Sign off");
  assert.equal(b.messages.length, 0);
  const moved = await b.resume(waiting);
  const writing = await b.approve(moved);
  await until(() => a.backend.read(key)?.shared.revision === writing.shared.revision);
  const after = await a.store.listLive();
  assert.deepEqual(after.runs.map((r) => [r.id, r.host, r.local, r.step]), [[run.id, "beta", false, "Write"]]);
  assert.equal((await b.store.listLive()).runs[0].local, true);
  const done = await b.complete("Finished");
  await until(() => a.backend.read(key)?.shared.revision === done.shared.revision);
  assert.deepEqual((await a.store.listLive()).runs, []);
  assert.deepEqual((await b.store.listLive(run.id)).runs, []);
  assert.equal((await b.store.listLive(run.id)).workflow, undefined);
});

test("Live Runs reads lease expiry without claiming the run or replaying agent work", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "alpha", 200);
  const b = await host(t, prefix, "beta");
  const run = await a.start(workflow());
  await until(() => b.backend.read(`shared-${run.id}.json`)?.shared.revision === run.shared.revision);
  assert.equal((await b.store.listLive()).runs[0].state, "Running");
  a.store.close();
  await new Promise((resolve) => setTimeout(resolve, 400));
  const [entry] = (await b.store.listLive()).runs;
  assert.equal(entry.state, "Interrupted");
  assert.equal(entry.leased, false);
  assert.equal(entry.local, false);
  assert.equal((await a.store.listLive()).runs[0].local, false);
  assert.equal(await b.backend.leased(run.id), false);
  assert.equal(b.messages.length, 0);
  await assert.rejects(b.resume(run), /unfinished/);
});

test("Live Runs keeps private runs usable when Redis lease reads fail", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "alpha");
  const b = await host(t, prefix, "beta");
  const run = await a.start(workflow());
  const local = await b.start(workflow("private"));
  await until(() => b.backend.read(`shared-${run.id}.json`)?.shared.revision === run.shared.revision);
  const original = b.backend.leaseOwners;
  b.backend.leaseOwners = async () => { throw new Error("Disconnected"); };
  const result = await b.store.listLive(run.id);
  assert.equal(result.redis, "offline");
  assert.deepEqual(result.runs.map((row) => row.id), [local.id]);
  assert.equal(result.workflow, undefined);
  b.backend.leaseOwners = original;
  assert.equal((await b.store.listLive()).runs.length, 2);
});

test("Live Runs scopes recovery data to the selected run when two hosts run the same workflow", async (t) => {
  const prefix = isolatedPrefix(t);
  const a = await host(t, prefix, "alpha");
  const b = await host(t, prefix, "beta");
  const first = await a.start(workflow());
  const second = await b.start(workflow());
  await until(() => a.backend.read(`shared-${second.id}.json`)?.shared.revision === second.shared.revision);
  assert.equal((await a.store.listLive()).runs.length, 2);
  assert.deepEqual((await a.store.listShared(first.workflowId, second.id)).map((r) => r.runId), [second.id]);
  assert.deepEqual(await a.store.listShared(first.workflowId, randomUUID()), []);
  assert.equal((await a.store.listShared(first.workflowId)).length, 2);
});
