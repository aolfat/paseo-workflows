import { useRpc, type PluginHostProps } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { z } from "zod";
import { answerCheckpoint, getRun, listPendingRuns, retryWorkflowDecision } from "../shared/contracts";
import type { checkpointReplySchema, pendingRunsSchema } from "../shared/run";
import { SessionCheckpoint } from "./checkpoint";

type Surface = Pick<PluginHostProps, "host" | "theme">;
type PendingRun = z.output<typeof pendingRunsSchema>["runs"][number];

export function PendingRuns({ host, theme, close }: Surface & { close: () => void }) {
  const colors = theme.colors;
  const list = useRpc(listPendingRuns);
  const [selected, setSelected] = useState<PendingRun>();
  const runs = useQuery({ queryKey: ["pending-workflow-runs", host.id], queryFn: () => list({}), enabled: !selected });
  return <ScrollView style={{ maxHeight: 360, backgroundColor: colors.surface0 }} contentContainerStyle={{ padding: 12, gap: 8 }}>
    <Pressable accessibilityRole="button" onPress={selected ? () => setSelected(undefined) : close} style={{ paddingVertical: 8 }}>
      <Text style={{ color: colors.accent }}>{selected ? "Back to pending actions" : "Back to run workflow"}</Text>
    </Pressable>
    {selected ? <RunAction host={host} theme={theme} data={selected} /> : <>
      <Text accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "600" }}>Pending workflow actions</Text>
      {runs.isPending && <Text style={{ color: colors.foregroundMuted }}>Checking saved runs…</Text>}
      {runs.isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>Could not list pending workflow actions.</Text>}
      {runs.data?.total === 0 && <Text style={{ color: colors.foregroundMuted }}>No pending workflow actions.</Text>}
      {runs.data?.runs.map((run) => <Pressable key={run.runId} accessibilityRole="button" onPress={() => setSelected(run)}
        style={{ padding: 8, borderRadius: 6, backgroundColor: colors.surface1 }}>
        <Text style={{ color: colors.foreground }}>{run.title}</Text>
        <Text style={{ color: colors.foregroundMuted }}>
          {run.agentTitle || run.agentId} · {run.action === "checkpoint" ? "Awaiting input" : "Decision can retry"}
        </Text>
      </Pressable>)}
    </>}
  </ScrollView>;
}

function RunAction({ host, theme, data }: Surface & { data: PendingRun }) {
  const colors = theme.colors;
  const get = useRpc(getRun);
  const answer = useRpc(answerCheckpoint);
  const retry = useRpc(retryWorkflowDecision);
  const queryClient = useQueryClient();
  const { agentId, runId } = data;
  const queryKey = ["workflow-session-run", host.id, agentId];
  const run = useQuery({
    queryKey, queryFn: () => get({ agentId }), staleTime: 0,
    refetchInterval: ({ state }) => data.action === "checkpoint" && state.data?.id === runId
      && state.data.checkpoint?.id === data.checkpointId ? 1500 : false,
  });
  const mutation = useMutation({
    mutationFn: (reply?: z.output<typeof checkpointReplySchema>) => {
      if (reply) return answer(reply);
      if (data.action !== "retry-decision") throw new Error("Choose a checkpoint answer.");
      return retry({ agentId, runId, stepId: data.stepId, turnId: data.turnId });
    },
    onSuccess: async (result) => {
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, result);
      void queryClient.invalidateQueries({ queryKey: ["pending-workflow-runs", host.id] });
    },
    onError: () => queryClient.invalidateQueries({ queryKey }),
  });
  const current = run.data?.id === runId ? run.data : null;
  const checkpoint = data.action === "checkpoint" && current?.status === "awaiting-input"
    && current.checkpoint?.id === data.checkpointId ? current.checkpoint : null;
  const canRetry = data.action === "retry-decision" && current?.decisionRetry?.stepId === data.stepId
    && current.decisionRetry.turnId === data.turnId;
  return <View style={{ gap: 8, padding: 12, borderRadius: 8, backgroundColor: colors.surface1 }}>
    <Text accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "600" }}>{data.title}</Text>
    <Text style={{ color: colors.foregroundMuted }}>{data.agentTitle || agentId}</Text>
    {run.isPending && <Text style={{ color: colors.foregroundMuted }}>Checking the saved run…</Text>}
    {run.isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>Could not check the saved run.</Text>}
    {run.isSuccess && !checkpoint && !canRetry && <Text style={{ color: colors.foregroundMuted }}>
      {mutation.isSuccess ? "Workflow continued." : "This action is no longer pending."}
    </Text>}
    {checkpoint && data.action === "checkpoint" && <SessionCheckpoint key={checkpoint.id} checkpoint={checkpoint}
      colors={colors} inputStyle={{ color: colors.foreground, backgroundColor: colors.surface2, padding: 8, borderRadius: 6 }}
      disabled={mutation.isPending} answer={(reply) => mutation.mutate({ ...reply, agentId, runId, checkpointId: data.checkpointId })} />}
    {canRetry && <>
      <Text style={{ color: colors.foregroundMuted }}>{current.events.at(-1)?.text}</Text>
      <Pressable accessibilityRole="button" disabled={mutation.isPending} onPress={() => mutation.mutate(undefined)} style={{ paddingVertical: 8 }}>
        <Text style={{ color: colors.accent }}>Retry decision</Text>
      </Pressable>
    </>}
    {mutation.error && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{mutation.error.message}</Text>}
  </View>;
}
