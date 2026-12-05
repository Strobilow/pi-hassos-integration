import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Status = "idle" | "busy" | "offline";
type Activity = "idle" | "thinking" | "approval" | "command" | "editing" | "reading" | "tool";
type Report = { status: Status; activity?: Activity; title?: string };
const TITLE_ENTRY = "pi-home-assistant-title";
const HEARTBEAT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 2_000;
const CONFIG_PATH = join(homedir(), ".pi", "agent", "pi-session.json");
const REPORTER_KEY = Symbol.for("pi-session.reporter-id");

async function readConfig() {
  const { webhookUrl, generateTitles } = JSON.parse(await readFile(CONFIG_PATH, "utf8"));
  if (typeof webhookUrl !== "string") throw new Error("Missing webhookUrl");
  const url = new URL(webhookUrl);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username || url.password || url.search || url.hash ||
    !/^\/api\/webhook\/[a-f0-9]{64}$/.test(url.pathname)
  ) throw new Error("Invalid webhook URL");
  return { url, generateTitles: generateTitles === true };
}

export default function (pi: ExtensionAPI) {
  // Pi replaces the extension runtime on /reload, /new and /resume, not the process.
  const runtime = process as typeof process & { [REPORTER_KEY]?: string };
  const reporterId = (runtime[REPORTER_KEY] ??= randomUUID());
  let endpoint: URL | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let status: Status = "idle";
  let activity: Activity = "idle";
  let waiting = false;
  const tools = new Map<string, Activity>();
  let title: string | undefined;
  let titleAttempted = false;
  let generateTitles = false;
  const titleLifetime = new AbortController();
  let pending: Report | undefined;
  let sending: Promise<void> | undefined;
  let warn: (() => void) | undefined;
  let deliveryFailed = false;

  async function send(url: URL, report: Report) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...report, reporter_id: reporterId }),
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("Report rejected");
      }
      if ((await response.json()).status !== report.status) throw new Error("Not acknowledged");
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
    pending = { status, activity, title };
    sending ??= (async () => {
      while (pending !== undefined) {
        const next = pending;
        pending = undefined;
        await send(url, next);
      }
      sending = undefined;
    })();
  }

  function updateActivity() {
    const next = status === "idle" ? "idle"
      : waiting ? "approval" : tools.values().next().value ?? "thinking";
    if (activity === next) return;
    activity = next;
    publish();
  }

  async function nameSession(prompt: string, ctx: ExtensionContext) {
    if (!generateTitles || titleAttempted || !ctx.model || !prompt.trim()) return;
    titleAttempted = true;
    const sessionId = ctx.sessionManager.getSessionId();
    const signal = AbortSignal.any([titleLifetime.signal, AbortSignal.timeout(10_000)]);
    try {
      pi.appendEntry(TITLE_ENTRY, { sessionId });
      const answer = await ctx.modelRegistry.streamSimple(ctx.model, {
        systemPrompt: "Give this task a generic 3–6 word title for a home dashboard. Omit names, paths, commands, secrets, and identifiers. Output only the title.",
        messages: [{ role: "user", content: prompt.slice(0, 1600), timestamp: Date.now() }],
      }, { maxTokens: 48, signal }).result();
      if (signal.aborted || answer.stopReason === "error" || answer.stopReason === "aborted") return;
      const candidate = answer.content.find((part) => part.type === "text")?.text ?? "";
      const clean = [...candidate.replace(/[^\p{L}\p{M}\p{N}' -]+/gu, " ")]
        .slice(0, 80).join("").replace(/ +/g, " ").trim();
      if (!clean) return;
      pi.appendEntry(TITLE_ENTRY, { sessionId, title: clean });
      title = clean;
      publish();
    } catch {
      // Naming is optional. Keep the fallback; never retry or block the task.
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    try {
      const config = await readConfig();
      endpoint = config.url;
      generateTitles = config.generateTitles;
    } catch {
      if (ctx.hasUI) ctx.ui.notify(`Pi Session: configure webhookUrl in ${CONFIG_PATH}`, "warning");
      return;
    }
    warn = ctx.hasUI
      ? () => ctx.ui.notify("Pi Session: Home Assistant did not acknowledge the report", "warning")
      : undefined;
    if (generateTitles) {
      const sessionId = ctx.sessionManager.getSessionId();
      const saved = ctx.sessionManager.getEntries().findLast((entry) =>
        entry.type === "custom" && entry.customType === TITLE_ENTRY && entry.data?.sessionId === sessionId);
      if (saved?.type === "custom") {
        titleAttempted = true;
        title = saved.data?.title;
      }
    }
    status = ctx.isIdle() ? "idle" : "busy";
    activity = status === "idle" ? "idle" : "thinking";
    publish();
    heartbeat = setInterval(publish, HEARTBEAT_MS);
    heartbeat.unref();
  });
  pi.on("before_agent_start", (event, ctx) => {
    status = "busy";
    updateActivity();
    if (event?.messageType === "user") void nameSession(event.prompt, ctx);
  });
  pi.on("agent_settled", () => {
    status = "idle";
    tools.clear();
    waiting = false;
    updateActivity();
  });
  pi.on("tool_execution_start", ({ toolCallId, toolName }) => {
    tools.set(toolCallId, toolName === "bash" ? "command"
      : toolName === "edit" || toolName === "write" ? "editing"
      : toolName === "read" ? "reading" : "tool");
    updateActivity();
  });
  pi.on("tool_execution_end", ({ toolCallId }) => {
    tools.delete(toolCallId);
    updateActivity();
  });
  pi.on("ui_prompt_start", () => { waiting = true; updateActivity(); });
  pi.on("ui_prompt_end", () => { waiting = false; updateActivity(); });
  pi.on("session_shutdown", async (event) => {
    titleLifetime.abort();
    clearInterval(heartbeat);
    const url = endpoint;
    endpoint = undefined;
    pending = undefined;
    // Let the last in-flight request finish before the next runtime reports.
    await sending;
    if (url && event.reason === "quit") await send(url, { status: "offline" });
  });
}
