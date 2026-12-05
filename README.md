# Pi Session for Home Assistant

A native Home Assistant integration that shows whether one [Pi coding agent](https://pi.dev/) is open and working. No MQTT, YAML, access token, or custom dashboard card is needed.

| `sensor.pi_session` | Meaning |
| --- | --- |
| `unknown` | Home Assistant has not received a report since setup or restart. |
| `idle` | Pi has an open session and is ready for input. A saved transcript alone does not count. |
| `busy` | Pi is working, retrying, processing queued work, or waiting for approval during an agent task. |
| `offline` | Pi reported a clean exit, or Home Assistant hasn't heard from it for 90 seconds. This does not distinguish an exit from a network or power outage. |

## Install in Home Assistant

Requires Home Assistant **2026.1.3** or later and HACS. This is a custom repository, not a default HACS listing.

1. In HACS, open **⋮ → Custom repositories**. Add this repository's GitHub URL with type **Integration**.
2. Search HACS for **Pi Session**, download the latest tagged release, and restart Home Assistant.
3. Go to **Settings → Devices & services → Add integration → Pi Session**. Copy your private webhook URL and submit the form to activate it. If the suggested hostname is not reachable from the Pi computer, replace its scheme, host, and port with your stable Home Assistant LAN URL; keep the `/api/webhook/...` path unchanged.
4. Add `sensor.pi_session` to your dashboard with a standard Entity tile or Entities card.

## Install in Pi

Requires Pi **1.8.0** or later. Download [`extensions/home-assistant.ts`](extensions/home-assistant.ts) from the **same tag** and save it outside any Pi extension auto-discovery directory. Create `~/.pi/agent/pi-session.json` (`%USERPROFILE%\.pi\agent\pi-session.json` on Windows):

```json
{
  "webhookUrl": "http://homeassistant.local:8123/api/webhook/PASTE_YOUR_WEBHOOK_ID"
}
```

Launch **one** monitored Pi instance with `pi -e /path/to/home-assistant.ts` (add `-c` to resume the last saved session). You can save the command in a shell alias or shortcut so you always use it to start your monitored instance. Do not autoload this extension globally or reuse the same webhook in a second terminal: two reporters would overwrite each other's state.

**After shutting down your computer:** nothing reports until you open Pi again with the extension. When you do, Pi reads its saved webhook URL and reports automatically, with no new pairing. Pi's IP can change; Home Assistant still needs a stable address reachable from the Pi computer. If either side starts before the other, the next successful 30-second heartbeat reports Pi's current state. Pi doesn't replay old transitions or wait for Home Assistant to accept a report before doing work.

The webhook is LAN-only and accepts only `idle`, `busy`, or `offline`. The URL itself is the secret: keep it out of Git, logs, screenshots, and public automations. Use HTTPS if your LAN isn't trusted; Pi won't follow redirects, so configure the final URL. If the URL is lost or leaked, remove the **Pi Session** entry in Home Assistant, add it again for a new URL, update the local file, and restart Pi. Only status is sent; no prompts, paths, or session names are transmitted.

## Verification and release

- `node --test tests/reporter.test.mjs` verifies serialized delivery, heartbeat recovery, session replacement, and clean quit.
- `node tests/e2e.mjs CONTAINER PI_CLI_JS` uses a **fresh disposable** Home Assistant container at `http://127.0.0.1:18123` with `custom_components/pi_session` installed, a real Pi CLI, and a local mock model. It creates a test owner, restarts the container, and takes about two minutes. CI runs both checks.
- Before releasing from a new repository, point the manifest's `documentation` and `issue_tracker` at that repository. Tag the commit `v<manifest version>` and push the tag; the release workflow runs the tests and publishes the GitHub release. HACS uses the tagged repository archive.
- Verify the release on a separate HACS instance: add the GitHub repository as a custom integration, install the tag in HACS, restart HA, and complete pairing (no YAML). Launch Pi and verify `idle → busy → idle`; kill Pi, wait for `offline`, power-cycle the Pi computer, and confirm reopening Pi with the same config restores `idle` without pairing again.
