import { useAgent, useRpc, type PluginComposerPillItemProps, type PluginComposerPillPopoverProps } from "@getpaseo/plugin/client";
import { ComposerPill, ScrollView } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { answerCheckpoint, getRun, retryWorkflowDecision, startWorkflow, stopRun } from "../shared/contracts";
import { isRunning, type RunOptions } from "../shared/run";
import { inputFields, inputFieldText, readInputFields } from "../shared/inputs";
import { stepTypes, waitsForTurnOnEntry } from "../shared/workflow";
import { useWorkflows } from "./builder";
import { InputFrame } from "./input-frame";

import { SessionCheckpoint, type CheckpointAnswer } from "./checkpoint";
import { PendingRuns } from "./run-action";

export function SessionRunPill({ openPopover }: PluginComposerPillItemProps) {
  return <ComposerPill icon="Workflow" label="Run workflow" onPress={() => openPopover(SessionRun)} />;
}

function SessionRun({ host, agentId, theme }: PluginComposerPillPopoverProps) {
  const status = useAgent(agentId, (agent) => agent.status);
  const running = status === "running";
  const available = running || status === "idle";
  const workflows = useWorkflows(host.id);
  const [workflow, setWorkflow] = useState<NonNullable<typeof workflows.data>[number]>();
  const [showPending, setShowPending] = useState(false);
  const [inputDraft, setInputDraft] = useState<Record<string, string>>({});
  const lookup = useRpc(getRun);
  const start = useRpc(startWorkflow);
  const stop = useRpc(stopRun);
  const answer = useRpc(answerCheckpoint);
  const retry = useRpc(retryWorkflowDecision);
  const queryClient = useQueryClient();
  const queryKey = ["workflow-session-run", host.id, agentId];
  const run = useQuery({
    queryKey,
    queryFn: () => lookup({ agentId }),
    refetchInterval: ({ state }) => state.data && isRunning(state.data.status) ? 1500 : false,
  });
  const action = useMutation({
    mutationFn: (request: (Pick<RunOptions, "workflowId" | "stepId" | "silent" | "inputs"> & { revision: string }) | { runId: string }
      | { runId: string; turnId: string; stepId: string }
      | ({ runId: string; checkpointId: string } & CheckpointAnswer)) => "checkpointId" in request
        ? answer({ agentId, ...request })
        : "turnId" in request ? retry({ agentId, ...request })
          : "runId" in request ? stop({ agentId, id: request.runId }) : start({ agentId, ...request }),
    onSuccess: async (result) => {
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, result);
    },
    onError: () => queryClient.invalidateQueries({ queryKey }),
  });

  const colors = theme.colors;
  const current = run.data;
  const active = current && isRunning(current.status);
  const checkpoint = current?.status === "awaiting-input" ? current.checkpoint : null;
  const decisionRetry = current?.decisionRetry;
  const disabled = !available || !run.isSuccess || action.isPending;
  const fields = workflow ? inputFields(workflow) : [];
  const { inputs, missing, error: inputError } = readInputFields(fields, inputDraft, Boolean(workflow?.inputSchema));
  const inputStyle = { color: colors.foreground, backgroundColor: colors.surface2, padding: 8, borderRadius: 6, minHeight: 44 };
  const hint = status === null ? "Loading session…" : "This session isn’t ready to run a workflow.";

  if (showPending) return <PendingRuns host={host} theme={theme} close={() => setShowPending(false)} />;
  return <ScrollView style={{ maxHeight: 360, backgroundColor: colors.surface0 }} contentContainerStyle={{ padding: 12, gap: 8 }}>
    <Text accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "600", fontSize: 15 }}>Run in this session</Text>
    <Pressable accessibilityRole="button" onPress={() => setShowPending(true)} style={{ paddingVertical: 8 }}>
      <Text style={{ color: colors.accent }}>Pending workflow actions</Text>
    </Pressable>
    {current && <View style={{ padding: 10, gap: 4, borderRadius: 6, backgroundColor: colors.surface1 }}>
      <Text style={{ color: colors.foreground, fontWeight: "600" }}>{current.title}</Text>
      <Text accessibilityLiveRegion="polite" style={{ color: colors.foregroundMuted }}>{current.events.at(-1)?.text ?? current.status}</Text>
      {checkpoint && <SessionCheckpoint key={checkpoint.id} checkpoint={checkpoint} colors={colors} inputStyle={inputStyle}
        disabled={action.isPending || (status !== "idle" && status !== "closed")}
        answer={(reply) => action.mutate({ runId: current.id, checkpointId: checkpoint.id, ...reply })} />}
      {decisionRetry && <Pressable accessibilityRole="button" disabled={action.isPending}
        onPress={() => action.mutate({ runId: current.id, ...decisionRetry })} style={{ paddingVertical: 8 }}>
        <Text style={{ color: colors.accent }}>Retry decision</Text>
      </Pressable>}
      {active && <Pressable accessibilityRole="button" accessibilityState={{ disabled: action.isPending }}
        disabled={action.isPending} onPress={() => action.mutate({ runId: current.id })} style={{ paddingVertical: 8 }}>
        <Text style={{ color: colors.statusDanger }}>Stop workflow</Text>
      </Pressable>}
    </View>}
    {action.isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{action.error.message}</Text>}
    {run.isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>Could not check the workflow status.</Text>}
    {!active && <>
      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
        {available ? "Workflow decisions send relevant turn messages and tool status to OpenAI." : hint}
      </Text>
      {workflows.isPending && <Text style={{ color: colors.foregroundMuted }}>Loading workflows…</Text>}
      {workflows.isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>Could not load workflows.</Text>}
      {workflows.data?.length === 0 && <Text style={{ color: colors.foregroundMuted }}>Save a workflow to run it here.</Text>}
      {workflow && <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
        <Text accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "600", flexShrink: 1 }}>
          Start at · {workflow.title || workflow.id}{workflow.visibility === "shared" ? " · Shared" : ""}
        </Text>
        <Pressable accessibilityRole="button" disabled={action.isPending} onPress={() => {
          action.reset();
          setWorkflow(undefined);
          setInputDraft({});
        }} style={{ minHeight: 44, justifyContent: "center" }}>
          <Text style={{ color: colors.accent }}>Change workflow</Text>
        </Pressable>
      </View>}
      {workflow?.visibility === "shared" && <Text style={{ color: colors.foregroundMuted }}>
        Hosts using this Redis prefix can see inputs, results, workspace paths and messages from the observed turn, and resume this run.
      </Text>}
      {workflow?.inputSchema ? fields.length > 0 && <InputFrame key={workflow.id} schema={workflow.inputSchema} colors={colors} draft={inputDraft}
        onChange={(name, value) => setInputDraft((previous) => ({ ...previous, [name]: value }))} /> : fields.map((field) => {
        const { name, label, required } = field;
        return <View key={name} style={{ gap: 4 }}>
          <Text style={{ color: colors.foreground }}>{label}{required ? " (required)" : ""}</Text>
          <TextInput accessibilityLabel={label} value={inputFieldText(field, inputDraft)} style={inputStyle}
            maxLength={4000} multiline autoCapitalize="sentences"
            onChangeText={(value) => setInputDraft((previous) => ({ ...previous, [name]: value }))} />
        </View>;
      })}
      {inputError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{inputError}</Text>}
      {(workflow?.steps ?? workflows.data)?.map((entry) => {
        const step = "kind" in entry ? entry : undefined;
        const title = (entry.title || (step ? stepTypes[step.kind].label : entry.id)) + ("visibility" in entry && entry.visibility === "shared" ? " · Shared" : "");
        const waitsForTurn = workflow && waitsForTurnOnEntry(workflow, step);
        const label = step ? waitsForTurn ? "Wait for turn" : running ? "Observe turn" : "Run now" : "Choose step";
        const blocked = disabled || Boolean(step && (missing || inputError));
        return <Pressable key={entry.id} accessibilityRole="button"
          accessibilityLabel={step ? `Start at ${title} · ${label}` : `Choose ${title}`}
          accessibilityState={{ disabled: blocked }} disabled={blocked} onPress={() => {
            if (workflow && step) action.mutate({ workflowId: workflow.id, revision: workflow.revision, stepId: step.id, silent: running && !waitsForTurn, inputs });
            else if ("revision" in entry) setWorkflow(entry);
          }}
          style={({ pressed }) => ({
            flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12,
            padding: 10, minHeight: 44, borderRadius: 6, opacity: blocked ? 0.55 : 1,
            backgroundColor: pressed ? colors.surface2 : colors.surface1,
          })}>
          <Text style={{ color: colors.foreground, flexShrink: 1 }}>{title}</Text>
          <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "600" }}>{label}</Text>
        </Pressable>;
      })}
    </>}
  </ScrollView>;
}
