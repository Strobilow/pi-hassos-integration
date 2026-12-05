import assert from "node:assert/strict";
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

after(() => rm(home, { recursive: true, force: true }));

function load({ id = "test", entries = [], streamSimple } = {}) {
  const hooks = {};
  const commands = {};
  const warnings = [];
  const ctx = {
    isIdle: () => true,
    hasUI: true,
    ui: { notify: (message) => warnings.push(message) },
    sessionManager: { getSessionId: () => id, getEntries: () => entries },
    model: {},
    modelRegistry: { streamSimple },
  };
  extension({
    on: (name, fn) => (hooks[name] = fn),
    registerCommand: (name, command) => (commands[name] = command.handler),
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
  });
  return { commands, hooks, warnings, ctx, start: () => hooks.session_start({}, ctx) };
}

const ack = (status) => Response.json({ status });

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
    const next = load();
    const start = states.length;
    await next.start();
    await next.hooks.session_shutdown({ reason });
    assert.deepEqual(states.slice(start), reason === "quit" ? ["idle", "offline"] : ["idle"]);
  }
  assert.equal(reporterIds.size, 1);
  assert.match([...reporterIds][0], /^[0-9a-f-]{36}$/);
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
