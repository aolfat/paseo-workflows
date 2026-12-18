import { fieldValues, inputValues, type InputValues, type ResultStep } from "../shared/workflow.ts";
import { compileOutputSchema, schemaIssues } from "./inputs.ts";

export function readOutputs(answer: string | undefined, step: ResultStep): { values: InputValues } | { error: string } {
  const names = step.outputs ?? [];
  const schema = step.outputSchema;
  if (!schema && !names.length) return { values: {} };
  const block = answer?.match(/```json\s*([\s\S]*?)\s*```\s*$/i)?.[1];
  if (!block) return { error: "End the reply with a fenced JSON block." };
  if (block.length > 50000) return { error: "The JSON block exceeds 50,000 characters." };
  let json: unknown;
  try {
    json = JSON.parse(block);
  } catch {
    return { error: "The fenced block contains invalid JSON." };
  }
  if (schema) {
    const result = inputValues.safeParse(json);
    if (!result.success) return { error: "Return a JSON object with valid output names." };
    const validate = compileOutputSchema(step)!;
    if (!validate(result.data)) return { error: `${schemaIssues(validate.errors ?? [], "Output").slice(0, 2000)}.` };
    return { values: result.data };
  }
  const result = fieldValues.safeParse(json);
  if (!result.success || names.some((name) => !Object.hasOwn(result.data, name))) {
    return { error: "Return the declared string fields." };
  }
  return { values: Object.fromEntries(names.map((name) => [name, result.data[name]])) };
}

export function withOutputs(input: string, step?: ResultStep, redact = (text: string) => text) {
  if (step?.outputSchema) {
    return [input, "", "End your final reply with a fenced JSON block containing an object that validates against this JSON Schema. Keep the JSON block at or below 50,000 characters.",
      "", "```json", redact(JSON.stringify(step.outputSchema, null, 2)), "```"].join("\n");
  }
  if (!step?.outputs?.length) return input;
  return `${input}\n\nEnd your final reply with a fenced JSON block containing these string fields: ${step.outputs.join(", ")}. Keep each value under 4,000 characters.`;
}
