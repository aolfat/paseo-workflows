import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "@xyflow/react/dist/style.css";
import "./style.css";
import { approvalError, createWorkflow, editableKinds, exampleWorkflow, inputSchema, removeStep, setRoute, stepTypes, workflowSchema, type CheckpointStep, type ResultStep, type Step, type Workflow } from "../shared/workflow";
import { Graph } from "./graph";
import { arrangeWorkflow } from "../shared/authoring";
import { LiveRuns } from "./live-runs";
import { HistoryPanel } from "./history-panel";
import { Inspector } from "./inspector";
import { Preview } from "./preview";
import { RunPanel } from "./run-panel";
import type { RunSummary } from "../shared/run";
import { VersionsPanel } from "./versions-panel";
import { createEditHistory, editHistory, sameDraft, schemaDraftText, type EditorDraft } from "./edit-history";

const embedded = window.parent !== window;
const storageKey = "paseo-workflows-preview";

function App() {
  const [live, setLive] = useState(false);
  const [history, dispatchEdit] = useReducer(editHistory, undefined, () => createEditHistory(loadStandalone()[0] ?? exampleWorkflow()));
  const { workflow, schemaDraft } = history.current;
  const [list, setList] = useState<Workflow[]>(loadStandalone);
  const [selected, setSelected] = useState<string | null>("decision");
  const [mode, setMode] = useState<"step" | "settings" | "preview" | "run" | "history" | "versions" | "closed">("step");
  const [restoring, setRestoring] = useState(false);
  const [save, setSave] = useState<"ready" | "saved" | "error">("ready");
  const [savingDraft, setSavingDraft] = useState<EditorDraft | null>(null);
  const saving = savingDraft !== null;
  const pendingSave = useRef<EditorDraft | null>(null);
  const [notice, setNotice] = useState("");
  const [ready, setReady] = useState(!embedded);
  const [closeWarning, setCloseWarning] = useState(false);
  const [savedTitle, setSavedTitle] = useState<string | null>(embedded ? null : workflow.title);
  const [deletion, setDeletion] = useState<"idle" | "pending" | "done">("idle");
  const [deleteError, setDeleteError] = useState("");
  const deleteDialog = useRef<HTMLDialogElement>(null);
  const workflowJson = useRef<HTMLTextAreaElement>(null);
  const [preferredAgent, setPreferredAgent] = useState<string>();
  const [run, setRun] = useState<RunSummary | null>(null);
  const [arrangement, setArrangement] = useState(0);

  useEffect(() => {
    if (!embedded) return;
    function receive(event: MessageEvent) {
      if (event.source !== window.parent) return;
      if (event.data?.type === "workflow.live") setLive(true);
      if (event.data?.type === "workflow.load") {
        const parsed = workflowSchema.safeParse(event.data.workflow);
        if (parsed.success) {
          dispatchEdit({ type: "load", workflow: parsed.data });
          setSelected(parsed.data.steps.find(({ kind }) => kind === "decision")?.id ?? null);
          if (event.data.isNew) setMode("settings");
          if (typeof event.data.preferredAgent === "string") {
            setPreferredAgent(event.data.preferredAgent);
            setMode("run");
          }
          setSavedTitle(event.data.isNew ? null : parsed.data.title);
          setCloseWarning(event.data.closeWarning === true);
          setReady(true);
        }
      }
      if (event.data?.type === "workflow.saved") {
        const saved = pendingSave.current;
        if (!saved) return;
        pendingSave.current = null;
        setSavingDraft(null);
        setSave(event.data.ok ? "saved" : "error");
        if (event.data.ok) {
          dispatchEdit({ type: "saved", draft: saved });
          setSavedTitle(event.data.title ?? saved.workflow.title);
        }
        setNotice(event.data.ok ? "" : event.data.error || "Could not save this workflow.");
      }
      if (event.data?.type === "workflow.deleted") {
        setDeletion(event.data.ok ? "done" : "idle");
        setDeleteError(event.data.ok ? "" : event.data.error || "Could not delete this workflow.");
      }
      if (event.data?.type === "versions.restored") {
        setRestoring(false);
        const parsed = workflowSchema.safeParse(event.data.workflow);
        if (!parsed.success) {
          setNotice(event.data.error || "Could not restore that version.");
          return;
        }
        dispatchEdit({ type: "load", workflow: parsed.data });
        setSavedTitle(parsed.data.title);
        setSelected(null);
        setMode("closed");
        setSave("saved");
        setArrangement((value) => value + 1);
        setNotice("");
      }
    }
    window.addEventListener("message", receive);
    window.parent.postMessage({ type: "workflow.ready" }, "*");
    return () => window.removeEventListener("message", receive);
  }, []);

  const unsaved = deletion !== "done" && (!sameDraft(history.current, history.saved)
    || savingDraft !== null && !sameDraft(history.current, savingDraft));
  useEffect(() => {
    if (embedded) {
      if (ready) window.parent.postMessage({ type: "workflow.modified", modified: unsaved }, "*");
      return;
    }
    if (!unsaved) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [ready, unsaved]);

  const clearError = useCallback(() => {
    setSave((state) => state === "error" ? "ready" : state);
    setNotice("");
  }, []);
  const editDraft = useCallback((apply: (previous: EditorDraft) => EditorDraft, group?: HTMLElement) => {
    dispatchEdit({ type: "edit", apply, group });
    clearError();
  }, [clearError]);
  const change = useCallback((edit: (previous: Workflow) => Workflow, group?: HTMLElement) => {
    editDraft((draft) => ({ ...draft, workflow: edit(draft.workflow) }), group);
  }, [editDraft]);
  const changeStep = useCallback((id: string, edit: (step: Step) => Step, group?: HTMLElement) =>
    change((current) => ({ ...current, steps: current.steps.map((step) => step.id === id ? edit(step) : step) }), group), [change]);
  const connect = useCallback((id: string, route: string, target: string | null) =>
    changeStep(id, (step) => setRoute(step, route, target)), [changeStep]);
  const select = useCallback((id: string | null) => {
    setSelected(id);
    if (id) setMode("step");
  }, []);

  const moveHistory = useCallback((type: "undo" | "redo") => {
    dispatchEdit({ type });
    clearError();
  }, [clearError]);
  const canEdit = ready && deletion === "idle" && !restoring && mode !== "versions" && mode !== "history";
  const canUndo = canEdit && history.undo.length > 0;
  const canRedo = canEdit && history.redo.length > 0;
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.altKey || event.isComposing || !(event.metaKey || event.ctrlKey) || deleteDialog.current?.open) return;
      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, select, [contenteditable]")) return;
      const key = event.key.toLowerCase();
      if (key === "z" && !event.shiftKey && canUndo) {
        event.preventDefault();
        moveHistory("undo");
      } else if ((key === "z" && event.shiftKey || key === "y" && event.ctrlKey && !event.shiftKey) && canRedo) {
        event.preventDefault();
        moveHistory("redo");
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [canUndo, canRedo, moveHistory]);

  function add(kind: typeof editableKinds[number], from?: { step: Step; route: string }) {
    const id = newId();
    const position = from ? { x: from.step.position.x + 255, y: from.step.position.y + 235 }
      : { x: 245 + ((workflow.steps.length - 5) % 3) * 245, y: 260 + Math.floor((workflow.steps.length - 5) / 3) * 155 };
    const step = stepTypes[kind].create({ id, title: stepTypes[kind].label, position });
    if (workflow.steps.length + (step.kind === "decision" ? 2 : 1) > 100) {
      setNotice("A workflow can contain up to 100 steps.");
      return;
    }
    const added: Step[] = [step];
    if (step.kind === "decision") {
      const retry = stepTypes.retry.create({
        id: newId(), title: "Retry", position: { x: position.x + 260, y: position.y + 130 },
      });
      const agent = from?.step.kind === "agent" ? from.step : workflow.steps.find(({ kind }) => kind === "agent");
      added[0] = setRoute(step, "fail", retry.id);
      added.push({ ...retry, next: agent?.id ?? null });
    }
    change((current) => ({
      ...current,
      steps: [...current.steps.map((candidate) => candidate.id === from?.step.id
        ? setRoute(candidate, from.route, id) : candidate), ...added],
    }));
    select(id);
  }

  function validatedWorkflow() {
    const schemaError = schemaDraft?.error ?? workflow.steps.flatMap(({ id, title, kind }) => {
      const error = history.current.stepSchemaDrafts?.[id]?.error;
      return error ? [`"${title}" ${kind === "checkpoint" ? "input" : "output"} schema. ${error}`] : [];
    })[0];
    if (schemaError) {
      setNotice(schemaError);
      return;
    }
    for (const step of workflow.steps) {
      if (step.kind !== "checkpoint") continue;
      const error = approvalError(step);
      if (error) {
        setNotice(`"${step.title}" · ${error}`);
        return;
      }
    }
    const result = workflowSchema.safeParse(workflow);
    if (!result.success || !workflow.title.trim()) {
      setNotice("Give this workflow a name and check its connections.");
      return;
    }
    return result.data;
  }

  function saveWorkflow() {
    if (pendingSave.current) return;
    const definition = validatedWorkflow();
    if (!definition) return;
    dispatchEdit({ type: "endGroup" });
    if (embedded) {
      pendingSave.current = history.current;
      setSavingDraft(history.current);
      window.parent.postMessage({ type: "workflow.save", workflow: definition }, "*");
      return;
    }
    const saved = upsert(loadStandalone(), definition);
    try {
      localStorage.setItem(storageKey, JSON.stringify(saved));
      setList(saved);
      dispatchEdit({ type: "saved", draft: history.current });
      setSave("saved");
    } catch {
      setSave("error");
      setNotice("The browser could not save this workflow.");
    }
  }

  function exportWorkflow() {
    const definition = validatedWorkflow();
    const field = workflowJson.current;
    if (!definition || !field) return;
    setNotice("");
    field.value = JSON.stringify(definition, null, 2);
    field.focus();
    field.select();
  }

  const canImport = embedded ? savedTitle === null : !list.some(({ id }) => id === workflow.id);
  function importWorkflow() {
    if (!canImport || pendingSave.current || !workflowJson.current) return;
    try {
      const result = workflowSchema.safeParse(JSON.parse(workflowJson.current.value));
      if (!result.success || !result.data.title.trim()) {
        setNotice("Paste a workflow definition with a name, steps, and valid connections.");
        return;
      }
      editDraft(() => ({ workflow: { ...result.data, id: workflow.id, visibility: workflow.visibility } }));
      workflowJson.current.value = "";
      setSelected(null);
      setArrangement((value) => value + 1);
    } catch {
      setNotice("Paste valid workflow JSON.");
    }
  }

  function editInputSchema(text: string, group: HTMLElement) {
    try {
      const parsed = text.trim() ? inputSchema.safeParse(JSON.parse(text)) : undefined;
      if (parsed && !parsed.success) {
        throw new Error("Use an OpenAPI object schema with type set to \"object\" and named properties.");
      }
      editDraft((draft) => ({ workflow: { ...draft.workflow, inputSchema: parsed?.data }, schemaDraft: { text } }), group);
    } catch (error) {
      const message = error instanceof SyntaxError ? "Enter a valid JSON schema." : (error as Error).message;
      editDraft((draft) => ({ ...draft, schemaDraft: { text, error: message } }), group);
    }
  }

  function editStepSchema(step: ResultStep | CheckpointStep, text: string, group: HTMLElement) {
    let schema: ResultStep["outputSchema"];
    let message: string | undefined;
    try {
      if (text.trim()) schema = inputSchema.parse(JSON.parse(text));
    } catch (error) {
      message = error instanceof SyntaxError ? "Enter valid JSON." : 'Use a JSON Schema with type set to "object" and named properties.';
    }
    editDraft((draft) => ({
      ...draft,
      workflow: message ? draft.workflow : {
        ...draft.workflow,
        steps: draft.workflow.steps.map((candidate) => {
          if (candidate.id !== step.id) return candidate;
          if (candidate.kind === "checkpoint") return { ...candidate, inputSchema: schema };
          if (candidate.kind === "agent" || candidate.kind === "delegate") return { ...candidate, outputSchema: schema };
          return candidate;
        }),
      },
      stepSchemaDrafts: { ...draft.stepSchemaDrafts, [step.id]: { text, error: message } },
    }), group);
  }

  function openStandalone(id: string) {
    if (unsaved && !window.confirm("Open another workflow and discard unsaved edits?")) return;
    const next = id === "new" ? createWorkflow(newId(), "Untitled workflow") : list.find((entry) => entry.id === id);
    if (!next) return;
    dispatchEdit({ type: "load", workflow: next, unsaved: id === "new" });
    setSelected("decision");
    setMode(id === "new" ? "settings" : "step");
    setSave("ready");
    setNotice("");
  }

  if (live) return <LiveRuns />;
  if (deletion === "done") return <main className="builder" aria-label="Workflow builder">
    <div className="loading" role="status">Workflow deleted. Run history was kept.</div>
  </main>;

  function autoArrange() {
    const parsed = workflowSchema.safeParse(workflow);
    if (!parsed.success) { setNotice("Fix the workflow fields before arranging it."); return; }
    change(() => arrangeWorkflow(parsed.data));
    setArrangement((value) => value + 1);
  }

  const saveStatus = save === "error" ? "error" : unsaved ? "dirty" : save;
  return <main className="builder" aria-label="Workflow builder" onBlurCapture={() => dispatchEdit({ type: "endGroup" })}>
    <header className="masthead">
      <div className="heading">
        <span className="brand" aria-hidden>⤨</span>
        <div className="title-block"><span className="eyebrow">{workflow.visibility === "shared" ? "SHARED WORKFLOW" : "WORKFLOWS"}</span><h1>{workflow.title || "Untitled workflow"}</h1></div>
        {(saving || saveStatus !== "ready") && <span className={`save-state ${saveStatus}`} role="status">{saving ? "Saving…" : ({
          ready: "", dirty: "Unsaved", saved: "Saved", error: "Save failed",
        })[saveStatus]}</span>}
      </div>
      <div className="header-actions">
        {!embedded && <select aria-label="Open workflow" value={workflow.id} onChange={(e) => openStandalone(e.target.value)}>
          {!list.some(({ id }) => id === workflow.id) && <option value={workflow.id}>{workflow.title}</option>}
          {list.map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
          <option value="new">+ New workflow</option>
        </select>}
        <button className="button" type="button" disabled={!ready || restoring}
          onClick={() => setMode(mode === "preview" ? "step" : "preview")}><span aria-hidden>▷</span> Preview</button>
        <button className="button accent" type="button" disabled={!ready || saving || mode === "versions"} onClick={saveWorkflow}>Save workflow</button>
        {embedded && <button className="button" type="button" disabled={!ready || restoring}
          onClick={() => setMode(mode === "run" ? "step" : "run")}>Run</button>}
        {embedded && <button className="button" type="button" disabled={!ready || savedTitle === null || restoring}
          aria-pressed={mode === "history"} onClick={() => setMode(mode === "history" ? "step" : "history")}>History</button>}
        {embedded && <button className="button" type="button" disabled={!ready || savedTitle === null || saving || restoring}
          aria-pressed={mode === "versions"} onClick={() => setMode(mode === "versions" ? "step" : "versions")}>Versions</button>}
        {mode === "settings" && embedded && savedTitle !== null && <button className="button danger" type="button"
          disabled={saving} onClick={() => {
            setDeleteError("");
            deleteDialog.current?.showModal();
          }}>Delete workflow</button>}
      </div>
    </header>
    {embedded && unsaved && !closeWarning && <p className="unsaved-notice" role="status">Save this workflow before closing to keep your edits.</p>}
    {mode === "versions" ? <VersionsPanel restoring={restoring} unsaved={unsaved}
      restore={(version, revision) => {
        setRestoring(true);
        setNotice("");
        window.parent.postMessage({ type: "versions.restore", version, revision, confirmed: true }, "*");
      }} /> : mode === "history" ? <HistoryPanel /> : <div className="workbench">
      <section className="canvas" aria-label="Workflow graph">
        <div className="graph-tools">
          <div className="tools-buttons">
            <details className="add-menu">
              <summary className="button"><span aria-hidden>+</span> Add step</summary>
              <div className="menu-items">{editableKinds.map((kind) => <button key={kind} type="button" onClick={(e) => {
                e.currentTarget.closest("details")?.removeAttribute("open");
                add(kind);
              }}><span className={`step-icon ${kind}`} aria-hidden>{stepTypes[kind].symbol}</span>{stepTypes[kind].label}</button>)}</div>
            </details>
            <button className="button" type="button" disabled={!canUndo} aria-keyshortcuts="Meta+Z Control+Z" onClick={() => moveHistory("undo")}>Undo</button>
            <button className="button" type="button" disabled={!canRedo} aria-keyshortcuts="Meta+Shift+Z Control+Shift+Z Control+Y" onClick={() => moveHistory("redo")}>Redo</button>
            <button className="button" type="button" disabled={!ready} onClick={autoArrange}>Auto-arrange</button>
            <button className="button" type="button" onClick={() => setMode(mode === "settings" ? "closed" : "settings")}>Workflow settings</button>
          </div>
        </div>
        {ready && <Graph key={`${workflow.id}/${arrangement}`} workflow={workflow} selected={mode === "step" ? selected : null}
          select={select} edit={change} connect={connect} subagentRun={mode === "run" && run?.workflowId === workflow.id ? run : undefined} />}
        {!ready && <div className="loading" role="status">Loading workflow…</div>}
        <footer className="canvas-status">{workflow.steps.length} steps <span /> Default: {workflow.defaultRetries} retries</footer>
      </section>
      {mode !== "closed" && ready && <aside className="inspector" aria-label={mode === "preview" ? "Preview run" : mode === "run" ? "Run workflow" : "Step inspector"}>
        {mode === "preview"
          ? <Preview workflow={workflow} close={() => setMode("step")} />
          : mode === "run" ? <RunPanel workflow={workflow}
            saved={savedTitle !== null && !unsaved && !saving} preferredAgent={preferredAgent} close={() => setMode("step")} onRun={setRun} />
          : <Inspector workflow={workflow} step={mode === "step" ? workflow.steps.find(({ id }) => id === selected) : undefined}
            update={(step, group) => changeStep(step.id, () => step, group)}
            connect={connect}
            add={add} newId={newId} remove={(id) => { change((current) => removeStep(current, id)); setSelected(null); setMode("settings"); }}
            defaults={(count, group) => change((current) => ({ ...current, defaultRetries: count }), group)}
            visibility={embedded && savedTitle === null && !saving ? (value) => change((current) => ({ ...current, visibility: value })) : undefined}
            rename={(title, group) => change((current) => ({ ...current, title }), group)}
            setInputs={(inputs, group) => change((current) => ({ ...current, inputs }), group)}
            schemaText={schemaDraftText(history.current)}
            schemaError={schemaDraft?.error} editInputSchema={editInputSchema}
            stepSchemaDraft={selected ? history.current.stepSchemaDrafts?.[selected] : undefined} editStepSchema={editStepSchema}
            close={() => setMode("closed")}>
            <details className="section" key={workflow.id}>
              <summary>Import and export</summary>
              <label className="field">Workflow JSON<textarea ref={workflowJson} rows={7} spellCheck={false}
                readOnly={!canImport} /></label>
              <div className="outcome-buttons">
                <button type="button" className="button small" onClick={exportWorkflow}>Export JSON</button>
                {canImport && <button type="button" className="button small" disabled={saving} onClick={importWorkflow}>Import JSON</button>}
              </div>
              {!canImport && <p className="help">To import JSON, open New workflow.</p>}
            </details>
          </Inspector>}
      </aside>}
    </div>}
    <dialog ref={deleteDialog} className="confirmation" aria-labelledby="delete-heading" onCancel={(event) => {
      if (deletion === "pending") event.preventDefault();
    }}>
      <h2 id="delete-heading">Delete {savedTitle}?</h2>
      <p>The saved workflow will be removed. Run history will be kept.</p>
      {unsaved && <p>Unsaved edits will be discarded.</p>}
      {deleteError && <p className="run-error" role="alert">{deleteError}</p>}
      <div className="outcome-buttons">
        <button className="button" type="button" disabled={deletion === "pending"} onClick={() => deleteDialog.current?.close()}>Cancel</button>
        <button className="button danger" type="button" disabled={deletion === "pending"} onClick={() => {
          setDeleteError("");
          setDeletion("pending");
          window.parent.postMessage({ type: "workflow.delete", confirmed: true }, "*");
        }}>{deletion === "pending" ? "Deleting…" : "Delete workflow"}</button>
      </div>
    </dialog>
    {notice && <div className="toast" role="alert">{notice}<button className="icon-button" aria-label="Dismiss message" onClick={() => setNotice("")}>×</button></div>}
  </main>;
}

function loadStandalone(): Workflow[] {
  if (!embedded) {
    try {
      const data: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "null");
      if (Array.isArray(data)) return data.map((item) => workflowSchema.parse(item));
    } catch {
      return [exampleWorkflow()];
    }
  }
  return [exampleWorkflow()];
}

function upsert(workflows: Workflow[], next: Workflow) {
  return workflows.some(({ id }) => id === next.id)
    ? workflows.map((entry) => entry.id === next.id ? next : entry)
    : [...workflows, next];
}

function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `step-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

createRoot(document.getElementById("root")!).render(<App />);
