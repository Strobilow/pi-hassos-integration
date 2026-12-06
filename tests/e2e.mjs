// Run against a fresh, disposable Home Assistant container with Pi Session installed.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const [container, cli, base = "http://127.0.0.1:18123"] = process.argv.slice(2);
assert.ok(container && cli, "Usage: node tests/e2e.mjs CONTAINER PI_CLI_JS [HA_URL]");
const client = `${base}/`;
let token;
let child;
let busyChild;
let reply;
let failOnce = false;
let attempts = 0;
const home = await mkdtemp(join(tmpdir(), "pi-session-e2e-"));
const mock = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const naming = body.includes("Give this task a generic");
  if (!naming) ++attempts;
  if (failOnce && !naming) {
    failOnce = false;
    res.writeHead(429, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Rate limit reached", type: "rate_limit_error" } }));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.flushHeaders();
  const complete = (content) => {
    const chunk = { id: "mock", object: "chat.completion.chunk", model: "mock", choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] };
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  };
  if (naming) complete("Review project changes");
  else reply = () => { complete("Done"); reply = undefined; };
});
await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));

async function json(path, data, form = false) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (data !== undefined) headers["content-type"] = form ? "application/x-www-form-urlencoded" : "application/json";
  const response = await fetch(`${base}${path}`, {
    method: data === undefined ? "GET" : "POST", headers,
    body: data === undefined ? undefined : form ? new URLSearchParams(data) : JSON.stringify(data),
    signal: AbortSignal.timeout(3_000),
  });
  assert.ok(response.ok, `${path}: ${response.status}`);
  return response.json();
}

async function until(check, label, timeout = 8_000) {
  const deadline = Date.now() + timeout;
  let error;
  do {
    try { if (await check()) return; } catch (e) { error = e; }
    await sleep(100);
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${label}`, { cause: error });
}
const entity = () => json("/api/states/sensor.pi_session");
const state = async () => (await entity()).state;
const sessions = async () => (await entity()).attributes.sessions;
const expectState = (expected, timeout) => until(async () => await state() === expected, expected, timeout);
let responses;
function launch(setupWebhook) {
  child = spawn(process.execPath, [resolve(cli), "--mode", "rpc", "--no-session", "--no-extensions",
    "--no-mcp", "--offline", "--no-skills", "--no-approve", "--agent-dir", home,
    "-e", resolve("extensions/home-assistant.ts"), "-e", join(home, "mock.ts"), "--model", "test/mock"], {
    cwd: home, env: { ...process.env, [process.platform === "win32" ? "USERPROFILE" : "HOME"]: home },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const mailbox = (responses = new Map());
  const reporter = child;
  createInterface({ input: reporter.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    if (message.type === "response") mailbox.set(message.id, message);
    if (setupWebhook && message.type === "extension_ui_request") {
      const value = message.method === "input" ? setupWebhook
        : message.method === "select" ? message.options.find((item) => item.startsWith("On —")) : undefined;
      if (value) reporter.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: message.id, value })}\n`);
    }
  });
}
function send(type, extra = {}) {
  const id = randomUUID();
  child.stdin.write(`${JSON.stringify({ id, type, ...extra })}\n`);
  return id;
}
async function acknowledged(id) {
  await until(() => responses.has(id), "Pi RPC acknowledgement");
  const response = responses.get(id);
  assert.ok(response.success, response.error);
  return response.data;
}
async function stop(force = false, reporter = child) {
  if (reporter === child) child = undefined;
  if (reporter === busyChild) busyChild = undefined;
  if (reporter.exitCode !== null || reporter.signalCode !== null) return;
  const exit = new Promise((resolve) => reporter.once("exit", resolve));
  if (force) reporter.kill("SIGKILL");
  else reporter.stdin.end();
  await exit;
}

try {
  await until(() => json("/api/onboarding"), "HA onboarding", 60_000);
  const { auth_code } = await json("/api/onboarding/users", {
    client_id: client, name: "Test Owner", username: "testowner", password: randomUUID(), language: "en",
  });
  ({ access_token: token } = await json("/auth/token", { client_id: client, grant_type: "authorization_code", code: auth_code }, true));
  const pairing = await json("/api/config/config_entries/flow", { handler: "pi_session" });
  assert.equal(pairing.step_id, "pair");
  const path = new URL(pairing.description_placeholders.endpoint).pathname;
  const entry = await json(`/api/config/config_entries/flow/${pairing.flow_id}`, {});
  assert.equal(entry.type, "create_entry");
  assert.equal((await json("/api/config/config_entries/flow", { handler: "pi_session" })).reason, "already_configured");
  await expectState("unknown");
  await json(path, { status: "idle" });
  await expectState("idle");
  const reporter_id = randomUUID();
  await json(path, { reporter_id, status: "busy", activity: "subagent_wait" });
  await expectState("busy");
  assert.ok((await sessions()).some(({ activity }) => activity === "Waiting for the subagent to finish"));
  await json(path, { reporter_id, status: "offline" });
  await json(path, { status: "offline" });
  await expectState("offline");
  const configPath = join(home, ".pi", "agent", "pi-session.json");
  await assert.rejects(readFile(configPath), { code: "ENOENT" });
  await writeFile(join(home, "mock.ts"), `export default (pi) => pi.registerProvider("test", {
    baseUrl: "http://127.0.0.1:${mock.address().port}/v1", api: "openai-completions", apiKey: "dummy",
    models: [{ id: "mock", name: "Mock", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 1000 }]
  });`);

  launch(base + path);
  await acknowledged(send("prompt", { message: "/pi-session-setup" }));
  await expectState("idle");
  assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), { webhookUrl: base + path, generateTitles: true });
  assert.equal(attempts, 0, "pairing is an extension command, not a model prompt");
  console.log("PASS: new Pi setup creates the JSON and starts reporting without manual edits");
  failOnce = true;
  send("prompt", { message: "Reply briefly" });
  await expectState("busy");
  await until(() => reply && attempts >= 2, "provider retry", 25_000);
  await until(async () => (await sessions())[0]?.title === "Review project changes", "automatic title");
  assert.deepEqual(await sessions(), [{ title: "Review project changes", status: "busy", activity: "Thinking" }]);
  reply();
  await expectState("idle");
  send("prompt", { message: "Start a run with queued work" });
  await expectState("busy");
  await until(() => reply, "mock provider request");
  const busySince = (await json("/api/states/sensor.pi_session")).last_changed;
  await acknowledged(send("follow_up", { message: "Follow up when done" }));
  reply();
  await until(() => reply, "queued provider request");
  assert.equal((await json("/api/states/sensor.pi_session")).last_changed, busySince);
  reply();
  await expectState("idle");
  send("prompt", { message: "Wait" });
  await expectState("busy");
  await until(() => reply, "mock provider request");
  send("abort");
  await expectState("idle");
  reply = undefined;
  const change = (await json("/api/states/sensor.pi_session")).last_changed;
  await acknowledged(send("new_session"));
  await until(async () => (await sessions())[0]?.title.startsWith("Session "), "new session clears the title");
  assert.equal((await entity()).last_changed, change);
  await stop();
  await expectState("offline"); // A session replacement must not leave the old reporter behind.
  console.log("PASS: native config flow, legacy reports, retry, queued work, completion, cancellation, and session replacement");

  launch();
  await expectState("idle");
  send("prompt", { message: "Stay busy during HA restart" });
  await expectState("busy");
  await until(() => reply, "mock provider request");
  execFileSync("docker", ["restart", container], { stdio: "ignore" });
  await expectState("unknown", 25_000);
  await expectState("busy", 40_000);
  reply();
  await expectState("idle");
  await stop();
  await expectState("offline");
  console.log("PASS: HA restart recovers current busy state, and clean Pi exit reports offline");

  launch();
  await expectState("idle");
  send("prompt", { message: "Stay busy while another Pi process opens" });
  await expectState("busy");
  await until(() => reply, "mock provider request");
  busyChild = child;
  launch();
  await acknowledged(send("get_state"));
  await stop();
  assert.equal(await state(), "busy", "an idle reporter's clean exit must not hide a busy reporter");
  launch();
  await acknowledged(send("get_state"));
  await stop(true, busyChild);
  await sleep(45_000);
  assert.equal(await state(), "busy", "an idle reporter's heartbeat must not hide an unexpired busy reporter");
  assert.deepEqual((await sessions()).map(({ status }) => status).sort(), ["busy", "idle"]);
  for (const body of ["{", "{}", '{"status":"unknown"}', '{"status":[]}', '{"status":"busy","extra":true}', '{"status":"offline","reporter_id":null}', '{"status":"busy","reporter_id":"not-an-id"}']) {
    const response = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body });
    assert.equal(response.status, 400);
    assert.equal(await state(), "busy");
  }
  await expectState("idle", 50_000);
  assert.equal((await sessions()).length, 1);
  await stop();
  await expectState("offline");
  assert.deepEqual(await sessions(), []);
  const historyStart = new Date(Date.now() - 10 * 60_000).toISOString();
  await until(async () => {
    const history = (await json(`/api/history/period/${historyStart}?filter_entity_id=sensor.pi_session`)).flat();
    if (!history.some((entry) => entry.state === "busy")) return false;
    assert.ok(history.every((entry) => !entry.attributes?.sessions), "live sessions must not enter history");
    return true;
  }, "aggregate Recorder history without live session attributes");
  launch();
  await expectState("idle");
  await stop();
  await expectState("offline");
  console.log("PASS: concurrent reporters aggregate independently through heartbeats, quits, crash expiry, and restart");
} finally {
  if (child) await stop(true);
  if (busyChild) await stop(true, busyChild);
  mock.closeAllConnections();
  mock.close();
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
