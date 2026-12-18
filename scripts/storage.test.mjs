import { Store } from "../server/store.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WorkspaceStore } from "../server/workspace-store.ts";
import { exampleWorkflow } from "../shared/workflow.ts";
import { RedisBackend, storageConfig } from "../server/redis-store.ts";

function stateDir(t, settings) {
  const directory = mkdtempSync(join(tmpdir(), "workflows-storage-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  if (settings !== undefined) writeFileSync(join(directory, "storage.json"), settings);
  return directory;
}

test("uses the file store when no Redis URL is configured", (t) => {
  assert.deepEqual(storageConfig(stateDir(t), {}), { redisUrl: undefined, prefix: undefined });
});

test("reads the Redis URL and prefix from storage.json", (t) => {
  const directory = stateDir(t, JSON.stringify({ redisUrl: "redis://127.0.0.1:6390", prefix: "team:" }));
  assert.deepEqual(storageConfig(directory, {}), { redisUrl: "redis://127.0.0.1:6390", prefix: "team:" });
});

test("daemon environment variables override storage.json", (t) => {
  const directory = stateDir(t, JSON.stringify({ redisUrl: "redis://file:6379", prefix: "file:" }));
  assert.deepEqual(storageConfig(directory, { WORKFLOWS_REDIS_URL: "redis://env:6379", WORKFLOWS_REDIS_PREFIX: "env:" }),
    { redisUrl: "redis://env:6379", prefix: "env:" });
});

test("reports an unreadable storage.json instead of falling back to files", (t) => {
  assert.throws(() => storageConfig(stateDir(t, "{not json"), {}), /Could not read Workflows storage settings/);
  assert.throws(() => storageConfig(stateDir(t, JSON.stringify({ redisUrl: 42 })), {}), /Could not read Workflows storage settings/);
});

test("disconnected Redis leaves private definitions usable and never falls back to a local shared save", (t) => {
  const backend = new RedisBackend({ hostId: "test", url: "redis://127.0.0.1:6379" });
  const store = new WorkspaceStore(new Store(stateDir(t)), backend);
  t.after(() => store.close());
  const local = store.saveDefinition(exampleWorkflow(), null);
  assert.equal(store.catalog(local.id).definition(local.id).workflow.title, local.title);
  assert.throws(() => store.saveDefinition({ ...local, id: "team", visibility: "shared" }, null), /Connect Redis/);
  assert.deepEqual(store.definitions(() => []), [{ ...local, revision: store.local.definition(local.id).revision }]);
  assert.deepEqual(backend.list(), []);
});
