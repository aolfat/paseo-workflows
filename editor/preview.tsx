import { useState } from "react";
import { defaultRetryMessage, retryLimit, type Step, type Workflow } from "../shared/workflow";
import { preflight } from "../shared/authoring";
import { CheckpointPrompt } from "./run-panel";

export function Preview({ workflow, close }: { workflow: Workflow; close: () => void }) {
  const first = workflow.steps.find(({ kind }) => kind === "start")!;
  const [from, setFrom] = useState(first.id);
  const [silent, setSilent] = useState(false);
  const [run, setRun] = useState<{ current: Step | null; counts: Record<string, number>; history: string[] } | null>(null);
  const diagnostics = preflight(workflow, from);

  function advance(target: string | null, counts: Record<string, number>, entries: string[], observe = false) {
    const history = [...entries];
    let retrying = false;
    for (let hops = 0; hops <= workflow.steps.length; hops++) {
      const current = workflow.steps.find(({ id }) => id === target);
      if (!current) {
        setRun({ current: null, counts, history: [...history, "Stopped at an unconnected route."] });
        return;
      }
      if (current.kind === "start") {
        history.push("Started workflow.");
        target = current.next;
        continue;
      }
      if (current.kind === "delegate" || current.kind === "await") {
        history.push(current.kind === "delegate" ? `Start delegate · ${current.title}`
          : `Collect simulated results · ${current.delegates.map((id) => workflow.steps.find((step) => step.id === id)?.title ?? id).join(", ")}`);
        target = current.next;
        continue;
      }
      if (current.kind === "foreach" && current.parallel) {
        history.push(`${current.title} · one simulated child agent per item.`);
        target = current.next;
        continue;
      }
      if (current.kind === "foreach") {
        // The preview has no run inputs, so it walks the repeated steps once.
        const repeated = Boolean(counts[current.id]);
        counts = { ...counts, [current.id]: repeated ? 0 : 1 };
        history.push(repeated ? `${current.title} · finished the list.` : `${current.title} · one simulated item.`);
        target = repeated ? current.next : current.each;
        continue;
      }
      if (current.kind === "retry") {
        const limit = retryLimit(workflow, current);
        const used = counts[current.id] ?? 0;
        if (used >= limit) {
          if (current.exhausted) {
            history.push(`Reached the retry limit (${limit}). Following the exhaustion route.`);
            target = current.exhausted;
            continue;
          }
          setRun({ current: null, counts, history: [...history, `Stopped at the retry limit (${limit}).`] });
          return;
        }
        counts = { ...counts, [current.id]: used + 1 };
        history.push(`Retry ${used + 1} of ${limit}. ${current.corrections
          ? "Luna would generate corrections using the turn and decision."
          : current.message || defaultRetryMessage}`);
        target = current.next;
        retrying = true;
        continue;
      }
      if (current.kind === "agent") history.push(
        retrying ? "Wait for the retry turn." : observe || current.mode === "observe" || !current.input
          ? "Observe the active turn."
          : `Agent input · ${current.input}`,
      );
      if (current.kind === "decision") history.push(`${current.title} · awaiting a simulated Luna outcome.`);
      if (current.kind === "checkpoint") history.push(`${current.title} · awaiting your simulated decision.`);
      if (current.kind === "end") history.push("Workflow complete.");
      setRun({ current, counts, history });
      return;
    }
    setRun({ current: null, counts, history: [...history, "Stopped at a cycle without an agent turn or decision."] });
  }

  return <>
    <div className="inspector-head">
      <div><span className="eyebrow">WORKFLOW</span><h2>Preview run</h2></div>
      <button className="icon-button" type="button" aria-label="Close preview" onClick={close}>×</button>
    </div>
    <div className="section">
      <p className="help">Choose outcomes to simulate the workflow. This preview uses a simulated turn and judge.</p>
      <label className="field">Start at<select value={from} onChange={(e) => setFrom(e.target.value)}>
        {workflow.steps.map((step) => <option key={step.id} value={step.id}>{step.title}</option>)}
      </select></label>
      {workflow.steps.some((step) => step.id === from && step.kind === "agent") &&
        <label className="switch"><input type="checkbox" checked={silent} onChange={(e) => setSilent(e.target.checked)} /> Start silently</label>}
      <button className="button accent" type="button" onClick={() => advance(from, {}, [], silent)}>
        {run ? "Restart preview" : "Start preview"}
      </button>
      {diagnostics.length > 0 && <ul className="run-history" aria-label="Preflight results">
        {diagnostics.map(({ message, severity }, index) => <li key={index} className={severity === "error" ? "run-error" : "help"}>{message}</li>)}
      </ul>}
    </div>
    {run && <div className="section">
      <h3>Run history</h3>
      <ol className="run-history" aria-live="polite">
        {run.history.map((entry, index) => <li key={index}>{entry}</li>)}
      </ol>
      {run.current?.kind === "agent" && <button className="button" type="button" onClick={() => {
        if (run.current?.kind === "agent") advance(run.current.next, run.counts, [...run.history, "Agent turn ended."]);
      }}>End agent turn</button>}
      {run.current?.kind === "decision" && <div className="outcome-buttons">
        {run.current.outcomes.map((route) => <button className="button" type="button" key={route.id}
          onClick={() => advance(route.target, run.counts, [...run.history, `Decision · ${route.label}`])}>{route.label}</button>)}
      </div>}
      {run.current?.kind === "checkpoint" && (run.current.inputSchema
        ? <CheckpointPrompt key={run.history.length} prompt={run.current.message} schema={run.current.inputSchema}
          answer={(choice) => run.current?.kind === "checkpoint" && advance(run.current[choice], run.counts, [...run.history, `Checkpoint ${choice}.`])} />
        : <div className="outcome-buttons">
        {(["approved", "declined"] as const).map((choice) => <button type="button" className="button" key={choice}
          onClick={() => run.current?.kind === "checkpoint" && advance(run.current[choice], run.counts, [...run.history, `Checkpoint ${choice}.`])}>
          {choice === "approved" ? "Approve" : "Decline"}
        </button>)}
      </div>)}
    </div>}
  </>;
}
