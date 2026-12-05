import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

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

function load() {
  const hooks = {};
  const warnings = [];
  extension({ on: (name, fn) => (hooks[name] = fn) });
  return {
    hooks,
    warnings,
    start: () => hooks.session_start({}, {
      isIdle: () => true,
      hasUI: true,
      ui: { notify: (message) => warnings.push(message) },
    }),
  };
}

const ack = (status) => Response.json({ status });

test("coalesces reports, keeps retries busy, and retains pairing on restart", async (t) => {
  t.after(() => rm(home, { recursive: true, force: true }));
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
