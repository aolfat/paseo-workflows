import type { PluginTheme } from "@getpaseo/plugin";
import { useState } from "react";
import { Pressable, Text, TextInput, type TextStyle } from "react-native";
import { inputFields, readInputFields } from "../shared/inputs";
import type { RunSummary } from "../shared/run";
import type { InputValues } from "../shared/workflow";
import { InputFrame } from "./input-frame";

export type CheckpointAnswer = { choice: "approved" | "declined"; response: string; inputs?: InputValues };

export function SessionCheckpoint({ checkpoint, colors, inputStyle, disabled, answer }: {
  checkpoint: NonNullable<RunSummary["checkpoint"]>; colors: PluginTheme["colors"]; inputStyle: TextStyle;
  disabled: boolean; answer: (reply: CheckpointAnswer) => void;
}) {
  const [response, setResponse] = useState("");
  const [draft, setDraft] = useState<Record<string, string>>({});
  const schema = checkpoint.inputSchema;
  const fields = inputFields({ inputSchema: schema });
  const { inputs, missing, error } = readInputFields(fields, draft, Boolean(schema));
  const progress = checkpoint.approval;
  if (progress) return <>
    <Text style={{ color: colors.foreground }}>{checkpoint.message}</Text>
    <Text style={{ color: colors.foregroundMuted }}>
      {progress.approved.length} of {progress.required.length} approved
    </Text>
  </>;
  return <>
    <Text style={{ color: colors.foreground }}>{checkpoint.message}</Text>
    {schema ? fields.length > 0 && <InputFrame schema={schema} colors={colors} draft={draft}
      onChange={(name, value) => setDraft((previous) => ({ ...previous, [name]: value }))} />
      : <TextInput accessibilityLabel="Checkpoint response" placeholder="Response" value={response} onChangeText={setResponse}
        maxLength={4000} multiline style={inputStyle} />}
    {error && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{error}</Text>}
    {(["approved", "declined"] as const).map((choice) => <Pressable key={choice} accessibilityRole="button"
      disabled={disabled || missing || Boolean(error)} style={{ paddingVertical: 8 }}
      onPress={() => answer({ choice, response, inputs: schema ? inputs : undefined })}>
      <Text style={{ color: colors.accent }}>{choice === "approved" ? "Approve and continue" : "Decline"}</Text>
    </Pressable>)}
  </>;
}
