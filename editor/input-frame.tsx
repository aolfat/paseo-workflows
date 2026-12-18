import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { inputFields } from "../shared/inputs";
import type { Workflow } from "../shared/workflow";
import { InputFields } from "./input-fields";
import "./input-frame.css";

function Form({ schema, initialDraft }: { schema: NonNullable<Workflow["inputSchema"]>; initialDraft: Record<string, string> }) {
  const [draft, setDraft] = useState(initialDraft);
  return <InputFields fields={inputFields({ inputSchema: schema })} draft={draft} onChange={(name, value) => {
    setDraft((previous) => ({ ...previous, [name]: value }));
    window.parent.postMessage({ type: "inputs.change", name, value }, "*");
  }} />;
}

const root = createRoot(document.getElementById("root")!);
window.addEventListener("message", ({ source, data }) => {
  if (source !== window.parent || data?.type !== "inputs.load") return;
  const { schema, colors, draft }: {
    schema: NonNullable<Workflow["inputSchema"]>; colors: PluginTheme["colors"]; draft: Record<string, string>;
  } = data;
  for (const [name, value] of Object.entries(colors)) document.documentElement.style.setProperty(`--${name}`, value);
  root.render(<Form schema={schema} initialDraft={draft} />);
});
window.parent.postMessage({ type: "inputs.ready" }, "*");
