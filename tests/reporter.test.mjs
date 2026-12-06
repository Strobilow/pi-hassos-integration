import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { after, test } from "node:test";

const home = await mkdtemp(join(tmpdir(), "pi-session-"));
const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
const previousHome = process.env[homeKey];
process.env[homeKey] = home;
const { default: extension } = await import("../extensions/home-assistant.ts");
if (previousHome === undefined) delete process.env[homeKey];
else process.env[homeKey] = previousHome;
const config = join(home, ".pi", "agent");
await mkdir(config, { recursive: true });
const webhookUrl = `http://homeassistant.local:8123/api/webhook/${"a".repeat(64)}`;
await writeFile(join(config, "pi-session.json"), JSON.stringify({ webhookUrl }));

const inheritedChildFlag = process.env.PI_SUBAGENT_CHILD;
delete process.env.PI_SUBAGENT_CHILD;
after(() => {
  if (inheritedChildFlag !== undefined) process.env.PI_SUBAGENT_CHILD = inheritedChildFlag;
  return rm(home, { recursive: true, force: true });
});

function load({ id = "test", entries = [], streamSimple, model = {}, hasUI = true, tools = [] } = {}) {
  const hooks = {};
  const commands = {};
  const warnings = [];
  const bus = new EventEmitter();
  const ctx = {
    isIdle: () => true,
    hasUI,
    ui: { notify: (message) => warnings.push(message) },
    sessionManager: { getSessionId: () => id, getEntries: () => entries },
    model,
    modelRegistry: { streamSimple },
  };
  extension({
    on: (name, fn) => (hooks[name] = fn),
    registerCommand: (name, command) => (commands[name] = command.handler),
    getAllTools: () => tools,
    events: {
      on(name, fn) { bus.on(name, fn); return () => bus.off(name, fn); },
      emit: bus.emit.bind(bus),
    },
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
  });
  return { bus, commands, hooks, warnings, ctx, start: () => hooks.session_start({}, ctx) };
}

const ack = (status) => Response.json({ status });
const titleEntry = (sessionId, title) => ({
  type: "custom", customType: "pi-home-assistant-title", data: { sessionId, ...(title ? { title } : {}) },
});

test("coalesces reports, keeps retries busy, and retains pairing on restart", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const states = [];
  let finish;
  let hold = true;
  let available = true;
  let inFlight = 0;
  const reporterIds = new Set();
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url.href, webhookUrl);
    assert.equal(init.redirect, "error");
    assert.equal(init.method, "POST");
    assert.equal(++inFlight, 1);
    const { status, reporter_id } = JSON.parse(init.body);
    states.push(status);
    reporterIds.add(reporter_id);
    try {
      if (hold) await new Promise((resolve) => (finish = resolve));
      return available ? ack(status) : new Response("");
    } finally {
      --inFlight;
    }
  });

  const first = load();
  assert.deepEqual(states, []); // CLI invocations without a session do nothing.
  await first.start();
  first.hooks.before_agent_start();
  first.hooks.agent_settled();
  first.hooks.before_agent_start();
  assert.equal(first.hooks.agent_end, undefined);
  assert.deepEqual(states, ["idle"]);
  hold = false;
  finish();
  await setImmediate();
  assert.deepEqual(states, ["idle", "busy"]);

  available = false;
  t.mock.timers.tick(30_000);
  await setImmediate();
  t.mock.timers.tick(30_000);
  await setImmediate();
  assert.deepEqual(states, ["idle", "busy", "busy", "busy"]);
  assert.equal(first.warnings.length, 1);
  assert.ok(!first.warnings[0].includes(webhookUrl));
  first.hooks.agent_settled({ aborted: true });
  await setImmediate();
  available = true;
  t.mock.timers.tick(30_000);
  await setImmediate();
  assert.deepEqual(states.slice(-2), ["idle", "idle"]);

  await first.hooks.session_shutdown({ reason: "reload" });
  t.mock.timers.tick(30_000);
  await setImmediate();
  assert.equal(states.length, 6);
  for (const reason of ["new", "resume", "fork", "quit"]) {
    const next = load({ id: reason });
    const start = states.length;
    await next.start();
    await next.hooks.session_shutdown({ reason });
    assert.deepEqual(states.slice(start), reason === "quit" ? ["idle", "offline"] : ["idle"]);
  }
  assert.equal(reporterIds.size, 1);
  assert.match([...reporterIds][0], /^[0-9a-f-]{36}$/);
});

test("reports waiting on foreground and background subagents, then returns to ready", async (t) => {
  const reports = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const { status, activity } = JSON.parse(init.body);
    reports.push([status, activity]);
    return ack(status);
  });
  const { bus, hooks, start } = load();
  await start();
  try {
    hooks.before_agent_start();
    hooks.tool_execution_start({ toolCallId: "child", toolName: "subagent", args: { async: false } });
    await setImmediate();
    assert.deepEqual(reports.at(-1), ["busy", "subagent_wait"]);
    hooks.tool_execution_end({ toolCallId: "child" });
    await setImmediate();
    assert.deepEqual(reports.at(-1), ["busy", "thinking"]);

    async function updateFleet(event, totalActive) {
      const request = once(bus, "subagents:rpc:v1:request");
      bus.emit(event);
      const [{ requestId, method }] = await request;
      assert.equal(method, "status");
      bus.emit(`subagents:rpc:v1:reply:${requestId}`, { success: true, data: { fleet: { totalActive } } });
      await setImmediate();
    }
    await updateFleet("subagent:async-started", 2);
    assert.deepEqual(reports.at(-1), ["busy", "thinking"]);
    hooks.agent_settled();
    await setImmediate();
    assert.deepEqual(reports.at(-1), ["busy", "subagent_wait"]);
    await updateFleet("subagent:async-complete", 1);
    assert.deepEqual(reports.at(-1), ["busy", "subagent_wait"]);
    await updateFleet("subagent:async-complete", 0);
    assert.deepEqual(reports.at(-1), ["idle", "idle"]);
  } finally {
    await hooks.session_shutdown({ reason: "quit" });
  }
  assert.equal(bus.listenerCount("subagent:jobs-changed"), 0);
});

test("names with the selected model once, restores a title, and discards late results", async (t) => {
  await writeFile(join(config, "pi-session.json"), JSON.stringify({ webhookUrl, generateTitles: true }));
  const reports = [];
  const entries = [];
  const prompt = { messageType: "user", prompt: "Check the permissions" };
  let requests = 0;
  let done;
  let signal;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const report = JSON.parse(init.body);
    reports.push(report);
    return ack(report.status);
  });
  const streamSimple = (model, context, options) => {
    assert.equal(model, first.ctx.model);
    assert.equal(context.messages[0].content, prompt.prompt);
    assert.equal(options.maxTokens, 48);
    assert.equal(options.reasoning, undefined);
    assert.equal(options.onPayload, undefined);
    requests++;
    signal = options.signal;
    return { result: () => new Promise((resolve) => (done = resolve)) };
  };
  const first = load({ id: "old", entries, streamSimple });
  await first.start();
  first.hooks.before_agent_start(prompt, first.ctx);
  first.hooks.before_agent_start(prompt, first.ctx);
  await setImmediate();
  assert.equal(reports.at(-1).activity, "thinking");
  first.hooks.tool_execution_start({ toolCallId: "tool", toolName: "bash" });
  await setImmediate();
  assert.equal(reports.at(-1).activity, "command");
  first.hooks.ui_prompt_start();
  await setImmediate();
  assert.equal(reports.at(-1).activity, "approval");
  done({ content: [{ type: "text", text: "Review access permissions" }] });
  await setImmediate();
  assert.equal(reports.at(-1).title, "Review access permissions");
  assert.equal(requests, 1);
  await first.hooks.session_shutdown({ reason: "resume" });

  const resumed = load({ id: "old", entries, streamSimple });
  await resumed.start();
  assert.equal(reports.at(-1).title, "Review access permissions");
  resumed.hooks.before_agent_start(prompt, resumed.ctx);
  assert.equal(requests, 1);
  await resumed.hooks.session_shutdown({ reason: "new" });

  const next = load({ id: "new", entries, streamSimple: (_model, _context, options) => {
    signal = options.signal;
    return { result: () => new Promise((resolve) => (done = resolve)) };
  } });
  await next.start();
  assert.equal(reports.at(-1).title, undefined);
  next.hooks.before_agent_start(prompt, next.ctx);
  await next.hooks.session_shutdown({ reason: "new" });
  assert.ok(signal.aborted);
  const count = reports.length;
  done({ content: [{ type: "text", text: "This should be ignored" }] });
  await setImmediate();
  assert.equal(reports.length, count);
  assert.deepEqual(entries, [titleEntry("old", "Review access permissions")]);
});

test("pi-subagents SDK and detached children keep independent anonymous rows with titles on or off", async (t) => {
  const rows = new Map();
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const { reporter_id, ...report } = JSON.parse(init.body);
    assert.match(reporter_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    if (report.status === "offline") rows.delete(reporter_id);
    else rows.set(reporter_id, report);
    return ack(report.status);
  });
  const previous = process.env.PI_SUBAGENT_CHILD;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = previous;
  });
  const contactSupervisor = (path) => ({ name: "contact_supervisor", sourceInfo: { path } });
  const labels = [];
  for (const generateTitles of [false, true]) {
    delete process.env.PI_SUBAGENT_CHILD;
    await writeFile(join(config, "pi-session.json"), JSON.stringify({ webhookUrl, generateTitles }));
    const parent = load({
      hasUI: false, tools: [contactSupervisor("/packages/pi-subagents/bundle/index.js")],
      entries: [titleEntry("test", "Review access permissions")],
    });
    let requests = 0;
    const loadChild = (id, tools) => load({
      id, hasUI: false, tools, entries: [titleEntry(id, "Private delegated task")],
      streamSimple: () => { ++requests; },
    });
    const foreground = loadChild("foreground-session", [contactSupervisor("<inline:pi-subagents:prompt-runtime>")]);
    const detached = loadChild("detached-session", []);
    for (const reporter of [parent, foreground, detached]) {
      t.after(() => reporter.hooks.session_shutdown({ reason: "quit" }));
    }
    await parent.start();
    const [parentId] = rows.keys();
    assert.equal(rows.get(parentId).title, generateTitles ? "Review access permissions" : undefined);
    await foreground.start();
    const [, foregroundId] = rows.keys();
    process.env.PI_SUBAGENT_CHILD = "1";
    await detached.start();
    delete process.env.PI_SUBAGENT_CHILD;
    const [, , detachedId] = rows.keys();
    assert.equal(rows.size, 3);

    const childLabels = [foregroundId, detachedId].map((id) => rows.get(id).title);
    for (const label of childLabels) assert.match(label, /^Subagent \d{1,8}$/);
    assert.notEqual(...childLabels);
    labels.push(childLabels);
    for (const child of [foreground, detached]) {
      child.hooks.before_agent_start({ messageType: "user", prompt: "Private role and task name" }, child.ctx);
    }
    await setImmediate();
    assert.equal(requests, 0);
    assert.equal(rows.get(foregroundId).status, "busy");
    assert.equal(rows.get(detachedId).status, "busy");
    assert.equal(rows.get(parentId).status, "idle");

    // If Pi hides every child tool, the unmarked runtime still cannot take the active parent row.
    const unmarked = load({ id: "unmarked-session", hasUI: false });
    t.after(() => unmarked.hooks.session_shutdown({ reason: "quit" }));
    await unmarked.start();
    const [, , , unmarkedId] = rows.keys();
    assert.equal(rows.size, 4);
    assert.equal(rows.get(unmarkedId).title, undefined);
    await unmarked.hooks.session_shutdown({ reason: "quit" });
    assert.deepEqual([...rows.keys()], [parentId, foregroundId, detachedId]);
    await foreground.hooks.session_shutdown({ reason: "quit" });
    assert.deepEqual([...rows.keys()], [parentId, detachedId]);
    await detached.hooks.session_shutdown({ reason: "quit" });
    assert.deepEqual([...rows.keys()], [parentId]);
    await parent.hooks.session_shutdown({ reason: "quit" });
    assert.equal(rows.size, 0);
  }
  assert.deepEqual(labels[0], labels[1]);
});

test("recovers a legacy title attempt using SubQ Savant's Chat Completions wire contract", async (t) => {
  await writeFile(join(config, "pi-session.json"), JSON.stringify({ webhookUrl, generateTitles: true }));
  const reports = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const report = JSON.parse(init.body);
    reports.push(report);
    return ack(report.status);
  });
  const model = { provider: "subq", api: "openai-completions", id: "subq-savant-1.4",
    baseUrl: "https://api.subq.ai/v1", reasoning: true, maxTokens: 32_768 };
  const entries = [titleEntry("savant")];
  const requests = [];
  const streamSimple = (selected, context, options) => ({
    async result() {
      // Pi 1.8 defaults unknown OpenAI-compatible hosts to max_completion_tokens.
      const payload = { model: selected.id, max_completion_tokens: options.maxTokens,
        reasoning_effort: options.reasoning, messages: context.messages };
      const body = await options.onPayload?.(payload, selected) ?? payload;
      requests.push({ selected, body });
      // docs.subq.ai/markdown/endpoints/chat-completions-api.md: reasoning is mandatory,
      // counts against max_tokens, and can exhaust the cap before emitting content.
      if ("max_completion_tokens" in body || body.reasoning_effort === "none" || (body.temperature ?? 1) !== 1) {
        return { stopReason: "error", content: [] };
      }
      const content = [{ type: "thinking", thinking: "Private reasoning" }];
      if (body.reasoning_effort !== "low" || !(body.max_tokens > 16_000)) return { stopReason: "length", content };
      return { stopReason: "stop", content: [...content,
        { type: "text", text: "Review " }, { type: "text", text: "deployment readiness" },
      ] };
    },
  });
  const first = load({ id: "savant", entries, model, streamSimple });
  t.after(() => first.hooks.session_shutdown({ reason: "quit" }));
  await first.start();
  assert.equal(reports.at(-1).title, undefined);
  const prompt = { messageType: "user", prompt: "x".repeat(1600) + "Excluded prompt tail" };
  first.hooks.before_agent_start({ ...prompt, messageType: "followUp" }, first.ctx);
  assert.equal(requests.length, 0);
  first.hooks.before_agent_start(prompt, first.ctx);
  first.hooks.before_agent_start(prompt, first.ctx);
  await setImmediate();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].selected, model);
  assert.deepEqual(requests[0].body.messages.map(({ role, content }) => [role, content]), [["user", "x".repeat(1600)]]);
  assert.equal(reports.at(-1).title, "Review deployment readiness");
  assert.deepEqual(entries, [titleEntry("savant"), titleEntry("savant", "Review deployment readiness")]);
  await first.hooks.session_shutdown({ reason: "resume" });

  const resumed = load({ id: "savant", entries, model, streamSimple });
  t.after(() => resumed.hooks.session_shutdown({ reason: "quit" }));
  await resumed.start();
  assert.equal(reports.at(-1).title, "Review deployment readiness");
  resumed.hooks.before_agent_start(prompt, resumed.ctx);
  await setImmediate();
  assert.equal(requests.length, 1);
});

test("setup preserves existing pairing on invalid input or cancellation", async () => {
  const file = join(config, "pi-session.json");
  const original = await readFile(file, "utf8");
  const { commands, warnings, ctx } = load();
  const setup = commands["pi-session-setup"];
  ctx.reload = () => assert.fail("cancelled or invalid setup must not reload");
  ctx.ui.input = async () => "https://example.com/not-a-webhook";
  ctx.ui.select = () => assert.fail("invalid webhook must not reach title selection");
  await setup("", ctx);
  assert.match(warnings.at(-1), /full HTTP\(S\) webhook URL/);
  assert.equal(await readFile(file, "utf8"), original);
  ctx.ui.input = async () => webhookUrl;
  ctx.ui.select = async () => undefined;
  await setup("", ctx);
  assert.equal(await readFile(file, "utf8"), original);
});
