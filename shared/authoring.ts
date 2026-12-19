import { approvalError, loopBody, loopFields, loopRoutes, routes, workflowSchema, type InputValue, type InputValues, type Step, type Workflow, type WorkflowLayout, type draftWorkflowSchema } from "./workflow.ts";
import { inputFields, inputText } from "./inputs.ts";
import type { z } from "zod";

export type WorkflowDraft = z.output<typeof draftWorkflowSchema>;
export type Diagnostic = { stepId?: string; severity: "error" | "warning"; message: string };

const columnWidth = 285;
const layoutHeight = (step: Step) => Math.max(155, (routes(step).length + 1) * 30) + 70;

export function arrangeWorkflow(draft: WorkflowDraft, preserve = false, layout: WorkflowLayout = "compact"): Workflow {
  const workflow = workflowSchema.parse({
    ...draft, steps: draft.steps.map((step) => ({ ...step, position: step.position ?? { x: 0, y: 0 } })),
  });
  const loops = loopRoutes(workflow);
  const parents = new Map<string, string[]>();
  for (const step of workflow.steps) {
    for (const route of routes(step)) {
      if (route.target && !loops.has(`${step.id}/${route.id}`)) {
        parents.set(route.target, [...(parents.get(route.target) ?? []), step.id]);
      }
    }
  }
  const ranks = new Map<string, number>();
  function rank(id: string): number {
    const saved = ranks.get(id);
    if (saved !== undefined) return saved;
    const value = Math.max(0, ...(parents.get(id) ?? []).map((parent) => rank(parent) + 1));
    ranks.set(id, value);
    return value;
  }

  if (layout === "compact" && (!preserve || draft.steps.every(({ position }) => !position))) {
    const compact = compactLayout(workflow, loops, rank);
    if (compact) return compact;
  }
  const occupied = preserve ? workflow.steps.filter((_, index) => draft.steps[index].position) : [];
  const place = (step: Step, index: number) => {
    if (preserve && draft.steps[index].position) return step;
    const x = rank(step.id) * columnWidth;
    let y = step.kind === "retry" ? 240 : 0;
    for (const other of [...occupied].sort((a, b) => a.position.y - b.position.y)) {
      if (Math.abs(x - other.position.x) >= 235) continue;
      if (y + layoutHeight(step) > other.position.y && y < other.position.y + layoutHeight(other)) {
        y = other.position.y + layoutHeight(other);
      }
    }
    const placed = { ...step, position: { x, y } };
    occupied.push(placed);
    return placed;
  };
  return { ...workflow, steps: workflow.steps.map(place) };
}

function compactLayout(workflow: Workflow, loops: Set<string>, rank: (id: string) => number): Workflow | undefined {
  const steps = new Map(workflow.steps.map((step) => [step.id, step]));
  const forward = (step: Step) => routes(step).flatMap(({ id, target }) =>
    target && !loops.has(`${step.id}/${id}`) ? [{ id, step: steps.get(target)! }] : []);
  const distances = (root: Step) => {
    const distance = new Map([[root.id, 0]]);
    const pending = [root];
    for (const step of pending) {
      for (const { step: next } of forward(step)) {
        if (next.kind === "end" || distance.has(next.id)) continue;
        distance.set(next.id, distance.get(step.id)! + 1);
        pending.push(next);
      }
    }
    return distance;
  };

  const spine: Step[] = [];
  let current: Step | undefined = workflow.steps.find(({ kind }) => kind === "start");
  while (current) {
    spine.push(current);
    const choices = forward(current);
    const preferred = current.kind === "decision" ? current.primaryOutcome : current.kind === "foreach" ? "next" : undefined;
    const picked = choices.find(({ id }) => id === preferred);
    const continuations = choices.filter(({ step }) => step.kind !== "end" && step.kind !== "retry");
    if (picked || continuations.length <= 1) {
      current = (picked ?? continuations[0] ?? choices[0])?.step;
      continue;
    }
    const reach = continuations.map(({ step }) => distances(step));
    const joins = [...reach[0].keys()].filter((id) => reach.every((path) => path.has(id)));
    const join = joins.sort((a, b) => rank(a) - rank(b))[0];
    current = join ? continuations.reduce((best, candidate, index) =>
      reach[index].get(join)! < reach[continuations.indexOf(best)].get(join)! ? candidate : best).step
      : continuations[0].step;
  }

  const mainColumn = new Map(spine.map(({ id }, index) => [id, index]));
  const position = new Map(spine.map(({ id }, index) => [id, { x: index, y: 0 }]));
  const occupied = new Set(spine.map((_, index) => `${index}/0`));
  const rowHeight = Math.max(240, ...workflow.steps.map(layoutHeight));
  for (const [start, source] of spine.entries()) {
    const branches = forward(source).sort((a, b) => Number(b.step.kind === "retry") - Number(a.step.kind === "retry"));
    for (const { step: root } of branches) {
      if (position.has(root.id)) continue;
      const branch = new Map([[root.id, root]]);
      const pending = [root];
      let join = spine.length;
      for (const step of pending) {
        for (const { step: next } of forward(step)) {
          const column = mainColumn.get(next.id);
          if (column !== undefined) join = Math.min(join, column);
          if (position.has(next.id) || branch.has(next.id)) continue;
          branch.set(next.id, next);
          pending.push(next);
        }
      }
      const limit = Math.max(start, join - 1);
      const used = new Map<number, number>();
      const cells = [...branch.values()].sort((a, b) => rank(a.id) - rank(b.id)).map((step) => {
        const x = Math.min(limit, start + rank(step.id) - rank(root.id));
        const level = used.get(x) ?? 0;
        used.set(x, level + 1);
        return { id: step.id, x, level };
      });
      let offset = 1;
      let direction = 1;
      while (cells.some(({ x, level }) => occupied.has(`${x}/${direction * (offset + level)}`))) {
        if (direction < 0) offset++;
        direction *= -1;
      }
      for (const { id, x, level } of cells) {
        const y = direction * (offset + level);
        occupied.add(`${x}/${y}`);
        position.set(id, { x, y });
      }
    }
  }
  // ponytail: use layered layout for cross-branch dependencies or disconnected drafts that need a global ordering.
  if (position.size !== workflow.steps.length || workflow.steps.some((step) =>
    forward(step).some(({ step: next }) => position.get(next.id)!.x < position.get(step.id)!.x))) return;
  return { ...workflow, steps: workflow.steps.map((step) => {
    const { x, y } = position.get(step.id)!;
    return { ...step, position: { x: x * columnWidth, y: y * rowHeight } };
  }) };
}

const variable = /\{\{\s*((?:input|approval)\.[\w-]+|step\.[\w-]+\.[\w-]+(?:\.[\w-]+)*)\s*\}\}/g;
const listReference = /^(?:input\.[\w-]+|step\.[\w-]+\.[\w-]+)$/;

export function renderText(text: string, inputs: InputValues, results: Record<string, InputValues>,
  format?: (name: string, value: InputValue) => string, approvals: InputValues = {}) {
  const rendered = text.replace(variable, (_, name: string) => {
    const [kind, id, field, ...path] = name.split(".");
    if (kind === "approval") {
      const receipt = Object.hasOwn(approvals, id) ? approvals[id] : null;
      return format ? format(name, receipt) : inputText(receipt);
    }
    const values = kind === "input" ? inputs : Object.hasOwn(results, id) ? results[id] : {};
    const key = kind === "input" ? id : field;
    if (!Object.hasOwn(values, key)) throw new Error(`No value is available for ${name}.`);
    // A missing property inside a value renders as blank, so one item without a field does not stop the run.
    const value = path.reduce<InputValue>((current, part) => current && typeof current === "object" && !Array.isArray(current)
      && Object.hasOwn(current, part) ? current[part] : "", values[key]);
    return format ? format(name, value) : inputText(value);
  });
  if (!format && rendered.length > 50000) throw new Error("The rendered step text exceeds 50,000 characters.");
  return rendered;
}

export function preflight(workflow: Workflow, entry?: string): Diagnostic[] {
  const root = entry ?? workflow.steps.find(({ kind }) => kind === "start")?.id;
  const pending = root ? [root] : [];
  const visited = new Set<string>();
  const diagnostics: Diagnostic[] = [];
  const steps = new Map(workflow.steps.map((step) => [step.id, step]));
  const inputs = new Set(inputFields(workflow).map(({ name }) => name));
  function canReach(target: string, skip: (step: Step) => boolean) {
    const seen = new Set<string>();
    const toVisit = root ? [root] : [];
    while (toVisit.length) {
      const id = toVisit.pop()!;
      const step = steps.get(id);
      if (!step || seen.has(id)) continue;
      if (id === target) return true;
      if (skip(step)) continue;
      seen.add(id);
      for (const route of routes(step)) if (route.target) toVisit.push(route.target);
    }
    return false;
  }
  function reference(name: string) {
    const [kind, source, field] = name.split(".");
    const producer = steps.get(source);
    const producesField = (producer?.kind === "agent" || producer?.kind === "delegate") &&
      (producer.outputSchema ? Object.hasOwn(producer.outputSchema.properties ?? {}, field) : producer.outputs?.includes(field));
    const declared = kind === "input" ? inputs.has(source) : producesField
      || producer?.kind === "foreach" && loopFields(producer).includes(field)
      || producer?.kind === "checkpoint" && (["choice", "response"].includes(field)
        || Object.hasOwn(producer.inputSchema?.properties ?? {}, field));
    return { kind, source, producer, producesField, declared };
  }
  if (!workflow.title.trim()) diagnostics.push({ severity: "error", message: "Give the workflow a name." });
  while (pending.length) {
    const id = pending.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const step = steps.get(id);
    const error = (message: string) => diagnostics.push({ stepId: id, severity: "error", message });
    if (!step) { error("Choose an existing step to start from."); continue; }
    if (step.kind === "decision") {
      const labels = step.outcomes.map(({ label }) => label.trim().toLowerCase());
      if (!step.prompt.trim()) error(`Add a judge prompt to "${step.title}".`);
      if (labels.length < 2 || labels.some((label) => !label) || new Set(labels).size !== labels.length) {
        error(`"${step.title}" needs at least two distinct outcome names.`);
      }
    }
    if (step.kind === "checkpoint") {
      if (!step.message.trim()) error(`Describe what "${step.title}" needs approved.`);
      const problem = approvalError(step);
      if (problem) error(`"${step.title}" · ${problem}`);
    }
    if (step.kind === "delegate" && !step.input.trim()) error(`Add instructions for "${step.title}".`);
    if (step.kind === "await") {
      if (!step.delegates.length || new Set(step.delegates).size !== step.delegates.length) {
        error(`Choose distinct delegates for "${step.title}".`);
      }
      for (const delegate of step.delegates) {
        const producer = steps.get(delegate);
        if (producer?.kind !== "delegate") error(`"${step.title}" refers to a missing delegate ${delegate}.`);
        else if (canReach(id, (candidate) => candidate.id === delegate)) {
          error(`Launch "${producer.title}" on every path to "${step.title}".`);
        }
      }
    }
    const text = step.kind === "agent" || step.kind === "delegate" ? step.input : step.kind === "decision" ? step.prompt
      : step.kind === "retry" || step.kind === "checkpoint" ? step.message : "";
    if (step.kind === "foreach") {
      if (!step.items.trim()) error(`Choose the list that "${step.title}" repeats over.`);
      else if (!listReference.test(step.items) || !reference(step.items).declared) {
        error(`"${step.title}" repeats over undeclared value ${step.items}.`);
      }
      const first = step.each ? steps.get(step.each) : undefined;
      if (step.parallel) {
        if (step.each && (first?.kind !== "delegate" || first.next !== step.id)) {
          error(`To run "${step.title}" in parallel, connect Each item to one Delegate step that routes back to it.`);
        }
      } else if (step.each && !loopBody(workflow, step).returns) error(`Connect the last step for each item back to "${step.title}".`);
    }
    for (const [, name] of text.matchAll(variable)) {
      const { kind, source, producer, producesField, declared } = reference(name);
      if (kind === "approval") {
        if (producer?.kind !== "checkpoint") error(`"${step.title}" refers to a missing checkpoint ${source}.`);
      } else if (!declared) {
        error(`"${step.title}" refers to undeclared value ${name}.`);
      }
      if (kind === "step" && producer?.kind === "delegate" && producesField &&
        canReach(id, (candidate) => candidate.kind === "await" && candidate.delegates.includes(source))) {
        error(`Wait for "${producer.title}" before using its result in "${step.title}".`);
      }
    }
    for (const route of routes(step)) {
      if (route.target) pending.push(route.target);
      else error(`Connect ${route.label ? `"${route.label}" in ` : ""}"${step.title}".`);
    }
  }
  if (!workflow.steps.some((step) => step.kind === "end" && visited.has(step.id))) {
    diagnostics.push({ severity: "warning", message: "End is unreachable from this entry step." });
  }
  for (const step of workflow.steps) {
    if (!visited.has(step.id)) diagnostics.push({ stepId: step.id, severity: "warning", message: `"${step.title}" is unreachable from this entry step.` });
  }
  return diagnostics;
}

export function workflowDiagram(workflow: Workflow) {
  const ids = new Map(workflow.steps.map((step, index) => [step.id, `n${index}`]));
  const label = (text: string) => text.replace(/[&"<>|\r\n]/g, (char) => `#${char.charCodeAt(0)};`);
  const lines = workflow.steps.flatMap((step) => {
    const id = ids.get(step.id);
    return [`${id}["${label(step.title || step.kind)}"]`, ...routes(step).flatMap((route) => {
      if (!route.target) return [];
      const edge = route.label ? `-->|"${label(route.label)}"|` : "-->";
      return [`${id} ${edge} ${ids.get(route.target)}`];
    })];
  });
  return ["flowchart LR", ...lines].join("\n");
}
