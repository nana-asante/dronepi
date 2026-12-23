"""Read-only parameter collector, driven by the existing telemetry thread."""
from datetime import datetime, timezone
import math
import re

HEARTBEAT_STALE_SECONDS = 5
PARAM_READ_TIMEOUT_SECONDS = 120
MAX_LIST_REQUESTS = 3
LIST_RETRY_INTERVAL_SECONDS = 5
SINGLE_READ_INTERVAL_SECONDS = 0.25
INITIAL_SINGLE_READ_DELAY_SECONDS = 2
MAX_PARAM_COUNT = 4096
PARAM_NAME_PATTERN = re.compile(r"[A-Za-z0-9_]{1,16}")


class Parameters:
    """State machine that fetches all onboard ArduPilot parameters without writing EEPROM."""

    def __init__(self):
        """Initialize an idle parameter collection session."""
        self.state = "idle"
        self.rows = {}
        self.count = None
        self.armed = None
        self.completed = None

    def start(self, now):
        """Begin a new parameter list transfer unless a read is already underway."""
        if self.state == "reading":
            return

        self.state = "reading"
        self.rows = {}
        self.count = self.completed = None
        self.started = self.next = now
        self.sent = 0
        self.cursor = 0

    def poll(self, sender, source, last_heartbeat, now):
        """Drive parameter list retries and fill missing indices once count is known."""
        if self.state != "reading":
            return

        if self._should_interrupt(last_heartbeat, now):
            self.state = "interrupted"
            return

        if now < self.next:
            return

        if not self.count:
            self._request_full_list(sender, source, now)
            return

        self._request_next_missing(sender, source, now)

    def _should_interrupt(self, last_heartbeat, now):
        """Return True if the vehicle armed, dropped heartbeat, or exceeded read timeout."""
        return (
            self.armed is not False
            or last_heartbeat is None
            or now - last_heartbeat > HEARTBEAT_STALE_SECONDS
            or now - self.started > PARAM_READ_TIMEOUT_SECONDS
        )

    def _request_full_list(self, sender, source, now):
        """Request the complete parameter table up to MAX_LIST_REQUESTS times."""
        if self.sent >= MAX_LIST_REQUESTS:
            self.state = "no response"
            return

        sender.param_request_list_send(*source)
        self.sent += 1
        self.next = now + LIST_RETRY_INTERVAL_SECONDS

    def _request_next_missing(self, sender, source, now):
        """Cycle through missing parameter indices to recover dropped UDP/serial packets."""
        missing = [index for index in range(self.count) if index not in self.rows]
        if not missing:
            return

        target_index = missing[self.cursor % len(missing)]
        sender.param_request_read_send(*source, b"", target_index)
        self.cursor += 1
        self.next = now + SINGLE_READ_INTERVAL_SECONDS

    def accept(self, msg, now):
        """Validate and store one incoming PARAM_VALUE message."""
        if self.state != "reading":
            return

        count = msg.param_count
        index = msg.param_index
        name = msg.param_id
        value = msg.param_value

        if not self._is_valid_entry(index, count, name, value):
            return

        if self.count not in (None, count) or (index in self.rows and self.rows[index]["name"] != name):
            self.state = "inconsistent index"
            return

        if index in self.rows:
            return

        self.count = count
        self.rows[index] = {
            "index": index,
            "name": name,
            "value": value,
            "type": msg.param_type,
        }

        # Delay explicit single-index recovery while the initial bulk list is still arriving.
        if self.cursor == 0:
            self.next = now + INITIAL_SINGLE_READ_DELAY_SECONDS

        if len(self.rows) == count:
            self._finalize_complete(count)

    @staticmethod
    def _is_valid_entry(index, count, name, value):
        """Verify parameter bounds, finite numeric value, and MAVLink identifier syntax."""
        return (
            0 <= index < count <= MAX_PARAM_COUNT
            and math.isfinite(value)
            and bool(PARAM_NAME_PATTERN.fullmatch(name))
        )

    def _finalize_complete(self, expected_count):
        """Mark transfer complete after confirming all received parameter names are unique."""
        unique_names = {row["name"] for row in self.rows.values()}
        if len(unique_names) != expected_count:
            self.state = "duplicate names"
            return

        self.state = "complete"
        self.completed = datetime.now(timezone.utc).isoformat()

    def result(self):
        """Return progress counters and ordered parameter rows once complete."""
        ordered_rows = (
            [self.rows[index] for index in range(self.count)]
            if self.state == "complete"
            else []
        )
        return {
            "state": self.state,
            "received": len(self.rows),
            "count": self.count,
            "armed": self.armed,
            "completed": self.completed,
            "rows": ordered_rows,
        }
