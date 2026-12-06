import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Status = "idle" | "busy" | "offline";
type Activity = "idle" | "thinking" | "approval" | "command" | "editing" | "reading" | "tool" | "subagent_wait";
type Report = { status: Status; activity?: Activity; title?: string };
const TITLE_ENTRY = "pi-home-assistant-title";
const HEARTBEAT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 2_000;
const CONFIG_PATH = join(homedir(), ".pi", "agent", "pi-session.json");
const REPORTER_KEY = Symbol.for("pi-session.reporter-id");
const PRIMARY_REPORTER_KEY = Symbol.for("pi-session.primary-reporter-active");
const CHILD_PROMPT_RUNTIME = "<inline:pi-subagents:prompt-runtime>";

function parseWebhook(webhookUrl: unknown): URL {
  if (typeof webhookUrl !== "string") throw new Error("Missing webhookUrl");
  const url = new URL(webhookUrl.trim());
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username || url.password || url.search || url.hash ||
    !/^\/api\/webhook\/[a-f0-9]{64}$/.test(url.pathname)
  ) throw new Error("Invalid webhook URL");
  return url;
}

async function readConfig() {
  const { webhookUrl, generateTitles } = JSON.parse(await readFile(CONFIG_PATH, "utf8"));
  return { url: parseWebhook(webhookUrl), generateTitles: generateTitles === true };
}

async function saveConfig(url: URL, generateTitles: boolean) {
  await mkdir(dirname(CONFIG_PATH), { recursive: true, mode: 0o700 });
  const temporary = `${CONFIG_PATH}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({ webhookUrl: url.href, generateTitles }, null, 2) + "\n", {
      flag: "wx", mode: 0o600,
    });
    await rename(temporary, CONFIG_PATH);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

export default function (pi: ExtensionAPI) {
  const runtime = process as typeof process & { [REPORTER_KEY]?: string; [PRIMARY_REPORTER_KEY]?: true };
  let primaryReporter = false;
  let reporterId: string;
  let endpoint: URL | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let agentBusy = false;
  let activity: Activity = "idle";
  let waiting = false;
  let subagentsActive = false;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let cancelStatusRequest: (() => void) | undefined;
  let refreshQueued = false;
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
    pending = { status: activity === "idle" ? "idle" : "busy", activity, title };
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
    const next = agentBusy
      ? waiting ? "approval" : tools.values().next().value ?? "thinking"
      : subagentsActive ? "subagent_wait" : "idle";
    if (activity === next) return;
    activity = next;
    publish();
  }

  function refreshSubagents() {
    if (refreshTimer) return;
    if (cancelStatusRequest) {
      refreshQueued = true;
      return;
    }
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      const requestId = randomUUID();
      function finish() {
        cancelStatusRequest?.();
        if (refreshQueued) {
          refreshQueued = false;
          refreshSubagents();
        }
      }
      const unsubscribe = pi.events.on(`subagents:rpc:v1:reply:${requestId}`, (payload) => {
        const reply = payload as { success?: boolean; data?: { fleet?: { totalActive?: number } } };
        const total = reply?.data?.fleet?.totalActive;
        if (reply?.success && typeof total === "number") {
          subagentsActive = total > 0;
          updateActivity();
        }
        finish();
      });
      const timeout = setTimeout(finish, REQUEST_TIMEOUT_MS).unref();
      cancelStatusRequest = () => {
        clearTimeout(timeout);
        unsubscribe();
        cancelStatusRequest = undefined;
      };
      pi.events.emit("subagents:rpc:v1:request", { version: 1, requestId, method: "status" });
    }, 250).unref();
  }

  const subagentListeners = [
    "subagents:rpc:v1:ready", "subagent:jobs-changed", "subagent:async-started", "subagent:async-complete",
  ].map((event) => pi.events.on(event, refreshSubagents));

  async function nameSession(prompt: string, ctx: ExtensionContext) {
    if (!generateTitles || titleAttempted || !prompt.trim()) return;
    const model = ctx.model;
    if (!model) return;
    titleAttempted = true;
    const sessionId = ctx.sessionManager.getSessionId();
    const subqSavant = model.api === "openai-completions" && model.id === "subq-savant-1.4"
      && /^https:\/\/api\.subq\.ai\/v1\/?$/.test(model.baseUrl);
    const signal = AbortSignal.any([titleLifetime.signal, AbortSignal.timeout(subqSavant ? 30_000 : 10_000)]);
    try {
      const answer = await ctx.modelRegistry.streamSimple(model, {
        systemPrompt: "Give this task a generic 3–6 word title for a home dashboard. Omit names, paths, commands, secrets, and identifiers. Output only the title.",
        messages: [{ role: "user", content: prompt.slice(0, 1600), timestamp: Date.now() }],
      }, subqSavant ? {
        maxTokens: Math.min(model.maxTokens, 16_384),
        reasoning: "low",
        // Savant counts mandatory reasoning in max_tokens, not Pi's default max_completion_tokens.
        onPayload(payload) {
          const { max_completion_tokens, ...request } = payload as Record<string, unknown>;
          return { ...request, max_tokens: max_completion_tokens ?? request.max_tokens };
        },
        signal,
      } : { maxTokens: 48, signal }).result();
      if (signal.aborted || answer.stopReason === "error" || answer.stopReason === "aborted") return;
      const candidate = answer.content.filter((part) => part.type === "text").map((part) => part.text).join("");
      const clean = [...candidate.replace(/[^\p{L}\p{M}\p{N}' -]+/gu, " ")]
        .slice(0, 80).join("").replace(/ +/g, " ").trim();
      if (!clean) return;
      pi.appendEntry(TITLE_ENTRY, { sessionId, title: clean });
      title = clean;
      publish();
    } catch {
      // Naming is optional. Keep the fallback; don't retry in this runtime.
    }
  }

  pi.registerCommand("pi-session-setup", {
    description: "Pair Pi with Home Assistant and choose whether to generate titles",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      if (!ctx.isIdle()) {
        ctx.ui.notify("Pi Session: finish the current task before running setup.", "warning");
        return;
      }
      const input = await ctx.ui.input(
        "Paste the private webhook URL from the Pi Session setup screen in Home Assistant:",
        "http://homeassistant.local:8123/api/webhook/…",
      );
      if (input === undefined) return;
      let url: URL;
      try {
        url = parseWebhook(input);
      } catch {
        ctx.ui.notify("Pi Session: enter the full HTTP(S) webhook URL and run /pi-session-setup again.", "error");
        return;
      }
      const disabled = "Off — show anonymous session labels";
      const enabled = "On — send a prompt excerpt to the selected model for a title";
      const titles = await ctx.ui.select("Generate session titles?", [disabled, enabled]);
      if (titles !== disabled && titles !== enabled) return;
      try {
        await saveConfig(url, titles === enabled);
      } catch {
        ctx.ui.notify("Pi Session: could not write the local pairing file. Existing settings were not changed.", "error");
        return;
      }
      if (!ctx.isIdle()) {
        ctx.ui.notify("Pi Session: pairing saved. Run /reload when Pi is idle.", "info");
        return;
      }
      ctx.ui.notify("Pi Session: pairing saved. Reloading…", "info");
      await ctx.reload();
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    let config;
    try {
      config = await readConfig();
    } catch {
      if (ctx.hasUI) ctx.ui.notify("Pi Session: run /pi-session-setup to pair with Home Assistant.", "info");
      return;
    }
    // The parent also declares contact_supervisor; only the inline child runtime is a marker.
    const isChild = process.env.PI_SUBAGENT_CHILD === "1"
      || pi.getAllTools().some((tool) => tool.sourceInfo.path === CHILD_PROMPT_RUNTIME);
    // Keep the process row across normal replacements, but never share it with a concurrent runtime.
    primaryReporter = !isChild && !runtime[PRIMARY_REPORTER_KEY];
    if (primaryReporter) runtime[PRIMARY_REPORTER_KEY] = true;
    reporterId = primaryReporter ? (runtime[REPORTER_KEY] ??= randomUUID()) : randomUUID();
    endpoint = config.url;
    generateTitles = config.generateTitles && !isChild;
    warn = ctx.hasUI
      ? () => ctx.ui.notify("Pi Session: Home Assistant did not acknowledge the report", "warning")
      : undefined;
    const sessionId = ctx.sessionManager.getSessionId();
    if (isChild) {
      const suffix = createHash("sha256").update(sessionId).digest().readUInt32BE() % 100_000_000;
      title = `Subagent ${suffix}`;
    } else if (generateTitles) {
      const saved = ctx.sessionManager.getEntries().findLast((entry) =>
        entry.type === "custom" && entry.customType === TITLE_ENTRY && entry.data?.sessionId === sessionId
          && typeof entry.data.title === "string" && entry.data.title.trim());
      if (saved?.type === "custom") {
        titleAttempted = true;
        title = saved.data.title;
      }
    }
    agentBusy = !ctx.isIdle();
    activity = agentBusy ? "thinking" : subagentsActive ? "subagent_wait" : "idle";
    publish();
    heartbeat = setInterval(publish, HEARTBEAT_MS);
    heartbeat.unref();
  });
  pi.on("before_agent_start", (event, ctx) => {
    agentBusy = true;
    updateActivity();
    if (event?.messageType === "user") void nameSession(event.prompt, ctx);
  });
  pi.on("agent_settled", () => {
    agentBusy = false;
    tools.clear();
    waiting = false;
    updateActivity();
  });
  pi.on("tool_execution_start", ({ toolCallId, toolName, args }) => {
    tools.set(toolCallId, toolName === "bg_wait" || (toolName === "subagent" && args?.async === false && !args?.action)
      ? "subagent_wait" : toolName === "bash" ? "command"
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
    for (const unsubscribe of subagentListeners) unsubscribe();
    clearTimeout(refreshTimer);
    cancelStatusRequest?.();
    clearInterval(heartbeat);
    const url = endpoint;
    endpoint = undefined;
    pending = undefined;
    // Let the last in-flight request finish before the next runtime reports.
    await sending;
    if (url && (event.reason === "quit" || !primaryReporter)) await send(url, { status: "offline" });
    if (primaryReporter) {
      delete runtime[PRIMARY_REPORTER_KEY];
      primaryReporter = false;
    }
  });
}
