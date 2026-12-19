import { defineAgentTool, type PluginHandlerContext, type PluginServerContext } from "@getpaseo/plugin/server";
import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { answerCheckpoint, deleteWorkflow, getRun, getRunLog, getWorkflowVersion, listPendingRuns, listRunHistory, listWorkflows, listWorkflowVersions, restoreWorkflowVersion, retryWorkflowDecision, reviewDecision, saveWorkflow, searchApprovers, startWorkflow, stopRun, verifyCredentials } from "./shared/contracts";
import { arrangeWorkflow, preflight, workflowDiagram } from "./shared/authoring";
import { canRetryDecision, pendingRunAction, pendingRunsInput, runSummarySchema, type ApprovalReceipt } from "./shared/run";
import { credentialSettings, workflowSettings } from "./shared/settings";
import { draftWorkflowSchema, exampleWorkflow, routes, workflowLayoutSchema, type Workflow } from "./shared/workflow";
import { requestHandoff, listLiveRuns, listSharedRuns, resumeRun } from "./shared/contracts";
import { RedisBackend, storageConfig } from "./server/redis-store";
import { WorkspaceStore } from "./server/workspace-store";
import { apiKey, openai, verifyOpenAIFile } from "./server/openai";
import { scrub } from "./server/evidence";
import { validateWorkflowSchemas } from "./server/inputs";
import { Runner, type AgentPort } from "./server/runner";
import { simulate, simulationSchema } from "./server/simulate";
import { evaluateVote } from "./server/approval-policy";
import { ApprovalService } from "./server/approvals";
import { SlackChannel, slackTokens } from "./server/slack";
import { Store } from "./server/store";

type Paseo = PluginHandlerContext["paseo"];

function reachesDecision(workflow: Workflow, target: string | null) {
  const steps = new Map(workflow.steps.map((step) => [step.id, step]));
  const pending = [target];
  const visited = new Set<string>();
  while (pending.length) {
    const id = pending.pop();
    if (!id || visited.has(id)) continue;
    visited.add(id);
    const step = steps.get(id);
    if (step?.kind === "decision") return true;
    if (step && step.kind !== "checkpoint") pending.push(...routes(step).map((route) => route.target));
  }
  return false;
}

function agentPort(paseo: Paseo, agentId: string): AgentPort {
  const agent = paseo.agents.ref(agentId);
  return {
    async snapshot() {
      const [, queue] = await Promise.all([agent.refresh(), agent.queue.list()]);
      const snapshot = agent.current();
      if (!snapshot || snapshot.archivedAt) throw new Error("The selected Paseo agent is unavailable.");
      return {
        turnId: snapshot.activeTurn?.turnId ?? null,
        blocked: Boolean(snapshot.pendingPermissions?.length || queue.items.length || queue.held),
        title: snapshot.title ?? undefined, workspace: agent.cwd ?? undefined,
      };
    },
    async latestTurn() {
      const page = await agent.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
      const id = page.entries.findLast(({ turnId }) => turnId)?.turnId;
      if (!id) return null;
      return { id, items: page.entries.filter(({ turnId }) => turnId === id).map(({ item }) => item) };
    },
    send(text, messageId) {
      return agent.send(text, { messageId, activeTurnBehavior: "queue" });
    },
    steer(text) {
      return agent.send(text, { activeTurnBehavior: "steer" });
    },
    async launchDelegate({ agentId: childId, messageId, title, text, signal }) {
      const source = (await agent.refresh())?.agent;
      if (!source?.model || !source.workspaceId) throw new Error("The coordinating agent has no model or workspace.");
      if (signal.aborted) return;
      const child = await paseo.workspaces.ref(source.workspaceId).agents.create({
        agentId: childId, idempotencyKey: childId, parent: agent, title,
        config: {
          provider: `${source.provider}/${source.model}`,
          modeId: source.currentModeId ?? undefined,
          thinkingOptionId: source.thinkingOptionId ?? undefined,
        },
      });
      if (!signal.aborted) await child.send(text, { messageId, activeTurnBehavior: "queue" });
    },
    stopDelegate(childId) {
      return paseo.agents.ref(childId).archive();
    },
  };
}

export default function contribute(server: PluginServerContext) {
  const legacy = server.registerSettings(workflowSettings);
  const credentials = server.registerSettings(credentialSettings);
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const stateDir = process.env.WORKFLOWS_STATE_DIR || join(home, "workflows");
  const storage = storageConfig(stateDir);
  const machine = hostId(home);
  const backend = storage.redisUrl
    ? new RedisBackend({ url: storage.redisUrl, prefix: storage.prefix, hostId: machine })
    : undefined;
  const store = new WorkspaceStore(new Store(stateDir), backend, machine);
  store.local.restore();
  // A disconnected Redis must not block private workflows. The client retries in the background.
  const opening = backend?.open().catch((error: unknown) => console.error("[workflows] Could not open Redis.", error));
  const ready = opening ? Promise.race([opening, new Promise<void>((resolve) => setTimeout(resolve, 1000))]) : Promise.resolve();
  async function syncAgent(agentId: string) {
    const run = store.get(agentId);
    if (run?.shared) await store.sync(run).catch((error) => console.error("[workflows] Could not save shared progress.", error));
  }
  const judge = openai(loadCredentials);
  // Notification replies arrive outside the Paseo request that started the run.
  let latestPaseo: Paseo | undefined;
  const slack = new SlackChannel({
    api: process.env.WORKFLOWS_SLACK_API_URL,
    async tokens() {
      const state = await credentials.read();
      return slackTokens([
        process.env.WORKFLOWS_OPENAI_ENV_FILE, state.status === "ready" ? state.values.envFile : undefined, join(process.env.WORKFLOWS_STATE_DIR || join(home, "workflows"), "slack.env"),
      ]);
    },
  });
  const approvals = new ApprovalService(store, slack, async ({ source, approver, ...reply }) => {
    if (!latestPaseo) throw new Error("Open Paseo on the machine running this workflow, then answer again.");
    await answer({ ...reply, response: "" }, latestPaseo, source, approver);
  });
  const runner = new Runner(store, judge);
  runner.onSaved = (run) => approvals.observe(run);
  approvals.start(store.currentRuns());
  let seeded: Promise<unknown> | undefined;

  async function ensureSeeded() {
    await ready;
    seeded ??= legacy.read().then((previous) =>
      store.local.definitions(() => previous.status === "ready" ? previous.values.workflows : [exampleWorkflow()]));
    try {
      await seeded;
    } catch (error) {
      seeded = undefined;
      throw error;
    }
  }

  async function definitions() {
    await ensureSeeded();
    return store.definitions(() => [exampleWorkflow()]);
  }

  async function loadCredentials() {
    const credentialState = await credentials.read();
    return apiKey(credentialState.status === "ready" ? credentialState.values.envFile : undefined);
  }

  function summarize(run: NonNullable<ReturnType<Runner["get"]>>) {
    return runSummarySchema.parse({
      ...run, decisionRetry: canRetryDecision(run) ? run.pendingDecision : undefined,
      events: run.events.map(({ judgment, prompt, bindings, outputs, answer, checkpoint, ...event }) => ({
        ...event, checkpoint: checkpoint && { choice: checkpoint.choice, response: checkpoint.response },
      })),
    });
  }

  function listPending({ agentId }: z.output<typeof pendingRunsInput>) {
    const runs = Array.from(store.currentRuns()).flatMap((run) => {
      const action = pendingRunAction(run);
      return action && (!agentId || run.agentId === agentId)
        ? [{ ...action, workflowId: run.workflowId, title: run.title, agentTitle: run.agentTitle,
          stepId: run.stepId, updatedAt: run.events.at(-1)?.time ?? "" }] : [];
    });
    runs.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    return { runs: runs.slice(0, 25), total: runs.length };
  }

  async function answer(input: z.output<typeof answerCheckpoint.input>, paseo: Paseo, source: ApprovalReceipt["source"], approver?: string) {
    const run = runner.get(input.agentId);
    if (run?.id !== input.runId || run.status !== "awaiting-input" || run.checkpoint?.id !== input.checkpointId) {
      throw new Error("This checkpoint is no longer waiting for an answer.");
    }
    const step = run.workflow.steps.find(({ id }) => id === run.stepId);
    if (step?.kind !== "checkpoint") throw new Error("The checkpoint step is unavailable.");
    const vote = evaluateVote(step, run.checkpoint, { choice: input.choice, source, approver });
    if (vote.status === "resolved" && reachesDecision(run.workflow, step[input.choice])) await loadCredentials();
    return summarize(await runner.answerCheckpoint(input, agentPort(paseo, input.agentId), source, approver));
  }

  async function start(options: z.output<typeof startWorkflow.input>, paseo: Paseo) {
    latestPaseo = paseo;
    await ensureSeeded();
    const definition = await store.forStart(options.workflowId, options.revision);
    // A run needs the judge only when it can reach a Decision before its next checkpoint.
    const entry = options.stepId ?? definition.steps.find(({ kind }) => kind === "start")?.id ?? null;
    if (reachesDecision(definition, entry)) await loadCredentials();
    return summarize(await runner.start(definition, options, agentPort(paseo, options.agentId)));
  }

  server.handle(verifyCredentials, ({ envFile }) => verifyOpenAIFile(envFile));
  server.handle(searchApprovers, (input) => slack.search(input));
  server.handle(listWorkflows, definitions);
  server.handle(saveWorkflow, async ({ workflow, previous }) => {
    await ensureSeeded();
    const saved = store.saveDefinition(workflow, previous);
    const { revision } = store.catalog(saved.id).definition(saved.id);
    if (saved.visibility === "shared") await backend?.flush();
    return { ...saved, revision };
  });
  server.handle(deleteWorkflow, async ({ previous }) => {
    await ensureSeeded();
    const removed = store.catalog(previous.id).deleteDefinition(previous);
    if (previous.visibility === "shared") await backend?.flush();
    return removed;
  });
  server.handle(listWorkflowVersions, async ({ workflowId }) => {
    await ensureSeeded();
    return store.catalog(workflowId).workflowVersions(workflowId);
  });
  server.handle(getWorkflowVersion, async ({ workflowId, version }) => {
    await ensureSeeded();
    return store.catalog(workflowId).workflowVersion(workflowId, version);
  });
  server.handle(restoreWorkflowVersion, async ({ workflowId, version, revision }) => {
    await ensureSeeded();
    const restored = store.catalog(workflowId).restoreDefinition(workflowId, version, revision);
    const { revision: savedRevision } = store.catalog(restored.id).definition(restored.id);
    if (restored.visibility === "shared") await backend?.flush();
    return { ...restored, revision: savedRevision };
  });
  server.handle(getRun, ({ agentId }, { paseo }) => {
    latestPaseo = paseo;
    const run = runner.get(agentId);
    return run ? summarize(run) : null;
  });
  server.handle(listPendingRuns, (input, { paseo }) => {
    latestPaseo = paseo;
    return listPending(input);
  });
  server.handle(listRunHistory, ({ workflowId, cursor }) => store.history(workflowId, cursor));
  server.handle(getRunLog, ({ workflowId, agentId, runId }) => store.historyLog(workflowId, agentId, runId));
  server.handle(reviewDecision, async ({ workflowId, agentId, runId, eventId, prompt }) => {
    await ready;
    const event = store.historyLog(workflowId, agentId, runId)?.events.find(({ id }) => id === eventId);
    if (!event?.outcome || !event.judgment) throw new Error("This decision has no saved evidence.");
    const { decision, evidence } = event.judgment;
    const signal = new AbortController().signal;
    if (prompt === undefined) {
      return { text: scrub(await judge.explain(decision, event.outcome.label, evidence, signal)) };
    }
    const result = await judge.decide({ ...decision, prompt }, evidence, signal);
    return { text: decision.outcomes.find(({ id }) => id === result.outcomeId)!.label, confidence: result.confidence };
  });
  server.handle(requestHandoff, async (input, { paseo }) =>
    summarize(await runner.handoff(input, agentPort(paseo, input.agentId))));
  server.handle(listLiveRuns, async ({ runId }) => {
    await ready;
    return store.listLive(runId);
  });
  server.handle(listSharedRuns, async ({ workflowId, runId }) => {
    await ready;
    return store.listShared(workflowId, runId);
  });
  server.handle(resumeRun, async (input, { paseo }) => {
    latestPaseo = paseo;
    await ready;
    return summarize(await runner.resume(input, agentPort(paseo, input.agentId)));
  });
  server.handle(startWorkflow, (options, { paseo }) => start(options, paseo));
  server.handle(answerCheckpoint, (input, { paseo }) => answer(input, paseo, "paseo-client"));
  server.handle(retryWorkflowDecision, async (input, { paseo }) =>
    summarize(await runner.retryDecision(input, agentPort(paseo, input.agentId))));
  server.handle(stopRun, async ({ agentId, id }, { paseo }) => {
    await ready;
    const run = runner.stop(agentId, id);
    await store.sync(run);
    if (run.status === "stopped" && run.messageId) {
      // Only withdraw this workflow's message if a concurrent user turn left it queued.
      await paseo.agents.ref(agentId).queue.withdraw(run.messageId).catch(() => undefined);
    }
    if (run.status === "stopped") await runner.stopDelegates(run, agentPort(paseo, agentId));
    return summarize(run);
  });

  const list = defineAgentTool({
    name: "workflows_list", description: "List the workflow definitions and their entry steps on this Paseo host.",
    input: z.object({}),
    async execute() {
      return { structuredContent: (await definitions()).map(({ id, title, steps, visibility, revision }) => ({
        id, title, revision, visibility: visibility ?? "private", steps: steps.map(({ id, title, kind }) => ({ id, title, kind })),
      })) };
    },
  });
  const workflowId = z.string().min(1).max(100);
  const describe = (id: string) => {
    const saved = store.catalog(id).definition(id);
    return { ...saved, workflowId: id, openCommand: `/workflows ${id}`, diagnostics: preflight(saved.workflow) };
  };
  const get = defineAgentTool({
    name: "workflows_get",
    description: "Read a saved workflow's full graph, instructions, coordinates, preflight diagnostics and current revision.",
    input: z.object({ workflowId }),
    async execute({ workflowId }) {
      await ensureSeeded();
      return { structuredContent: describe(workflowId) };
    },
  });
  const create = defineAgentTool({
    name: "workflows_create",
    description: "Save a new Paseo workflow for review. Use this when the user asks to turn a conversation or walkthrough into a reusable workflow. Capture the agreed actions in self-contained steps, preserve their order, and include the checks and branches the user described. Use a new ID, one Start, and one End. For typed run inputs, declare an OpenAPI 3.1 object inputSchema and reference values as {{input.name}}. For validated Agent and Delegate results, declare an object outputSchema on the step and reference its properties as {{step.id.name}}. To repeat steps for every item in a list, add a foreach step: set items to a list reference such as input.services or step.id.name, route each to the first repeated step, route the last repeated step back to the foreach step, and reference the current item as {{step.id.item}}. Set parallel to true to give each item its own child agent: route each to one delegate step that routes back to the foreach step, set concurrency from 1 to 20, and read {{step.id.results}} afterwards. Set approvers to email addresses for checkpoint notifications. Set requireEveryone to true to wait for each person to approve.",
    input: z.object({ workflow: draftWorkflowSchema, layout: workflowLayoutSchema.optional() }),
    async execute({ workflow, layout }) {
      await ensureSeeded();
      const saved = store.saveDefinition(arrangeWorkflow(workflow, !layout, layout), null);
      if (saved.visibility === "shared") await backend?.flush();
      const result = describe(saved.id);
      return {
        text: `Saved workflow "${saved.title}". Review it in Paseo with ${result.openCommand}.`,
        structuredContent: result,
      };
    },
  });
  const update = defineAgentTool({
    name: "workflows_update",
    description: "Update a saved workflow in place. Read workflows_get first, preserve the workflow and step IDs, and pass the revision you read.",
    input: z.object({ workflow: draftWorkflowSchema, revision: z.string().regex(/^[a-f0-9]{64}$/), layout: workflowLayoutSchema.optional() }),
    async execute({ workflow, revision, layout }) {
      await ensureSeeded();
      const catalog = store.catalog(workflow.id);
      const current = catalog.definition(workflow.id).workflow;
      catalog.updateDefinition(arrangeWorkflow({ ...workflow, visibility: current.visibility }, !layout, layout), revision);
      if (current.visibility === "shared") await backend?.flush();
      return { structuredContent: describe(workflow.id) };
    },
  });
  const versions = defineAgentTool({
    name: "workflows_versions",
    description: "List a saved workflow's versions and current revision, or read one version's full definition by number.",
    input: getWorkflowVersion.input.partial({ version: true }),
    async execute({ workflowId, version }) {
      await ensureSeeded();
      const catalog = store.catalog(workflowId);
      return { structuredContent: version === undefined ? catalog.workflowVersions(workflowId) : catalog.workflowVersion(workflowId, version) };
    },
  });
  const restore = defineAgentTool({
    name: "workflows_restore",
    description: "Save a past workflow version as a new current version. Read workflows_versions first. Set confirmed to true only after the user explicitly approves restoring the specified workflow and version.",
    input: restoreWorkflowVersion.input,
    async execute({ workflowId, version, revision }) {
      await ensureSeeded();
      const restored = store.catalog(workflowId).restoreDefinition(workflowId, version, revision);
      if (restored.visibility === "shared") await backend?.flush();
      return { structuredContent: describe(workflowId) };
    },
  });
  const preview = defineAgentTool({
    name: "workflows_preview",
    description: "Preflight a draft or saved workflow without saving or running it. Unpositioned drafts use compact layout. Pass layout compact to re-arrange a saved workflow for preview, or layered for a left-to-right layered layout. Set primaryOutcome on a decision to choose its main route. Returns arranged steps, a Mermaid diagram, and optionally a simulation. Simulation sends no agent messages and calls no model.",
    input: z.object({ workflowId: workflowId.optional(), workflow: draftWorkflowSchema.optional(), simulation: simulationSchema.optional(),
      layout: workflowLayoutSchema.optional() }),
    async execute(input) {
      if (Boolean(input.workflow) === Boolean(input.workflowId)) throw new Error("Supply a draft or a saved workflow ID.");
      await ensureSeeded();
      const saved = input.workflow ? undefined : store.catalog(input.workflowId!).definition(input.workflowId!).workflow;
      const workflow = !input.layout && saved ? saved : arrangeWorkflow(input.workflow ?? saved!, !input.layout, input.layout);
      const diagnostics = preflight(workflow, input.simulation?.stepId);
      try {
        validateWorkflowSchemas(workflow);
      } catch (error) {
        diagnostics.push({ severity: "error", message: error instanceof Error ? error.message : String(error) });
      }
      const simulation = input.simulation && !diagnostics.some(({ severity }) => severity === "error")
        ? await simulate(workflow, input.simulation) : undefined;
      const diagram = workflowDiagram(workflow);
      return {
        text: `\`\`\`mermaid\n${diagram}\n\`\`\``,
        structuredContent: { workflow, diagnostics, diagram, simulation },
      };
    },
  });
  const observe = defineAgentTool({
    name: "workflows_observe",
    description: "At the user's request, attach a saved workflow to this agent's current turn. When the turn ends, OpenAI Luna will judge it and Paseo may send bounded follow-ups. Use the revision from workflows_list or workflows_get. Shared workflows save relevant turn context in Redis.",
    input: startWorkflow.input.pick({ workflowId: true, revision: true, stepId: true, objective: true, inputs: true }),
    async execute(input, { paseo, agent }) {
      const run = await start({ ...input, agentId: agent.id, silent: true, includeToolOutput: false }, paseo);
      return { text: `Workflow "${run.title}" is ${run.status}.`, structuredContent: run };
    },
  });
  const checkpoint = defineAgentTool({
    name: "workflows_checkpoint",
    description: "Only when Workflows requests a pause, record progress, artifacts, external actions and remaining work for the next agent. Omit secrets.",
    input: z.object({ pauseId: z.string().uuid(), progress: z.string().trim().min(1).max(8000) }),
    async execute({ pauseId, progress }, { agent }) {
      await runner.checkpoint(agent.id, pauseId, progress);
      return { text: "Checkpoint saved. End this turn now without further actions." };
    },
  });
  const status = defineAgentTool({
    name: "workflows_status", description: "Read the status and judgment history of this agent's latest workflow.",
    input: z.object({}),
    async execute(_, { agent }) {
      await ready;
      const run = runner.get(agent.id);
      return run ? { structuredContent: summarize(run) } : { text: "This agent has no workflow run." };
    },
  });
  const pendingRuns = defineAgentTool({
    name: "workflows_pending",
    description: "List saved workflow runs on this Paseo host that are waiting for a human checkpoint answer or can retry a failed decision. Pass an agentId to look up that agent's pending run.",
    input: pendingRunsInput,
    async execute(input) {
      await ready;
      return { structuredContent: { ...listPending(input), userAction: "Open Run workflow → Pending workflow actions in any chat on this host." } };
    },
  });

  const remove = [
    server.addHook("agent.open.before", async ({ request }) =>
      request.purpose === "interactive" && !request.background
        ? { ...request, tools: [...request.tools, list, get, create, update, versions, restore, preview, observe, checkpoint, status, pendingRuns] } : undefined),
    server.addHook("agent.turn.before", async ({ agent, turnId }, { paseo }) => {
      await runner.turnStarted(agent.id, turnId, agentPort(paseo, agent.id));
      await syncAgent(agent.id);
    }),
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
      latestPaseo = paseo;
      const port = agentPort(paseo, agent.id);
      if (agent.parentAgentId) {
        await runner.delegateEnded(agent.parentAgentId, agent.id, turnId, outcome.kind, port, agentPort(paseo, agent.parentAgentId));
        await syncAgent(agent.parentAgentId);
      }
      await runner.turnEnded(agent.id, turnId, outcome.kind, port);
      await syncAgent(agent.id);
    }),
    server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
      if (agent.parentAgentId) {
        await runner.delegateEnded(agent.parentAgentId, agent.id, null, "canceled",
          agentPort(paseo, agent.id), agentPort(paseo, agent.parentAgentId));
        await syncAgent(agent.parentAgentId);
      }
      runner.agentUnavailable(agent.id);
      await syncAgent(agent.id);
    }),
    server.addHook("agent.archive.after", async ({ agent }) => {
      runner.agentUnavailable(agent.id, true);
      await syncAgent(agent.id);
    }),
  ];
  return () => {
    runner.close();
    approvals.close();
    remove.forEach((callback) => callback());
    store.close();
    store.drain().then(() => backend?.close()).catch((error: unknown) => console.error("[workflows] Could not close the Redis workflow store.", error));
  };
}

/** The Paseo daemon's server ID, so this host's runs stay apart from other hosts sharing the Redis prefix. */
function hostId(home: string) {
  const path = join(home, "server-id");
  const id = existsSync(path) ? readFileSync(path, "utf8").trim() : "";
  return /^[\w.-]{1,128}$/.test(id) ? id : hostname();
}
