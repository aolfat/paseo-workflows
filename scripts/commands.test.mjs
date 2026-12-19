import assert from "node:assert/strict";
import { test } from "node:test";
import { registerWorkflowCommands } from "../client/commands.ts";
import { listWorkflows } from "../shared/contracts.ts";

const workflows = [
  { id: "evidence-loop", title: "Continue the experiment" },
  { id: "review", title: "Review the result" },
  { id: "review-secondary", title: "Review the result" },
];

function setup() {
  const actions = {};
  const slashCommands = {};
  const bindings = [];
  const commandCenterItems = [];
  const opened = [];
  const client = {
    addAction: (action) => { actions[action.id] = action; },
    addKeybinding: (binding) => bindings.push(binding),
    addCommandCenterItem: (item) => commandCenterItems.push(item),
    addSlashCommand: (command) => { slashCommands[command.name] = command; },
  };
  registerWorkflowCommands(client);
  const context = {
    agent: { id: "agent-1" },
    workspaceLayout: { open: (tab) => opened.push(tab) },
    async rpc(contract) {
      assert.equal(contract, listWorkflows);
      return workflows;
    },
  };
  return { actions, slashCommands, bindings, commandCenterItems, context, opened };
}

test("registers assignable shortcuts and shares their actions with the Command Center", () => {
  const { actions, bindings, commandCenterItems, context, opened } = setup();
  assert.deepEqual(bindings, [{ action: "open", combo: "Mod+Alt+O" }, { action: "run", combo: "Mod+Alt+R" }]);
  assert.deepEqual(commandCenterItems.map(({ action }) => action), ["open", "run", "live-runs"]);
  assert.equal(actions.open.context, "workspace");
  assert.equal(actions.run.context, "agent");
  actions.open.run(context);
  actions.run.run(context);
  assert.deepEqual(opened.map(({ panelId, params }) => [panelId, params.agentId]), [
    ["builder", undefined], ["builder", "agent-1"],
  ]);
});

test("Live Runs opens its own workspace tab without an agent or workflow selection", () => {
  const { actions, context, opened } = setup();
  assert.equal(actions["live-runs"].context, "workspace");
  actions["live-runs"].run(context);
  assert.deepEqual(opened, [{ panelId: "live-runs", params: {} }]);
});

test("composer commands target the selected workflow and preserve the current agent for Run", async () => {
  const { slashCommands, context, opened } = setup();
  assert.equal(slashCommands.workflows.context, "workspace");
  assert.equal(slashCommands["workflow-run"].context, "agent");
  await slashCommands.workflows.onSubmit({ ...context, args: "", rpc: assert.fail });
  await slashCommands.workflows.onSubmit({ ...context, args: "continue the experiment" });
  await slashCommands["workflow-run"].onSubmit({ ...context, args: "review-secondary" });
  assert.deepEqual(opened.map(({ panelId, params }) => [panelId, params.workflowId, params.agentId]), [
    ["builder", undefined, undefined],
    ["builder", "evidence-loop", undefined],
    ["builder", "review-secondary", "agent-1"],
  ]);
  await assert.rejects(slashCommands.workflows.onSubmit({ ...context, args: "Review the result" }), /Use a workflow ID/);
  await assert.rejects(slashCommands["workflow-run"].onSubmit({ ...context, args: "missing" }), /No workflow matches/);
  assert.equal(opened.length, 3);
});
