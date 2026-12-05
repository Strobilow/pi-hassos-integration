"""Pair Pi reporters with one Home Assistant sensor."""

import voluptuous as vol
from homeassistant.components import webhook
from homeassistant.config_entries import ConfigFlow
from homeassistant.const import CONF_WEBHOOK_ID
from homeassistant.helpers.network import NoURLAvailableError, get_url

from .const import DOMAIN


class PiSessionConfigFlow(ConfigFlow, domain=DOMAIN):
    """Store a persistent webhook ID after showing the pairing URL."""

    VERSION = 1

    async def async_step_user(self, user_input=None):
        """Start the single-instance configuration flow."""
        await self.async_set_unique_id(DOMAIN)
        self._abort_if_unique_id_configured()
        self._webhook_id = webhook.async_generate_id()
        return await self.async_step_pair()

    async def async_step_pair(self, user_input=None):
        """Display the endpoint before creating the entry."""
        if user_input is not None:
            self._abort_if_unique_id_configured()
            return self.async_create_entry(
                title="Pi Session", data={CONF_WEBHOOK_ID: self._webhook_id}
            )

        path = webhook.async_generate_path(self._webhook_id)
        try:
            endpoint = get_url(self.hass, allow_external=False) + path
        except NoURLAvailableError:
            endpoint = f"http://YOUR_HOME_ASSISTANT:8123{path}"

        return self.async_show_form(
            step_id="pair",
            data_schema=vol.Schema({}),
            description_placeholders={"endpoint": endpoint},
        )
