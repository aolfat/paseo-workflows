import type { PluginClientContext, PluginWorkspaceCommandContext } from "@getpaseo/plugin/client";
import { listWorkflows } from "../shared/contracts.ts";

function openBuilder({ workspaceLayout }: Pick<PluginWorkspaceCommandContext, "workspaceLayout">, workflowId?: string, agentId?: string) {
  workspaceLayout.open({ panelId: "builder", params: { workflowId, agentId } });
}

async function workflowIdFor({ args, rpc }: Pick<PluginWorkspaceCommandContext, "rpc"> & { args: string }) {
  const query = args.trim();
  if (!query) return undefined;

  const workflows = await rpc(listWorkflows, {});
  const byId = workflows.find(({ id }) => id === query);
  if (byId) return byId.id;

  const name = query.toLowerCase();
  const matches = workflows.filter(({ title }) => title.toLowerCase() === name);
  if (matches.length === 1) return matches[0].id;
  if (matches.length > 1) throw new Error("Multiple workflows have that name. Use a workflow ID.");
  throw new Error(`No workflow matches "${query}". Use a workflow name or ID.`);
}

export function registerWorkflowCommands(client: PluginClientContext) {
  return [
    client.addAction({
      id: "open", title: "Open Workflows tab", icon: "Workflow", context: "workspace",
      run: (context) => openBuilder(context),
    }),
    client.addAction({
      id: "run", title: "Run a workflow on this agent", icon: "Workflow", context: "agent",
      run: (context) => openBuilder(context, undefined, context.agent.id),
    }),
    client.addAction({
      id: "live-runs", title: "Open Live Runs", icon: "Workflow", context: "workspace",
      run: ({ workspaceLayout }) => { workspaceLayout.open({ panelId: "live-runs", params: {} }); },
    }),
    client.addKeybinding({ action: "open", combo: "Mod+Alt+O" }),
    client.addKeybinding({ action: "run", combo: "Mod+Alt+R" }),
    client.addCommandCenterItem({ id: "open-workflows-tab", action: "open" }),
    client.addCommandCenterItem({ id: "run-workflow-agent", action: "run" }),
    client.addCommandCenterItem({ id: "open-live-runs", action: "live-runs" }),
    client.addSlashCommand({
      name: "workflows",
      description: "Open the workflow builder",
      argumentHint: "[workflow name or ID]",
      context: "workspace",
      async onSubmit(context) {
        openBuilder(context, await workflowIdFor(context));
      },
    }),
    client.addSlashCommand({
      name: "workflow-run",
      description: "Open workflow run setup for this agent",
      argumentHint: "[workflow name or ID]",
      context: "agent",
      async onSubmit(context) {
        openBuilder(context, await workflowIdFor(context), context.agent.id);
      },
    }),
  ];
}
