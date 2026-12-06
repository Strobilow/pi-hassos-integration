# Pi Session for Home Assistant

A native Home Assistant integration that shows whether your [Pi coding agent](https://pi.dev/) sessions are open and working. No MQTT, YAML, access token, or custom dashboard card is needed.

| `sensor.pi_session` | Meaning |
| --- | --- |
| `unknown` | Home Assistant has not received a report since setup or restart. |
| `idle` | At least one Pi session is open and none are busy. Saved transcripts do not count. |
| `busy` | At least one Pi session is working, retrying, processing queued work, waiting for approval during an agent task, or waiting for subagents. |
| `offline` | No Pi sessions are reporting. A clean exit removes just that session immediately; a crash or network loss removes it after 90 seconds. |

## Install in Home Assistant

Requires Home Assistant **2026.1.3** or later and HACS. This is a custom repository, not a default HACS listing.

1. In HACS, open **⋮ → Custom repositories**. Add this repository's GitHub URL with type **Integration**.
2. Search HACS for **Pi Session**, download the latest tagged release, and restart Home Assistant.
3. Go to **Settings → Devices & services → Add integration → Pi Session**. Copy your private webhook URL and submit the form to activate it. If the suggested hostname is not reachable from the Pi computer, replace its scheme, host, and port with your stable Home Assistant LAN URL; keep the `/api/webhook/...` path unchanged.
4. Add `sensor.pi_session` to your dashboard with a standard Entity tile or Entities card.

## Install in Pi

Requires Pi **1.8.0** or later.

1. Download [`extensions/home-assistant.ts`](extensions/home-assistant.ts) from the **same tag** and save it in `~/.pi/agent/extensions/` (`%USERPROFILE%\.pi\agent\extensions\` on Windows). Restart Pi or run `/reload`.
2. In Pi, run **`/pi-session-setup`**. Paste the private webhook URL from the Home Assistant pairing screen when prompted, then choose whether to enable automatic titles. Pi creates `~/.pi/agent/pi-session.json` and reloads for you. No JSON to copy or edit.

Every open Pi process uses the same pairing. To monitor only selected sessions, keep the extension outside the global directory and launch those sessions with `pi -e /path/to/home-assistant.ts` instead.

**Upgrading from v0.1.0:** Update the integration through HACS and restart Home Assistant first. Then replace the Pi extension and restart or `/reload` each Pi process. Keep your existing `pi-session.json`; no re-pairing is needed.

**After shutting down your computer:** nothing reports until you open Pi again with the extension. When you do, Pi reads its saved webhook URL and reports automatically, with no new pairing. Pi's IP can change; Home Assistant still needs a stable address reachable from the Pi computer. If either side starts before the other, the next successful 30-second heartbeat reports Pi's current state. Pi doesn't replay old transitions or wait for Home Assistant to accept a report before doing work.

The webhook is LAN-only and accepts the status values `idle`, `busy`, and `offline`. The URL itself is the secret: keep it out of Git, logs, screenshots, and public automations. Use HTTPS if your LAN isn't trusted; Pi won't follow redirects, so configure the final URL. If the URL is lost or leaked, remove the **Pi Session** entry in Home Assistant, add it again for a new URL, and run `/pi-session-setup` again with the new URL. Reports carry a status, a random reporter ID, a generic activity label, and a title when available. Prompts, paths, commands, and tool arguments are not sent to Home Assistant.

## Show live sessions on your dashboard

`sensor.pi_session` still shows the overall status. Its `sessions` attribute lists each active session with a title, status, and activity. To show the list, add a built-in **Markdown** card and paste this into its content:

```jinja
{% for session in state_attr('sensor.pi_session', 'sessions') or [] %}
{% set dot = '🔵' if session.activity == 'Waiting for the subagent to finish' else '🟠' if session.status == 'busy' else '🟢' %}
- {{ dot }} **{{ session.title | e }}** — {{ session.activity }}
{% else %}
No sessions reporting.
{% endfor %}
```

A parent waiting on `pi-subagents` shows 🔵 **Waiting for the subagent to finish**. This includes foreground delegation and idle parents with active background subagents. If you already use a Markdown card, update its template to get the blue dot. Update both the Home Assistant integration and the Pi extension before using this activity; no re-pairing is needed.

### Automatic titles (optional)

By default, regular sessions use anonymous labels such as `Session 5a8d24`. Choose **On** in `/pi-session-setup` to opt in. Pi sends a short excerpt of the first user prompt in the runtime to the selected model in one separate, token-limited background request. The request is not added to the conversation and can incur model usage. Direct SubQ Savant 1.4 requests have a larger cap because the model's required reasoning shares the title's token budget. A short title can still reveal what you are working on. Pi saves successful titles with the session for `/resume`. If naming fails, the session keeps the anonymous label; the next runtime can try on its first eligible user prompt.

Recognized [pi-subagents](https://www.npmjs.com/package/pi-subagents) children use labels such as `Subagent 31415926` even with titles off. They have separate live rows and never make a title request. The number is stable for the child session; the row ID is separate, so even labels that happen to match don't interfere. A child only reports if it loads the reporter. Detached runners advertise their child status; foreground SDK children don't inherit ambient extensions and must load the reporter explicitly. Foreground detection requires a visible tool registered by the pi-subagents child prompt runtime. If tool filtering or another version hides that marker, a reporter still gets a separate row while the parent is reporting, but follows regular session naming and opt-in rules.

Opening a new logical session in a regular Pi process replaces its live row. Closed sessions disappear immediately; sessions that stop reporting disappear after 90 seconds. Home Assistant does not record the live list in Recorder history, though the overall state still follows your usual Recorder settings. Upgrade Home Assistant and the Pi extension together; keep your existing pairing.

## Verification and release

- `node --test tests/reporter.test.mjs` verifies serialized delivery, heartbeat recovery, session replacement, child row isolation, and model title behavior.
- `node tests/e2e.mjs CONTAINER PI_CLI_JS` uses a **fresh disposable** Home Assistant container at `http://127.0.0.1:18123` with `custom_components/pi_session` installed, a real Pi CLI, and a local mock model. It creates a test owner, restarts the container, and takes about two minutes. CI runs both checks.
- Before releasing from a new repository, point the manifest's `documentation` and `issue_tracker` at that repository. Tag the commit `v<manifest version>` and push the tag; the release workflow runs the tests and publishes the GitHub release. HACS uses the tagged repository archive.
- Verify the release on a separate HACS instance: add the GitHub repository as a custom integration, install the tag in HACS, restart HA, and complete pairing (no YAML). Launch Pi and verify `idle → busy → idle`; kill Pi, wait for `offline`, power-cycle the Pi computer, and confirm reopening Pi with the same config restores `idle` without pairing again.
