import { useId } from "react";
import { inputFieldText, type InputField } from "../shared/inputs";

function utcPickerValue(value: string, timeOnly: boolean) {
  const instant = Date.parse(timeOnly ? `1970-01-01T${value}` : value);
  if (!Number.isFinite(instant)) return "";
  return new Date(instant).toISOString().slice(timeOnly ? 11 : 0).replace(/(?:\.000)?Z$/, "");
}

export function InputFields({ fields, draft, onChange, maxLength = 48000 }: {
  fields: InputField[];
  draft: Record<string, string>;
  onChange: (name: string, value: string) => void;
  maxLength?: number;
}) {
  const id = useId();
  return fields.map((field) => {
    const { name, label, description, required, kind, options } = field;
    const value = inputFieldText(field, draft);
    const utc = kind === "datetime-local" || kind === "time";
    const controlId = `${id}-${name}`;
    const helpId = description || utc ? `${controlId}-help` : undefined;
    const props = { id: controlId, required, "aria-describedby": helpId, value };
    const change = (event: { target: { value: string } }) => {
      const text = event.target.value;
      // The picker omits zero seconds from its value. Include them in the RFC 3339 timestamp.
      onChange(name, utc && text ? `${text}${text.split("T").at(-1)?.length === 5 ? ":00" : ""}Z` : text);
    };
    return <div key={name} className="field">
      <label htmlFor={controlId}>{label}</label>
      {options ? <select {...props} onChange={change}>
        <option value="">Choose…</option>
        {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select> : utc || kind === "date" ? <input {...props} type={kind} step={utc ? "0.001" : undefined}
        value={utc ? utcPickerValue(value, kind === "time") : value} onChange={change} />
        : kind === "number" || kind === "integer" ? <input {...props} type="number" step={kind === "integer" ? "1" : "any"} onChange={change} />
          : <textarea {...props} rows={2} placeholder={kind === "json" ? "JSON value" : undefined} maxLength={maxLength} onChange={change} />}
      {helpId && <span id={helpId} className="help">{utc && "UTC"}{utc && description && " · "}{description}</span>}
    </div>;
  });
}
