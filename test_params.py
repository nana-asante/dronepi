"""Unit tests for read-only ArduPilot parameter collection via Telemetry."""
import unittest
from unittest.mock import Mock, patch

from pymavlink.dialects.v10 import ardupilotmega as mav

from telemetry import Telemetry


class TestParameters(unittest.TestCase):
    """Verify disarmed parameter list initiation, duplicate filtering, and missing-index backfill."""

    @patch("telemetry.time.monotonic", return_value=1)
    def test_read(self, _clock):
        """Fetch a two-entry parameter table including duplicate suppression and ordered output."""
        tx = mav.MAVLink(None, srcSystem=1, srcComponent=1)
        monitor = Telemetry()

        def accept(msg):
            """Pack and ingest one synthetic parameter or heartbeat packet."""
            msg.pack(tx)
            monitor.accept(msg, 1)

        for armed_flag in (128, 0):
            accept(tx.heartbeat_encode(2, 3, armed_flag, 0, 3))
            self.assertEqual("error" in monitor.parameters(True), bool(armed_flag))

        sender = Mock()
        monitor.params.poll(sender, monitor.source, monitor.last, 1)
        sender.param_request_list_send.assert_called_once_with(1, 1)

        param_row = tx.param_value_encode(b"RC1_MIN", 1000, 4, 2, 1)
        accept(param_row)
        accept(param_row)
        self.assertEqual(monitor.parameters()["rows"], [])

        monitor.params.poll(sender, monitor.source, monitor.last, 4)
        sender.param_request_read_send.assert_called_once_with(1, 1, b"", 0)

        accept(tx.param_value_encode(b"RC1_MAX", 2000, 4, 2, 0))
        self.assertEqual([row["name"] for row in monitor.parameters()["rows"]], ["RC1_MAX", "RC1_MIN"])
        self.assertEqual(len(sender.method_calls), 2)
