import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { type ErrorObject } from "ajv";
import { type CheckpointStep, type InputValues, type ResultStep, type Workflow } from "../shared/workflow.ts";

function compileSchema(schema: Workflow["inputSchema"], label: string, useDefaults = false) {
  if (!schema) return;
  try {
    if (schema.$async) throw new Error("Schemas must validate synchronously.");
    const ajv = new Ajv2020({ strict: false, ownProperties: true, allErrors: true, useDefaults });
    addFormats(ajv);
    return ajv.compile(schema.$schema === "https://spec.openapis.org/oas/3.1/dialect/base"
      ? { ...schema, $schema: "https://json-schema.org/draft/2020-12/schema" } : schema);
  } catch (error) {
    throw new Error(`Invalid ${label}. ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function compileOutputSchema(step: ResultStep) {
  return compileSchema(step.outputSchema, `output schema for "${step.title}"`);
}

function compileInputSchema(workflow: Workflow) {
  return compileSchema(workflow.inputSchema, "workflow input schema", true);
}

export function validateWorkflowSchemas(workflow: Workflow) {
  compileInputSchema(workflow);
  validateStepSchemas(workflow);
}

function compileCheckpointSchema(step: CheckpointStep) {
  if (["choice", "response"].some((name) => Object.hasOwn(step.inputSchema?.properties ?? {}, name))) {
    throw new Error(`Checkpoint "${step.title}" reserves the field names "choice" and "response".`);
  }
  return compileSchema(step.inputSchema, `input schema for checkpoint "${step.title}"`, true);
}

export function validateStepSchemas(workflow: Workflow) {
  for (const step of workflow.steps) {
    if (step.kind === "agent" || step.kind === "delegate") compileOutputSchema(step);
    if (step.kind === "checkpoint") compileCheckpointSchema(step);
  }
}

export function schemaIssues(errors: ErrorObject[], root: string) {
  return errors.map(({ instancePath, message, params }) => {
    if (typeof params.additionalProperty === "string") return `${instancePath || root} does not allow '${params.additionalProperty}'`;
    return `${instancePath || root} ${message}`;
  }).join(". ");
}

function validateTypedInputs(validate: NonNullable<ReturnType<typeof compileSchema>>, inputs: InputValues, label: string): InputValues {
  if (JSON.stringify(inputs).length > 48000) throw new Error(`${label} exceed 48,000 characters.`);
  const values = structuredClone(inputs);
  if (!validate(values)) {
    throw new Error(`Invalid ${label.toLowerCase()}. ${schemaIssues(validate.errors ?? [], "Inputs")}.`);
  }
  if (JSON.stringify(values).length > 48000) throw new Error(`${label} exceed 48,000 characters after applying defaults.`);
  return values;
}

export function validateCheckpointInputs(step: CheckpointStep, inputs: InputValues = {}): InputValues {
  const validate = compileCheckpointSchema(step);
  return validate ? validateTypedInputs(validate, inputs, "Checkpoint inputs") : {};
}

export function validateInputs(workflow: Workflow, inputs: InputValues): InputValues {
  const validate = compileInputSchema(workflow);
  if (validate) return validateTypedInputs(validate, inputs, "Workflow inputs");
  return Object.fromEntries((workflow.inputs ?? []).map(({ name, label, required }) => {
    const value = Object.hasOwn(inputs, name) ? inputs[name] : "";
    if (typeof value !== "string" || value.length > 4000) throw new Error(`${label} must be text under 4,000 characters.`);
    if (required && !value.trim()) throw new Error(`Enter ${label} before running the workflow.`);
    return [name, value];
  }));
}
