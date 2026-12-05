"""Summarize live Pi reporters on one Home Assistant sensor."""

from collections.abc import Callable
from functools import partial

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
    """Any busy reporter takes precedence over idle reporters."""

    _attr_name = "Pi Session"
    _attr_device_class = SensorDeviceClass.ENUM
    _attr_icon = "mdi:console"
    _attr_should_poll = False
    _attr_native_value = None

    def __init__(self, entry_id: str) -> None:
        self._attr_unique_id = entry_id
        self._attr_options = list(STATES)
        self._reporters: dict[str | None, tuple[str, Callable[[], None]]] = {}

    async def async_added_to_hass(self) -> None:
        self.async_on_remove(
            async_dispatcher_connect(self.hass, self.unique_id, self._report)
        )
        self.async_on_remove(self._clear_reporters)

    @callback
    def _clear_reporters(self) -> None:
        for _, cancel in self._reporters.values():
            cancel()
        self._reporters.clear()

    @callback
    def _report(self, reporter: str | None, status: str) -> None:
        if previous := self._reporters.pop(reporter, None):
            previous[1]()
        if status != "offline":
            cancel = async_call_later(
                self.hass, REPORT_TIMEOUT, partial(self._expire, reporter)
            )
            self._reporters[reporter] = (status, cancel)
        self._update_state()

    @callback
    def _expire(self, reporter: str | None, _now) -> None:
        self._reporters.pop(reporter, None)
        self._update_state()

    @callback
    def _update_state(self) -> None:
        if any(status == "busy" for status, _ in self._reporters.values()):
            state = "busy"
        else:
            state = "idle" if self._reporters else "offline"
        if self._attr_native_value != state:
            self._attr_native_value = state
            self.async_write_ha_state()
