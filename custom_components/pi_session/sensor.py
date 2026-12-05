"""Summarize live Pi reporters on one Home Assistant sensor."""

from collections.abc import Callable
from functools import partial

from homeassistant.components.sensor import SensorDeviceClass, SensorEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.dispatcher import async_dispatcher_connect
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.event import async_call_later

from .const import ACTIVITIES, REPORT_TIMEOUT, STATES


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
    _unrecorded_attributes = frozenset({"sessions"})

    def __init__(self, entry_id: str) -> None:
        self._attr_unique_id = entry_id
        self._attr_options = list(STATES)
        self._reporters: dict[
            str | None, tuple[dict[str, str], Callable[[], None]]
        ] = {}
        self._attr_extra_state_attributes = {"sessions": []}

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
    def _report(
        self, reporter: str | None, status: str, title: str | None, activity: str
    ) -> None:
        if previous := self._reporters.pop(reporter, None):
            previous[1]()
        if status != "offline":
            cancel = async_call_later(
                self.hass, REPORT_TIMEOUT, partial(self._expire, reporter)
            )
            fallback = f"Session {reporter[:6]}" if reporter else "Session"
            self._reporters[reporter] = (
                {
                    "title": title or fallback,
                    "status": status,
                    "activity": ACTIVITIES[activity],
                },
                cancel,
            )
        self._update_state()

    @callback
    def _expire(self, reporter: str | None, _now) -> None:
        self._reporters.pop(reporter, None)
        self._update_state()

    @callback
    def _update_state(self) -> None:
        sessions = [
            self._reporters[reporter][0]
            for reporter in sorted(self._reporters, key=lambda reporter: reporter or "")
        ]
        if any(session["status"] == "busy" for session in sessions):
            state = "busy"
        else:
            state = "idle" if sessions else "offline"
        attributes = {"sessions": sessions}
        if (
            self._attr_native_value != state
            or self._attr_extra_state_attributes != attributes
        ):
            self._attr_native_value = state
            self._attr_extra_state_attributes = attributes
            self.async_write_ha_state()
