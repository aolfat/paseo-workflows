import { randomUUID } from "node:crypto";
import { hasActiveDelegates, needsRecovery, isRunning, storedRunSchema, type SharedRunInfo, type StoredRun } from "../shared/run.ts";
import type { Workflow } from "../shared/workflow.ts";
import type { RedisBackend } from "./redis-store.ts";
import type { LiveRunsResult } from "../shared/live-runs.ts";
import { liveSummary } from "./live-runs.ts";
import { Store } from "./store.ts";

interface Binding {
  token: string;
  owned: boolean;
  raw: string | null;
  run: StoredRun;
  pending: Promise<void>;
  writing: number;
  lost?: Error;
}

function sharedSnapshot(value: unknown) {
  const run = storedRunSchema.parse(value);
  const shared = run.shared;
  // A legacy observer can also be interrupted while reading the completed turn, or fail to read it.
  const interruptedObservation = run.status === "waiting" || run.status === "paused"
    || ((run.status === "judging" || run.status === "error") && run.lastJudgedTurn !== null);
  if (shared && !shared.recovery && !shared.prompt && !shared.evidence && !run.messageId && !run.checkpoint
      && interruptedObservation && shared.cursor === run.stepId
      && run.workflow.steps.some((step) => step.id === run.stepId && (step.kind === "agent" || step.kind === "decision"))) {
    shared.recovery = { source: "legacy", observed: true, stepId: run.stepId,
      at: run.events.at(-1)?.time ?? "", task: "" };
  }
  return run;
}

function resumable(run: StoredRun) {
  const step = run.workflow.steps.find(({ id }) => id === run.shared?.cursor);
  if (step?.kind === "await" && step.delegates.some((id) => {
    const task = run.delegates[id];
    const child = run.workflow.steps.find((entry) => entry.id === id);
    return task?.status === "failed" && child?.kind === "delegate" && task.attempt > (child.maxRetries ?? 0);
  })) return false;
  return !!run.shared?.cursor && (isRunning(run.status) || run.status === "paused" || run.status === "error");
}

/** Local agent IDs are just bindings. Shared progress lives in a single Redis document per run. */
export class WorkspaceStore {
  readonly local: Store;
  private readonly remote?: Store;
  private readonly redis?: RedisBackend;
  private readonly bindings = new Map<string, Binding>();
  private readonly heartbeat?: NodeJS.Timeout;

  private readonly hostId: string;
  private readonly terminal = new Map<string, string>();

  constructor(local: Store, redis?: RedisBackend, hostId = redis?.hostId ?? "Local") {
    this.hostId = hostId;
    this.local = local;
    this.redis = redis;
    if (redis) {
      this.remote = new Store(redis, true);
      this.heartbeat = setInterval(() => {
        for (const binding of this.bindings.values()) {
          if (!binding.owned || binding.lost) continue;
          const raw = binding.raw;
          void redis.renew(binding.run.id, binding.token).then((ok) => {
            if (!ok && binding.owned && binding.raw === raw) binding.lost = new Error("Run lease expired.");
          }).catch(() => { binding.lost = new Error("Could not renew the run lease."); });
        }
      }, Math.max(10, Math.floor(redis.leaseMs / 3)));
      this.heartbeat.unref();
    }
  }

  close() { clearInterval(this.heartbeat); }

  async drain() {
    await Promise.allSettled(Array.from(this.bindings.values(), (binding) => binding.pending));
  }

  definitions(seed: () => Workflow[]) {
    const local = this.local.listedDefinitions(seed);
    const ids = new Set(local.map(({ id }) => id));
    return [...local, ...(this.remote?.listedDefinitions(() => []) ?? []).filter(({ id }) => !ids.has(id))];
  }

  async forStart(id: string, revision: string) {
    if (this.redis?.available && !this.local.definitions(() => []).some((entry) => entry.id === id)) {
      await this.redis.refresh("definitions.json");
    }
    // The revision includes the definition's visibility and version, even for colliding IDs.
    const current = this.catalog(id).definition(id);
    if (current.revision !== revision) throw new Error("This workflow changed. Reopen it before starting.");
    return current.workflow;
  }

  catalog(id: string, creating?: Workflow) {
    const local = this.local.definitions(() => []).find((entry) => entry.id === id);
    const shared = this.remote?.definitions(() => []).find((entry) => entry.id === id);
    if (creating && (local || shared)) throw new Error("A workflow with that ID already exists.");
    if (creating ? creating.visibility !== "shared" : local || !shared) return this.local;
    if (!this.remote || !this.redis?.available) throw new Error("Connect Redis to save or run a shared workflow.");
    return this.remote;
  }

  saveDefinition(workflow: Workflow, previous: Workflow | null) {
    if (previous && (previous.visibility ?? "private") !== (workflow.visibility ?? "private")) {
      throw new Error("Create a new workflow to change visibility.");
    }
    return this.catalog(workflow.id, previous ? undefined : workflow).saveDefinition(workflow, previous);
  }

  history(workflowId: string, cursor?: string) {
    return this.catalog(workflowId).history(workflowId, cursor);
  }

  historyLog(workflowId: string, agentId: string, runId: string) {
    return this.catalog(workflowId).historyLog(workflowId, agentId, runId);
  }

  get(agentId: string) {
    const binding = this.bindings.get(agentId);
    if (!binding) return this.local.get(agentId);
    const { run } = binding;
    if (binding.lost) return null;
    if (!binding.writing && !binding.owned) {
      const cached = this.redis!.read(`shared-${run.id}.json`) as StoredRun | undefined;
      if (cached?.shared?.revision !== run.shared?.revision) return null;
    }
    return structuredClone(run);
  }

  *currentRuns() {
    for (const run of this.local.currentRuns()) if (!this.bindings.has(run.agentId)) yield run;
    for (const id of this.bindings.keys()) {
      const run = this.get(id);
      if (run) yield run;
    }
  }

  archive(run: StoredRun) {
    if (!run.shared) this.local.archive(run);
    // Shared snapshots already have permanent run IDs and remain visible in history.
  }

  bind(run: StoredRun, raw: string | null) {
    if (!this.redis?.available) throw new Error("Redis is unavailable. Shared execution requires a connection.");
    this.bindings.set(run.agentId, {
      run, raw, token: randomUUID(), pending: Promise.resolve(), owned: false, writing: 0,
    });
  }

  put(run: StoredRun) {
    if (run.workflow.visibility !== "shared") {
      this.bindings.delete(run.agentId);
      this.local.put(run);
      return;
    }
    if (!run.shared) throw new Error("Missing shared execution state.");
    const binding = this.bindings.get(run.agentId);
    if (!binding || binding.lost || binding.run.shared?.execution !== run.shared.execution) {
      throw new Error("This agent no longer owns the run.");
    }
    run.shared.hostId = this.hostId;
    run.shared.revision = randomUUID();
    const snapshot = structuredClone(run);
    binding.run = snapshot;
    binding.writing++;
    // The runner also receives synchronous hooks. Serialize their snapshots and
    // fence every external action on sync(), including the first agent prompt.
    binding.pending = binding.pending.then(async () => {
      if (binding.lost) throw binding.lost;
      const release = !isRunning(snapshot.status) || (snapshot.status === "awaiting-input" && !hasActiveDelegates(snapshot));
      const raw = JSON.stringify(snapshot);
      await this.redis!.commit(snapshot.id, binding.raw, raw, binding.token, binding.owned, release);
      binding.raw = raw;
      binding.owned = !release;
    }).catch((error) => {
      binding.lost = error;
      throw error;
    }).finally(() => { binding.writing--; });
    // Synchronous hooks may return before sync() observes a rejected write.
    void binding.pending.catch(() => {});
    return binding.pending;
  }

  async sync(run: StoredRun) {
    if (!run.shared) return;
    const binding = this.bindings.get(run.agentId);
    if (binding?.run.shared?.execution !== run.shared.execution) throw new Error("Run reassigned.");
    await binding.pending;
    if (binding.lost) throw binding.lost;
  }

  async load(workflowId: string, id: string, revision: string) {
    if (!this.redis?.available) throw new Error("Redis is unavailable.");
    const raw = await this.redis.snapshot(id);
    if (!raw) throw new Error("Shared run not found.");
    const run = sharedSnapshot(JSON.parse(raw));
    if (run.id !== id || run.workflowId !== workflowId || run.workflow.visibility !== "shared"
        || !resumable(run) || run.shared?.revision !== revision) {
      await this.redis.refresh(`shared-${id}.json`);
      throw new Error("This run changed. Refresh shared runs.");
    }
    return { run, raw };
  }

  async listLive(selectedId?: string): Promise<LiveRunsResult> {
    const redis = this.redis;
    const result: LiveRunsResult = { redis: redis ? "offline" : "unconfigured", runs: [] };
    const visible = (run: StoredRun) => isRunning(run.status) || run.status === "paused" || run.status === "error";
    for (const run of this.local.currentRuns()) {
      if (run.shared || this.bindings.has(run.agentId) || !visible(run)) continue;
      result.runs.push(liveSummary(run, this.hostId, true, false, false));
      if (run.id === selectedId) result.workflow = run.workflow;
    }
    if (redis?.liveReady) {
      try {
        await redis.retryRefreshes();
        // Redis also holds permanent history. Skip unchanged terminal snapshots on subsequent polls.
        const active: StoredRun[] = [];
        const terminal = new Map<string, string>();
        for (const [name, raw] of redis.sharedDocuments()) {
          if (this.terminal.get(name) === raw) {
            terminal.set(name, raw);
            continue;
          }
          const run = sharedSnapshot(JSON.parse(raw));
          if (!run.shared || name !== `shared-${run.id}.json` || run.workflow.visibility !== "shared") continue;
          if (visible(run)) active.push(run);
          else terminal.set(name, raw);
        }
        this.terminal.clear();
        terminal.forEach((raw, name) => this.terminal.set(name, raw));
        const owners = await redis.leaseOwners(active.map((run) => run.id));
        if (!redis.liveReady) throw new Error("Disconnected");
        result.redis = "connected";
        active.forEach((run, i) => {
          const binding = this.bindings.get(run.agentId);
          const local = !!binding && !binding.lost && binding.run.id === run.id
            && binding.run.shared?.revision === run.shared?.revision
            && (owners[i] ? binding.token === owners[i] : !binding.owned);
          result.runs.push(liveSummary(run, run.shared?.hostId, local, !!owners[i], resumable(run)));
          if (run.id === selectedId) result.workflow = run.workflow;
        });
      } catch {
        // Never infer an expired lease or enable takeover from a failed Redis read.
        result.redis = "offline";
      }
    }
    result.runs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    return result;
  }

  async listShared(workflowId: string, runId?: string): Promise<SharedRunInfo[]> {
    if (!this.redis?.available) throw new Error("Redis is unavailable.");
    await this.redis.retryRefreshes();
    const names = this.redis.list().filter((name) => runId ? name === `shared-${runId}.json` : name.startsWith("shared-"));
    const runs = names.map((name) => sharedSnapshot(this.redis!.read(name)))
      .filter((run) => (!runId || run.id === runId) && run.workflowId === workflowId && resumable(run));
    return Promise.all(runs.map(async (run) => ({
      runId: run.id, revision: run.shared!.revision, agentId: run.agentId, agentTitle: run.agentTitle,
      step: run.workflow.steps.find((step) => step.id === run.shared!.cursor)?.title || run.stepId,
      status: run.status, updatedAt: run.events.at(-1)?.time ?? "",
      recovery: run.shared!.recovery,
      available: !await this.redis!.leased(run.id), interrupted: needsRecovery(run),
    })));
  }
}
