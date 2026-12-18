import type { Workflow } from "../shared/workflow.ts";

export type SchemaDraft = { text: string; error?: string };

export type EditorDraft = {
  workflow: Workflow;
  schemaDraft?: SchemaDraft;
  stepSchemaDrafts?: Record<string, SchemaDraft>;
};

export type EditHistory = {
  current: EditorDraft;
  saved: EditorDraft | null;
  undo: EditorDraft[];
  redo: EditorDraft[];
  group?: HTMLElement;
};

type Action =
  | { type: "load"; workflow: Workflow; unsaved?: boolean }
  | { type: "edit"; apply: (draft: EditorDraft) => EditorDraft; group?: HTMLElement }
  | { type: "saved"; draft: EditorDraft }
  | { type: "undo" | "redo" | "endGroup" };

export function createEditHistory(workflow: Workflow, unsaved = false): EditHistory {
  const current = { workflow };
  return { current, saved: unsaved ? null : current, undo: [], redo: [] };
}

export function schemaDraftText({ workflow, schemaDraft }: EditorDraft) {
  return schemaDraft?.text ?? (workflow.inputSchema ? JSON.stringify(workflow.inputSchema, null, 2) : "");
}

export function sameDraft(a: EditorDraft, b: EditorDraft | null) {
  if (a === b) return true;
  if (!b || a.schemaDraft?.error !== b.schemaDraft?.error) return false;
  if (a.schemaDraft?.text !== b.schemaDraft?.text && schemaDraftText(a) !== schemaDraftText(b)) return false;
  if (a.stepSchemaDrafts !== b.stepSchemaDrafts &&
    JSON.stringify(a.stepSchemaDrafts ?? {}) !== JSON.stringify(b.stepSchemaDrafts ?? {})) return false;
  if (a.workflow === b.workflow) return true;
  const { steps: left, ...leftFields } = a.workflow;
  const { steps: right, ...rightFields } = b.workflow;
  return JSON.stringify(leftFields) === JSON.stringify(rightFields) && left.length === right.length
    && left.every((step, i) => step === right[i] || JSON.stringify(step) === JSON.stringify(right[i]));
}

export function editHistory(previous: EditHistory, action: Action): EditHistory {
  const { current, undo, redo } = previous;
  switch (action.type) {
    case "load": return createEditHistory(action.workflow, action.unsaved);
    case "saved": {
      if (previous.saved?.workflow.visibility === action.draft.workflow.visibility) return { ...previous, saved: action.draft };
      // After the first save, undo and redo can edit the graph but cannot move its storage.
      const pin = (draft: EditorDraft) => ({ ...draft, workflow: { ...draft.workflow, visibility: action.draft.workflow.visibility } });
      return { ...previous, current: pin(current), saved: action.draft, undo: undo.map(pin), redo: redo.map(pin) };
    }
    case "endGroup": return previous.group ? { ...previous, group: undefined } : previous;
    case "edit": {
      const next = action.apply(current);
      if (sameDraft(next, current)) return previous;
      // ponytail: keep recent drafts in memory. Use a patch log if longer editing sessions need more history.
      const grouped = action.group && action.group === previous.group;
      const before = undo.at(-1);
      if (grouped && before && sameDraft(next, before)) {
        return { ...previous, current: before, undo: undo.slice(0, -1), redo: [], group: undefined };
      }
      return { ...previous, current: next, undo: grouped ? undo : [...undo.slice(-99), current], redo: [], group: action.group };
    }
    case "undo": {
      const next = undo.at(-1);
      return next ? { ...previous, current: next, undo: undo.slice(0, -1), redo: [...redo, current], group: undefined } : previous;
    }
    case "redo": {
      const next = redo.at(-1);
      return next ? { ...previous, current: next, undo: [...undo, current], redo: redo.slice(0, -1), group: undefined } : previous;
    }
  }
}
