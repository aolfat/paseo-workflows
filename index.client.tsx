import { useWorkspaceLayout, type PluginClientContext, type PluginPopoverProps, type PluginSidebarItemProps, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { ScrollView, SidebarRow } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import { Builder, LiveRuns, builderParams, useWorkflows } from "./client/builder";
import { registerWorkflowCommands } from "./client/commands";
import { Credentials } from "./client/credentials";
import { SessionRunPill } from "./client/session-run";

function WorkflowList({ host, theme, open, live }: Pick<PluginPopoverProps, "host" | "theme"> & { open: (id: string) => void; live: () => void }) {
  const workflows = useWorkflows(host.id);
  const colors = theme.colors;
  return <ScrollView style={{ backgroundColor: colors.surface0 }}>
    <View style={{ padding: 12, gap: 4 }}>
      <Text style={{ color: colors.foregroundMuted, paddingHorizontal: 9, paddingVertical: 3, fontSize: 12 }}>Workflows</Text>
      <Pressable accessibilityRole="button" onPress={live} style={{ padding: 9 }}>
        <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>Live Runs</Text>
      </Pressable>
      {workflows.data ? <>
        {workflows.data.map((workflow) =>
          <Pressable key={workflow.id} accessibilityRole="button"
            onPress={() => open(workflow.id)}
            style={{ paddingHorizontal: 9, paddingVertical: 10 }}>
            <Text style={{ color: colors.foreground, fontSize: 14 }}>{workflow.title}{workflow.visibility === "shared" ? " · Shared" : ""}</Text>
          </Pressable>,
        )}
        <Pressable accessibilityRole="button"
          onPress={() => open(`new-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`)}
          style={{ paddingHorizontal: 9, paddingVertical: 10 }}>
          <Text style={{ color: colors.foreground, fontSize: 14 }}>+ New workflow</Text>
        </Pressable>
      </> : <Text style={{ color: colors.foregroundMuted }}>{workflows.isPending ? "Loading…" : "Could not load workflows."}</Text>}
    </View>
  </ScrollView>;
}

function SidebarList({ host, theme, openScreen }: PluginPopoverProps) {
  return <WorkflowList host={host} theme={theme}
    live={() => openScreen({ screenId: "live-runs", params: {} })}
    open={(workflowId) => openScreen({ screenId: "builder", params: { workflowId } })} />;
}

function ExplorerList({ host, theme, workspaceId }: PluginWorkspacePanelProps) {
  const layout = useWorkspaceLayout(workspaceId);
  return <WorkflowList host={host} theme={theme}
    live={() => layout.open({ panelId: "live-runs", params: {} })}
    open={(workflowId) => layout.open({ panelId: "builder", params: { workflowId } })} />;
}

function WorkflowsItem({ currentScreen, openPopover }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Workflow"
      active={currentScreen?.screenId === "builder" || currentScreen?.screenId === "live-runs"}
      onPress={() => openPopover(SidebarList)}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const registrations = [
    client.addScreen({ id: "live-runs", title: "Live Runs", Component: LiveRuns }),
    client.addWorkspacePanel({ id: "live-runs", title: "Live Runs", icon: "Workflow", Component: LiveRuns }),
    client.addScreen({ id: "builder", title: "Workflows", Component: Builder }),
    client.addSettingsScreen({ id: "credentials", title: "OpenAI", icon: "KeyRound", Component: Credentials }),
    client.addSidebarHeaderItem({ id: "workflows", title: "Workflows", Component: WorkflowsItem }),
    client.addComposerPillItem({ id: "session-run", title: "Run workflow", Component: SessionRunPill }),
    client.addWorkspacePanel({
      id: "builder", title: "Workflows", icon: "Workflow", params: builderParams,
      identity: ({ workflowId }) => workflowId ?? "evidence-loop", Component: Builder,
    }),
    client.addWorkspacePanel({
      id: "library", title: "Workflow library", icon: "Workflow", locations: ["explorer"], Component: ExplorerList,
    }),
    ...registerWorkflowCommands(client),
  ];
  return () => registrations.forEach((remove) => remove());
}
