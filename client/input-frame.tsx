import type { PluginTheme } from "@getpaseo/plugin";
import { HtmlFrame, type HtmlFrameHandle } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { Text } from "react-native";
import type { Workflow } from "../shared/workflow";
import { inputHtml } from "./editor.generated";

export function InputFrame({ schema, colors, draft, onChange }: {
  schema: NonNullable<Workflow["inputSchema"]>;
  colors: PluginTheme["colors"];
  draft: Record<string, string>;
  onChange: (name: string, value: string) => void;
}) {
  const frame = useRef<HtmlFrameHandle>(null);
  const [failed, setFailed] = useState(false);
  if (!HtmlFrame || failed) return <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>Could not display the input form.</Text>;
  return <HtmlFrame ref={frame} html={inputHtml} autoHeight={{ min: 44, max: 240 }} testID="workflow-inputs"
    onError={() => setFailed(true)} onMessage={(message) => {
      const data = message as { type?: string; name?: string; value?: string } | null;
      if (data?.type === "inputs.ready") frame.current?.postMessage({ type: "inputs.load", schema, colors, draft });
      if (data?.type === "inputs.change" && typeof data.name === "string" && typeof data.value === "string"
        && Object.hasOwn(schema.properties ?? {}, data.name)) onChange(data.name, data.value);
    }} />;
}
