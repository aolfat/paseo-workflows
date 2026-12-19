import { useCallback, useEffect, useRef, useState } from "react";
import { liveRunsSchema, type LiveRun, type LiveRunsResult } from "../shared/live-runs";
import type { RunSummary } from "../shared/run";
import { Graph } from "./graph";
import { RunPanel } from "./run-panel";
import "./live-runs.css";

function group(run: LiveRun) {
  if (run.state === "Running" || run.state === "Judging" || run.state === "Pausing" || run.state === "Handoff requested") return "Active";
  if (run.state === "Awaiting approval" || run.state === "Ready for handoff") return "Waiting";
  return "Needs attention";
}

function Status({ run }: { run: LiveRun }) {
  return <span className="live-state" data-group={group(run)}>{run.state}</span>;
}

function age(value: string) {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 1000));
  if (!Number.isFinite(seconds)) return "Unknown";
  if (seconds < 60) return "Just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return new Date(value).toLocaleDateString();
}

export function LiveRuns() {
  const [data, setData] = useState<LiveRunsResult>();
  const [selected, setSelected] = useState<string>();
  const [active, setActive] = useState<RunSummary | null>(null);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("All");
  const [error, setError] = useState("");
  const request = useRef(0);
  const pending = useRef(0);

  const refresh = useCallback(() => {
    pending.current = Date.now();
    window.parent.postMessage({ type: "live.list", request: ++request.current, runId: selected }, "*");
  }, [selected]);

  useEffect(() => {
    function receive(event: MessageEvent) {
      const reply = event.data;
      if (event.source !== window.parent || reply?.type !== "live.result" || reply.request !== request.current) return;
      pending.current = 0;
      const result = liveRunsSchema.safeParse(reply.result);
      if (!result.success) {
        setError(typeof reply.error === "string" ? reply.error : "Could not refresh Live Runs.");
        return;
      }
      setError("");
      setData(result.data);
    }
    const poll = () => {
      if (document.hidden) return;
      if (pending.current && Date.now() - pending.current < 12000) return;
      if (pending.current) setError("Live Runs timed out. Retrying…");
      refresh();
    };
    window.addEventListener("message", receive);
    document.addEventListener("visibilitychange", poll);
    refresh();
    const timer = window.setInterval(poll, 3000);
    return () => {
      window.removeEventListener("message", receive);
      document.removeEventListener("visibilitychange", poll);
      window.clearInterval(timer);
    };
  }, [refresh]);

  const runs = data?.runs ?? [];
  const query = search.trim().toLowerCase();
  const visible = runs.filter((run) => (filter === "All" || group(run) === filter) &&
    [run.title, run.id, run.agentTitle, run.agentId, run.host, run.step, run.state].some((field) => field?.toLowerCase().includes(query)));
  const run = runs.find((row) => row.id === selected);
  const back = () => {
    setData((previous) => previous && { ...previous, workflow: undefined });
    setSelected(undefined);
    setActive(null);
  };
  const connection = data?.redis === "connected" ? "Redis connected" : data?.redis === "offline" ? "Redis offline" : "Local only";
  return <main className="builder live" aria-label="Live Runs">
    <header className="masthead">
      <div className="heading">
        {selected && <button type="button" className="button" onClick={back}>← Live Runs</button>}
        <div className="title-block"><span className="eyebrow">WORKFLOWS</span><h1>{run?.title ?? "Live Runs"}</h1></div>
      </div>
      <div className="header-actions">
        {data && <span className="live-connection">{connection} · {error ? "Stale" : "Updates every 3s"}</span>}
        <button type="button" className="button small" onClick={refresh}>Refresh</button>
      </div>
    </header>
    {error && <p className="live-warning" role="alert">{error} Results may be out of date.</p>}
    {data?.redis === "offline" && <p className="live-warning" role="status">Shared runs are unavailable. Showing private runs on this host.</p>}
    {!data ? <p className="live-empty" role="status">{error ? "Waiting to reconnect" : "Loading runs…"}</p>
      : selected ? run && data.workflow ? <div className="workbench">
        <section className="canvas" aria-label="Live workflow graph">
          <Graph workflow={data.workflow} selected={run.stepId} subagentRun={active?.id === selected ? active : undefined} />
        </section>
        <aside className="inspector" aria-label="Run details">
          <div className="section live-summary">
            <Status run={run} />
            <h2>{run.step}</h2>
            <p>{run.progress}</p>
            <p>{run.agentTitle || run.agentId} · {run.host || "Unknown host"}</p>
            <p>{run.shared ? run.leased ? "Lease active" : "No active lease" : "Private"} · {age(run.updatedAt)}</p>
          </div>
          {!error && (run.local || (run.resumable && !run.leased)) ?
            <RunPanel key={run.id} workflow={data.workflow} saved focusedRunId={run.id}
              preferredAgent={run.local ? run.agentId : undefined} onRun={setActive} close={back} />
            : <p className="section help">{error ? "Controls unavailable until refresh." : run.leased ?
              "This run is active on another host. Use that host to pause or hand off." : "No actions available on this host."}</p>}
        </aside>
      </div> : <p className="live-empty" role="status">{run ? "Loading run…" : data.redis === "offline" ? "This run is unavailable while Redis is offline." : "Run no longer live. Check History for the final result."}</p>
      : <section className="live-list">
        <div className="live-tools">
          <div role="group" aria-label="Filter runs">{["All", "Active", "Waiting", "Needs attention"].map((name) =>
            <button type="button" key={name} aria-pressed={filter === name} onClick={() => setFilter(name)}>
              {name} <span>{name === "All" ? runs.length : runs.filter((row) => group(row) === name).length}</span>
            </button>)}</div>
          <input type="search" aria-label="Search runs" placeholder="Search workflow, agent or host" value={search}
            onChange={(event) => setSearch(event.target.value)} />
        </div>
        {visible.length > 0 ? <>
          <div className="live-grid eyebrow" aria-hidden="true">
            <span>Workflow</span><span>Agent / host</span><span>Current step</span><span>Status</span><span>Updated</span>
          </div>
          {visible.map((row) => <button key={row.id} type="button" className="live-grid live-row" onClick={() => setSelected(row.id)}>
            <span>{row.title}<small>{row.shared ? "Shared" : "Private"} · {row.id.slice(0, 8)}</small></span>
            <span>{row.agentTitle || row.agentId}<small>{row.host || "Unknown host"}</small></span>
            <span>{row.step}<small>{row.progress}</small></span>
            <Status run={row} />
            <time title={row.updatedAt}>{age(row.updatedAt)}</time>
          </button>)}
        </> : <p className="live-empty" role="status">{runs.length ? "No runs match these filters." : "No live runs. Start a workflow from an agent session to see it here."}</p>}
      </section>}
  </main>;
}
