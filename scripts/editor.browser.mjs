import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { chromium } from "playwright";
import { createWorkflow, stepTypes } from "../shared/workflow.ts";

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

test("edits input and output schemas and sends typed values from the start form", { timeout: 18000 }, async (t) => {
  const workflow = createWorkflow("typed-inputs", "Typed inputs");
  workflow.steps.find(({ kind }) => kind === "decision").prompt = "Check the review.";
  const schema = {
    type: "object", required: ["pr", "publish"],
    properties: { pr: { type: "integer", title: "Pull request" }, publish: { type: "boolean", title: "Publish" },
      paths: { type: "array", title: "Paths", items: { type: "string" } } },
  };
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage();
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
        if (data.type === "run.start") window.started = data.options;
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
  await frame.getByRole("button", { name: "Run", exact: true }).click();
  const agent = frame.getByRole("combobox", { name: "Agent" });
  await agent.locator("option", { hasText: "Agent A" }).waitFor({ state: "attached" });
  assert.equal(await agent.locator("option:checked").textContent(),
    "Agent A · pr-review-sandbox (feat/refunds)");
  const start = frame.getByRole("button", { name: "Start workflow" });
  assert.equal(await start.isDisabled(), true);
  await frame.getByRole("spinbutton", { name: "Pull request" }).fill("2923");
  await frame.getByRole("combobox", { name: "Publish" }).selectOption("false");
  await frame.getByRole("textbox", { name: "Paths" }).fill('["src","tests"]');
  await start.click();
  await page.waitForFunction(() => window.started);
  assert.deepEqual(await page.evaluate(() => window.started.inputs), { pr: 2923, publish: false, paths: ["src", "tests"] });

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
