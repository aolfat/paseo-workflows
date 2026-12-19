import { usePaseo, useRpc, type PluginScreenProps, type PluginTab } from "@getpaseo/plugin/client";
import { HtmlFrame, Loading, type HtmlFrameHandle } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Text, View } from "react-native";
import { z } from "zod";
import { answerCheckpoint, deleteWorkflow, getRun, getRunLog, getWorkflowVersion, listRunHistory, listWorkflows, listWorkflowVersions, restoreWorkflowVersion, retryWorkflowDecision, reviewDecision, saveWorkflow, searchApprovers, startWorkflow, stopRun } from "../shared/contracts";
import { agentLocation, runOptionsSchema, type RunAgent } from "../shared/run";
import { createWorkflow, type Workflow, workflowSchema } from "../shared/workflow";
import { requestHandoff, listLiveRuns, listSharedRuns, resumeRun } from "../shared/contracts";
import { editorHtml } from "./editor.generated";
import { avatarOrigins } from "../shared/people";

export const builderParams = z.object({ workflowId: z.string().optional(), agentId: z.string().optional() });
const incoming = z.discriminatedUnion("type", [
  z.object({ type: z.literal("workflow.ready") }),
  listLiveRuns.input.extend({ type: z.literal("live.list"), request: z.number().int() }),
  z.object({ type: z.literal("workflow.modified"), modified: z.boolean() }),
  z.object({ type: z.literal("workflow.save"), workflow: workflowSchema }),
  z.object({ type: z.literal("workflow.delete"), confirmed: z.literal(true) }),
  z.object({ type: z.literal("versions.list") }),
  getWorkflowVersion.input.omit({ workflowId: true }).extend({ type: z.literal("versions.get") }),
  restoreWorkflowVersion.input.omit({ workflowId: true }).extend({ type: z.literal("versions.restore") }),
  searchApprovers.input.extend({ type: z.literal("approvers.search"), requestId: z.string().uuid() }),
  z.object({ type: z.literal("run.agents") }),
  z.object({ type: z.literal("run.shared") }),
  requestHandoff.input.extend({ type: z.literal("run.handoff") }),
  resumeRun.input.omit({ workflowId: true }).extend({ type: z.literal("run.resume") }),
  z.object({ type: z.literal("run.get"), agentId: z.string().max(128) }),
  z.object({ type: z.literal("run.start"), options: runOptionsSchema }),
  z.object({ type: z.literal("run.stop"), agentId: z.string().max(128), id: z.string().max(128) }),
  z.object({ type: z.literal("run.openDelegate"), agentId: z.string().uuid() }),
  answerCheckpoint.input.extend({ type: z.literal("run.checkpoint") }),
  retryWorkflowDecision.input.extend({ type: z.literal("run.retry-decision") }),
  listRunHistory.input.omit({ workflowId: true }).extend({ type: z.literal("history.list") }),
  getRunLog.input.omit({ workflowId: true }).extend({ type: z.literal("history.log") }),
  reviewDecision.input.omit({ workflowId: true }).extend({ type: z.literal("history.review"), requestId: z.string().uuid() }),
]);

export function useWorkflows(hostId: string) {
  const list = useRpc(listWorkflows);
  return useQuery({ queryKey: ["workflows", hostId], queryFn: () => list({}), refetchOnMount: "always" });
}

export function Builder({ host, theme, navigation, params, workspaceId, tab }: Pick<PluginScreenProps, "host" | "theme" | "navigation"> & {
  params: z.infer<typeof builderParams>; workspaceId?: string; tab?: PluginTab;
}) {
  const workflows = useWorkflows(host.id);
  if (workflows.isPending) return <Loading />;
  if (!HtmlFrame || !workflows.data) {
    const message = !HtmlFrame ? "Update the Paseo app to open the workflow builder." : "Could not load workflows.";
    return <View style={{ flex: 1, padding: 24, backgroundColor: theme.colors.surface0 }}>
      <Text style={{ color: theme.colors.foreground }}>{message}</Text>
    </View>;
  }
  return <Editor key={`${params.workflowId ?? "default"}/${params.agentId ?? ""}`} definitions={workflows.data}
    workflowId={params.workflowId} theme={theme} navigation={navigation} workspaceId={workspaceId} preferredAgent={params.agentId} tab={tab} />;
}

export function LiveRuns({ theme, navigation, workspaceId }: Pick<PluginScreenProps, "theme" | "navigation"> & { workspaceId?: string }) {
  if (!HtmlFrame) return <Text style={{ color: theme.colors.foreground }}>Update Paseo to open Live Runs.</Text>;
  return <Editor live definitions={[]} theme={theme} navigation={navigation} workspaceId={workspaceId} />;
}

function Editor({ definitions, workflowId, theme, navigation, workspaceId, preferredAgent, tab, live }: {
  live?: boolean;
  definitions: (Workflow & { revision: string })[];
  workflowId?: string; workspaceId?: string; preferredAgent?: string;
  theme: PluginScreenProps["theme"];
  navigation?: PluginScreenProps["navigation"];
  tab?: PluginTab;
}) {
  const frame = useRef<HtmlFrameHandle>(null);
  const client = usePaseo();
  const queryClient = useQueryClient();
  const search = useRpc(searchApprovers);
  const save = useRpc(saveWorkflow);
  const remove = useRpc(deleteWorkflow);
  const listVersions = useRpc(listWorkflowVersions);
  const readVersion = useRpc(getWorkflowVersion);
  const restoreVersion = useRpc(restoreWorkflowVersion);
  const run = useRpc(startWorkflow);
  const lookup = useRpc(getRun);
  const listShared = useRpc(listSharedRuns);
  const listLive = useRpc(listLiveRuns);
  const liveRequest = useRef(0);
  const focus = useRef<{ runId: string; workflowId: string } | null>(null);
  const resume = useRpc(resumeRun);
  const handoff = useRpc(requestHandoff);
  const stop = useRpc(stopRun);
  const answer = useRpc(answerCheckpoint);
  const retry = useRpc(retryWorkflowDecision);
  const listHistory = useRpc(listRunHistory);
  const readLog = useRpc(getRunLog);
  const review = useRpc(reviewDecision);
  const [error, setError] = useState("");
  const [initial] = useState(() => {
    const existing = workflowId ? definitions.find(({ id }) => id === workflowId) : definitions[0];
    const id = workflowId ?? "evidence-loop";
    return { workflow: existing ?? createWorkflow(id, "Untitled workflow"), existing };
  });
  const baseline = useRef(initial.existing ?? null);
  const writing = useRef(false);
  const deleted = useRef(false);

  return <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
    {error !== "" && <Text accessibilityRole="alert" style={{ padding: 12, color: theme.colors.foreground }}>{error}</Text>}
    <HtmlFrame
      csp={{ resourceDomains: avatarOrigins }}
      ref={frame} fill html={editorHtml} testID={live ? "workflows-live" : `workflows-builder-${initial.workflow.id}`}
      onError={({ message }) => setError(message)}
      onMessage={async (value) => {
        const { data } = incoming.safeParse(value);
        if (!data) return;
        if (data.type === "approvers.search") {
          const reply = { type: "approvers.result", requestId: data.requestId };
          try {
            const result = await search({ query: data.query, selected: data.selected });
            frame.current?.postMessage({ ...reply, result });
          } catch {
            frame.current?.postMessage({ ...reply, error: true });
          }
          return;
        }
        if (data.type === "live.list") {
          if (!live) return;
          const { request, runId } = data;
          liveRequest.current = request;
          const reply = { type: "live.result", request };
          try {
            const result = await listLive({ runId });
            if (liveRequest.current !== request) return;
            focus.current = runId && result.workflow
              ? { runId, workflowId: result.workflow.id } : null;
            frame.current?.postMessage({ ...reply, result });
          } catch (failure) {
            frame.current?.postMessage({ ...reply, error: errorText(failure) });
          }
          return;
        }
        if (live && data.type === "workflow.ready") {
          frame.current?.postMessage({ type: "workflow.live" });
          return;
        }
        if (live && (!data.type.startsWith("run.") || data.type === "run.start")) return;
        if (data.type === "run.openDelegate") {
          navigation?.openAgent({ agentId: data.agentId });
          return;
        }
        if (data.type === "workflow.modified") {
          tab?.setModified?.(data.modified && !deleted.current);
          return;
        }
        if (data.type === "workflow.ready") {
          if (deleted.current) {
            frame.current?.postMessage({ type: "workflow.deleted", ok: true });
            return;
          }
          frame.current?.postMessage({ type: "workflow.load", workflow: baseline.current ?? initial.workflow,
            isNew: !baseline.current, preferredAgent, closeWarning: typeof tab?.setModified === "function" });
          return;
        }
        if (data.type === "workflow.save") {
          if (writing.current || deleted.current || data.workflow.id !== initial.workflow.id) return;
          writing.current = true;
          try {
            baseline.current = await save({ workflow: data.workflow, previous: baseline.current });
            frame.current?.postMessage({ type: "workflow.saved", ok: true, title: baseline.current.title });
            void queryClient.invalidateQueries({ queryKey: ["workflows"] });
          } catch (failure) {
            frame.current?.postMessage({ type: "workflow.saved", ok: false, error: errorText(failure) });
          } finally {
            writing.current = false;
          }
          return;
        }
        if (data.type === "workflow.delete") {
          if (writing.current || !baseline.current || deleted.current) return;
          writing.current = true;
          try {
            await remove({ previous: baseline.current, confirmed: data.confirmed });
            deleted.current = true;
            frame.current?.postMessage({ type: "workflow.deleted", ok: true });
            void queryClient.invalidateQueries({ queryKey: ["workflows"] });
          } catch (failure) {
            frame.current?.postMessage({ type: "workflow.deleted", ok: false, error: errorText(failure) });
          } finally {
            writing.current = false;
          }
          return;
        }
        if (data.type === "versions.list" || data.type === "versions.get") {
          const reply = data.type === "versions.list" ? { type: "versions.listed" }
            : { type: "versions.detail", version: data.version };
          try {
            if (!baseline.current || deleted.current) throw new Error("Save this workflow to view its versions.");
            const workflowId = baseline.current.id;
            const result = data.type === "versions.list" ? await listVersions({ workflowId })
              : await readVersion({ workflowId, version: data.version });
            frame.current?.postMessage({ ...reply, result });
          } catch (failure) {
            frame.current?.postMessage({ ...reply, error: errorText(failure) });
          }
          return;
        }
        if (data.type === "versions.restore") {
          if (writing.current || !baseline.current || deleted.current) {
            frame.current?.postMessage({ type: "versions.restored", error: "Wait until the current change finishes before restoring." });
            return;
          }
          writing.current = true;
          try {
            const { version, revision, confirmed } = data;
            baseline.current = await restoreVersion({ workflowId: baseline.current.id, version, revision, confirmed });
            frame.current?.postMessage({ type: "versions.restored", workflow: baseline.current });
            void queryClient.invalidateQueries({ queryKey: ["workflows"] });
          } catch (failure) {
            frame.current?.postMessage({ type: "versions.restored", error: errorText(failure) });
          } finally {
            writing.current = false;
          }
          return;
        }
        if (data.type === "history.review") {
          const reply = { type: "history.reviewed", requestId: data.requestId };
          try {
            if (!baseline.current) throw new Error("Save this workflow to review a decision.");
            const { agentId, runId, eventId, prompt } = data;
            const result = await review({ workflowId: baseline.current.id, agentId, runId, eventId, prompt });
            frame.current?.postMessage({ ...reply, result });
          } catch (failure) {
            frame.current?.postMessage({ ...reply, error: errorText(failure) });
          }
          return;
        }
        if (data.type === "history.list" || data.type === "history.log") {
          const reply = data.type === "history.list" ? { type: "history.page", cursor: data.cursor }
            : { type: "history.detail", runId: data.runId };
          try {
            if (!baseline.current) throw new Error("Save this workflow to view run history.");
            const workflowId = baseline.current.id;
            const result = data.type === "history.list" ? await listHistory({ workflowId, cursor: data.cursor })
              : await readLog({ workflowId, agentId: data.agentId, runId: data.runId });
            frame.current?.postMessage({ ...reply, result });
          } catch (failure) {
            frame.current?.postMessage({ ...reply, error: errorText(failure) });
          }
          return;
        }
        try {
          const selected = focus.current;
          if (live && (!selected || ("runId" in data && data.runId !== selected.runId)
              || (data.type === "run.stop" && data.id !== selected.runId))) {
            throw new Error("This run is no longer selected. Refresh Live Runs.");
          }
          if (data.type === "run.agents") {
            const result = await client.agents.list({ filter: { workspaceId, statuses: ["idle", "running"] }, page: { limit: 100 } });
            const agents = result.entries.map(({ agent, project }): RunAgent => ({
              id: agent.id, label: agent.title || agent.id, running: agent.status === "running",
              location: agentLocation(agent.cwd, project.checkout.currentBranch),
            }));
            frame.current?.postMessage({ type: "run.agents", agents });
            return;
          }
          if (data.type === "run.shared" || data.type === "run.resume") {
            const workflowId = live ? selected?.workflowId : baseline.current?.visibility === "shared" ? baseline.current.id : undefined;
            if (!workflowId) throw new Error("Open a shared workflow first.");
            if (data.type === "run.shared") {
              const runs = await listShared({ workflowId, runId: selected?.runId });
              if (!live || focus.current?.runId === selected?.runId) {
                frame.current?.postMessage({ type: "run.shared.list", runs });
              }
            } else {
              const { agentId } = data;
              const result = await resume(resumeRun.input.parse({ ...data, workflowId }));
              frame.current?.postMessage({ type: "run.result", agentId, run: result, action: true });
            }
            return;
          }
          if (data.type === "run.start") {
            if (!baseline.current || data.options.workflowId !== baseline.current.id) throw new Error("Save this workflow before running it.");
            frame.current?.postMessage({ type: "run.result", agentId: data.options.agentId, run: await run({ ...data.options, revision: baseline.current.revision }), action: true });
            return;
          }
          const result = data.type === "run.get" ? await lookup({ agentId: data.agentId })
            : data.type === "run.handoff" ? await handoff(requestHandoff.input.parse(data))
            : data.type === "run.checkpoint" ? await answer(answerCheckpoint.input.parse(data))
              : data.type === "run.retry-decision" ? await retry(retryWorkflowDecision.input.parse(data))
              : await stop({ agentId: data.agentId, id: data.id });
          if (live && focus.current?.runId !== selected?.runId) return;
          frame.current?.postMessage({ type: "run.result", agentId: data.agentId,
            run: live && result?.id !== selected?.runId ? null : result, action: data.type !== "run.get" });
        } catch (failure) {
          frame.current?.postMessage({ type: "run.error", error: errorText(failure), action: data.type !== "run.get" && data.type !== "run.shared" });
        }
      }}
    />
  </View>;
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : "Workflows could not complete this request.";
}
