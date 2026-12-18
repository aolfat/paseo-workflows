import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseEnv, promisify } from "node:util";
import { test } from "node:test";
import { chromium } from "playwright";
import { createWorkflow, exampleWorkflow, stepTypes } from "../shared/workflow.ts";

const exec = promisify(execFile);
const project = fileURLToPath(new URL("../", import.meta.url));

test("Paseo runs workflows and recovers a checkpoint and decision across chats", { timeout: 210000 }, async (t) => {
  assert(process.env.OPENAI_API_KEY || process.env.WORKFLOWS_OPENAI_ENV_FILE,
    "Set OPENAI_API_KEY or WORKFLOWS_OPENAI_ENV_FILE for the isolated daemon.");
  const directory = await mkdtemp(join(tmpdir(), "workflows-live-"));
  t.diagnostic(`Isolated test state: ${directory}`);
  const home = join(directory, "daemon");
  const state = join(directory, "workflows");
  const cwd = join(directory, "workspace");
  await Promise.all([mkdir(cwd), mkdir(state)]);
  const recovery = createWorkflow("recover-checkpoint", "Checkpoint recovery");
  const consent = { ...stepTypes.checkpoint.create({ id: "consent", title: "Approve fixture", position: { x: 0, y: 220 } }),
    message: "Approve the synthetic checkpoint test.", approved: "agent", declined: "end" };
  recovery.steps.push(consent);
  recovery.steps.find(({ id }) => id === "agent").input = "Reply exactly CHECKPOINT_OK. Use no tools. Recorded approval {{approval.consent}}.";
  const decision = recovery.steps.find(({ id }) => id === "decision");
  decision.prompt = "Pass only when the final assistant answer is CHECKPOINT_OK.";
  decision.outcomes.find(({ id }) => id === "fail").target = "end";
  await writeFile(join(state, "definitions.json"), JSON.stringify([exampleWorkflow(), recovery]));
  const key = process.env.WORKFLOWS_OPENAI_ENV_FILE
    ? parseEnv(await readFile(resolve(process.env.WORKFLOWS_OPENAI_ENV_FILE), "utf8")).OPENAI_API_KEY : process.env.OPENAI_API_KEY;
  assert(key, "The test credential file needs OPENAI_API_KEY.");
  const envFile = join(directory, "openai.env");
  const goodCredential = `OPENAI_API_KEY=${JSON.stringify(key)}\n`;
  const badCredential = "OPENAI_API_KEY=invalid-workflows-integration-test\n";
  await writeFile(envFile, goodCredential, { mode: 0o600 });
  t.after(() => rm(envFile, { force: true }));
  const invalidEnv = join(directory, "invalid.env");
  await writeFile(invalidEnv, badCredential);
  const host = `127.0.0.1:${await freePort()}`;
  const env = { ...process.env, WORKFLOWS_STATE_DIR: state };
  for (const key of ["PASEO_AGENT_ID", "PASEO_WORKSPACE_ID", "PASEO_HOST", "OPENAI_API_KEY", "WORKFLOWS_OPENAI_ENV_FILE"]) delete env[key];
  const cli = async (...args) => (await exec("paseo", args, { env, cwd, timeout: 26000 })).stdout;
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
  const installation = JSON.parse(await remote("plugin", "install", project, "--json"));
  assert.equal(installation.status, "running");
  const workspace = JSON.parse(await remote("workspace", "create", "--isolation", "local", "--path", cwd,
    "--title", "Workflow integration test", "--json"));
  const agent = JSON.parse(await remote("agent", "run", "--provider", "codex", "--workspace", workspace.workspaceId,
    "--title", "Workflow test agent", "--wait-timeout", "20s", "--json", "Reply only READY. Use no tools."));
  assert(agent.agentId);

  browser = await chromium.launch({ channel: "chrome" });
  const context = await browser.newContext({ viewport: { width: 1500, height: 950 } });
  let page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(`http://${host}`);
  await page.getByTestId("plugin-execution-approval-allow").click();
  const credentials = `http://${host}/settings/hosts/${serverId}/plugins/workflows/credentials`;
  await page.goto(credentials);
  const pathInput = page.getByRole("textbox", { name: "OpenAI env file" });
  const verify = page.getByRole("button", { name: "Verify and save", exact: true });
  await pathInput.fill(envFile);
  await verify.click();
  await page.getByText("OpenAI key verified. Path saved.", { exact: true }).waitFor();
  await pathInput.fill(invalidEnv);
  await verify.click();
  await page.getByText(/OpenAI rejected the API key \(HTTP 401\)/).waitFor();
  await page.reload();
  await pathInput.waitFor();
  assert.equal(await pathInput.inputValue(), envFile);

  await page.goto(`http://${host}`);
  await page.getByRole("button", { name: "Workflows", exact: true }).click();
  await page.getByRole("button", { name: "New workflow" }).click();
  await page.waitForURL("**/*param.workflowId=new-*");
  const url = page.url();
  const id = new URL(url).searchParams.get("param.workflowId");
  const editor = () => page.frameLocator(`[data-testid=workflows-builder-${id}]`);
  let frame = editor();
  await frame.getByLabel("Name", { exact: true }).fill("Synthetic retry integration");
  await frame.getByLabel("Default retries").fill("1");
  const pass = frame.getByTestId("rf__edge-decision/pass");
  await pass.locator(".react-flow__edge-textbg").click();
  await page.keyboard.press("Backspace");
  await pass.waitFor({ state: "detached" });
  await frame.locator(".step-card.decision").click();
  await frame.getByLabel("Pass destination").selectOption("step:end");
  await pass.waitFor();
  await frame.locator(".step-card.agent").click();
  await frame.getByLabel("Agent instructions").fill(
    "This is a synthetic test. Reply exactly PLAN_ONLY. Use no tools. If a later message asks for the measured result, reply exactly MEASURED_RESULT 18/18.");
  await frame.locator(".step-card.decision").click();
  await frame.getByLabel("Judge prompt").fill(
    "Pass when the final assistant answer reports the measured result 18/18. Fail when the final answer reports a plan or lacks the measured result.");
  await frame.locator(".step-card.retry").click();
  await frame.getByLabel("Retry instructions").fill("Give the measured result now. Reply exactly MEASURED_RESULT 18/18. Do not use tools.");
  await frame.getByRole("button", { name: "Save workflow", exact: true }).click();
  await frame.getByText("Saved", { exact: true }).waitFor();
  const session = new URL(`/h/${serverId}/workspace/${workspace.workspaceId}`, `http://${host}`);
  session.searchParams.set("open", `agent:${agent.agentId}`);
  await page.setViewportSize({ width: 430, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(session.href);
  await page.getByRole("button", { name: "Run workflow", exact: true }).click();
  await page.getByRole("heading", { name: "Run in this session", exact: true }).waitFor();
  await page.getByRole("button", { name: "Choose Synthetic retry integration", exact: true }).click();
  await page.getByRole("button", { name: "Start at Check progress · Wait for turn", exact: true }).click();
  await page.getByText("Observing the agent without sending instructions.", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Stop workflow", exact: true }).click();
  await page.getByText("Stopped by request.", { exact: true }).waitFor();
  await page.setViewportSize({ width: 1500, height: 950 });
  await page.goto(session.href);
  await page.getByRole("button", { name: "Run workflow", exact: true }).click();
  await page.getByRole("button", { name: "Choose Synthetic retry integration", exact: true }).click();
  await page.getByRole("button", { name: "Start at Start · Run now", exact: true }).click();
  await page.getByRole("button", { name: "Stop workflow", exact: true }).waitFor();
  await page.close();

  const runFile = join(state, `run-${createHash("sha256").update(agent.agentId).digest("hex")}.json`);
  const result = await terminalRun(runFile);
  const history = result.events.map(({ text }) => text).join("\n");
  assert.equal(result.agentId, agent.agentId);
  assert.equal(result.status, "completed", history);
  assert.equal(result.retries.retry, 1);
  assert.match(history, /→ Fail[\s\S]+Retry 1 of 1[\s\S]+→ Pass[\s\S]+Workflow complete/);

  page = await context.newPage();
  await page.goto(url);
  frame = editor();
  await frame.getByRole("button", { name: "Run", exact: true }).click();
  await frame.getByText("Workflow complete.", { exact: true }).waitFor();
  await frame.getByLabel("Start at").selectOption("end");
  await frame.getByRole("button", { name: "Start workflow", exact: true }).click();
  const second = await terminalRun(runFile, result.id);
  assert.equal(second.status, "completed");
  await frame.getByRole("button", { name: "History", exact: true }).click();
  const historyRows = frame.getByRole("group", { name: "Workflow runs" }).getByRole("button");
  await historyRows.nth(1).click();
  const eventLog = frame.getByRole("article", { name: "Run timeline" });
  await eventLog.getByText("Run identifiers", { exact: true }).click();
  await eventLog.getByText(result.id, { exact: true }).waitFor();
  await eventLog.getByText(agent.agentId, { exact: true }).waitFor();
  const decisions = result.events.filter(({ outcome }) => outcome);
  assert.deepEqual(decisions.map(({ outcome, nextStepId }) => [outcome.id, nextStepId]), [["fail", "retry"], ["pass", "end"]]);
  for (const decision of decisions) {
    assert.ok(decision.turnId);
    const events = eventLog.getByRole("region", { name: "Events", exact: true });
    await events.getByRole("button").filter({ hasText: decision.text }).press("Enter");
    const details = eventLog.getByRole("region", { name: "Selected event" });
    await details.getByText(decision.turnId, { exact: true }).waitFor();
    await details.getByText("Next step", { exact: true }).waitFor();
  }

  await page.goto(session.href);
  await page.getByRole("button", { name: "Run workflow", exact: true }).click();
  await page.getByRole("button", { name: "Choose Checkpoint recovery", exact: true }).click();
  await page.getByRole("button", { name: "Start at Approve fixture · Run now", exact: true }).click();
  const pending = await terminalRun(runFile, second.id);
  assert.equal(pending.status, "awaiting-input");
  assert.equal(JSON.parse(await remote("plugin", "reload", "workflows", "--json")).status, "running");
  const coordinator = JSON.parse(await remote("agent", "run", "--provider", "codex", "--workspace", workspace.workspaceId,
    "--title", "Workflow approval chat", "--wait-timeout", "20s", "--json",
    `Call workflows_pending with agentId ${agent.agentId}. Reply with the pending run ID only. Use no other tools.`));
  const coordinatorUrl = new URL(session);
  coordinatorUrl.searchParams.set("open", `agent:${coordinator.agentId}`);
  await page.goto(coordinatorUrl.href);
  await page.getByText(pending.id, { exact: true }).waitFor();
  await page.getByRole("button", { name: "Run workflow", exact: true }).click();
  await page.getByRole("button", { name: "Pending workflow actions", exact: true }).click();
  await page.getByRole("button", { name: /Checkpoint recovery.*Awaiting input/ }).click();
  const approve = page.getByRole("button", { name: "Approve and continue", exact: true });
  await approve.waitFor({ timeout: 15000 }).catch(async (error) => {
    t.diagnostic((await page.locator("body").innerText()).slice(-1600));
    throw error;
  });
  assert.equal((await terminalRun(runFile)).checkpoint.id, pending.checkpoint.id);
  await rm(envFile);
  await approve.click();
  await page.getByText(/Paseo could not read the OpenAI env file/).first().waitFor();
  assert.equal((await terminalRun(runFile)).checkpoint.id, pending.checkpoint.id);
  await writeFile(envFile, badCredential, { mode: 0o600 });
  await approve.click();
  await page.getByText("Workflow continued.", { exact: true }).waitFor();
  const failed = await terminalRun(runFile);
  assert.equal(failed.id, pending.id);
  assert.equal(failed.status, "error");
  assert.equal(failed.stepId, "decision");
  assert.match(failed.events.at(-1).text, /HTTP 401/);
  assert.deepEqual(failed.approvalReceipts.consent, { source: "paseo-client", choice: "approved", runId: pending.id,
    stepId: "consent", checkpointId: pending.checkpoint.id, scope: consent.message, response: "" });
  await writeFile(envFile, goodCredential, { mode: 0o600 });
  await page.getByRole("button", { name: "Back to pending actions", exact: true }).click();
  await page.getByRole("button", { name: /Checkpoint recovery.*Decision can retry/ }).click();
  await page.getByRole("button", { name: "Retry decision", exact: true }).click();
  await page.getByText("Workflow continued.", { exact: true }).waitFor();
  const recovered = await terminalRun(runFile);
  assert.equal(recovered.id, pending.id);
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.events.filter(({ text }) => text === "Agent turn completed.").length, 1);
  assert.match(recovered.events.find(({ messageId, prompt }) => messageId && prompt).prompt, /"source":"paseo-client"/);
  assert.equal(recovered.events.find(({ outcome }) => outcome).outcome.id, "pass");
  assert.deepEqual(pageErrors, []);
  if (process.env.WORKFLOWS_SCREENSHOT) await page.screenshot({ path: process.env.WORKFLOWS_SCREENSHOT });
  await page.close();
  passed = true;
});

async function terminalRun(path, previousId) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const run = JSON.parse(await readFile(path, "utf8"));
    if (run.id !== previousId && run.status !== "waiting" && run.status !== "judging") return run;
    await sleep(500);
  }
  throw new Error("The live workflow did not reach an end state.");
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}
