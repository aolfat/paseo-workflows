import { useEffect, useState } from "react";
import { sharedRunInfoSchema, type SharedRunInfo, agentOptionLabel, isRunning, runSummarySchema, type RunAgent, type RunSummary } from "../shared/run";
import { delegateStepId, stepTypes, waitsForTurnOnEntry, type InputValues, type Workflow } from "../shared/workflow";
import { preflight } from "../shared/authoring";
import { inputFields, readInputFields } from "../shared/inputs";
import { InputFields } from "./input-fields";

const send = (message: object) => window.parent.postMessage(message, "*");

export function RunPanel({ workflow, saved, preferredAgent, close, onRun, focusedRunId }: {
  focusedRunId?: string; workflow: Workflow; saved: boolean; preferredAgent?: string; close: () => void;
  onRun: (run: RunSummary | null) => void;
}) {
  const [agents, setAgents] = useState<RunAgent[] | null>(null);
  const [agentId, setAgentId] = useState(preferredAgent ?? "");
  const [stepId, setStepId] = useState(() => workflow.steps.find(({ kind }) => kind === "start")?.id ?? "");
  const [silent, setSilent] = useState(false);
  const [includeToolOutput, setIncludeToolOutput] = useState(false);
  const [objective, setObjective] = useState("");
  const [inputDraft, setInputDraft] = useState<Record<string, string>>({});
  const shared = workflow.visibility === "shared" && saved;
  const [draft, setDraft] = useState<{ revision: string; instructions: string; observe: boolean }>();
  const [confirmed, setConfirmed] = useState("");
  const [runs, setRuns] = useState<SharedRunInfo[]>([]);
  const [result, setResult] = useState<RunSummary | null>(null);
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);

  useEffect(() => {
    function onMessage({ source, data }: MessageEvent) {
      if (source !== window.parent) return;
      if (data?.type === "run.agents" && Array.isArray(data.agents)) {
        const found = data.agents as RunAgent[];
        // The dashboard can open a run outside the current workspace's agent list.
        const options = focusedRunId && preferredAgent && !found.some(({ id }) => id === preferredAgent)
          ? [{ id: preferredAgent, label: preferredAgent, running: true }, ...found] : found;
        setAgents(options);
        setAgentId((previous) => options.some(({ id }) => id === previous) ? previous : options.length === 1 ? options[0].id : "");
      }
      if (data?.type === "run.shared.list") {
        const parsed = sharedRunInfoSchema.array().safeParse(data.runs);
        if (parsed.success) setRuns(parsed.data);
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
  }, [agentId, focusedRunId, preferredAgent]);

  useEffect(() => send({ type: "run.agents" }), []);
  useEffect(() => {
    if (!shared || working) return;
    const poll = () => send({ type: "run.shared" });
    poll();
    const timer = window.setInterval(poll, 4000);
    return () => window.clearInterval(timer);
  }, [shared, working]);
  useEffect(() => {
    if (!agentId || working) return;
    const poll = () => send({ type: "run.get", agentId });
    poll();
    const interval = window.setInterval(poll, 1200);
    return () => window.clearInterval(interval);
  }, [agentId, working]);

  const active = result?.agentId === agentId && (!focusedRunId || result.id === focusedRunId) ? result : null;
  useEffect(() => onRun(active?.workflowId === workflow.id ? active : null), [active, onRun, workflow.id]);
  useEffect(() => () => onRun(null), [onRun]);
  const running = Boolean(active && isRunning(active.status));
  const chosen = agents?.find(({ id }) => id === agentId);
  const waitsForTurn = waitsForTurnOnEntry(workflow, workflow.steps.find(({ id }) => id === stepId));
  const needsSilentStart = Boolean(chosen?.running && !waitsForTurn && !silent);
  const invalid = preflight(workflow, stepId).find(({ severity }) => severity === "error");
  const fields = inputFields(workflow);
  const { inputs, missing, error: inputError } = readInputFields(fields, inputDraft, Boolean(workflow.inputSchema));
  const stepTitle = (id?: string) => id ? workflow.steps.find((step) => step.id === id)?.title || id : "Workflow";
  return <>
    <div className="inspector-head">
      <div><span className="eyebrow">WORKFLOW</span><h2>{focusedRunId ? "Run controls" : "Run workflow"}</h2></div>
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
        setConfirmed("");
        setDraft(undefined);
        setResult(null);
        setError("");
      }}>
        <option value="">{agents ? (agents.length ? "Choose an agent…" : "No open agents") : "Loading agents…"}</option>
        {agents?.map((agent) => <option key={agent.id} value={agent.id}>{agentOptionLabel(agent)}</option>)}
      </select>
      {shared && <>
        <p className="help">Shared runs include inputs, results, workspace paths and messages from the observed turn. Files stay on the original machine.</p>
        {runs.length > 0 && <div className="section-head"><h3>Shared runs</h3></div>}
        {runs.filter((item) => !focusedRunId || item.runId === focusedRunId).map((item) => {
          const current = active?.id === item.runId && running;
          const recovery = item.recovery;
          const { revision } = item;
          const options = draft?.revision === revision ? draft : { revision, instructions: recovery?.task ?? "", observe: false };
          return <div key={item.runId} className="route">
            <strong>{item.step}</strong>
            <p className="help">{item.agentTitle || item.agentId} · {new Date(item.updatedAt).toLocaleString()}</p>
            <p className="help">{!item.available ? "In progress" : item.interrupted ? "Interrupted · Check for partial work before retrying." : item.status === "awaiting-input" ? "Waiting for a decision" : "Ready for handoff"}</p>
            {item.available && recovery && <>
              <strong>{recovery.source === "legacy" ? "No saved checkpoint" : "Recovery checkpoint"}</strong>
              <p className="help">{{ start: "Step start", partial: "Partial turn", agent: "Agent handoff", legacy: "Last event" }[recovery.source]}{recovery.at && ` · ${new Date(recovery.at).toLocaleString()}`}</p>
              {recovery.workspace && <p className="help">Previous workspace · {recovery.workspace}</p>}
              {recovery.progress && <details open><summary>Progress</summary><p className="help">{recovery.progress}</p></details>}
              {recovery.observed ? <>
                <label className="switch"><input type="checkbox" disabled={working} checked={options.observe}
                  onChange={(event) => setDraft({ ...options, observe: event.target.checked })} /> Wait for my next message</label>
                {!options.observe && <label className="field">Instructions for the new agent
                  <textarea maxLength={12000} rows={4} value={options.instructions} disabled={working}
                    onChange={(event) => setDraft({ ...options, instructions: event.target.value })} /></label>}
              </> : <details><summary>Assignment</summary><p className="help">{recovery.task}</p></details>}
            </>}
            {item.available && !current && item.interrupted && <label className="switch">
              <input type="checkbox" checked={confirmed === item.revision} disabled={working}
                onChange={(event) => setConfirmed(event.target.checked ? item.revision : "")} />
              I checked for partial work and any external actions.
            </label>}
            {item.available && !current && <button type="button" className="button small"
              disabled={!chosen || chosen.running || working || running || (item.interrupted && confirmed !== revision)
                || (recovery?.observed && !options.observe && !options.instructions.trim())}
              onClick={() => {
                setConfirmed("");
                setWorking(true);
                setError("");
                send({ type: "run.resume", runId: item.runId, revision, agentId, confirmRetry: confirmed === revision,
                  ...(!recovery?.observed ? {} : options.observe ? { observe: true } : { instructions: options.instructions }) });
              }}>{recovery?.observed ? options.observe ? "Resume silently" : "Resume with instructions" : "Resume on this agent"}</button>}
          </div>;
        })}
      </>}
      {shared && active?.workflowId === workflow.id && active.status === "waiting" && active.handoff &&
        (active.handoff === "pausing" ? <p role="status">Waiting for the agent to finish its handoff. If it stops responding, cancel its turn in Paseo.</p> : <>
        <button type="button" className="button small" disabled={working} onClick={() => {
          setWorking(true);
          setError("");
          send({ type: "run.handoff", agentId, runId: active.id, requested: true, pause: true });
        }}>Pause and hand off</button>
        <label className="switch"><input type="checkbox" checked={active.handoff === "requested"} disabled={working} onChange={(event) => {
          setWorking(true);
          setError("");
          send({ type: "run.handoff", agentId, runId: active.id, requested: event.target.checked });
        }} /> Hand off after this step</label></>)}
      {!focusedRunId && <>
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
        <InputFields fields={fields} draft={inputDraft} maxLength={workflow.inputSchema ? 48000 : 4000}
          onChange={(name, value) => setInputDraft((previous) => ({ ...previous, [name]: value }))} />
      </fieldset>}
      <label className="switch"><input type="checkbox" checked={includeToolOutput}
        onChange={(event) => setIncludeToolOutput(event.target.checked)} /> Include shell output excerpts</label>
      <p className="help">Workflows sends turn evidence to OpenAI and keeps the redacted evidence in run history for review. Shell excerpts are included when selected.</p>
      {!saved && <p className="help">Save the workflow before starting it.</p>}
      {needsSilentStart && <p className="help">Choose silent start to attach to this running agent.</p>}
      {invalid && !running && <p className="run-error" role="status">{invalid.message}</p>}
      </>}
      {(error || (!focusedRunId && inputError)) && <p className="run-error" role="alert">{error || inputError}</p>}
      {running
        ? <button type="button" className="button danger" disabled={working} onClick={() => {
          if (!active) return;
          setWorking(true);
          setError("");
          send({ type: "run.stop", agentId, id: active.id });
        }}>Stop workflow</button>
        : !focusedRunId && <button type="button" className="button accent" disabled={!saved || !agentId || working || needsSilentStart || Boolean(invalid || inputError) || missing}
          onClick={() => {
            setWorking(true);
            setError("");
            send({ type: "run.start", options: { workflowId: workflow.id, agentId, stepId, objective, silent: silent && !waitsForTurn, includeToolOutput, inputs } });
          }}>{working ? "Working…" : "Start workflow"}</button>}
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
            {workflow.steps.find((step) => step.id === delegateStepId(id))?.title || id}{id.includes("#") ? ` · item ${Number(id.split("#")[1]) + 1}` : ""}
          </button> {task.status}{elapsed}{task.attempt > 1 ? ` · attempt ${task.attempt}` : ""}</li>;
        })}
      </ul>}
      {active.status === "awaiting-input" && active.checkpoint && (active.checkpoint.approval
        ? <div className="route">
          <div className="step-message">{active.checkpoint.message}</div>
          <p role="status">{active.checkpoint.approval.approved.length} of {active.checkpoint.approval.required.length} approved</p>
        </div>
        : <CheckpointPrompt key={active.checkpoint.id} prompt={active.checkpoint.message} schema={active.checkpoint.inputSchema}
          disabled={working} answer={(choice, response, inputs) => {
          setWorking(true);
          setError("");
          send({ type: "run.checkpoint", agentId, runId: active.id, checkpointId: active.checkpoint?.id, choice, response, inputs });
        }} />)}
      {active.decisionRetry && <button type="button" className="button" disabled={working} onClick={() => {
        setWorking(true);
        setError("");
        send({ type: "run.retry-decision", agentId, runId: active.id, ...active.decisionRetry });
      }}>Retry decision</button>}
      <ol className="run-history" aria-live="polite">
        {active.events.map((entry, index) => <li key={index}><strong>{stepTitle(entry.stepId)}</strong> · {entry.text}</li>)}
      </ol>
    </div>}
  </>;
}

export function CheckpointPrompt({ prompt, schema, disabled = false, answer }: {
  prompt: string; schema?: Workflow["inputSchema"]; disabled?: boolean;
  answer: (choice: "approved" | "declined", response: string, inputs?: InputValues) => void;
}) {
  const [response, setResponse] = useState("");
  const [draft, setDraft] = useState<Record<string, string>>({});
  const fields = inputFields({ inputSchema: schema });
  const { inputs, missing, error } = readInputFields(fields, draft, Boolean(schema));
  return <div className="route">
    <div className="step-message">{prompt}</div>
    {schema ? <InputFields fields={fields} draft={draft} onChange={(name, value) => setDraft((previous) => ({ ...previous, [name]: value }))} />
      : <label className="field">Response <textarea value={response} rows={3} maxLength={4000}
        onChange={(event) => setResponse(event.target.value)} /></label>}
    {error && <p className="run-error" role="alert">{error}</p>}
    <div className="outcome-buttons">
      <button type="button" className="button accent" disabled={disabled || missing || Boolean(error)}
        onClick={() => answer("approved", response, schema ? inputs : undefined)}>Approve and continue</button>
      <button type="button" className="button" disabled={disabled || missing || Boolean(error)}
        onClick={() => answer("declined", response, schema ? inputs : undefined)}>Decline</button>
    </div>
  </div>;
}
