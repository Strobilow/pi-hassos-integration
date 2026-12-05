import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Status = "idle" | "busy" | "offline";
const HEARTBEAT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 2_000;
const CONFIG_PATH = join(homedir(), ".pi", "agent", "pi-session.json");
const REPORTER_KEY = Symbol.for("pi-session.reporter-id");

async function readEndpoint(): Promise<URL> {
  const { webhookUrl } = JSON.parse(await readFile(CONFIG_PATH, "utf8"));
  if (typeof webhookUrl !== "string") throw new Error("Missing webhookUrl");
  const url = new URL(webhookUrl);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username || url.password || url.search || url.hash ||
    !/^\/api\/webhook\/[a-f0-9]{64}$/.test(url.pathname)
  ) throw new Error("Invalid webhook URL");
  return url;
}

export default function (pi: ExtensionAPI) {
  // Pi replaces the extension runtime on /reload, /new and /resume, not the process.
  const runtime = process as typeof process & { [REPORTER_KEY]?: string };
  const reporterId = (runtime[REPORTER_KEY] ??= randomUUID());
  let endpoint: URL | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let status: Status = "idle";
  let pending: Status | undefined;
  let sending: Promise<void> | undefined;
  let warn: (() => void) | undefined;
  let deliveryFailed = false;

  async function send(url: URL, status: Status) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status, reporter_id: reporterId }),
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("Report rejected");
      }
      if ((await response.json()).status !== status) throw new Error("Not acknowledged");
      deliveryFailed = false;
    } catch {
      // Presence is best-effort. The next heartbeat sends the latest state.
      if (!deliveryFailed && endpoint) warn?.();
      deliveryFailed = true;
    }
  }

  function publish() {
    const url = endpoint;
    if (!url) return;
    pending = status;
    sending ??= (async () => {
      while (pending !== undefined) {
        const next = pending;
        pending = undefined;
        await send(url, next);
      }
      sending = undefined;
    })();
  }

  function update(next: Status) {
    if (status === next) return;
    status = next;
    publish();
  }

  pi.on("session_start", async (_event, ctx) => {
    try {
      endpoint = await readEndpoint();
    } catch {
      if (ctx.hasUI) ctx.ui.notify(`Pi Session: configure webhookUrl in ${CONFIG_PATH}`, "warning");
      return;
    }
    warn = ctx.hasUI
      ? () => ctx.ui.notify("Pi Session: Home Assistant did not acknowledge the report", "warning")
      : undefined;
    status = ctx.isIdle() ? "idle" : "busy";
    publish();
    heartbeat = setInterval(publish, HEARTBEAT_MS);
    heartbeat.unref();
  });
  pi.on("before_agent_start", () => update("busy"));
  pi.on("agent_settled", () => update("idle"));
  pi.on("session_shutdown", async (event) => {
    clearInterval(heartbeat);
    const url = endpoint;
    endpoint = undefined;
    pending = undefined;
    // Let the last in-flight request finish before the next runtime reports.
    await sending;
    if (url && event.reason === "quit") await send(url, "offline");
  });
}
