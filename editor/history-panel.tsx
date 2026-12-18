import { useEffect, useState } from "react";
import type { z } from "zod";
import { historyLogSchema, historyPageSchema, isRunning, type RunEvent } from "../shared/run";
import { inputText } from "../shared/inputs";
import type { InputValues } from "../shared/workflow";
import { routes } from "../shared/workflow";
import { Graph } from "./graph";
import { subagentHistory } from "./subagents";

type Page = z.output<typeof historyPageSchema>;
type Log = z.output<typeof historyLogSchema>;
const send = (message: object) => window.parent.postMessage(message, "*");

export function HistoryPanel() {
  const [page, setPage] = useState<Page | null>(null);
  const [selectedId, setSelectedId] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState("");
  const [log, setLog] = useState<Log | null>(null);
  const [logError, setLogError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const selected = page?.runs.find(({ id }) => id === selectedId) ?? page?.runs[0];
  const runId = selected?.id;
  const agentId = selected?.agentId;
  const status = log && log.id === runId ? log.status : selected?.status;
  const live = Boolean(status && isRunning(status));

  function loadPage(cursor?: string) {
    setLoading(true);
    setListError("");
    send({ type: "history.list", cursor });
  }

  useEffect(() => {
    function receive({ source, data }: MessageEvent) {
      if (source !== window.parent || data?.type !== "history.page") return;
      const next = historyPageSchema.safeParse(data.result);
      if (next.success) {
        setPage((previous) => ({
          runs: data.cursor && previous ? [...previous.runs, ...next.data.runs] : next.data.runs,
          nextCursor: next.data.nextCursor,
        }));
      } else {
        setListError(typeof data.error === "string" ? data.error : "Could not load workflow history.");
      }
      setLoading(false);
    }
    window.addEventListener("message", receive);
    loadPage();
    return () => window.removeEventListener("message", receive);
  }, []);

  useEffect(() => {
    if (!runId || !agentId) return;
    setLogError("");
    function receive({ source, data }: MessageEvent) {
      if (source !== window.parent || data?.type !== "history.detail" || data.runId !== runId) return;
      const result = historyLogSchema.safeParse(data.result);
      if (result.success) {
        setLog(result.data);
        setLogError("");
        setPage((current) => current && ({
          ...current, runs: current.runs.map((run) => run.id === runId
            ? { ...run, status: result.data.status, updatedAt: result.data.updatedAt } : run),
        }));
      } else {
        setLog(null);
        setLogError(typeof data.error === "string" ? data.error : "This run is unavailable.");
      }
    }
    window.addEventListener("message", receive);
    send({ type: "history.log", runId, agentId });
    return () => window.removeEventListener("message", receive);
  }, [runId, agentId, refresh]);

  useEffect(() => {
    if (!runId || !agentId || !live) return;
    const interval = window.setInterval(() => send({ type: "history.log", runId, agentId }), 1800);
    return () => window.clearInterval(interval);
  }, [runId, agentId, live]);

  return <section className="workflow-history" aria-label="Workflow history">
    <div className="section-head history-heading">
      <h2>Run history</h2>
      <button type="button" className="button small" disabled={loading} onClick={() => {
        loadPage();
        setRefresh((count) => count + 1);
      }}>Refresh</button>
    </div>
    {listError && <p className="run-error" role="alert">{listError}</p>}
    {loading && !page && <p className="help" role="status">Loading runs…</p>}
    {page?.runs.length === 0 && <p className="help">This workflow has no runs yet.</p>}
    {selected && <div className="history-grid">
      <div className="history-runs" aria-label="Workflow runs" role="group">
        {page?.runs.map((run) => <button type="button" className="history-run" key={run.id} aria-pressed={run.id === runId}
          onClick={() => setSelectedId(run.id)}>
          <span className="section-head">
            <strong>{run.agentTitle || run.agentId}</strong>
            <span className={`run-status ${run.status}`}>{run.status}</span>
          </span>
          <time dateTime={run.startedAt ?? run.updatedAt ?? undefined}>{formatTime(run.startedAt ?? run.updatedAt)}</time>
        </button>)}
        {page?.nextCursor && <button type="button" className="button small" disabled={loading}
          onClick={() => loadPage(page.nextCursor ?? undefined)}>Load older runs</button>}
      </div>
      <article className="history-log" aria-label="Run timeline">
        {logError && <p className="run-error" role="alert">{logError}</p>}
        {log && log.id === runId ? <EventLog key={runId} log={log} /> : !logError && <p className="help" role="status">Loading events…</p>}
      </article>
    </div>}
  </section>;
}

function EventLog({ log }: { log: Log }) {
  const [cursor, setCursor] = useState<number | null>(null);
  const last = log.events.length - 1;
  const index = Math.min(cursor ?? last, last);
  const event = log.events[index];
  const steps = new Map(log.steps.map(({ id, title }) => [id, title || id]));
  const stepTitle = (id?: string) => id ? steps.get(id) ?? id : "Workflow";
  const step = log.workflow?.steps.find(({ id }) => id === event?.stepId);
  const route = step && event?.nextStepId ? routes(step).find(({ id, target }) =>
    target === event.nextStepId && (event.outcome?.id ?? event.checkpoint?.choice ?? id) === id) : undefined;
  const setIndex = (value: number) => setCursor(value === last ? null : value);
  const latestOutputs = Object.entries(log.results ?? {}).filter(([, values]) => Object.keys(values).length);

  return <>
    {event && <div className="history-timeline">
      <div className="section-head"><h3>{stepTitle(event.stepId)}</h3><time dateTime={event.time}>{formatTime(event.time)}</time></div>
      {event.delegateAgentId && <button className="button small" type="button"
        onClick={() => send({ type: "run.openDelegate", agentId: event.delegateAgentId })}>Open delegate</button>}
      <div className="history-scrubber">
        <button className="button small" type="button" disabled={index === 0} onClick={() => setIndex(index - 1)}>Previous event</button>
        <input type="range" aria-label="Timeline position" min={0} max={last} value={index} disabled={last === 0}
          aria-valuetext={`Event ${index + 1} of ${last + 1}. ${stepTitle(event.stepId)}. ${event.text}`}
          onChange={(change) => setIndex(Number(change.target.value))} />
        <button className="button small" type="button" disabled={index === last} onClick={() => setIndex(index + 1)}>Next event</button>
      </div>
      <div className="history-position" aria-live="polite">{index + 1} of {last + 1} events</div>
    </div>}
    {log.workflow && <section className="history-canvas" aria-label="Recorded workflow graph">
      <Graph workflow={log.workflow} selected={event?.stepId ?? null} selectedRoute={step && route ? `${step.id}/${route.id}` : undefined}
        subagentRun={subagentHistory(log.events, index, log.status)} />
    </section>}
    <div className="history-inspect">
      <section className="history-event-picker" aria-label="Events">
        <h3>Events</h3>
        <ol className="history-events">
          {log.events.map((item, i) => <li key={item.id ?? i}>
            <button type="button" aria-current={i === index ? "step" : undefined} onClick={() => setIndex(i)}>
              <strong>{stepTitle(item.stepId)}</strong><span>{item.text}</span>
            </button>
          </li>)}
        </ol>
      </section>
      <div className="history-details">
        {event && <EventDetails key={event.id ?? index} event={event} log={log} stepTitle={stepTitle}
          selectEvent={(item) => setIndex(log.events.indexOf(item))} />}
        <section className="history-event" aria-label="Workflow inputs">
          <h3>Workflow inputs</h3>
          {Object.keys(log.inputs ?? {}).length
            ? <Values values={Object.fromEntries(Object.entries(log.inputs!).map(([name, value]) => [`input.${name}`, value]))} />
            : <p>{log.inputs ? "This run has no named inputs." : "This run has no saved input values."}</p>}
          {log.objective && <details><summary>Judge context</summary><pre>{log.objective}</pre></details>}
        </section>
        {latestOutputs.length > 0 && <details className="history-event">
          <summary>Latest outputs by step</summary>
          {latestOutputs.map(([id, values]) => <div key={id}><h3>{stepTitle(id)}</h3><Values values={values} /></div>)}
        </details>}
        <details className="history-event">
          <summary>Run identifiers</summary>
          <dl className="history-fields">
            <dt>Session ID</dt><dd><code>{log.agentId}</code></dd>
            <dt>Run ID</dt><dd><code>{log.id}</code></dd>
          </dl>
        </details>
      </div>
    </div>
  </>;
}

function Values({ values }: { values: InputValues }) {
  return <dl className="history-values">
    {Object.entries(values).map(([key, value]) => <div key={key}>
      <dt><code>{key}</code></dt>
      <dd>{value === "" ? <span className="help">Empty</span> : inputText(value, 2)}</dd>
    </div>)}
  </dl>;
}

function EventDetails({ event, log, stepTitle, selectEvent }: {
  event: RunEvent; log: Log; stepTitle: (id?: string) => string; selectEvent: (event: RunEvent) => void;
}) {
  const related = log.events.filter((item) => event.messageId ? item.messageId === event.messageId
    : event.turnId && item.turnId === event.turnId && item.stepId === event.stepId);
  const bindings = event.bindings ?? related.find((item) => item.bindings)?.bindings;
  const prompt = event.prompt ?? event.judgment?.decision.prompt ?? related.find((item) => item.prompt)?.prompt;
  const output = event.outputs || event.answer ? event : related.findLast((item) => item.outputs || item.answer);
  const completed = related.find(({ text }) => text === "Agent turn completed.");
  const sent = event.messageId && related.find((item) => !item.turnId && item.prompt);
  const completedTurn = completed?.turnId;
  const priorEvidence = completedTurn && log.events.find(({ turnId, judgment }) => turnId === completedTurn && judgment)?.judgment?.evidence;
  const answer = output?.answer ?? (priorEvidence ? savedAnswer(priorEvidence) : undefined);
  return <section className="history-event" aria-label="Selected event">
    <h3>{event.text}</h3>
    <dl className="history-fields">
      {event.outcome && <><dt>Judge outcome</dt><dd>{event.outcome.label}
        {event.outcome.confidence !== undefined && ` (${Math.round(100 * event.outcome.confidence)}%)`}</dd></>}
      {event.nextStepId && <><dt>Next step</dt><dd>{stepTitle(event.nextStepId)}</dd></>}
      {event.turnId && <><dt>Turn ID</dt><dd><code>{event.turnId}</code></dd></>}
      {event.checkpoint?.response && !event.outputs && <><dt>Your response</dt><dd>{event.checkpoint.response}</dd></>}
    </dl>
    {event.checkpoint?.receipt && <details>
      <summary>Checkpoint receipt</summary>
      <Values values={event.checkpoint.receipt} />
    </details>}
    {bindings && <><h3>Template values</h3><Values values={bindings} /></>}
    {output?.outputs && <><h3>Step outputs</h3><Values values={output.outputs} /></>}
    {sent && completed && (event === sent || event === completed) && <div>
      <button type="button" className="button small" onClick={() => selectEvent(event === sent ? completed : sent)}>
        {event === sent ? "Go to agent reply" : "Go to sent prompt"}
      </button>
    </div>}
    {prompt && <details open={event === sent}><summary>Resolved prompt</summary><pre>{prompt}</pre></details>}
    {answer && <details open={event === completed}><summary>Agent response</summary><pre>{answer}</pre></details>}
    {event.judgment && event.id && <DecisionReview eventId={event.id} runId={log.id} agentId={log.agentId}
      prompt={event.judgment.decision.prompt} evidence={event.judgment.evidence} />}
    {(event.id || event.messageId) && <details>
      <summary>Event identifiers</summary>
      <dl className="history-fields">
        {event.messageId && <><dt>Prompt ID</dt><dd><code>{event.messageId}</code></dd></>}
        {event.id && <><dt>Event ID</dt><dd><code>{event.id}</code></dd></>}
      </dl>
    </details>}
  </section>;
}

function savedAnswer(evidence: string) {
  try {
    const answer: unknown = JSON.parse(evidence)?.final_assistant_answer;
    return typeof answer === "string" ? answer : undefined;
  } catch {
    return undefined;
  }
}

function DecisionReview({ eventId, runId, agentId, prompt, evidence }: {
  eventId: string; runId: string; agentId: string; prompt: string; evidence: string;
}) {
  const [rubric, setRubric] = useState(prompt);
  const [requestId, setRequestId] = useState("");
  const [working, setWorking] = useState(false);
  const [result, setResult] = useState("");
  const [error, setError] = useState("");
  let evidenceView = evidence;
  try { evidenceView = JSON.stringify(JSON.parse(evidence), null, 2); } catch { /* Older evidence can be plain text. */ }
  useEffect(() => {
    function receive({ source, data }: MessageEvent) {
      if (source !== window.parent || data?.type !== "history.reviewed" || data.requestId !== requestId) return;
      setWorking(false);
      if (typeof data.error === "string") setError(data.error);
      else if (typeof data.result?.text === "string") setResult(
        typeof data.result.confidence === "number" ? `${data.result.text} (${Math.round(data.result.confidence * 100)}%)` : data.result.text,
      );
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [requestId]);

  function review(replay: boolean) {
    const id = crypto.randomUUID();
    setRequestId(id);
    setWorking(true);
    setResult("");
    setError("");
    send({ type: "history.review", requestId: id, agentId, runId, eventId, prompt: replay ? rubric : undefined });
  }

  return <details>
    <summary>Review decision</summary>
    <details><summary>Evidence sent to the judge</summary><pre>{evidenceView}</pre></details>
    <label className="field">Test rubric<textarea rows={5} value={rubric} maxLength={20000}
      onChange={(event) => setRubric(event.target.value)} /></label>
    <div className="outcome-buttons">
      <button type="button" className="button small" disabled={working} onClick={() => review(false)}>Explain from evidence</button>
      <button type="button" className="button small" disabled={working || !rubric.trim()} onClick={() => review(true)}>Test rubric</button>
    </div>
    {working && <p role="status">Reading the saved evidence…</p>}
    {result && <p role="status">{result}</p>}
    {error && <p className="run-error" role="alert">{error}</p>}
  </details>;
}

function formatTime(time: string | null) {
  return time ? new Date(time).toLocaleString() : "Time unavailable";
}
