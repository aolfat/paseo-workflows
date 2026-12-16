import { useEffect, useState } from "react";
import { agentOptionLabel, isRunning, runSummarySchema, type RunAgent, type RunSummary } from "../shared/run";
import { stepTypes, waitsForTurnOnEntry, type Workflow } from "../shared/workflow";
import { preflight } from "../shared/authoring";
import { inputFields, readInputFields } from "../shared/inputs";

const send = (message: object) => window.parent.postMessage(message, "*");

export function RunPanel({ workflow, saved, preferredAgent, close }: {
  workflow: Workflow; saved: boolean; preferredAgent?: string; close: () => void;
}) {
  const [agents, setAgents] = useState<RunAgent[] | null>(null);
  const [agentId, setAgentId] = useState(preferredAgent ?? "");
  const [stepId, setStepId] = useState(() => workflow.steps.find(({ kind }) => kind === "start")?.id ?? "");
  const [silent, setSilent] = useState(false);
  const [includeToolOutput, setIncludeToolOutput] = useState(false);
  const [objective, setObjective] = useState("");
  const [inputDraft, setInputDraft] = useState<Record<string, string>>({});
  const [result, setResult] = useState<RunSummary | null>(null);
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);

  useEffect(() => {
    function onMessage({ source, data }: MessageEvent) {
      if (source !== window.parent) return;
      if (data?.type === "run.agents" && Array.isArray(data.agents)) {
        const found = data.agents as RunAgent[];
        setAgents(found);
        setAgentId((previous) => found.some(({ id }) => id === previous) ? previous : found.length === 1 ? found[0].id : "");
      }
      if (data?.type === "run.result" && data.agentId === agentId) {
        const value = runSummarySchema.nullable().safeParse(data.run);
        if (value.success) setResult(value.data);
        if (data.action) setWorking(false);
      }
      if (data?.type === "run.error" && typeof data.error === "string") {
        setError(data.error);
        if (data.action) setWorking(false);
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [agentId]);

  useEffect(() => send({ type: "run.agents" }), []);
  useEffect(() => {
    if (!agentId || working) return;
    const poll = () => send({ type: "run.get", agentId });
    poll();
    const interval = window.setInterval(poll, 1200);
    return () => window.clearInterval(interval);
  }, [agentId, working]);

  const active = result?.agentId === agentId ? result : null;
  const running = Boolean(active && isRunning(active.status));
  const chosen = agents?.find(({ id }) => id === agentId);
  const waitsForTurn = waitsForTurnOnEntry(workflow, workflow.steps.find(({ id }) => id === stepId));
  const needsSilentStart = Boolean(chosen?.running && !waitsForTurn && !silent);
  const invalid = preflight(workflow, stepId).find(({ severity }) => severity === "error");
  const fields = inputFields(workflow);
  const { inputs, missing, error: inputError } = readInputFields(fields, inputDraft, Boolean(workflow.inputSchema));
  return <>
    <div className="inspector-head">
      <div><span className="eyebrow">WORKFLOW</span><h2>Run workflow</h2></div>
      <button className="icon-button" type="button" aria-label="Close run panel" onClick={close}>×</button>
    </div>
    <div className="section">
      <div className="section-head">
        <h3>Agent</h3>
        <button type="button" className="button small" disabled={working}
          onClick={() => { setError(""); send({ type: "run.agents" }); }}>Refresh</button>
      </div>
      <select aria-label="Agent" value={agentId} disabled={working} onChange={(event) => {
        setAgentId(event.target.value);
        setResult(null);
        setError("");
      }}>
        <option value="">{agents ? (agents.length ? "Choose an agent…" : "No open agents") : "Loading agents…"}</option>
        {agents?.map((agent) => <option key={agent.id} value={agent.id}>{agentOptionLabel(agent)}</option>)}
      </select>
      <label className="field">Start at<select value={stepId} onChange={(event) => setStepId(event.target.value)}>
        {workflow.steps.map((step) => <option key={step.id} value={step.id}>{step.title || stepTypes[step.kind].label}</option>)}
      </select></label>
      {!waitsForTurn && <label className="switch"><input type="checkbox" checked={silent} onChange={(event) => setSilent(event.target.checked)} /> Start silently</label>}
      {(waitsForTurn || silent) && <p className="help">Waits for the active turn to finish, or for the next turn if the agent is idle.</p>}
      <label className="field">Objective <textarea rows={3} maxLength={12000} value={objective}
        placeholder="Optional context for the judge"
        onChange={(event) => setObjective(event.target.value)} /></label>
      {fields.length > 0 && <fieldset className="run-inputs">
        <legend>Workflow inputs</legend>
        {fields.map(({ name, label, required, kind, description }) => {
          const value = Object.hasOwn(inputDraft, name) ? inputDraft[name] : "";
          const change = (event: { target: { value: string } }) => setInputDraft((previous) => ({ ...previous, [name]: event.target.value }));
          return <label key={name} className="field">{label}
            {kind === "boolean" ? <select value={value} required={required} onChange={change}>
              <option value="">Choose…</option><option value="true">True</option><option value="false">False</option>
            </select> : kind === "number" ? <input type="number" step="any" value={value} required={required} onChange={change} />
              : <textarea rows={2} value={value} required={required} placeholder={kind === "json" ? "JSON value" : undefined}
                maxLength={workflow.inputSchema ? 48000 : 4000} onChange={change} />}
            {description && <span className="help">{description}</span>}
          </label>;
        })}
      </fieldset>}
      <label className="switch"><input type="checkbox" checked={includeToolOutput}
        onChange={(event) => setIncludeToolOutput(event.target.checked)} /> Include shell output excerpts</label>
      <p className="help">Workflows sends turn evidence to OpenAI and keeps the redacted evidence in run history for review. Shell excerpts are included when selected.</p>
      {!saved && <p className="help">Save the workflow before starting it.</p>}
      {needsSilentStart && <p className="help">Choose silent start to attach to this running agent.</p>}
      {invalid && !running && <p className="run-error" role="status">{invalid.message}</p>}
      {(inputError || error) && <p className="run-error" role="alert">{inputError || error}</p>}
      {running
        ? <button type="button" className="button danger" disabled={working} onClick={() => {
          if (!active) return;
          setWorking(true);
          setError("");
          send({ type: "run.stop", agentId, id: active.id });
        }}>Stop workflow</button>
        : <button type="button" className="button accent" disabled={!saved || !agentId || working || needsSilentStart || Boolean(invalid || inputError) || missing}
          onClick={() => {
            setWorking(true);
            setError("");
            send({ type: "run.start", options: { workflowId: workflow.id, agentId, stepId, objective, silent: silent && !waitsForTurn, includeToolOutput, inputs } });
          }}>{working ? "Starting…" : "Start workflow"}</button>}
    </div>
    {active && <div className="section">
      <div className="section-head"><h3>{active.title}</h3><span className={`run-status ${active.status}`}>{active.status}</span></div>
      {Object.keys(active.delegates).length > 0 && <ul className="run-history" aria-label="Delegated tasks">
        {Object.entries(active.delegates).map(([id, task]) => {
          const events = active.events.filter((event) => event.delegateAgentId === task.agentId);
          const elapsed = task.status !== "running" && events.length > 1
            ? ` · ${Math.round((Date.parse(events.at(-1)!.time) - Date.parse(events[0].time)) / 1000)}s` : "";
          return <li key={id}><button className="button small" type="button"
            onClick={() => send({ type: "run.openDelegate", agentId: task.agentId })}>
            {workflow.steps.find((step) => step.id === id)?.title || id}
          </button> {task.status}{elapsed}{task.attempt > 1 ? ` · attempt ${task.attempt}` : ""}</li>;
        })}
      </ul>}
      {active.status === "awaiting-input" && active.checkpoint &&
        <CheckpointPrompt key={active.checkpoint.id} prompt={active.checkpoint.message} disabled={working} answer={(choice, response) => {
          setWorking(true);
          setError("");
          send({ type: "run.checkpoint", agentId, runId: active.id, checkpointId: active.checkpoint?.id, choice, response });
        }} />}
      <ol className="run-history" aria-live="polite">
        {active.events.map((entry, index) => <li key={index}>{entry.text}</li>)}
      </ol>
    </div>}
  </>;
}

function CheckpointPrompt({ prompt, disabled, answer }: {
  prompt: string; disabled: boolean; answer: (choice: "approved" | "declined", response: string) => void;
}) {
  const [response, setResponse] = useState("");
  return <div className="route">
    <div className="step-message">{prompt}</div>
    <label className="field">Response <textarea value={response} rows={3} maxLength={4000}
      onChange={(event) => setResponse(event.target.value)} /></label>
    <div className="outcome-buttons">
      <button type="button" className="button accent" disabled={disabled} onClick={() => answer("approved", response)}>Approve and continue</button>
      <button type="button" className="button" disabled={disabled} onClick={() => answer("declined", response)}>Decline</button>
    </div>
  </div>;
}
