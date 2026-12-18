import type { InputValue, InputValues, Workflow } from "./workflow.ts";

export function inputText(value: InputValue, indent?: number) {
  return typeof value === "string" ? value : JSON.stringify(value, null, indent);
}

export type InputField = {
  name: string;
  label: string;
  required?: boolean;
  description?: string;
  defaultValue?: InputValue;
  kind: "text" | "number" | "integer" | "choice" | "date" | "datetime-local" | "time" | "json";
  options?: { value: string; label: string }[];
};

const schemaObject = (value: InputValue | undefined): Record<string, InputValue> =>
  value && typeof value === "object" && !Array.isArray(value) ? value : {};

function fieldSchema(root: NonNullable<Workflow["inputSchema"]>, definition: InputValue | undefined, seen = new Set<string>()): Record<string, InputValue> {
  const property = schemaObject(definition);
  const ref = property.$ref;
  if (typeof ref !== "string" || !ref.startsWith("#/") || seen.has(ref)) return property;
  seen.add(ref);
  let target: InputValue | undefined = root;
  for (const segment of ref.slice(2).split("/")) {
    const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
    const object = schemaObject(target);
    target = Object.hasOwn(object, key) ? object[key] : undefined;
  }
  return { ...fieldSchema(root, target, seen), ...property };
}

function fieldOptions(property: Record<string, InputValue>): InputField["options"] {
  const alternatives = property.oneOf ?? property.anyOf;
  const choices = Array.isArray(property.enum) ? property.enum.map((value) => ({ value }))
    : Object.hasOwn(property, "const") ? [{ value: property.const }]
      : Array.isArray(alternatives) ? alternatives.map((item) => {
        const option = schemaObject(item);
        return { value: option.const, label: option.title };
      }) : [];
  if (choices.length && choices.every(({ value }) => value === null || ["boolean", "number", "string"].includes(typeof value))) {
    return choices.map(({ value, ...option }) => ({
      value: JSON.stringify(value),
      label: "label" in option && typeof option.label === "string" ? option.label
        : value === true ? "True" : value === false ? "False" : value === "" ? '""' : inputText(value),
    }));
  }
  if (property.type === "boolean") return [{ value: "true", label: "True" }, { value: "false", label: "False" }];
}

export function inputFields(workflow: Pick<Workflow, "inputSchema" | "inputs">): InputField[] {
  const schema = workflow.inputSchema;
  if (!schema) return (workflow.inputs ?? []).map((field) => ({ ...field, kind: "text" }));
  return Object.entries(schema.properties ?? {}).map(([name, definition]) => {
    const property = fieldSchema(schema, definition);
    const { type, format } = property;
    const options = fieldOptions(property);
    return {
      name,
      label: typeof property.title === "string" ? property.title : name,
      description: typeof property.description === "string" ? property.description : undefined,
      required: Array.isArray(schema.required) && schema.required.includes(name),
      defaultValue: property.default,
      options,
      kind: options ? "choice" : type === "number" || type === "integer" ? type
        : type !== "string" ? "json" : format === "date-time" ? "datetime-local"
          : format === "date" || format === "time" ? format : "text",
    };
  });
}

export function inputFieldText({ name, defaultValue, kind }: InputField, draft: Record<string, string>) {
  if (Object.hasOwn(draft, name)) return draft[name];
  if (defaultValue === undefined) return "";
  return kind === "choice" || kind === "json" ? JSON.stringify(defaultValue) : inputText(defaultValue);
}

export function readInputFields(fields: InputField[], draft: Record<string, string>, typed: boolean) {
  if (!typed) return { inputs: draft, missing: fields.some(({ name, required }) => required && !(Object.hasOwn(draft, name) && draft[name].trim())) };
  const inputs: InputValues = {};
  let missing = false;
  for (const field of fields) {
    const { name, label, required, kind, defaultValue } = field;
    const text = inputFieldText(field, draft);
    if (kind === "text" ? !Object.hasOwn(draft, name) && defaultValue === undefined : !text.trim()) {
      missing ||= Boolean(required);
      continue;
    }
    try {
      const value: InputValue = kind === "text" || kind === "date" || kind === "time" || kind === "datetime-local"
        ? text : JSON.parse(text);
      if (kind === "number" && !Number.isFinite(value) || kind === "integer" && !Number.isInteger(value)
        || kind === "choice" && !field.options?.some((option) => option.value === text)) throw new Error();
      inputs[name] = value;
    } catch {
      const error = kind === "choice" ? `Choose an option for ${label}.`
        : `Enter ${kind === "number" ? "a number" : kind === "integer" ? "a whole number" : "valid JSON"} for ${label}.`;
      return { inputs, missing, error };
    }
  }
  return { inputs, missing };
}
