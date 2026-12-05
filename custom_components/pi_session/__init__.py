"""Receive status reports from a local Pi session."""

import re
from http import HTTPStatus

from aiohttp import web
from homeassistant.components import webhook
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import CONF_WEBHOOK_ID, Platform
from homeassistant.core import HomeAssistant
from homeassistant.helpers.dispatcher import async_dispatcher_send

from .const import ACTIVITIES, DOMAIN, STATES

PLATFORMS = [Platform.SENSOR]
_REPORTER_ID = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
)


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Set up the sensor and register the persisted webhook."""
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)

    async def handle_report(hass, _webhook_id, request):
        if request.content_type != "application/json":
            return web.Response(status=HTTPStatus.UNSUPPORTED_MEDIA_TYPE)
        try:
            data = await request.json()
        except (ValueError, LookupError, RecursionError):
            return web.Response(status=HTTPStatus.BAD_REQUEST)
        if (
            not isinstance(data, dict)
            or "status" not in data
            or data.keys() - {"status", "reporter_id", "title", "activity"}
            or ("reporter_id" not in data and data.keys() != {"status"})
        ):
            return web.Response(status=HTTPStatus.BAD_REQUEST)
        status = data["status"]
        if not isinstance(status, str) or status not in STATES:
            return web.Response(status=HTTPStatus.BAD_REQUEST)
        reporter = data.get("reporter_id")
        if "reporter_id" in data and (
            not isinstance(reporter, str) or not _REPORTER_ID.fullmatch(reporter)
        ):
            return web.Response(status=HTTPStatus.BAD_REQUEST)

        title = data.get("title")
        if "title" in data and (
            not isinstance(title, str)
            or not 1 <= len(title) <= 80
            or not title.isprintable()
            or not title.strip()
        ):
            return web.Response(status=HTTPStatus.BAD_REQUEST)
        activity = data.get("activity", "idle" if status == "idle" else "thinking")
        if (
            not isinstance(activity, str)
            or activity not in ACTIVITIES
            or (status != "offline" and (status == "idle") != (activity == "idle"))
        ):
            return web.Response(status=HTTPStatus.BAD_REQUEST)

        # A status-only v0.1.0 reporter occupies one legacy slot during upgrades.
        async_dispatcher_send(hass, entry.entry_id, reporter, status, title, activity)
        # Home Assistant also returns HTTP 200 for unregistered webhook IDs.
        return web.json_response({"status": status})

    webhook.async_register(
        hass,
        DOMAIN,
        entry.title,
        entry.data[CONF_WEBHOOK_ID],
        handle_report,
        local_only=True,
        allowed_methods=("POST",),
    )
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Remove the sensor, its timers, and the webhook."""
    if not await hass.config_entries.async_unload_platforms(entry, PLATFORMS):
        return False
    webhook.async_unregister(hass, entry.data[CONF_WEBHOOK_ID])
    return True
