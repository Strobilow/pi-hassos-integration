# Pi Session for Home Assistant

A native Home Assistant integration that shows whether your [Pi coding agent](https://pi.dev/) sessions are open and working. No MQTT, YAML, access token, or custom dashboard card is needed.

| `sensor.pi_session` | Meaning |
| --- | --- |
| `unknown` | Home Assistant has not received a report since setup or restart. |
| `idle` | At least one Pi session is open and none are busy. Saved transcripts do not count. |
| `busy` | At least one Pi session is working, retrying, processing queued work, or waiting for approval during an agent task. |
| `offline` | No Pi sessions are reporting. A clean exit removes just that session immediately; a crash or network loss removes it after 90 seconds. |

## Install in Home Assistant

Requires Home Assistant **2026.1.3** or later and HACS. This is a custom repository, not a default HACS listing.

1. In HACS, open **⋮ → Custom repositories**. Add this repository's GitHub URL with type **Integration**.
2. Search HACS for **Pi Session**, download the latest tagged release, and restart Home Assistant.
3. Go to **Settings → Devices & services → Add integration → Pi Session**. Copy your private webhook URL and submit the form to activate it. If the suggested hostname is not reachable from the Pi computer, replace its scheme, host, and port with your stable Home Assistant LAN URL; keep the `/api/webhook/...` path unchanged.
4. Add `sensor.pi_session` to your dashboard with a standard Entity tile or Entities card.

## Install in Pi

Requires Pi **1.8.0** or later. Download [`extensions/home-assistant.ts`](extensions/home-assistant.ts) from the **same tag** and save it in `~/.pi/agent/extensions/` (`%USERPROFILE%\.pi\agent\extensions\` on Windows). Create `~/.pi/agent/pi-session.json` (`%USERPROFILE%\.pi\agent\pi-session.json` on Windows):

```json
{
  "webhookUrl": "http://homeassistant.local:8123/api/webhook/PASTE_YOUR_WEBHOOK_ID"
}
```

Restart Pi or run `/reload`. Each open Pi process uses the same pairing, and Home Assistant combines their states into one sensor. To monitor only selected sessions, keep the extension outside the global directory and launch those sessions with `pi -e /path/to/home-assistant.ts` instead.

**Upgrading from v0.1.0:** Update the integration through HACS and restart Home Assistant first. Then replace the Pi extension and restart or `/reload` each Pi process. Keep your existing `pi-session.json`; no re-pairing is needed.

**After shutting down your computer:** nothing reports until you open Pi again with the extension. When you do, Pi reads its saved webhook URL and reports automatically, with no new pairing. Pi's IP can change; Home Assistant still needs a stable address reachable from the Pi computer. If either side starts before the other, the next successful 30-second heartbeat reports Pi's current state. Pi doesn't replay old transitions or wait for Home Assistant to accept a report before doing work.

The webhook is LAN-only and accepts the status values `idle`, `busy`, and `offline`. The URL itself is the secret: keep it out of Git, logs, screenshots, and public automations. Use HTTPS if your LAN isn't trusted; Pi won't follow redirects, so configure the final URL. If the URL is lost or leaked, remove the **Pi Session** entry in Home Assistant, add it again for a new URL, update the local file, and restart Pi. Each report sends a status, a random per-process ID, a generic activity label, and an optional generated title. Prompts, paths, commands, and tool arguments are not sent to Home Assistant.

## Show live sessions on your dashboard

`sensor.pi_session` still shows the overall status. Its `sessions` attribute lists each active session with a title, status, and activity. To show the list, add a built-in **Markdown** card and paste this into its content:

```jinja
{% for session in state_attr('sensor.pi_session', 'sessions') or [] %}
- **{{ session.title | e }}** — {{ session.activity }}
{% else %}
No sessions reporting.
{% endfor %}
```

### Automatic titles (optional)

By default, the list uses anonymous labels such as `Session 5a8d24`. Add `"generateTitles": true` to `pi-session.json` and reload Pi to opt in. Pi sends a short excerpt of the first prompt to the selected model in one separate, token-limited request. The request is not added to the conversation and can incur model usage. A short title can still reveal what you are working on. Pi saves the result with the session for `/resume`; if naming fails, Pi keeps the anonymous label and does not retry.

Opening a new logical session in the same process replaces its live row. Closed sessions disappear immediately; sessions that stop reporting disappear after 90 seconds. Home Assistant does not record the live list in Recorder history, though the overall state still follows your usual Recorder settings. Upgrade Home Assistant and the Pi extension together; keep your existing pairing.

## Verification and release

- `node --test tests/reporter.test.mjs` verifies serialized delivery, heartbeat recovery, session replacement, and clean quit.
- `node tests/e2e.mjs CONTAINER PI_CLI_JS` uses a **fresh disposable** Home Assistant container at `http://127.0.0.1:18123` with `custom_components/pi_session` installed, a real Pi CLI, and a local mock model. It creates a test owner, restarts the container, and takes about two minutes. CI runs both checks.
- Before releasing from a new repository, point the manifest's `documentation` and `issue_tracker` at that repository. Tag the commit `v<manifest version>` and push the tag; the release workflow runs the tests and publishes the GitHub release. HACS uses the tagged repository archive.
- Verify the release on a separate HACS instance: add the GitHub repository as a custom integration, install the tag in HACS, restart HA, and complete pairing (no YAML). Launch Pi and verify `idle → busy → idle`; kill Pi, wait for `offline`, power-cycle the Pi computer, and confirm reopening Pi with the same config restores `idle` without pairing again.
