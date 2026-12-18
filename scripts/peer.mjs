// Acts as a second Paseo host on the same Redis, so you can watch workflows move between hosts
// without a second machine. It uses the plugin's own RedisBackend and Store.
//
//   npm run peer -- list                     saved workflows, versions, and run history counts
//   npm run peer -- watch                    print each change other hosts publish
//   npm run peer -- create "<title>"         save a new workflow as this peer
//   npm run peer -- rename <id> "<title>"    rename a saved workflow as this peer
//
// Settings come from WORKFLOWS_REDIS_URL / WORKFLOWS_REDIS_PREFIX, or ~/.paseo/workflows/storage.json.
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { createClient } from "redis";
import { RedisBackend, storageConfig } from "../server/redis-store.ts";
import { Store } from "../server/store.ts";
import { exampleWorkflow } from "../shared/workflow.ts";

const stateDir = process.env.WORKFLOWS_STATE_DIR || join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "workflows");
const { redisUrl, prefix = "paseo-workflows:" } = storageConfig(stateDir);
if (!redisUrl) throw new Error(`No Redis configured. Set WORKFLOWS_REDIS_URL or add redisUrl to ${join(stateDir, "storage.json")}.`);

const [command = "list", ...args] = process.argv.slice(2);

if (command === "watch") {
  const subscriber = createClient({ url: redisUrl });
  const reader = subscriber.duplicate();
  await Promise.all([subscriber.connect(), reader.connect()]);
  console.log(`Watching ${prefix}changes. Save something in Paseo, or run "npm run peer -- rename ..." in another terminal. Ctrl-C to stop.`);
  await subscriber.subscribe(`${prefix}changes`, async (message) => {
    const { origin, name } = JSON.parse(message);
    const time = new Date().toLocaleTimeString();
    if (name !== "definitions.json") {
      console.log(`${time}  ${name}  (from ${origin.slice(0, 8)})`);
      return;
    }
    const catalog = JSON.parse(await reader.get(`${prefix}definitions`) ?? "{}");
    const workflows = Array.isArray(catalog) ? catalog : catalog.workflows ?? [];
    const versions = Object.fromEntries((catalog.history ?? []).map(({ id, versions }) => [id, versions.length]));
    console.log(`${time}  definitions changed (from ${origin.slice(0, 8)})`);
    for (const { id, title } of workflows) console.log(`           ${title}  [${id}]  ${versions[id] ?? 0} versions`);
  });
} else {
  const backend = new RedisBackend({ url: redisUrl, prefix, hostId: "peer" });
  await backend.open();
  const store = new Store(backend, true);
  try {
    if (command === "list") {
      const workflows = store.definitions(() => []);
      if (!workflows.length) console.log("No saved workflows under this prefix.");
      for (const { id, title } of workflows) {
        const versions = store.workflowVersions(id).versions.length;
        const runs = store.history(id).runs.length;
        console.log(`${title}  [${id}]  ${versions} versions, ${runs} runs in history`);
      }
    } else if (command === "create") {
      const title = args.join(" ").trim() || "Made by the peer";
      const saved = store.saveDefinition({ ...exampleWorkflow(), visibility: "shared", id: `peer-${randomUUID().slice(0, 8)}`, title }, null);
      await backend.flush();
      console.log(`Saved "${saved.title}" [${saved.id}] as the peer host.`);
    } else if (command === "rename") {
      const [id, ...rest] = args;
      const title = rest.join(" ").trim();
      if (!id || !title) throw new Error('Usage: npm run peer -- rename <workflow id> "<new title>"');
      const { workflow, revision } = store.definition(id);
      store.updateDefinition({ ...workflow, title }, revision);
      await backend.flush();
      console.log(`Renamed [${id}] to "${title}" as the peer host. Version ${store.definition(id).version}.`);
    } else {
      throw new Error(`Unknown command "${command}". Use list, watch, create, or rename.`);
    }
  } finally {
    await backend.close();
  }
}
