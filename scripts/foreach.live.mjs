import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { chromium } from "playwright";
import { arrangeWorkflow } from "../shared/authoring.ts";

const exec = promisify(execFile);
const project = fileURLToPath(new URL("../", import.meta.url));
const provider = process.env.WORKFLOWS_LIVE_PROVIDER ?? "codex";

test("Paseo runs two items in parallel with real child agents, then asks for one approval per item", { timeout: 420000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "workflows-foreach-live-"));
  t.diagnostic(`Isolated test state: ${directory}`);
  const home = join(directory, "daemon");
  const state = join(directory, "workflows");
  const cwd = join(directory, "workspace");
  await Promise.all([mkdir(cwd), mkdir(state)]);
  const workflow = arrangeWorkflow({
    id: "patch-in-parallel", title: "Patch in parallel", defaultRetries: 1,
    inputs: [{ name: "services", label: "Services", required: true }],
    steps: [
      { kind: "start", id: "start", title: "Start", next: "fan" },
      { kind: "foreach", id: "fan", title: "Patch each service", items: "input.services", parallel: true, concurrency: 2,
        each: "patch", next: "review" },
      { kind: "delegate", id: "patch", title: "Patch", outputs: ["branch"], maxRetries: 1, next: "fan",
        input: "This is a synthetic test. Use no tools. The branch value is exactly fix-{{step.fan.item}}." },
      { kind: "foreach", id: "review", title: "Review each patch", items: "step.fan.results", each: "approve", next: "end" },
      { kind: "checkpoint", id: "approve", title: "Approve merge", approved: "review", declined: "review",
        message: "Merge {{step.review.item.value}} from {{step.review.item.branch}}? ({{step.review.item.status}})" },
      { kind: "end", id: "end", title: "End" },
    ],
  });
  await writeFile(join(state, "definitions.json"), JSON.stringify([workflow]));
  const host = `127.0.0.1:${await freePort()}`;
  const env = { ...process.env, WORKFLOWS_STATE_DIR: state };
  for (const key of ["PASEO_AGENT_ID", "PASEO_WORKSPACE_ID", "PASEO_HOST"]) delete env[key];
  const cli = async (...args) => (await exec("paseo", args, { env, cwd, timeout: 60000 })).stdout;
  const remote = (...args) => cli("--host", host, ...args);
  let browser;
  let passed = false;
  t.after(async () => {
    try {
      await browser?.close();
    } finally {
      await cli("daemon", "stop", "--home", home);
      if (passed) await rm(directory, { recursive: true, force: true });
    }
  });
  await cli("daemon", "config", "set", "--home", home, "daemon.listen", host);
  await cli("daemon", "config", "set", "--home", home, "pluginsEnabled", "true");
  await cli("daemon", "config", "set", "--home", home, "features.webUi.enabled", "true");
  await cli("daemon", "start", "--home", home, "--timeout", "20");
  const { serverId } = JSON.parse(await remote("status", "--json"));
  assert.equal(JSON.parse(await remote("plugin", "install", project, "--json")).status, "running");
  const workspace = JSON.parse(await remote("workspace", "create", "--isolation", "local", "--path", cwd,
    "--title", "For each live test", "--json"));
  const agent = JSON.parse(await remote("agent", "run", "--provider", provider, "--workspace", workspace.workspaceId,
    "--title", "For each lead agent", "--wait-timeout", "40s", "--json", "Reply only READY. Use no tools."));
  assert(agent.agentId);

  browser = await chromium.launch({ channel: "chrome" });
  const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const shot = async (name) => process.env.WORKFLOWS_SCREENSHOT_DIR
    && page.screenshot({ path: join(process.env.WORKFLOWS_SCREENSHOT_DIR, `${name}.png`) });
  await page.goto(`http://${host}`);
  await page.getByTestId("plugin-execution-approval-allow").click();
  const session = new URL(`/h/${serverId}/workspace/${workspace.workspaceId}`, `http://${host}`);
  session.searchParams.set("open", `agent:${agent.agentId}`);
  await page.goto(session.href);
  await page.getByRole("button", { name: "Run workflow", exact: true }).click();
  await page.getByRole("button", { name: "Choose Patch in parallel", exact: true }).click();
  await page.getByRole("textbox", { name: "Services" }).fill("api\nbilling");
  await page.getByRole("button", { name: "Start at Start · Run now", exact: true }).click();
  await page.getByRole("button", { name: "Stop workflow", exact: true }).waitFor().catch(async (error) => {
    t.diagnostic((await page.locator("body").innerText()).slice(-1600));
    throw error;
  });
  await shot("live-parallel-running");

  const runFile = join(state, `run-${createHash("sha256").update(agent.agentId).digest("hex")}.json`);
  const settled = async (ready) => {
    for (let attempt = 0; attempt < 480; attempt++) {
      const run = JSON.parse(await readFile(runFile, "utf8"));
      if (ready(run)) return run;
      if (!["waiting", "judging", "awaiting-input"].includes(run.status)) {
        assert.fail(`Run ended as ${run.status}:\n${run.events.map(({ text }) => text).join("\n")}`);
      }
      await sleep(500);
    }
    throw new Error("The live workflow did not reach the expected state.");
  };
  const first = await settled((run) => run.status === "awaiting-input");
  const log = first.events.map(({ text }) => text);
  t.diagnostic(log.join("\n"));
  assert.deepEqual(first.results.fan, { total: 2, completed: 2, failed: 0, results: [
    { branch: "fix-api", value: "api", status: "completed" },
    { branch: "fix-billing", value: "billing", status: "completed" },
  ] });
  assert.deepEqual(Object.keys(first.delegates).sort(), ["patch#0", "patch#1"]);
  assert.notEqual(first.delegates["patch#0"].agentId, first.delegates["patch#1"].agentId);
  const launched = log.flatMap((text, index) => text === 'Started delegate "Patch" (attempt 1).' ? [index] : []);
  assert.equal(launched.length, 2);
  assert(launched[1] < log.indexOf('Delegate "Patch" completed.'), "Both child agents start before either finishes.");
  assert.equal(first.checkpoint.message, "Merge api from fix-api? (completed)");

  const approve = page.getByRole("button", { name: "Approve and continue", exact: true });
  await page.goto(session.href);
  await page.getByRole("button", { name: "Run workflow", exact: true }).click();
  await page.getByText("Merge api from fix-api? (completed)", { exact: true }).waitFor();
  await shot("live-parallel-approval");
  await approve.click();
  const second = await settled((run) => run.checkpoint && run.checkpoint.id !== first.checkpoint.id);
  assert.equal(second.checkpoint.message, "Merge billing from fix-billing? (completed)");
  await page.getByText("Merge billing from fix-billing? (completed)", { exact: true }).waitFor();
  await approve.click();
  const done = await settled((run) => run.status === "completed");
  await page.getByText("Workflow complete.", { exact: true }).waitFor();
  await shot("live-parallel-complete");
  assert.deepEqual(done.events.flatMap(({ checkpoint }) => checkpoint?.receipt ? [[checkpoint.receipt.scope, checkpoint.receipt.choice]] : []), [
    ["Merge api from fix-api? (completed)", "approved"], ["Merge billing from fix-billing? (completed)", "approved"],
  ]);
  assert.deepEqual(pageErrors, []);
  passed = true;
});

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}
