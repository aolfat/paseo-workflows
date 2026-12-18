import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { historyLogSchema, historyRunSchema, isRunning, storedRunSchema, type StoredRun } from "../shared/run.ts";
import { workflowSchema, type Workflow } from "../shared/workflow.ts";
import { workflowVersionSchema, type WorkflowVersion } from "../shared/versions.ts";
import { historyInputValue, historyRedactor, historyValues } from "./evidence.ts";
import { validateWorkflowSchemas } from "./inputs.ts";

const catalogName = "definitions.json";
const definitionsSchema = z.array(workflowSchema).max(100);
const catalogSchema = z.object({
  format: z.literal(1),
  workflows: definitionsSchema,
  history: z.array(z.object({ id: z.string(), versions: z.array(workflowVersionSchema) })),
});
type Catalog = z.output<typeof catalogSchema>;

/** Where the store keeps its named JSON documents: files by default, or Redis (server/redis-store.ts). */
export interface StoreBackend {
  read(name: string): unknown;
  write(name: string, value: unknown): void;
  list(): string[];
}

export class FileBackend implements StoreBackend {
  private readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
    mkdirSync(directory, { mode: 0o700, recursive: true });
  }

  read(name: string) { return read(join(this.directory, name)); }
  write(name: string, value: unknown) { write(join(this.directory, name), value); }
  list() { return readdirSync(this.directory); }
}

export class Store {
  private readonly backend: StoreBackend;

  private readonly shared: boolean;

  constructor(location: string | StoreBackend, shared = false) {
    this.shared = shared;
    this.backend = typeof location === "string" ? new FileBackend(location) : location;
  }

  definitions(seed: () => Workflow[]) {
    return this.catalog(seed).workflows;
  }

  listedDefinitions(seed: () => Workflow[]) {
    const catalog = this.catalog(seed);
    return catalog.workflows.map((workflow) => ({
      ...workflow, revision: this.versionedDefinition(workflow.id, catalog).revision,
    }));
  }

  private catalog(seed: () => Workflow[]): Catalog {
    const stored = this.backend.read(catalogName);
    const catalog: Catalog = stored !== undefined && !Array.isArray(stored)
      ? catalogSchema.parse(stored)
      : { format: 1, workflows: definitionsSchema.parse(stored ?? seed()), history: [] };
    // Earlier Redis catalogs predate visibility. Their definitions and versions
    // already live on the shared prefix. Local files are never migrated here.
    if (this.shared) {
      const shared = (workflow: Workflow) => workflow.visibility === "shared" ? workflow
        : workflowSchema.parse({ ...workflow, visibility: "shared" });
      catalog.workflows = catalog.workflows.map(shared);
      for (const entry of catalog.history) {
        for (const version of entry.versions) version.workflow = shared(version.workflow);
      }
    }
    if (stored === undefined && catalog.workflows.length) this.backend.write(catalogName, catalog.workflows);
    return catalog;
  }

  definition(id: string) {
    const { workflow, revision, versions } = this.versionedDefinition(id);
    return { workflow, revision, version: versions.at(-1)!.version };
  }

  private versionedDefinition(id: string, catalog = this.catalog(() => [])) {
    const workflow = catalog.workflows.find((entry) => entry.id === id);
    if (!workflow) throw new Error("No saved workflow has that ID.");
    const versions = versionsFor(catalog, id, workflow);
    return { catalog, workflow, versions, revision: digest(JSON.stringify([versions.at(-1)!.version, workflow])) };
  }

  workflowVersions(id: string) {
    const { revision, versions } = this.versionedDefinition(id);
    return { revision, versions: [...versions].reverse().map(({ workflow, ...version }) => ({ ...version, title: workflow.title })) };
  }

  workflowVersion(id: string, version: number) {
    return findVersion(this.versionedDefinition(id).versions, version);
  }

  restoreDefinition(id: string, version: number, revision: string) {
    const current = this.versionedDefinition(id);
    if (current.revision !== revision) throw new Error("This workflow changed. Refresh its versions before restoring.");
    const snapshot = findVersion(current.versions, version);
    return this.writeDefinition(current.catalog, snapshot.workflow, current.workflow, version);
  }

  updateDefinition(workflow: Workflow, revision: string) {
    const previous = this.definition(workflow.id);
    if (previous.revision !== revision) throw new Error("This workflow changed. Read its current revision before saving.");
    this.saveDefinition(workflow, previous.workflow);
    return this.definition(workflow.id);
  }

  saveDefinition(workflow: Workflow, previous: Workflow | null) {
    return this.writeDefinition(this.catalog(() => []), workflow, previous);
  }

  private writeDefinition(catalog: Catalog, workflow: Workflow, previous: Workflow | null, restoredFrom?: number) {
    const current = catalog.workflows.find(({ id }) => id === workflow.id) ?? null;
    if (JSON.stringify(current) !== JSON.stringify(previous)) {
      throw new Error("This workflow changed in another editor. Reopen it before saving.");
    }
    if (!workflow.title.trim()) throw new Error("Give the workflow a name.");
    validateWorkflowSchemas(workflow);
    if (current && restoredFrom === undefined && JSON.stringify(current) === JSON.stringify(workflow)) return current;
    const versions = versionsFor(catalog, workflow.id, current);
    const snapshot = { version: (versions.at(-1)?.version ?? 0) + 1, savedAt: new Date().toISOString(), restoredFrom, workflow };
    const workflows = current
      ? catalog.workflows.map((entry) => entry.id === workflow.id ? workflow : entry)
      : [...catalog.workflows, workflow];
    this.writeCatalog(catalog, workflows, workflow.id, [...versions, snapshot]);
    return workflow;
  }

  deleteDefinition(previous: Workflow) {
    const catalog = this.catalog(() => []);
    const current = catalog.workflows.find(({ id }) => id === previous.id);
    if (JSON.stringify(current) !== JSON.stringify(previous)) {
      throw new Error("This workflow changed in another editor. Reopen it before deleting.");
    }
    this.writeCatalog(catalog, catalog.workflows.filter(({ id }) => id !== previous.id), previous.id, versionsFor(catalog, previous.id, previous));
    return { id: previous.id };
  }

  private writeCatalog(catalog: Catalog, workflows: Workflow[], id: string, versions: WorkflowVersion[]) {
    const history = [...catalog.history.filter((entry) => entry.id !== id), { id, versions }];
    // ponytail: one atomic file keeps the current definition and its history in sync. Move to transactional storage if histories outgrow it.
    this.backend.write(catalogName, catalogSchema.parse({ ...catalog, workflows, history }));
  }

  get(agentId: string) {
    const stored = this.backend.read(this.runPath(agentId));
    return stored === undefined ? null : storedRunSchema.parse(stored);
  }

  put(run: StoredRun) {
    this.backend.write(this.runPath(run.agentId), run);
  }

  archive(run: StoredRun) {
    this.backend.write(this.archivePath(run.workflowId, run.id), describeLog(run));
  }

  history(workflowId: string, cursor?: string) {
    const prefix = `history-${digest(workflowId)}-`;
    const entries = new Map<string, ReturnType<typeof describeRun>>();
    // ponytail: scan matching archives on demand. Add an index if a workflow accumulates many runs.
    for (const file of this.backend.list()) {
      const current = /^(run-[a-f0-9]{64}|shared-[a-f0-9-]{36})\.json$/.test(file);
      if (!current && !(file.startsWith(prefix) && file.endsWith(".json"))) continue;
      const stored = this.backend.read(file);
      const run = current ? describeRun(storedRunSchema.parse(stored)) : historyRunSchema.parse(stored);
      if (run.workflowId === workflowId && (current || !entries.has(run.id))) entries.set(run.id, run);
    }
    const runs = [...entries.values()].sort((left, right) =>
      (right.startedAt ?? right.updatedAt ?? "").localeCompare(left.startedAt ?? left.updatedAt ?? "")
      || right.id.localeCompare(left.id));
    const offset = cursor ? runs.findIndex(({ id }) => id === cursor) + 1 : 0;
    const page = runs.slice(offset, offset + 25);
    return { runs: page, nextCursor: runs.length > offset + page.length ? page.at(-1)!.id : null };
  }

  historyLog(workflowId: string, agentId: string, runId: string) {
    const shared = /^[a-f0-9-]{36}$/.test(runId) ? this.backend.read(`shared-${runId}.json`) : undefined;
    const current = shared ? storedRunSchema.parse(shared) : this.get(agentId);
    const run = current?.id === runId ? describeLog(current) : historyLogSchema.optional().parse(this.backend.read(this.archivePath(workflowId, runId)));
    if (!run || run.id !== runId || run.workflowId !== workflowId || run.agentId !== agentId) return null;
    return run;
  }

  *currentRuns() {
    for (const file of this.backend.list()) {
      if (!/^run-[a-f0-9]{64}\.json$/.test(file)) continue;
      yield storedRunSchema.parse(this.backend.read(file));
    }
  }

  restore() {
    const recovered: StoredRun[] = [];
    for (const stored of this.currentRuns()) {
      if (isRunning(stored.status) && stored.status !== "awaiting-input") {
        // The daemon may have sent a prompt or accepted a turn while the plugin was offline.
        stored.status = "paused";
        stored.events.push({
          id: randomUUID(), time: new Date().toISOString(), stepId: stored.stepId,
          turnId: stored.turnId ?? undefined, messageId: stored.messageId ?? undefined,
          text: stored.pendingDecision ? "Interrupted by a plugin or daemon restart. Retry the saved decision when ready."
            : "Interrupted by a plugin or daemon restart. Start a new run when ready.",
        });
        this.put(stored);
        recovered.push(stored);
      }
    }
    return recovered;
  }

  private runPath(agentId: string) {
    return `run-${digest(agentId)}.json`;
  }

  private archivePath(workflowId: string, runId: string) {
    return `history-${digest(workflowId)}-${digest(runId)}.json`;
  }
}

function versionsFor(catalog: Catalog, id: string, current: Workflow | null): WorkflowVersion[] {
  const versions = catalog.history.find((entry) => entry.id === id)?.versions ?? [];
  const latest = versions.at(-1);
  if (!current || JSON.stringify(latest?.workflow) === JSON.stringify(current)) return versions;
  return [...versions, { version: (latest?.version ?? 0) + 1, savedAt: null, workflow: current }];
}

function findVersion(versions: WorkflowVersion[], version: number) {
  const snapshot = versions.find((entry) => entry.version === version);
  if (!snapshot) throw new Error("That workflow version does not exist.");
  return snapshot;
}

function describeRun(run: StoredRun): z.output<typeof historyRunSchema> {
  const first = run.events[0];
  return {
    id: run.id, workflowId: run.workflowId, agentId: run.agentId, agentTitle: run.agentTitle, status: run.status,
    startedAt: first?.text === "Started workflow." ? first.time : null,
    updatedAt: run.events.at(-1)?.time ?? null,
  };
}

function describeLog(run: StoredRun) {
  const redact = historyRedactor([run.inputs, ...Object.values(run.results)]);
  const workflow = {
    ...run.workflow,
    steps: run.workflow.steps.map((step) => {
      if (step.kind === "agent" || step.kind === "delegate") return { ...step, input: redact(step.input).slice(0, 20000) };
      if (step.kind === "decision") return { ...step, prompt: redact(step.prompt).slice(0, 20000) };
      if (step.kind === "retry" || step.kind === "checkpoint") {
        return { ...step, message: redact(step.message).slice(0, step.kind === "retry" ? 20000 : 4000) };
      }
      return step;
    }),
  };
  return {
    ...describeRun(run), workflow, events: run.events, steps: workflow.steps.map(({ id, title }) => ({ id, title })),
    inputs: Object.fromEntries(Object.entries(run.inputs).map(([name, value]) => [name, historyInputValue(name, value, redact)])),
    results: Object.fromEntries(Object.entries(run.results).map(([id, values]) => [id, historyValues(values, redact)])),
    objective: redact(run.objective),
  };
}

function digest(id: string) {
  return createHash("sha256").update(id).digest("hex");
}

function read(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("Could not read stored workflow data.", { cause: error });
  }
}

function write(path: string, value: unknown) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flush: true });
  renameSync(temporary, path);
}
