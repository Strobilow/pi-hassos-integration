"""Receive status reports from a local Pi session."""

from http import HTTPStatus

from aiohttp import web
from homeassistant.components import webhook
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import CONF_WEBHOOK_ID, Platform
from homeassistant.core import HomeAssistant
from homeassistant.helpers.dispatcher import async_dispatcher_send

from .const import DOMAIN, STATES

PLATFORMS = [Platform.SENSOR]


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
        if not isinstance(data, dict) or data.keys() != {"status"}:
            return web.Response(status=HTTPStatus.BAD_REQUEST)
        status = data["status"]
        if not isinstance(status, str) or status not in STATES:
            return web.Response(status=HTTPStatus.BAD_REQUEST)

        async_dispatcher_send(hass, entry.entry_id, status)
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
    """Remove the sensor, its timer, and the webhook."""
    if not await hass.config_entries.async_unload_platforms(entry, PLATFORMS):
        return False
    webhook.async_unregister(hass, entry.data[CONF_WEBHOOK_ID])
    return True
