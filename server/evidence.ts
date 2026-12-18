import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { InputValue, InputValues } from "../shared/workflow.ts";

export type Turn = { id: string; items: AgentTimelineItem[] };

export function belongsToPrompt(turn: Turn, id: string) {
  return turn.items.some((item) => item.type === "user_message" &&
    (item.clientMessageId === id || item.messageId === id));
}

export function scrub(text: string) {
  return text
    .replace(/\bBearer[ \t]+[^\s"'<>]+/gi, "Bearer [redacted]")
    .replace(/\bsk-[a-zA-Z0-9_-]{12,}/g, "[redacted]")
    .replace(/\b([\w-]*(?:api[_-]?key|token|password|secret)[\w-]*["']?)(\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi, "$1$2[redacted]");
}

function sensitiveField(name: string) {
  return /(?:api[_-]?key|token|password|secret)/i.test(name.split(".").at(-1) ?? "");
}

export function historyValue(name: string, value: string, redact = scrub) {
  return value && sensitiveField(name) ? "[redacted]" : redact(value).slice(0, 4000);
}

export function historyValues(values: InputValues, redact = scrub): InputValues {
  return Object.fromEntries(Object.entries(values).map(([name, value]) => [name, historyInputValue(name, value, redact)]));
}

export function historyInputValue(name: string, value: InputValue, redact = scrub): InputValue {
  if (typeof value === "string") return historyValue(name, value, redact);
  if (sensitiveField(name)) return "[redacted]";
  if (Array.isArray(value)) return value.map((entry) => historyInputValue(name, entry, redact));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, historyInputValue(key, entry, redact)]));
  }
  return value;
}

export function historyRedactor(fields: InputValues[]) {
  const secrets = new Set<string>();
  function collect(value: InputValue, sensitive: boolean) {
    if (Array.isArray(value)) value.forEach((entry) => collect(entry, sensitive));
    else if (value !== null && typeof value === "object") {
      for (const [key, entry] of Object.entries(value)) collect(entry, sensitive || sensitiveField(key));
    } else if (sensitive && typeof value === "string" && value) {
      secrets.add(value);
      secrets.add(JSON.stringify(value).slice(1, -1));
    }
  }
  fields.forEach((field) => collect(field, false));
  const longestFirst = [...secrets].sort((a, b) => b.length - a.length);
  return (text: string) => scrub(longestFirst.reduce((value, secret) => value.replaceAll(secret, "[redacted]"), text));
}

export function userInstructions(turn: Turn, redact = scrub) {
  return redact(turn.items.flatMap((item) => item.type === "user_message" ? [item.text] : []).join("\n"));
}

export function initialObjective(turn: Turn, redact = scrub) {
  return userInstructions(turn, redact).slice(0, 12000);
}

export function evidence(objective: string, turn: Turn, includeToolOutput: boolean, redact = scrub) {
  const items = turn.items.slice(-120);
  const finalAnswer = items.findLast((item) => item.type === "assistant_message");
  const timeline = items.flatMap<object>((item) => {
    if (item === finalAnswer) return [];
    if (item.type === "assistant_message") return [{ kind: item.type, text: redact(item.text.slice(-2000)) }];
    if (item.type !== "tool_call") return [];
    const detail = item.detail;
    // File reads, tool arguments, and raw MCP payloads are excluded even when excerpts are allowed.
    const output = includeToolOutput && detail.type === "shell" && detail.output
      ? redact(detail.output.slice(-1400)) : undefined;
    return [{ kind: "tool_result", tool: item.name, status: item.status,
      exitCode: detail.type === "shell" ? detail.exitCode : undefined, output }];
  }).slice(-32);
  return JSON.stringify({
    final_assistant_answer: finalAnswer?.type === "assistant_message" ? redact(finalAnswer.text.slice(-12000)) : "",
    assistant_activity: timeline,
    original_objective_for_context: redact(objective),
    latest_user_request_for_context: items.flatMap((item) => item.type === "user_message"
      ? [redact(item.text.slice(-3000))] : []).slice(-2),
  });
}
