"""Show the last known state of the monitored Pi instance."""

from homeassistant.components.sensor import SensorDeviceClass, SensorEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.dispatcher import async_dispatcher_connect
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.event import async_call_later

from .const import REPORT_TIMEOUT, STATES


async def async_setup_entry(
    hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    """Add the session status entity without restoring stale state."""
    async_add_entities([PiSessionSensor(entry.entry_id)])


class PiSessionSensor(SensorEntity):
    """A session is offline if it quits or its last report expires."""

    _attr_name = "Pi Session"
    _attr_device_class = SensorDeviceClass.ENUM
    _attr_icon = "mdi:console"
    _attr_should_poll = False
    _attr_native_value = None

    def __init__(self, entry_id: str) -> None:
        self._attr_unique_id = entry_id
        self._attr_options = list(STATES)
        self._cancel_expiry = None

    async def async_added_to_hass(self) -> None:
        self.async_on_remove(
            async_dispatcher_connect(self.hass, self.unique_id, self._report)
        )
        self.async_on_remove(self._clear_expiry)

    @callback
    def _clear_expiry(self) -> None:
        if self._cancel_expiry is not None:
            self._cancel_expiry()
            self._cancel_expiry = None

    @callback
    def _report(self, status: str) -> None:
        self._clear_expiry()
        if status != "offline":
            self._cancel_expiry = async_call_later(
                self.hass, REPORT_TIMEOUT, self._expire
            )
        if self._attr_native_value != status:
            self._attr_native_value = status
            self.async_write_ha_state()

    @callback
    def _expire(self, _now) -> None:
        self._cancel_expiry = None
        self._attr_native_value = "offline"
        self.async_write_ha_state()
