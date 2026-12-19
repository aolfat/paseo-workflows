import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { chromium } from "playwright";
import { createWorkflow, stepTypes } from "../shared/workflow.ts";

test("keeps new workflows private by default and resumes a shared checkpoint on the selected agent", { timeout: 20000 }, async (t) => {
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 910 } });
  page.setDefaultTimeout(5000);
  const workflow = createWorkflow("handoff", "Review release notes");
  const entry = {
    runId: "42ffea83-8ff2-4468-b447-d3ef03abf408", revision: "e957a2fa-e349-4c1c-9a5b-eaa032346836",
    status: "awaiting-input", step: "Approve notes", updatedAt: "2026-12-01T14:00:00Z",
    interrupted: false, available: true, agentId: "origin", agentTitle: "Release editor",
  };
  await page.route("https://workflow.test/", (route) => route.fulfill({ contentType: "text/html", body: `
    <iframe id="builder" src="/editor" style="width:100%;height:880px;border:0"></iframe>
    <script>
      const entry = ${JSON.stringify(entry)};
      window.messages = [];
      window.addEventListener("message", ({data, source}) => {
        messages.push(data);
        const reply = (value) => source.postMessage(value, "*");
        if (data.type === "workflow.ready") reply({ type: "workflow.load", workflow: ${JSON.stringify(workflow)}, isNew: true });
        if (data.type === "workflow.save") reply({ type: "workflow.saved", ok: true });
        if (data.type === "run.agents") reply({ type: "run.agents", agents: [{ id: "new", label: "Reviewer", running: false }] });
        if (data.type === "run.shared") reply({ type: "run.shared.list", runs: [entry] });
        if (data.type === "run.resume") reply({ type: "run.result", agentId: data.agentId, action: true,
          run: { id: entry.runId, agentId: data.agentId, title: "Review release notes", workflowId: "handoff", stepId: "review",
            retries: {}, events: [], status: entry.status, checkpoint: { id: entry.revision, message: "Publish these notes?" } } });
      });
    </script>` }));
  await page.route("https://workflow.test/editor", (route) => route.fulfill({
    contentType: "text/html", body: readFileSync(new URL("../preview/index.html", import.meta.url), "utf8"),
  }));
  await page.goto("https://workflow.test/");
  const frame = page.frameLocator("#builder");
  assert.equal(await frame.getByLabel("Visibility").inputValue(), "private");
  await frame.getByLabel("Visibility").selectOption("shared");
  await frame.getByRole("button", { name: "Save workflow" }).click();
  await frame.getByText("Saved", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => messages.find(({ type }) => type === "workflow.save").workflow.visibility), "shared");
  await frame.getByRole("button", { name: "Run", exact: true }).click();
  await frame.getByText("Waiting for a decision").waitFor();
  const resume = frame.getByRole("button", { name: "Resume on this agent" });
  await resume.waitFor();
  await page.evaluate((item) => {
    document.querySelector("#builder").contentWindow.postMessage({ type: "run.shared.list", runs: [item] }, "*");
  }, { ...entry, interrupted: true, status: "waiting" });
  const confirm = frame.getByRole("checkbox", { name: /I checked for partial work/ });
  await confirm.waitFor();
  assert.equal(await resume.isDisabled(), true);
  await confirm.check();
  assert.equal(await resume.isEnabled(), true);
  await confirm.uncheck();
  await page.setViewportSize({ width: 960, height: 760 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate((item) => {
    document.querySelector("#builder").contentWindow.postMessage({ type: "run.shared.list", runs: [item] }, "*");
  }, { ...entry, status: "paused", interrupted: true, recovery: {
    at: entry.updatedAt, stepId: "review", source: "agent", observed: true,
    task: "Review release notes", progress: "Checked the first release.",
  } });
  await frame.getByText("Checked the first release.").waitFor();
  const instructions = frame.getByLabel("Instructions for the new agent");
  assert.equal(await instructions.inputValue(), "Review release notes");
  await confirm.check();
  await instructions.fill("");
  assert.equal(await frame.getByRole("button", { name: "Resume with instructions" }).isDisabled(), true);
  const observe = frame.getByLabel("Wait for my next message");
  await observe.check();
  assert.equal(await frame.getByRole("button", { name: "Resume silently" }).isEnabled(), true);
  await observe.uncheck();
  await instructions.fill("Finish release two.");
  await frame.getByRole("button", { name: "Resume with instructions" }).click();
  await page.waitForFunction(() => messages.some((event) => event.type === "run.resume"));
  assert.equal(await page.evaluate(() => messages.find((event) => event.type === "run.resume").instructions), "Finish release two.");
  await page.evaluate((item) => {
    window.messages.length = 0;
    document.querySelector("#builder").contentWindow.postMessage({ type: "run.result", agentId: "new", action: true,
      run: { id: item.runId, agentId: "new", title: "Review release notes", workflowId: "handoff", stepId: "review",
        retries: {}, events: [], status: "waiting", handoff: "available" } }, "*");
  }, entry);
  await frame.getByRole("button", { name: "Pause and hand off" }).click();
  await page.waitForFunction(() => messages.some((event) => event.type === "run.handoff" && event.pause));
  await page.evaluate(() => {
    document.querySelector("#builder").contentWindow.postMessage({ type: "run.result", agentId: "new", action: true, run: null }, "*");
  });
  await page.evaluate((item) => {
    document.querySelector("#builder").contentWindow.postMessage({ type: "run.shared.list", runs: [item] }, "*");
  }, entry);
  await confirm.waitFor({ state: "detached" });
  await resume.click();
  await frame.getByText("Publish these notes?").waitFor();
  assert.deepEqual(await page.evaluate(() => messages.filter(({ type }) => ["run.start", "run.resume", "run.checkpoint"].includes(type))),
    [{ type: "run.resume", agentId: "new", runId: entry.runId, revision: entry.revision, confirmRetry: false }]);
});

test("shows parallel subagents and their run and history status without editing the workflow", { timeout: 20000 }, async (t) => {
  const workflow = createWorkflow("parallel-test", "Parallel sweep");
  const ids = ["prod", "dev", "ci"];
  workflow.steps = [
    { kind: "start", id: "start", title: "Start", next: "prod" },
    ...ids.map((id, i) => ({ kind: "delegate", id, title: `${id} task`, input: "Read the source.", next: ids[i + 1] ?? "wait" })),
    { kind: "await", id: "wait", title: "Wait for all checks", delegates: ids, next: "end" },
    { kind: "end", id: "end", title: "End" },
  ].map((step, i) => ({ ...step, position: { x: i * 285, y: 0 } }));
  const time = "2026-12-15T14:00:00Z";
  const run = { id: "parallel-run", workflowId: workflow.id, title: workflow.title, agentId: "reviewer", stepId: "wait",
    status: "waiting", retries: {}, events: [], delegates: {
      prod: { agentId: "agent-prod", attempt: 2, status: "running" },
      dev: { agentId: "agent-dev", attempt: 1, status: "completed" },
    } };
  const log = { ...run, startedAt: time, updatedAt: time, workflow, steps: workflow.steps.map(({ id, title }) => ({ id, title })),
    events: [
      { stepId: "start", time, text: "Started workflow." },
      { stepId: "dev", time, text: "Launched dev.", delegateAgentId: "agent-dev", delegateAttempt: 1, prompt: "Read dev." },
      { stepId: "dev", time, text: "Completed dev.", delegateAgentId: "agent-dev", delegateAttempt: 1, outputs: {} },
    ],
  };
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 920 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("https://workflow.test/", (route) => route.fulfill({ contentType: "text/html", body: `
    <iframe id="builder" src="/editor" style="width:100%;height:870px;border:0"></iframe>
    <script>
      window.addEventListener("message", ({ data, source }) => {
        const reply = (value) => source.postMessage(value, "*");
        if (data.type === "workflow.ready") reply({ type: "workflow.load", workflow: ${JSON.stringify(workflow)} });
        if (data.type === "run.agents") reply({ type: "run.agents", agents: [{ id: "reviewer", label: "Review run", running: false }] });
        if (data.type === "run.get") reply({ type: "run.result", agentId: data.agentId, run: ${JSON.stringify(run)} });
        if (data.type === "history.list") reply({ type: "history.page", result: { runs: [${JSON.stringify(log)}], nextCursor: null } });
        if (data.type === "history.log") reply({ type: "history.detail", runId: data.runId, result: ${JSON.stringify(log)} });
      });
    </script>
  ` }));
  await page.route("https://workflow.test/editor", (route) => route.fulfill({
    contentType: "text/html", body: readFileSync(new URL("../preview/index.html", import.meta.url), "utf8"),
  }));
  await page.goto("https://workflow.test/");
  const frame = page.frameLocator("#builder");
  const group = frame.getByRole("button", { name: /^Subagents 3/ });
  await group.waitFor();
  assert.equal(await group.getAttribute("aria-expanded"), "false");
  await group.click();
  const subagents = frame.getByRole("list", { name: "Subagents", exact: true });
  assert.equal(await subagents.getByRole("listitem").count(), 3);
  assert.equal(await frame.locator(".subagent-list.joined").count(), 1);
  await subagents.getByRole("button", { name: "dev task" }).click();
  await frame.getByLabel("Step inspector").getByRole("heading", { name: "dev task" }).waitFor();
  const launchSteps = frame.getByRole("button", { name: "Show launch steps" });
  await launchSteps.click();
  await frame.getByTestId("rf__node-dev").waitFor();
  assert.equal(await group.count(), 0);
  await launchSteps.click();
  await group.waitFor();
  await group.click();
  await frame.getByRole("button", { name: "Run", exact: true }).click();
  await subagents.getByRole("button", { name: "prod task Retrying" }).waitFor();
  await subagents.getByRole("button", { name: "dev task Done" }).waitFor();
  await group.getByText("1 done · 1 retrying · 1 pending").waitFor();
  assert.equal(await frame.getByText("Unsaved", { exact: true }).count(), 0);

  await page.setViewportSize({ width: 440, height: 920 });
  await frame.getByRole("button", { name: "History", exact: true }).click();
  const history = frame.getByRole("region", { name: "Recorded workflow graph" });
  await history.getByRole("button", { name: /^Subagents 3/ }).click();
  await history.getByText("1 done · 2 pending").waitFor();
  await frame.getByRole("button", { name: "Previous event" }).click();
  await history.getByText("1 running · 2 pending").waitFor();
  assert.deepEqual(errors, []);
});

test("round-trips workflow JSON into a new draft", { timeout: 15000 }, async (t) => {
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 440, height: 900 }, colorScheme: "dark" });
  await page.route("https://workflow.test/", (route) => route.fulfill({
    contentType: "text/html", body: readFileSync(new URL("../preview/index.html", import.meta.url), "utf8"),
  }));
  await page.goto("https://workflow.test/");
  const settings = page.getByRole("button", { name: "Workflow settings" });
  const transfer = page.getByText("Import and export", { exact: true });
  const json = page.getByRole("textbox", { name: "Workflow JSON" });
  const importJson = page.getByRole("button", { name: "Import JSON", exact: true });
  await settings.click();
  await transfer.click();
  await page.getByRole("button", { name: "Export JSON", exact: true }).click();
  const exported = await json.inputValue();
  const original = JSON.parse(exported);
  assert.equal(await json.evaluate((field) => field.selectionEnd), exported.length);
  assert.equal(await importJson.count(), 0);

  const workflows = page.getByRole("combobox", { name: "Open workflow" });
  await workflows.selectOption("new");
  const draftId = await workflows.inputValue();
  assert.notEqual(draftId, original.id);
  await transfer.click();
  await json.fill("{");
  await importJson.click();
  await page.getByRole("alert").getByText("Paste valid workflow JSON.").waitFor();
  await json.fill(exported);
  await importJson.click();
  await page.getByRole("heading", { name: original.title, exact: true }).first().waitFor();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await page.getByRole("heading", { name: "Untitled workflow", exact: true }).waitFor();
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  await page.getByRole("button", { name: "Save workflow", exact: true }).click();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("paseo-workflows-preview")));
  assert.deepEqual(saved.find(({ id }) => id === original.id), original);
  assert.deepEqual(saved.find(({ id }) => id === draftId), { ...original, id: draftId });
});

test("scrubs the recorded graph and inspects matching turn inputs and outputs", { timeout: 18000 }, async (t) => {
  const workflow = createWorkflow("timeline", "Timeline");
  workflow.inputs = [{ name: "pr", label: "Pull request" }];
  const time = "2026-12-14T12:00:00Z";
  const run = { id: "new-run", workflowId: workflow.id, agentId: "reviewer", agentTitle: "Review run", status: "completed",
    startedAt: time, updatedAt: time };
  const legacy = { ...run, id: "old-run", agentTitle: "Older run" };
  const events = [
    { time, stepId: "start", text: "Started workflow." },
    { time, stepId: "agent", messageId: "message", text: "Sent instructions.", prompt: "Review #2923.",
      bindings: { "input.pr": "#2923" } },
    { time, stepId: "agent", messageId: "message", turnId: "turn", text: "Agent turn completed.",
      outputs: { head: "abc123" }, answer: "I reviewed abc123.", nextStepId: "decision" },
    { time, stepId: "agent", messageId: "retry-message", text: "Sent instructions.", prompt: "Review again." },
    { time, stepId: "agent", messageId: "retry-message", turnId: "retry-turn", text: "Agent turn completed.",
      answer: "I reviewed the newer revision." },
    { time, stepId: "end", text: "Workflow complete." },
  ];
  const steps = workflow.steps.map(({ id, title }) => ({ id, title }));
  const log = { ...run, workflow, inputs: { pr: "#2923", publish: false }, events, steps, results: { agent: { head: "abc123" } } };
  const oldLog = { ...legacy, events: [events[0]], steps };
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1400, height: 940 } });
  await page.route("https://workflow.test/", (route) => route.fulfill({ contentType: "text/html", body: `
    <iframe id="builder" src="/editor" style="width:100%;height:900px"></iframe>
    <script>
      window.addEventListener("message", ({ data, source }) => {
        const reply = (value) => source.postMessage(value, "*");
        if (data.type === "workflow.ready") reply({ type: "workflow.load", workflow: ${JSON.stringify(workflow)} });
        if (data.type === "history.list") reply({ type: "history.page", result: { runs: ${JSON.stringify([run, legacy])}, nextCursor: null } });
        if (data.type === "history.log") reply({ type: "history.detail", runId: data.runId,
          result: data.runId === "new-run" ? ${JSON.stringify(log)} : ${JSON.stringify(oldLog)} });
      });
    </script>
  ` }));
  await page.route("https://workflow.test/editor", (route) => route.fulfill({
    contentType: "text/html", body: readFileSync(new URL("../preview/index.html", import.meta.url), "utf8"),
  }));
  await page.goto("https://workflow.test/");
  const frame = page.frameLocator("#builder");
  await frame.getByRole("button", { name: "History", exact: true }).click();
  const slider = frame.getByRole("slider", { name: "Timeline position" });
  const inspect = frame.getByRole("region", { name: "Selected event" });
  await frame.getByRole("region", { name: "Workflow inputs" }).getByText("#2923", { exact: true }).waitFor();
  await frame.getByRole("region", { name: "Workflow inputs" }).getByText("false", { exact: true }).waitFor();
  await slider.press("Home");
  await inspect.getByRole("heading", { name: "Started workflow." }).waitFor();
  await frame.getByRole("button", { name: "Next event" }).click();
  await frame.getByTestId("rf__node-agent").locator(".step-card.selected").waitFor();
  await inspect.getByRole("heading", { name: "Template values" }).waitFor();
  await inspect.getByText("abc123", { exact: true }).waitFor();
  await inspect.getByText("Review #2923.", { exact: true }).waitFor();
  await inspect.getByRole("button", { name: "Go to agent reply" }).click();
  await inspect.getByRole("heading", { name: "Agent turn completed." }).waitFor();
  await inspect.getByText("I reviewed abc123.", { exact: true }).waitFor();
  assert.equal(await inspect.getByText("I reviewed the newer revision.", { exact: true }).count(), 0);
  await inspect.getByRole("button", { name: "Go to sent prompt" }).click();
  await inspect.getByText("Review #2923.", { exact: true }).waitFor();
  await page.setViewportSize({ width: 440, height: 940 });
  const position = await frame.getByRole("region", { name: "Recorded workflow graph" }).evaluate(async (canvas) => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const graph = canvas.getBoundingClientRect();
    const node = canvas.querySelector(".step-card.selected").getBoundingClientRect();
    return { graphCenter: graph.left + graph.width / 2, nodeCenter: node.left + node.width / 2, nodeWidth: node.width };
  });
  assert(Math.abs(position.graphCenter - position.nodeCenter) < 10);
  assert(position.nodeWidth > 120);
  await slider.press("End");
  await inspect.getByRole("heading", { name: "Workflow complete." }).waitFor();
  await frame.getByRole("button", { name: /Older run/ }).click();
  await frame.getByText("This run has no saved input values.", { exact: true }).waitFor();
  assert.equal(await frame.getByRole("region", { name: "Recorded workflow graph" }).count(), 0);
});

test("edits workflow and checkpoint schemas and submits their typed inputs", { timeout: 18000 }, async (t) => {
  const workflow = createWorkflow("typed-inputs", "Typed inputs");
  const decision = workflow.steps.find(({ kind }) => kind === "decision");
  decision.prompt = "Check the review.";
  decision.outcomes[0].target = "consent";
  workflow.steps.push({
    ...stepTypes.checkpoint.create({ id: "consent", title: "Approve review", position: { x: 900, y: 0 } }),
    message: "Is the review ready?", approved: "end", declined: "end",
  });
  const schema = {
    type: "object", required: ["pr", "publish", "window_end", "priority"],
    $defs: { utc: { type: "string", format: "date-time", pattern: "Z$" } },
    properties: { pr: { type: "integer", title: "Pull request" }, publish: { type: "boolean", title: "Publish", default: false },
      window_end: { $ref: "#/$defs/utc", title: "Window end" }, priority: { enum: [1, "urgent"], title: "Priority" },
      paths: { type: "array", title: "Paths", items: { type: "string" } } },
  };
  const checkpointSchema = {
    type: "object", required: ["schedule", "status"], properties: {
      schedule: { type: "string", format: "date-time", title: "Scheduled for", default: "2026-12-14T09:30:25-08:00" },
      status: { title: "Status", oneOf: [{ const: 0, title: "Skip" }, { const: 1, title: "Proceed" }] },
    },
  };
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ timezoneId: "America/Los_Angeles" });
  await page.route("https://workflow.test/", (route) => route.fulfill({ contentType: "text/html", body: `
    <iframe id="builder" src="/editor" style="width:100%;height:900px"></iframe>
    <script>
      window.addEventListener("message", ({ data, source }) => {
        const reply = (value) => source.postMessage(value, "*");
        if (data.type === "workflow.ready") reply({ type: "workflow.load", workflow: ${JSON.stringify(workflow)} });
        if (data.type === "workflow.save") {
          window.saved = data.workflow;
          reply({ type: "workflow.saved", ok: true });
        }
        if (data.type === "run.agents") reply({ type: "run.agents", agents: [{ id: "agent-a", label: "Agent A", location: "pr-review-sandbox (feat/refunds)" }] });
        if (data.type === "run.start") {
          window.started = data.options;
          reply({ type: "run.result", agentId: "agent-a", action: true, run: {
            id: "run-a", workflowId: "typed-inputs", title: "Typed inputs", agentId: "agent-a", stepId: "consent",
            status: "awaiting-input", retries: {}, events: [], checkpoint: {
              id: "eb09aaf2-7e16-4cb1-85a9-b5112bbe7df1", message: "Is the review ready?",
              inputSchema: window.saved.steps.find(({ id }) => id === "consent").inputSchema,
            },
          } });
        }
        if (data.type === "run.checkpoint") window.answered = data;
      });
    </script>
  ` }));
  await page.route("https://workflow.test/editor", (route) => route.fulfill({
    contentType: "text/html", body: readFileSync(new URL("../preview/index.html", import.meta.url), "utf8"),
  }));
  await page.goto("https://workflow.test/");
  const frame = page.frameLocator("#builder");
  await frame.getByRole("button", { name: "Workflow settings" }).click();
  await frame.getByText("OpenAPI 3.1 input schema", { exact: true }).click();
  const editor = frame.getByRole("textbox", { name: "Schema JSON" });
  await editor.fill("{");
  await frame.getByRole("button", { name: "Save workflow" }).click();
  await frame.getByRole("alert").filter({ hasText: "Enter a valid JSON schema." }).first().waitFor();
  assert.equal(await page.evaluate(() => window.saved), undefined);
  await frame.getByRole("button", { name: "Undo", exact: true }).click();
  await frame.getByText("Enter a valid JSON schema.", { exact: true }).first().waitFor({ state: "hidden" });
  await frame.getByText("OpenAPI 3.1 input schema", { exact: true }).click();
  await editor.fill(JSON.stringify(schema));
  await frame.getByRole("button", { name: "Save workflow" }).click();
  await page.waitForFunction(() => window.saved);
  assert.deepEqual(await page.evaluate(() => window.saved.inputSchema), schema);
  await frame.getByTestId("rf__node-consent").locator(".step-card").click();
  await frame.getByText("Checkpoint input schema", { exact: true }).click();
  await frame.getByRole("textbox", { name: "Checkpoint input schema JSON" }).fill(JSON.stringify(checkpointSchema));
  await frame.getByRole("button", { name: "Save workflow" }).click();
  await page.waitForFunction(() => window.saved.steps.find(({ id }) => id === "consent").inputSchema);
  await frame.getByRole("button", { name: "Run", exact: true }).click();
  const agent = frame.getByRole("combobox", { name: "Agent" });
  await agent.locator("option", { hasText: "Agent A" }).waitFor({ state: "attached" });
  assert.equal(await agent.locator("option:checked").textContent(),
    "Agent A · pr-review-sandbox (feat/refunds)");
  const start = frame.getByRole("button", { name: "Start workflow" });
  assert.equal(await start.isDisabled(), true);
  await frame.getByRole("spinbutton", { name: "Pull request" }).fill("2923");
  assert.equal(await frame.getByRole("combobox", { name: "Publish" }).inputValue(), "false");
  await frame.getByRole("combobox", { name: "Priority" }).selectOption({ label: "1" });
  const windowEnd = frame.getByLabel("Window end");
  assert.equal(await windowEnd.getAttribute("type"), "datetime-local");
  await windowEnd.fill("2026-12-14T18:00");
  await frame.getByRole("textbox", { name: "Paths" }).fill('["src","tests"]');
  await start.click();
  await page.waitForFunction(() => window.started);
  assert.deepEqual(await page.evaluate(() => window.started.inputs), {
    pr: 2923, publish: false, paths: ["src", "tests"], window_end: "2026-12-14T18:00:00Z", priority: 1,
  });
  const approve = frame.getByRole("button", { name: "Approve and continue" });
  assert.equal(await approve.isDisabled(), true);
  const scheduled = frame.getByLabel("Scheduled for");
  assert.equal(await scheduled.getAttribute("type"), "datetime-local");
  assert.equal(await scheduled.inputValue(), "2026-12-14T17:30:25");
  await scheduled.fill("2026-12-14T18:45:12");
  await frame.getByRole("combobox", { name: "Status" }).selectOption({ label: "Skip" });
  await approve.click();
  await page.waitForFunction(() => window.answered);
  assert.deepEqual(await page.evaluate(() => window.answered.inputs), { schedule: "2026-12-14T18:45:12Z", status: 0 });

  await frame.getByTestId("rf__node-agent").locator(".step-card").click();
  await frame.getByText("Output schema", { exact: true }).click();
  const outputEditor = frame.getByRole("textbox", { name: "Output schema JSON" });
  await outputEditor.fill("[");
  await frame.getByRole("button", { name: "Save workflow" }).click();
  await frame.getByRole("alert").filter({ hasText: "Enter valid JSON." }).first().waitFor();
  assert.equal(await page.evaluate(() => window.saved.steps.find(({ id }) => id === "agent").outputSchema), undefined);
  const outputSchema = { type: "object", properties: { risk: { enum: ["low", "medium", "high"] } }, required: ["risk"] };
  await outputEditor.fill(JSON.stringify(outputSchema));
  await frame.getByRole("button", { name: "Save workflow" }).click();
  await page.waitForFunction(() => window.saved.steps.some(({ outputSchema }) => outputSchema));
  assert.deepEqual(await page.evaluate(() => window.saved.steps.find(({ id }) => id === "agent").outputSchema), outputSchema);
});

test("labels live run events with their step titles", { timeout: 15000 }, async (t) => {
  const workflow = createWorkflow("live-log", "Live log");
  const time = "2026-12-14T12:00:00Z";
  const run = { id: "run", workflowId: workflow.id, title: workflow.title, agentId: "agent-a", stepId: "start",
    status: "completed", retries: {}, delegates: {}, events: [
      { time, text: "Started workflow." },
      { time, stepId: "agent", text: "Entered step." },
      { time, stepId: "decision", text: "Entered step." },
      { time, stepId: "removed", text: "Entered step." },
    ] };
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("https://workflow.test/", (route) => route.fulfill({ contentType: "text/html", body: `
    <iframe id="builder" src="/editor" style="width:100%;height:900px"></iframe>
    <script>
      window.addEventListener("message", ({ data, source }) => {
        const reply = (value) => source.postMessage(value, "*");
        if (data.type === "workflow.ready") reply({ type: "workflow.load", workflow: ${JSON.stringify(workflow)} });
        if (data.type === "run.agents") reply({ type: "run.agents", agents: [{ id: "agent-a", label: "Agent A" }] });
        if (data.type === "run.get") reply({ type: "run.result", agentId: data.agentId, run: ${JSON.stringify(run)} });
      });
    </script>
  ` }));
  await page.route("https://workflow.test/editor", (route) => route.fulfill({
    contentType: "text/html", body: readFileSync(new URL("../preview/index.html", import.meta.url), "utf8"),
  }));
  await page.goto("https://workflow.test/");
  const frame = page.frameLocator("#builder");
  await frame.getByRole("button", { name: "Run", exact: true }).click();
  const log = frame.locator("ol.run-history > li");
  await log.first().waitFor();
  assert.deepEqual(await log.allInnerTexts(), [
    "Workflow · Started workflow.", "Work the task · Entered step.", "Check progress · Entered step.", "removed · Entered step.",
  ]);
});

test("keeps unsaved edits marked during a save and asks before deleting", { timeout: 15000 }, async (t) => {
  const workflow = createWorkflow("delete-example", "Example workflow");
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("https://workflow.test/", (route) => route.fulfill({ contentType: "text/html", body: `
    <iframe id="builder" src="/editor" style="width:100%;height:900px"></iframe>
    <script>
      window.addEventListener("message", ({ data, source }) => {
        if (data.type === "workflow.ready") source.postMessage({ type: "workflow.load", workflow: ${JSON.stringify(workflow)} }, "*");
        if (data.type === "workflow.modified") window.modified = data.modified;
        if (data.type === "workflow.save") {
          window.finishSaving = (ok = true) => source.postMessage({ type: "workflow.saved", ok, title: data.workflow.title }, "*");
        }
        if (data.type === "workflow.delete") {
          window.deleteRequest = data;
          source.postMessage({ type: "workflow.deleted", ok: true }, "*");
        }
      });
    </script>
  ` }));
  await page.route("https://workflow.test/editor", (route) => route.fulfill({
    contentType: "text/html", body: readFileSync(new URL("../preview/index.html", import.meta.url), "utf8"),
  }));
  await page.goto("https://workflow.test/");
  const frame = page.frameLocator("#builder");
  await frame.getByRole("button", { name: "Workflow settings" }).click();
  const name = frame.getByRole("textbox", { name: "Name", exact: true });
  await name.fill("First edit");
  await page.waitForFunction(() => window.modified === true);
  await frame.getByText("Save this workflow before closing to keep your edits.").waitFor();
  await frame.getByRole("button", { name: "Save workflow", exact: true }).click();
  await page.waitForFunction(() => typeof window.finishSaving === "function");
  await frame.getByRole("button", { name: "Undo", exact: true }).click();
  await frame.getByRole("heading", { name: "Example workflow", exact: true }).waitFor();
  await frame.getByText("Save this workflow before closing to keep your edits.").waitFor({ timeout: 2000 });
  assert.equal(await page.evaluate(() => window.modified), true);
  await frame.getByRole("button", { name: "Redo", exact: true }).click();
  await name.fill("Newer ");
  await name.pressSequentially("edit");
  await page.evaluate(() => window.finishSaving());
  await frame.getByText("Unsaved", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.modified), true);
  await frame.getByRole("button", { name: "Undo", exact: true }).click();
  await frame.getByRole("heading", { name: "First edit", exact: true }).waitFor();
  await page.waitForFunction(() => window.modified === false);
  await frame.getByRole("button", { name: "Redo", exact: true }).click();
  await frame.getByRole("heading", { name: "Newer edit", exact: true }).waitFor();
  await page.waitForFunction(() => window.modified === true);
  await frame.getByRole("button", { name: "Undo", exact: true }).click();
  await name.fill("Different edit");
  assert.equal(await frame.getByRole("button", { name: "Redo", exact: true }).isDisabled(), true);
  await page.evaluate(() => { window.finishSaving = undefined; });
  await frame.getByRole("button", { name: "Save workflow", exact: true }).click();
  await page.waitForFunction(() => typeof window.finishSaving === "function");
  await frame.getByRole("button", { name: "Undo", exact: true }).click();
  await frame.getByRole("heading", { name: "First edit", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.modified), true);
  await page.evaluate(() => window.finishSaving(false));
  await page.waitForFunction(() => window.modified === false);
  await frame.getByRole("button", { name: "Redo", exact: true }).click();

  const remove = frame.getByRole("button", { name: "Delete workflow", exact: true });
  await remove.click();
  const confirmation = frame.getByRole("dialog", { name: "Delete First edit?" });
  await confirmation.getByText("Unsaved edits will be discarded.").waitFor();
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  await confirmation.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => window.deleteRequest), undefined);
  await remove.click();
  await confirmation.getByRole("button", { name: "Delete workflow" }).click();
  await frame.getByRole("status").getByText("Workflow deleted. Run history was kept.").waitFor();
  assert.deepEqual(await page.evaluate(() => window.deleteRequest), { type: "workflow.delete", confirmed: true });
  await page.waitForFunction(() => window.modified === false);
});

test("previews a past version and confirms restore before replacing unsaved edits", { timeout: 15000 }, async (t) => {
  const first = createWorkflow("versioned", "First title");
  const current = { ...first, title: "Second title" };
  const revision = "a".repeat(64);
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
  await page.route("https://workflow.test/", (route) => route.fulfill({ contentType: "text/html", body: `
    <iframe id="builder" src="/editor" style="width:100%;height:880px"></iframe>
    <script>
      const first = ${JSON.stringify(first)};
      const current = ${JSON.stringify(current)};
      const stamp = (version) => ({ version, savedAt: null });
      window.addEventListener("message", ({ data, source }) => {
        const reply = (value) => source.postMessage(value, "*");
        if (data.type === "workflow.ready") reply({ type: "workflow.load", workflow: current });
        if (data.type === "versions.list") reply({ type: "versions.listed", result: { revision: ${JSON.stringify(revision)},
          versions: [{...stamp(2), title: current.title}, {...stamp(1), title: first.title}] } });
        if (data.type === "versions.get") reply({ type: "versions.detail", version: data.version,
          result: {...stamp(data.version), workflow: data.version === 1 ? first : current} });
        if (data.type === "versions.restore") {
          window.restoreRequest = data;
          reply({ type: "versions.restored", workflow: first });
        }
      });
    </script>
  ` }));
  await page.route("https://workflow.test/editor", (route) => route.fulfill({
    contentType: "text/html", body: readFileSync(new URL("../preview/index.html", import.meta.url), "utf8"),
  }));
  await page.goto("https://workflow.test/");
  const frame = page.frameLocator("#builder");
  await frame.getByRole("button", { name: "Workflow settings" }).click();
  await frame.getByRole("textbox", { name: "Name", exact: true }).fill("Draft title");
  await frame.getByRole("button", { name: "Versions", exact: true }).click();
  await frame.getByRole("button", { name: "Version 1", exact: true }).click();
  await frame.getByRole("heading", { name: "Version 1 · First title" }).waitFor();
  await frame.getByRole("button", { name: "Restore this version" }).click();
  const confirmation = frame.getByRole("region", { name: "Confirm version restore" });
  await confirmation.getByText(/Unsaved edits will be discarded/).waitFor();
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  assert.equal(await page.evaluate(() => window.restoreRequest), undefined);
  await frame.getByRole("button", { name: "Restore this version" }).click();
  await confirmation.getByRole("button", { name: "Restore version", exact: true }).click();
  await frame.getByRole("heading", { name: "First title", exact: true }).waitFor();
  assert.equal(await frame.getByRole("button", { name: "Undo", exact: true }).isDisabled(), true);
  assert.deepEqual(await page.evaluate(() => window.restoreRequest), { type: "versions.restore", version: 1, revision, confirmed: true });
});

test("keeps shortcut branches and retry returns clear of cards", { timeout: 25000 }, async (t) => {
  const workflow = createWorkflow("branch-layout", "Branch layout");
  const decision = workflow.steps.find(({ id }) => id === "decision");
  decision.outcomes[0].target = "publish";
  decision.outcomes.push(
    { id: "empty", label: "No feedback", target: "end" },
    { id: "blocked", label: "User input needed", target: "end" },
  );
  workflow.steps.find(({ id }) => id === "end").position = { x: 1140, y: 0 };
  workflow.steps.find(({ id }) => id === "retry").position = { x: 570, y: 240 };
  workflow.steps.push({
    ...stepTypes.agent.create({ id: "publish", title: "Publish approved changes", position: { x: 855, y: 0 } }),
    next: "end",
  });

  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  for (const width of [1600, 900]) {
    const page = await browser.newPage({ viewport: { width, height: 650 } });
    await page.addInitScript((definition) => {
      localStorage.setItem("paseo-workflows-preview", JSON.stringify([definition]));
    }, workflow);
    await page.goto(new URL("../preview/index.html", import.meta.url).href);
    await page.getByTestId("rf__edge-decision/blocked").locator("text").waitFor();
    await page.getByRole("button", { name: "Fit workflow" }).click();
    const layout = await page.evaluate(() => {
      const cards = [...document.querySelectorAll(".step-card")].map((card) => card.getBoundingClientRect());
      const pathsThroughCards = [...document.querySelectorAll(".react-flow__edge-path")].flatMap((path) => {
        const length = path.getTotalLength();
        const transform = path.getScreenCTM();
        for (let distance = 0; distance < length; distance += 2) {
          const { x, y } = path.getPointAtLength(distance).matrixTransform(transform);
          if (cards.some((card) => x > card.left + 1 && x < card.right - 1 && y > card.top + 1 && y < card.bottom - 1)) {
            return [path.id];
          }
        }
        return [];
      });
      const label = (id) => document.querySelector(`[data-testid="rf__edge-${id}"] text`).getBoundingClientRect();
      const shortcut = label("decision/empty");
      const blocked = label("decision/blocked");
      const retry = label("retry/next");
      const pane = document.querySelector(".react-flow").getBoundingClientRect();
      return {
        pathsThroughCards,
        separateShortcuts: shortcut.bottom < blocked.top || blocked.bottom < shortcut.top,
        labelsVisible: [shortcut, blocked, retry].every((rect) => rect.top >= pane.top && rect.bottom <= pane.bottom),
      };
    });
    assert.deepEqual(layout, { pathsThroughCards: [], separateShortcuts: true, labelsVisible: true }, `Viewport width ${width}`);
    await page.close();
  }
});

test("arranges the graph and previews a checkpoint without running an agent", { timeout: 15000 }, async (t) => {
  const workflow = createWorkflow("checkpoint-layout", "Checkpoint layout");
  const decision = workflow.steps.find(({ id }) => id === "decision");
  decision.prompt = "Check the report.";
  decision.outcomes[0].target = "consent";
  workflow.steps.push({
    ...stepTypes.checkpoint.create({ id: "consent", title: "Approve report", position: { x: 0, y: 0 } }),
    message: "Is the report ready?", approved: "end", declined: "end",
  });
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 960, height: 700 } });
  await page.addInitScript((definition) => localStorage.setItem("paseo-workflows-preview", JSON.stringify([definition])), workflow);
  await page.goto(new URL("../preview/index.html", import.meta.url).href);
  await page.getByRole("button", { name: "Auto-arrange", exact: true }).click();
  await page.getByText("Unsaved", { exact: true }).waitFor();
  const canClose = () => page.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  assert.equal(await canClose(), false);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await page.getByText("Unsaved", { exact: true }).waitFor({ state: "hidden" });
  assert.equal(await canClose(), true);
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  await page.getByText("Unsaved", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Save workflow", exact: true }).click();
  assert.equal(await canClose(), true);
  const steps = await page.evaluate(() => JSON.parse(localStorage.getItem("paseo-workflows-preview"))[0].steps);
  assert.equal(new Set(steps.map(({ position }) => JSON.stringify(position))).size, workflow.steps.length);
  const byId = new Map(steps.map(({ id, position }) => [id, position]));
  assert.equal(byId.get("retry").x, byId.get("decision").x);
  assert(byId.get("retry").y > byId.get("decision").y);
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  await page.getByRole("button", { name: "Start preview", exact: true }).click();
  await page.getByRole("button", { name: "End agent turn", exact: true }).click();
  await page.getByRole("button", { name: "Pass", exact: true }).click();
  await page.getByRole("button", { name: "Decline", exact: true }).click();
  await page.getByText("Checkpoint declined.", { exact: true }).waitFor();
  await page.getByText("Workflow complete.", { exact: true }).waitFor();
});

test("undoes a connected decision and its retry together and resets history when switching workflows", { timeout: 15000 }, async (t) => {
  const first = createWorkflow("first", "First workflow");
  first.inputSchema = { type: "object", properties: { pr: { type: "integer" } } };
  const second = createWorkflow("second", "Second workflow");
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
  await page.addInitScript((definitions) => localStorage.setItem("paseo-workflows-preview", JSON.stringify(definitions)), [first, second]);
  await page.goto(new URL("../preview/index.html", import.meta.url).href);
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  const redo = page.getByRole("button", { name: "Redo", exact: true });
  const picker = page.getByRole("combobox", { name: "Open workflow" });

  await page.getByRole("combobox", { name: "Pass destination" }).selectOption("new:decision");
  await page.getByText("7 steps", { exact: false }).waitFor();
  await undo.click();
  await page.getByText("5 steps", { exact: false }).waitFor();
  await page.getByTestId("rf__edge-decision/pass").waitFor();
  await page.getByText("Unsaved", { exact: true }).waitFor({ state: "hidden" });
  await redo.click();
  await page.getByText("7 steps", { exact: false }).waitFor();

  page.once("dialog", (dialog) => dialog.dismiss());
  await picker.selectOption("second");
  assert.equal(await picker.inputValue(), "first");
  assert.equal(await undo.isEnabled(), true);
  page.once("dialog", (dialog) => dialog.accept());
  await picker.selectOption("second");
  await page.getByRole("heading", { name: "Second workflow", exact: true }).waitFor();
  assert.equal(await undo.isDisabled(), true);
  assert.equal(await redo.isDisabled(), true);
  await picker.selectOption("first");
  await page.getByRole("heading", { name: "First workflow", exact: true }).waitFor();
  await page.getByText("5 steps", { exact: false }).waitFor();
  assert.equal(await undo.isDisabled(), true);
  assert.equal(await redo.isDisabled(), true);

  await page.getByRole("button", { name: "Workflow settings", exact: true }).click();
  const schema = page.getByRole("textbox", { name: "Schema JSON", exact: true });
  const initialSchema = await schema.inputValue();
  await schema.fill("{");
  await page.getByText("Unsaved", { exact: true }).waitFor();
  await schema.fill(initialSchema);
  await page.getByText("Unsaved", { exact: true }).waitFor({ state: "hidden", timeout: 2000 });
  assert.equal(await undo.isDisabled(), true);
});

test("pans, moves and wires steps, and deletes selections on the canvas", { timeout: 25000 }, async (t) => {
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(new URL("../preview/index.html", import.meta.url).href);
  const node = (id) => page.getByTestId(`rf__node-${id}`);
  const edge = (id) => page.getByTestId(`rf__edge-${id}`);
  const port = (id, handle) => node(id).locator(`[data-handleid='${handle}']`);
  const transform = () => page.locator(".react-flow__viewport").evaluate((element) => element.style.transform);
  const center = async (locator) => {
    const box = await locator.boundingBox();
    assert(box);
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const drop = async (output, input) => {
    const from = await center(output);
    const to = await center(input);
    await page.mouse.move(from.x + 7, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 14 });
    await page.mouse.up();
  };
  await edge("retry/next").getByText("Retry · Loop", { exact: true }).waitFor();

  const beforePan = await transform();
  const pane = await page.locator(".react-flow__pane").boundingBox();
  assert(pane);
  await page.mouse.move(pane.x + pane.width / 2, pane.y + pane.height - 55);
  await page.mouse.down();
  await page.mouse.move(pane.x + pane.width / 2 - 35, pane.y + pane.height - 85, { steps: 10 });
  await page.mouse.up();
  const panned = await transform();
  assert.notEqual(panned, beforePan);
  await page.getByRole("button", { name: "Close inspector" }).click();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await transform(), panned);

  const agent = node("agent");
  const start = await center(agent);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 40, start.y + 46, { steps: 12 });
  assert((await center(agent)).y > start.y + 35);
  assert.equal(await page.getByText("Unsaved", { exact: true }).count(), 0);
  await page.mouse.up();
  await page.getByText("Unsaved", { exact: true }).waitFor();
  await page.keyboard.press("Control+z");
  await page.getByText("Unsaved", { exact: true }).waitFor({ state: "hidden" });
  assert(Math.abs((await center(agent)).y - start.y) < 10);
  await page.keyboard.press("Control+Shift+z");
  await page.getByText("Unsaved", { exact: true }).waitFor();
  const save = page.getByRole("button", { name: "Save workflow", exact: true });
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem("paseo-workflows-preview"))[0]);
  await save.click();
  assert((await saved()).steps.find(({ id }) => id === "agent").position.y > 0);

  await drop(port("decision", "pass"), port("agent", "in"));
  const pass = edge("decision/pass");
  await pass.getByText("Pass · Loop", { exact: true }).waitFor();
  await pass.locator(".react-flow__edge-textbg").click();
  assert.match(await pass.getAttribute("class"), /\bselected\b/);
  await page.keyboard.press("Backspace");
  await pass.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await pass.getByText("Pass · Loop", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  await pass.waitFor({ state: "detached" });

  await port("agent", "next").click();
  await port("agent", "in").click();
  const loop = edge("agent/next");
  await loop.getByText("Loop", { exact: true }).waitFor();
  await save.click();
  assert.equal((await saved()).steps.find(({ id }) => id === "agent").next, "agent");

  await agent.click();
  const results = page.getByRole("textbox", { name: "Result names" });
  await results.fill("evidence");
  await results.press("Tab");
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  assert.equal(await results.inputValue(), "");
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  assert.equal(await results.inputValue(), "evidence");
  const title = page.getByRole("textbox", { name: "Step name" });
  await title.press("End");
  await title.press("Backspace");
  await agent.waitFor();
  await agent.click();
  await page.keyboard.press("Delete");
  await agent.waitFor({ state: "detached" });
  await loop.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await agent.waitFor();
  await loop.waitFor();
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  await agent.waitFor({ state: "detached" });
  await loop.waitFor({ state: "detached" });
  await node("start").click();
  await page.keyboard.press("Delete");
  await save.click();
  const workflow = await saved();
  assert.equal(workflow.steps.find(({ id }) => id === "start").next, null);
  assert.equal(workflow.steps.find(({ id }) => id === "retry").next, null);
  assert.equal(workflow.steps.find(({ id }) => id === "decision").outcomes[0].target, null);
  assert.deepEqual(errors, []);
});

test("adds a For each step, chooses its list and previews the repeated steps", { timeout: 15000 }, async (t) => {
  const workflow = createWorkflow("loop-editor", "Patch services");
  workflow.inputs = [{ name: "services", label: "Services", required: true }];
  workflow.steps.find(({ id }) => id === "decision").prompt = "Pass when the patch is verified.";
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript((definition) => localStorage.setItem("paseo-workflows-preview", JSON.stringify([definition])), workflow);
  await page.goto(new URL("../preview/index.html", import.meta.url).href);

  await page.locator("summary", { hasText: "Add step" }).click();
  await page.getByRole("button", { name: "For each", exact: true }).click();
  const inspector = page.getByLabel("Step inspector");
  await inspector.getByRole("heading", { name: "For each", exact: true }).waitFor();
  await page.getByText("Choose a list", { exact: true }).waitFor();
  const list = inspector.getByLabel("List to repeat over");
  assert.equal(await inspector.locator("datalist option").first().getAttribute("value"), "input.services");
  await list.fill("input.services");
  await page.getByText("Repeat for each item in input.services", { exact: true }).waitFor();
  await inspector.getByText(/\{\{step\.[\w-]+\.item\}\}/).waitFor();
  await page.getByRole("combobox", { name: "Each item destination" }).selectOption("step:agent");
  await page.getByRole("combobox", { name: "Done destination" }).selectOption("step:end");

  await page.getByTestId("rf__node-start").click();
  await page.getByRole("combobox", { name: "Next step" }).selectOption({ label: "For each" });
  await page.getByTestId("rf__node-decision").click();
  await page.getByRole("combobox", { name: "Pass destination" }).selectOption({ label: "For each" });
  await page.getByTestId("rf__edge-decision/pass").getByText("Pass · Loop").waitFor();

  await page.getByRole("button", { name: "Preview", exact: true }).click();
  assert.equal(await page.getByRole("list", { name: "Preflight results" }).count(), 0);
  await page.getByRole("button", { name: "Start preview", exact: true }).click();
  await page.getByText("For each · one simulated item.", { exact: true }).waitFor();
  await page.getByRole("button", { name: "End agent turn", exact: true }).click();
  await page.getByRole("button", { name: "Pass", exact: true }).click();
  await page.getByText("For each · finished the list.", { exact: true }).waitFor();
  await page.getByText("Workflow complete.", { exact: true }).waitFor();
  assert.deepEqual(errors, []);
});

test("configures a parallel For each step and shows each item's child agent during a run", { timeout: 20000 }, async (t) => {
  const workflow = createWorkflow("fan-out-editor", "Patch in parallel");
  workflow.inputs = [{ name: "services", label: "Services", required: true }];
  workflow.steps = [
    { kind: "start", id: "start", title: "Start", next: "fan" },
    { kind: "foreach", id: "fan", title: "Patch each service", items: "input.services", parallel: true, concurrency: 2, each: "patch", next: "end" },
    { kind: "delegate", id: "patch", title: "Patch", input: "Patch {{step.fan.item}}.", outputs: ["branch"], next: "fan" },
    { kind: "end", id: "end", title: "End" },
  ].map((step, i) => ({ ...step, position: { x: (i === 2 ? 1 : i === 3 ? 2 : i) * 285, y: i === 2 ? 240 : 0 } }));
  const run = { id: "fan-run", workflowId: workflow.id, title: workflow.title, agentId: "lead", stepId: "fan", status: "waiting",
    retries: {}, events: [], delegates: {
      "patch#0": { agentId: "child-api", attempt: 1, status: "completed" },
      "patch#1": { agentId: "child-billing", attempt: 2, status: "running" },
    } };
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 920 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("https://workflow.test/", (route) => route.fulfill({ contentType: "text/html", body: `
    <iframe id="builder" src="/editor" style="width:100%;height:870px;border:0"></iframe>
    <script>
      window.addEventListener("message", ({ data, source }) => {
        const reply = (value) => source.postMessage(value, "*");
        if (data.type === "workflow.ready") reply({ type: "workflow.load", workflow: ${JSON.stringify(workflow)} });
        if (data.type === "run.agents") reply({ type: "run.agents", agents: [{ id: "lead", label: "Lead session", running: false }] });
        if (data.type === "run.get") reply({ type: "run.result", agentId: data.agentId, run: ${JSON.stringify(run)} });
      });
    </script>
  ` }));
  await page.route("https://workflow.test/editor", (route) => route.fulfill({
    contentType: "text/html", body: readFileSync(new URL("../preview/index.html", import.meta.url), "utf8"),
  }));
  await page.goto("https://workflow.test/");
  const frame = page.frameLocator("#builder");
  await frame.getByTestId("rf__node-fan").click();
  const card = frame.getByTestId("rf__node-fan");
  await card.getByText("Run up to 2 items at once from input.services", { exact: true }).waitFor();
  const inspector = frame.getByLabel("Step inspector");
  assert.equal(await inspector.getByLabel("Run items in parallel").isChecked(), true);
  await inspector.getByText(/\{\{step\.fan\.results\}\}/).waitFor();
  await inspector.getByLabel("Items at once").fill("4");
  await card.getByText("Run up to 4 items at once from input.services", { exact: true }).waitFor();
  await inspector.getByLabel("Run items in parallel").uncheck();
  await card.getByText("Repeat for each item in input.services", { exact: true }).waitFor();
  assert.equal(await inspector.getByLabel("Items at once").count(), 0);
  await frame.getByRole("button", { name: "Undo", exact: true }).click();
  await frame.getByRole("button", { name: "Undo", exact: true }).click();

  await frame.getByRole("button", { name: "Run", exact: true }).click();
  await card.getByText("1 item done", { exact: true }).waitFor();
  const tasks = frame.getByRole("list", { name: "Delegated tasks" });
  await tasks.getByText("completed", { exact: false }).first().waitFor();
  assert.deepEqual(await tasks.getByRole("button").allTextContents(), ["Patch · item 1", "Patch · item 2"]);
  await tasks.getByText("running · attempt 2").waitFor();
  assert.deepEqual(errors, []);
});

test("sets the people a checkpoint asks in Slack", { timeout: 15000 }, async (t) => {
  const workflow = createWorkflow("slack-approvers", "Slack approvers");
  workflow.steps.find(({ kind }) => kind === "decision").outcomes[0].target = "consent";
  workflow.steps.push({
    ...stepTypes.checkpoint.create({ id: "consent", title: "Approve release", position: { x: 900, y: 0 } }),
    message: "Release it?", approved: "end", declined: "end",
  });
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("https://workflow.test/", (route) => route.fulfill({ contentType: "text/html", body: `
    <iframe id="builder" src="/editor" style="width:100%;height:900px"></iframe>
    <script>
      window.addEventListener("message", ({ data, source }) => {
        if (data.type === "workflow.ready") source.postMessage({ type: "workflow.load", workflow: ${JSON.stringify(workflow)} }, "*");
        if (data.type === "approvers.search") {
          const people = [
            { name: "Ada Example", email: "ada@example.com", avatar: "https://avatars.slack-edge.com/ada.png" },
            { name: "Bob Example", email: "bob@example.com" },
          ];
          const chosen = (person) => data.selected.includes(person.email);
          source.postMessage({ type: "approvers.result", requestId: data.requestId,
            error: data.query === "offline",
            result: { matches: people.filter(p => !chosen(p) && p.name.toLowerCase().includes(data.query)),
              selected: people.filter(chosen), more: false } }, "*");
        }
        if (data.type === "workflow.save") {
          window.saved = data.workflow;
          source.postMessage({ type: "workflow.saved", ok: true }, "*");
        }
      });
    </script>
  ` }));
  await page.route("https://workflow.test/editor", (route) => route.fulfill({
    contentType: "text/html", body: readFileSync(new URL("../preview/index.html", import.meta.url), "utf8"),
  }));
  await page.goto("https://workflow.test/");
  const frame = page.frameLocator("#builder");
  await frame.getByTestId("rf__node-consent").locator(".step-card").click();
  await page.route("https://avatars.slack-edge.com/**", (route) => route.abort());
  const search = frame.getByRole("combobox", { name: "Ask in Slack" });
  await search.fill("ada");
  const suggestion = frame.getByRole("option", { name: /Ada Example/ });
  await suggestion.waitFor({ timeout: 2500 });
  await suggestion.locator("span.person-avatar").waitFor();
  assert.equal(await suggestion.locator("span.person-avatar").innerText(), "A");
  await search.press("ArrowDown");
  await search.press("Enter");
  await frame.getByRole("button", { name: "Remove ada@example.com" }).waitFor();
  await search.fill("bob");
  await frame.getByRole("option", { name: /Bob Example/ }).click();
  await frame.getByRole("button", { name: "Remove ada@example.com" }).click();
  await search.fill("offline");
  await frame.getByText(/People search is unavailable/).waitFor();
  await frame.getByText("Enter emails manually", { exact: true }).click();
  const approvers = frame.getByRole("textbox", { name: "Approver emails" });
  assert.equal(await approvers.inputValue(), "bob@example.com");
  await approvers.fill("ada@example.com, not-an-email, bob@example.com,");
  assert.equal(await approvers.inputValue(), "ada@example.com, not-an-email, bob@example.com,");
  await frame.getByRole("checkbox", { name: "Require everyone" }).check();
  await frame.getByRole("button", { name: "Save workflow" }).click();
  await frame.getByRole("alert").filter({ hasText: /valid email/i }).first().waitFor({ timeout: 1500 });
  assert.equal(await page.evaluate(() => window.saved), undefined);
  await approvers.fill(Array.from({ length: 11 }, (_, i) => "person" + i + "@example.com").join(", "));
  await frame.getByRole("button", { name: "Save workflow" }).click();
  await page.waitForFunction(() => window.saved?.steps.find(({ id }) => id === "consent").approvers.length === 11);
  await approvers.fill("ada@example.com, bob@example.com,");
  await frame.getByRole("button", { name: "Save workflow" }).click();
  await page.waitForFunction(() => window.saved?.steps.find(({ id }) => id === "consent").approvers.length === 2);
  assert.deepEqual(await page.evaluate(() => window.saved.steps.find(({ id }) => id === "consent").approvers),
    ["ada@example.com", "bob@example.com"]);
  assert.equal(await page.evaluate(() => window.saved.steps.find(({ id }) => id === "consent").requireEveryone), true);
  await approvers.fill("");
  await frame.getByRole("button", { name: "Save workflow" }).click();
  await page.waitForFunction(() => window.saved.steps.find(({ id }) => id === "consent").approvers === undefined);
  assert.equal(await page.evaluate(() => window.saved.steps.find(({ id }) => id === "consent").requireEveryone), undefined);
});

test("Live Runs filters across hosts, opens the pinned step and scopes controls to one run", { timeout: 20000 }, async (t) => {
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  page.setDefaultTimeout(5500);
  const workflow = { ...createWorkflow("report", "Weekly report"), visibility: "shared" };
  const row = {
    id: "42ffea83-8ff2-4468-b447-d3ef03abf408", workflowId: workflow.id, title: workflow.title,
    agentId: "alpha", agentTitle: "Researcher", host: "Mac Studio", shared: true, local: true,
    leased: true, resumable: true, status: "waiting", state: "Running", stepId: "agent", step: "Work the task",
    updatedAt: new Date().toISOString(), progress: "Item 3 of 10",
  };
  await page.route("https://workflow.test/", (route) => route.fulfill({ contentType: "text/html", body: `
    <iframe id="builder" src="/editor" style="width:100%;height:780px;border:0"></iframe>
    <script>
      const workflow = ${JSON.stringify(workflow)}, row = ${JSON.stringify(row)};
      window.messages = [];
      window.redis = "connected";
      window.addEventListener("message", ({data, source}) => {
        messages.push(data);
        const reply = (value) => source.postMessage(value, "*");
        if (data.type === "workflow.ready") reply({ type: "workflow.live" });
        if (data.type === "live.list") reply({ type: "live.result", request: data.request, result: {
          redis, workflow: data.runId === row.id ? workflow : undefined,
          runs: redis === "offline" ? [] : [row, { ...row, title: "Deploy", id: crypto.randomUUID(), host: "Remote",
            local: false, leased: false, state: "Interrupted" }],
        } });
        if (data.type === "run.agents") reply({ type: "run.agents", agents: [{ id: "alpha", label: "Researcher", running: true }] });
        if (data.type === "run.get") reply({ type: "run.result", agentId: row.agentId, run: {
          id: row.id, workflowId: row.workflowId, title: row.title, agentId: row.agentId, stepId: row.stepId,
          retries: {}, events: [], status: "waiting", handoff: "available",
        } });
      });
    </script>` }));
  await page.route("https://workflow.test/editor", (route) => route.fulfill({
    contentType: "text/html", body: readFileSync(new URL("../preview/index.html", import.meta.url), "utf8"),
  }));
  await page.goto("https://workflow.test/");
  const frame = page.frameLocator("#builder");
  await frame.getByText("Item 3 of 10").first().waitFor();
  const rows = frame.locator(".live-row");
  assert.equal(await rows.count(), 2);
  await frame.getByRole("button", { name: /Needs attention/ }).click();
  assert.equal(await rows.count(), 1);
  assert.match(await rows.innerText(), /Remote/);
  await frame.getByRole("button", { name: /All 2/ }).click();
  await frame.getByLabel("Search runs").fill("studio");
  assert.equal(await rows.count(), 1);
  await rows.click();
  await frame.locator(".step-card.selected").getByText("Work the task").waitFor();
  await frame.getByText("Pause and hand off").waitFor();
  assert.equal(await frame.getByText("Start workflow").count(), 0);
  assert.equal(await page.evaluate(() => messages.some((m) => ["run.start", "run.resume", "run.checkpoint", "run.handoff"].includes(m.type))), false);
  await frame.getByText("Pause and hand off").click();
  await page.waitForFunction(() => messages.some((m) => m.type === "run.handoff" && m.pause));
  assert.equal(await page.evaluate(() => messages.find((m) => m.type === "run.handoff").runId), row.id);
  await frame.getByRole("button", { name: /Live Runs/ }).click();
  await page.evaluate(() => { window.redis = "offline"; });
  await frame.getByText(/Shared runs are unavailable/).waitFor();
  assert.equal(await rows.count(), 0);
});
