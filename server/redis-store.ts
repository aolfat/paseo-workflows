import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "redis";
import { z } from "zod";
import type { StoreBackend } from "./store.ts";

type Client = ReturnType<typeof createClient>;
type Log = (message: string, error?: unknown) => void;

/** Only legacy agent-indexed documents are host-specific. */
const hostLocal = (name: string) => name.startsWith("run-");
const changeSchema = z.object({ origin: z.string(), name: z.string() });

export interface RedisBackendOptions {
  url: string;
  /** Key prefix shared by every host that should see the same workflows. */
  prefix?: string;
  /** Identifies this Paseo host, so its runs are kept apart from other hosts' runs. */
  hostId: string;
  leaseMs?: number;
  log?: Log;
}

/**
 * Keeps the store's documents in Redis. Reads come from an in-memory copy, so the
 * store keeps its synchronous interface; writes update that copy at once and reach
 * Redis in order. A change from another host arrives by pub/sub and is re-read from Redis.
 */
export class RedisBackend implements StoreBackend {
  private readonly cache = new Map<string, string>();
  private readonly origin = randomUUID();
  private readonly prefix: string;
  private readonly hostPrefix: string;
  private readonly channel: string;
  private readonly client: Client;
  private readonly subscriber: Client;
  readonly hostId: string;
  readonly leaseMs: number;
  private readonly log: Log;
  private pending: Promise<void> = Promise.resolve();
  private opened = false;
  private readonly stale = new Set<string>();
  private lastWrite: Promise<void> = Promise.resolve();

  constructor(options: RedisBackendOptions) {
    this.hostId = options.hostId;
    this.prefix = options.prefix ?? "paseo-workflows:";
    this.hostPrefix = `${this.prefix}hosts:${options.hostId}:`;
    this.channel = `${this.prefix}changes`;
    this.leaseMs = options.leaseMs ?? 30_000;
    this.log = options.log ?? ((message, error) => console.error(`[workflows] ${message}`, error ?? ""));
    this.client = createClient({ url: options.url, disableOfflineQueue: true });
    this.subscriber = this.client.duplicate();
    this.client.on("error", (error: unknown) => this.log("Redis connection error.", error));
    this.subscriber.on("error", (error: unknown) => this.log("Redis subscriber connection error.", error));
  }

  async open() {
    await Promise.all([this.client.connect(), this.subscriber.connect()]);
    await this.subscriber.subscribe(this.channel, (message) => this.changed(message));
    await this.reload();
    // Pub/sub drops messages while disconnected, so read everything again after a reconnect.
    this.subscriber.on("ready", () => {
      if (this.opened) this.enqueue(() => this.reload(), "Could not reload workflows from Redis after reconnecting.");
    });
    this.opened = true;
  }

  read(name: string): unknown {
    const raw = this.cache.get(name);
    if (raw === undefined) return undefined;
    try {
      return JSON.parse(raw);
    } catch (error) {
      throw new Error("Could not read stored workflow data.", { cause: error });
    }
  }

  write(name: string, value: unknown) {
    const raw = JSON.stringify(value);
    const previous = this.cache.get(name);
    this.cache.set(name, raw);
    this.lastWrite = this.pending.then(async () => {
      // The current definitions and all versions share one key. Validate the
      // cached base inside Redis so a concurrent save cannot lose another edit.
      if (name === "definitions.json") {
        const conflict = await this.client.eval(`
          local current = redis.call('GET', KEYS[1]) or ''
          if current ~= ARGV[1] then return current end
          redis.call('SET', KEYS[1], ARGV[2])
          redis.call('PUBLISH', ARGV[3], ARGV[4])
          return false
        `, {
          keys: [this.keyFor(name)],
          arguments: [previous ?? "", raw, this.channel, JSON.stringify({ origin: this.origin, name })],
        });
        if (typeof conflict === "string") {
          if (conflict === raw) return;
          if (conflict) this.cache.set(name, conflict);
          else this.cache.delete(name);
          throw new Error("Shared workflows changed on another host. Refresh before saving again.");
        }
        this.cache.set(name, raw);
        return;
      }
      const transaction = this.client.multi().set(this.keyFor(name), raw);
      if (!hostLocal(name)) transaction.publish(this.channel, JSON.stringify({ origin: this.origin, name }));
      await transaction.exec();
    });
    this.pending = this.lastWrite.catch((error) => {
      if (this.cache.get(name) === raw) {
        if (previous === undefined) this.cache.delete(name);
        else this.cache.set(name, previous);
      }
      this.log(`Could not save ${name} to Redis.`, error);
    });
  }

  list() {
    return [...this.cache.keys()];
  }

  /** Resolves once every write made so far has reached Redis. */
  async flush() {
    await Promise.all([this.pending, this.lastWrite]);
  }

  async close() {
    await this.pending;
    const results = await Promise.allSettled([this.client.close(), this.subscriber.close()]);
    for (const result of results) {
      if (result.status === "rejected") this.log("Could not close a Redis connection.", result.reason);
    }
  }

  private changed(message: string) {
    let change: z.output<typeof changeSchema>;
    try {
      change = changeSchema.parse(JSON.parse(message));
    } catch (error) {
      this.log("Ignored a malformed workflow change message.", error);
      return;
    }
    if (change.origin === this.origin || hostLocal(change.name)) return;
    // Queued behind this host's own writes, so the cache ends with whatever Redis holds last.
    void this.refresh(change.name).catch((error) => this.log(`Could not refresh ${change.name} from Redis.`, error));
  }

  refresh(name: string) {
    const read = this.pending.then(async () => {
      this.stale.add(name);
      const raw = await this.client.get(this.keyFor(name));
      if (raw === null) this.cache.delete(name);
      else this.cache.set(name, raw);
      this.stale.delete(name);
    });
    this.pending = read.catch(() => {});
    return read;
  }

  async retryRefreshes() {
    await this.pending;
    for (const name of [...this.stale]) await this.refresh(name);
  }

  private async reload() {
    const names: string[] = [];
    const keys: string[] = [];
    for await (const batch of this.client.scanIterator({ MATCH: `${this.prefix}*`, COUNT: 500 })) {
      for (const key of batch) {
        const name = this.nameFor(key);
        if (name) {
          names.push(name);
          keys.push(key);
        }
      }
    }
    const values = keys.length ? await this.client.mGet(keys) : [];
    const loaded = new Map<string, string>();
    values.forEach((raw, index) => {
      if (typeof raw === "string") loaded.set(names[index], raw);
    });
    this.stale.clear();
    this.cache.clear();
    loaded.forEach((raw, name) => this.cache.set(name, raw));
  }

  get available() { return this.opened && this.client.isReady; }

  async snapshot(id: string) {
    return this.client.get(this.keyFor(`shared-${id}.json`));
  }

  get liveReady() { return this.available && this.subscriber.isReady; }

  *sharedDocuments() {
    for (const [name, raw] of this.cache) if (name.startsWith("shared-")) yield [name, raw] as const;
  }

  async leaseOwners(ids: string[]) {
    return ids.length ? this.client.mGet(ids.map((id) => `${this.prefix}leases:${id}`)) : [];
  }

  async leased(id: string) {
    return Boolean(await this.client.exists(`${this.prefix}leases:${id}`));
  }

  async renew(id: string, token: string) {
    return Boolean(await this.client.eval(`
      if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
      return redis.call('PEXPIRE', KEYS[1], ARGV[2])
    `, { keys: [`${this.prefix}leases:${id}`], arguments: [token, String(this.leaseMs)] }));
  }

  // Compare the exact snapshot as well as the lease. An expired writer must never
  // reacquire its lease, even if nobody else has claimed the run in the meantime.
  async commit(id: string, before: string | null, raw: string, token: string, owned: boolean, release: boolean) {
    const name = `shared-${id}.json`;
    const ok = await this.client.eval(`
      local state = redis.call('GET', KEYS[1]) or ''
      local owner = redis.call('GET', KEYS[2]) or ''
      if state ~= ARGV[1] or owner ~= ARGV[2] then return 0 end
      redis.call('SET', KEYS[1], ARGV[3])
      if ARGV[4] == '' then redis.call('DEL', KEYS[2])
      else redis.call('SET', KEYS[2], ARGV[4], 'PX', ARGV[5]) end
      redis.call('PUBLISH', ARGV[6], ARGV[7])
      return 1
    `, {
      keys: [this.keyFor(name), `${this.prefix}leases:${id}`],
      arguments: [before ?? "", owned ? token : "", raw, release ? "" : token, String(this.leaseMs),
        this.channel, JSON.stringify({ origin: this.origin, name })],
    });
    if (!ok) throw new Error("This run changed or its lease expired. Refresh shared runs before continuing.");
    this.cache.set(name, raw);
  }

  private keyFor(name: string) {
    const base = name.endsWith(".json") ? name.slice(0, -".json".length) : name;
    return hostLocal(name) ? `${this.hostPrefix}${base}` : `${this.prefix}${base}`;
  }

  private nameFor(key: string) {
    if (!key.startsWith(this.prefix)) return null;
    if (key.startsWith(this.hostPrefix)) return `${key.slice(this.hostPrefix.length)}.json`;
    if (key.startsWith(`${this.prefix}hosts:`) || key.startsWith(`${this.prefix}leases:`)) return null;
    return `${key.slice(this.prefix.length)}.json`;
  }

  private enqueue(task: () => Promise<void>, failure: string) {
    this.pending = this.pending.then(task).catch((error: unknown) => this.log(failure, error));
  }
}

const storageSchema = z.object({
  redisUrl: z.string().trim().min(1).optional(),
  prefix: z.string().trim().min(1).max(200).optional(),
});

/**
 * Reads the Redis settings: WORKFLOWS_REDIS_URL and WORKFLOWS_REDIS_PREFIX on the daemon,
 * or redisUrl and prefix in storage.json in the workflow state directory.
 */
export function storageConfig(stateDir: string, env = process.env) {
  const path = join(stateDir, "storage.json");
  let file: z.output<typeof storageSchema> = {};
  if (existsSync(path)) {
    try {
      file = storageSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    } catch (error) {
      throw new Error(`Could not read Workflows storage settings in ${path}.`, { cause: error });
    }
  }
  return {
    redisUrl: env.WORKFLOWS_REDIS_URL?.trim() || file.redisUrl,
    prefix: env.WORKFLOWS_REDIS_PREFIX?.trim() || file.prefix,
  };
}
