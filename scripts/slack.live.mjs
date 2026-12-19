import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { chromium } from "playwright";
import { WebSocketServer } from "ws";
import { arrangeWorkflow } from "../shared/authoring.ts";

const exec = promisify(execFile);
const project = fileURLToPath(new URL("../", import.meta.url));
const provider = process.env.WORKFLOWS_LIVE_PROVIDER ?? "codex";

/** A local stand-in for Slack: the Web API methods the plugin calls, and the Socket Mode connection. */
async function fakeSlack() {
  const calls = [];
  const sockets = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const method = request.url.split("/").pop();
    const args = Object.fromEntries(new URLSearchParams(body));
    calls.push({ method, args });
    const reply = method === "apps.connections.open" ? { ok: true, url: `ws://127.0.0.1:${server.address().port}/socket` }
      : method === "users.list" ? { ok: true, members: [
        { id: "U-ADA", profile: { display_name: "Ada Example", email: "ada@example.com", image_48: "https://avatars.slack-edge.com/ada.png" } },
        { id: "U-BOB", profile: { display_name: "Bob Example", email: "bob@example.com" } },
      ] }
      : method === "users.lookupByEmail" ? { ok: true, user: { id: args.email === "ada@example.com" ? "U-ADA" : "U-BOB" } }
      : method === "chat.postMessage" ? { ok: true, channel: args.channel.replace("U-", "D-"), ts: "1" } : { ok: true };
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(reply));
  });
  const acks = [];
  new WebSocketServer({ server }).on("connection", (socket) => {
    sockets.push(socket);
    socket.on("message", (data) => acks.push(JSON.parse(String(data))));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    calls, sockets, acks, url: `http://127.0.0.1:${server.address().port}/api`,
    close: () => {
      sockets.forEach((socket) => socket.terminate());
      server.close();
    },
  };
}

test("a real Paseo daemon waits for both Slack approvals before continuing", { timeout: 240000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "workflows-slack-live-"));
  t.diagnostic(`Isolated test state: ${directory}`);
  const home = join(directory, "daemon");
  const state = join(directory, "workflows");
  const cwd = join(directory, "workspace");
  await Promise.all([mkdir(cwd), mkdir(state)]);
  const workflow = arrangeWorkflow({
    id: "release", title: "Release", defaultRetries: 1,
    steps: [
      { kind: "start", id: "start", title: "Start", next: "approve" },
      { kind: "checkpoint", id: "approve", title: "Approve release", approved: "end", declined: "end",
        message: "Release version 1.2?" },
      { kind: "end", id: "end", title: "End" },
    ],
  });
  await writeFile(join(state, "definitions.json"), JSON.stringify([workflow]));
  await writeFile(join(state, "slack.env"), "SLACK_BOT_TOKEN=test-bot-token\nSLACK_APP_TOKEN=test-app-token\n");
  const slack = await fakeSlack();
  const host = `127.0.0.1:${await freePort()}`;
  const env = { ...process.env, WORKFLOWS_STATE_DIR: state, WORKFLOWS_SLACK_API_URL: slack.url };
  for (const key of ["PASEO_AGENT_ID", "PASEO_WORKSPACE_ID", "PASEO_HOST", "WORKFLOWS_OPENAI_ENV_FILE", "SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"]) delete env[key];
  const cli = async (...args) => (await exec("paseo", args, { env, cwd, timeout: 60000 })).stdout;
  const remote = (...args) => cli("--host", host, ...args);
  let browser;
  let passed = false;
  t.after(async () => {
    try {
      await browser?.close();
      slack.close();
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
    "--title", "Slack approval live test", "--json"));
  const agent = JSON.parse(await remote("agent", "run", "--provider", provider, "--workspace", workspace.workspaceId,
    "--title", "Release agent", "--wait-timeout", "40s", "--json", "Reply only READY. Use no tools."));
  assert(agent.agentId);

  browser = await chromium.launch({ channel: "chrome" });
  const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
  await page.goto(`http://${host}`);
  await page.getByTestId("plugin-execution-approval-allow").click();
  await page.route("https://avatars.slack-edge.com/ada.png", (route) => route.fulfill({
    contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><circle r="48" fill="teal"/></svg>',
  }));
  await page.getByRole("button", { name: "Workflows", exact: true }).click();
  await page.getByRole("button", { name: "Release", exact: true }).click();
  const frame = page.frameLocator("[data-testid=workflows-builder-release]");
  await frame.getByTestId("rf__node-approve").locator(".step-card").click();
  const search = frame.getByRole("combobox", { name: "Ask in Slack" });
  await search.fill("Ada");
  const ada = frame.getByRole("option", { name: /Ada Example/ });
  await ada.locator("img").evaluate((image) => image.decode());
  await ada.click();
  await search.fill("Bob");
  await frame.getByRole("option", { name: /Bob Example/ }).click();
  await frame.getByRole("checkbox", { name: /Require everyone/ }).check();
  await frame.getByRole("button", { name: "Save workflow", exact: true }).click();
  await frame.getByText("Saved", { exact: true }).waitFor();
  assert.equal(slack.calls.filter(({ method }) => method === "users.list").length, 1);
  const session = new URL(`/h/${serverId}/workspace/${workspace.workspaceId}`, `http://${host}`);
  session.searchParams.set("open", `agent:${agent.agentId}`);
  await page.goto(session.href);
  await page.getByRole("button", { name: "Run workflow", exact: true }).click();
  await page.getByRole("button", { name: "Choose Release", exact: true }).click();
  await page.getByRole("button", { name: "Start at Start · Run now", exact: true }).click();

  const runFile = join(state, `run-${createHash("sha256").update(agent.agentId).digest("hex")}.json`);
  const until = async (ready, what) => {
    for (let attempt = 0; attempt < 120; attempt++) {
      const value = await ready();
      if (value) return value;
      await sleep(500);
    }
    throw new Error(`Timed out waiting for ${what}.`);
  };
  const run = () => readFile(runFile, "utf8").then(JSON.parse, () => null);
  const waiting = await until(async () => {
    const current = await run();
    return current?.events.some(({ text }) => text === "Asked ada@example.com, bob@example.com in Slack.") ? current : null;
  }, "the run log entry");
  assert.equal(waiting.status, "awaiting-input");
  const messages = slack.calls.filter(({ method }) => method === "chat.postMessage");
  assert.deepEqual(messages.map(({ args }) => args.channel).sort(), ["U-ADA", "U-BOB"]);
  const approve = (person) => {
    const message = messages.find(({ args }) => args.channel === `U-${person}`);
    assert.match(message.args.blocks, /Release version 1\.2\?/);
    const button = JSON.parse(message.args.blocks).find(({ type }) => type === "actions").elements[0];
    slack.sockets.at(-1).send(JSON.stringify({
      envelope_id: person, type: "interactive",
      payload: {
        type: "block_actions", user: { id: `U-${person}` }, container: { channel_id: `D-${person}`, message_ts: "1" },
        actions: [{ action_id: button.action_id, value: button.value }],
      },
    }));
  };
  await page.getByText("0 of 2 approved", { exact: true }).waitFor();
  approve("ADA");
  await page.getByText("1 of 2 approved", { exact: true }).waitFor();
  assert.equal((await run()).status, "awaiting-input");
  assert.equal(await page.getByText("Approve and continue", { exact: true }).count(), 0);
  if (process.env.WORKFLOWS_SCREENSHOT_DIR) await page.screenshot({ clip: { x: 460, y: 400, width: 500, height: 420 }, path: join(process.env.WORKFLOWS_SCREENSHOT_DIR, "session-after.png") });
  approve("BOB");
  const done = await until(async () => {
    const current = await run();
    if (current?.status === "awaiting-input") return null;
    return current;
  }, "the run to continue");
  t.diagnostic(done.events.map(({ text }) => text).join("\n"));
  t.diagnostic(JSON.stringify(slack.calls.filter(({ method }) => method === "chat.postMessage").map(({ args }) => args.text)));
  assert.equal(done.status, "completed");
  assert.deepEqual(slack.acks, [{ envelope_id: "ADA" }, { envelope_id: "BOB" }]);
  assert.equal(done.approvalReceipts.approve.source, "slack");
  assert.deepEqual(done.approvalReceipts.approve.approvedBy, ["ada@example.com", "bob@example.com"]);
  await until(() => slack.calls.filter(({ method, args }) =>
    method === "chat.update" && /Approved by everyone/.test(args.blocks)).length === 2, "both Slack messages to close");
  await page.getByText("Workflow complete.", { exact: true }).waitFor();
  if (process.env.WORKFLOWS_SCREENSHOT_DIR) await page.screenshot({ clip: { x: 460, y: 400, width: 500, height: 420 }, path: join(process.env.WORKFLOWS_SCREENSHOT_DIR, "slack-approved.png") });
  passed = true;
});

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}
