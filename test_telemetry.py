"""Unit tests for MAVLink decoding, freshness timeouts, PTY streaming, and mode commands."""
import io
import os
import pty
import select
import time
import unittest
from unittest.mock import patch

from pymavlink.dialects.v10 import ardupilotmega as mav

import app
from telemetry import Telemetry


class MonitorTest(unittest.TestCase):
    """Verify Telemetry packet decoding, expiration, stream requests, and set_mode."""

    def setUp(self):
        """Prepare standard standby heartbeat and 3D GPS test packets."""
        self.tx = mav.MAVLink(None, srcSystem=1, srcComponent=1)
        self.heartbeat = self.tx.heartbeat_encode(2, 3, 0, 0, 3)
        self.gps = self.tx.gps_raw_int_encode(0, 3, 0, 0, 0, 0, 0, 0, 0, 11)

    def _open_pty_monitor(self, request_streams=False):
        """Create an isolated PTY pair and start Telemetry against its slave tty."""
        master, slave = pty.openpty()
        self.addCleanup(os.close, master)
        self.addCleanup(os.close, slave)
        monitor = Telemetry(os.ttyname(slave), request_streams=request_streams)
        monitor.start()
        self.addCleanup(monitor.stop)

        for _ in range(60):
            if monitor.snapshot()["link"] == "Waiting for heartbeat":
                break
            time.sleep(0.05)

        return master, monitor

    def test_freshness(self):
        """Expire sensor readings and online status independently after FRESHNESS_SECONDS."""
        monitor = Telemetry()
        for msg, stamp in [(self.heartbeat, 0), (self.gps, 1), (self.heartbeat, 4)]:
            msg.pack(self.tx)
            monitor.accept(msg, stamp)

        self.assertTrue(monitor.snapshot(4)["gps"])
        self.assertEqual(monitor.snapshot(7)["link"], "Heartbeat only")
        self.assertFalse(monitor.snapshot(10)["flight_controller"])

        monitor.accept(self.heartbeat, 11)
        self.assertEqual(monitor.snapshot(11)["telemetry"], {})

    def test_stale_attitude_is_not_revived_by_a_fresh_heartbeat(self):
        """Ensure newer heartbeats never extend the TTL of stale attitude telemetry."""
        monitor = Telemetry()
        attitude = self.tx.attitude_encode(0, 0, 0, -1, 0, 0, 0)
        for msg, stamp in [(self.heartbeat, 0), (attitude, 1), (self.heartbeat, 5)]:
            msg.pack(self.tx)
            monitor.accept(msg, stamp)

        snapshot = monitor.snapshot(6)
        self.assertAlmostEqual(snapshot["telemetry"]["heading"], 302.70422, places=4)
        self.assertEqual(snapshot["fresh_messages"], ["ATTITUDE"])

        expired = monitor.snapshot(6.01)
        self.assertTrue(expired["flight_controller"])
        self.assertEqual(expired["fresh_messages"], [])
        self.assertEqual(expired["telemetry"], {})

    def test_usb_to_api(self):
        """Stream robust-parsed MAVLink packets over PTY through Telemetry into /api/status."""
        master, monitor = self._open_pty_monitor()
        with patch.object(app, "monitor", monitor):
            client = app.app.test_client()
            self.assertEqual(client.get("/").status_code, 200)

            def send(*messages):
                """Write noise-prefixed MAVLink frames to the PTY and poll /api/status."""
                os.write(master, b"junk" + b"".join(msg.pack(self.tx) for msg in messages))
                time.sleep(0.5)
                return client.get("/api/status").get_json()

            def battery(mv, pct):
                """Encode a SYS_STATUS message with battery voltage millivolts and remaining pct."""
                return self.tx.sys_status_encode(0, 0, 0, 0, mv, -1, pct, 0, 0, 0, 0, 0, 0)

            data = send(
                self.heartbeat,
                self.gps,
                battery(12450, 72),
                self.tx.global_position_int_encode(0, 0, 0, 0, 1234, 0, 0, 0, 0),
                self.tx.vfr_hud_encode(0, 2.5, 0, 18, 0, 0.75),
                self.tx.attitude_encode(0, 0.1, -0.2, 0, 0, 0, 0),
                self.tx.rc_channels_raw_encode(0, 0, 1500, 1510, 1000, 1495, 1800, 65535, 0, 0, 99),
                self.tx.servo_output_raw_encode(0, 0, 1000, 1000, 1100, 1000, 0, 0, 0, 0),
                self.tx.hwstatus_encode(4920, 0),
                self.tx.rangefinder_encode(1.42, 0.5),
            )
            self.assertTrue(data["flight_controller"])
            expected = {
                "fix": 3,
                "satellites": 11,
                "voltage_v": 12.45,
                "current_a": None,
                "battery_pct": 72,
                "relative_alt_m": 1.234,
                "speed_mps": 2.5,
                "climb": 0.75,
                "throttle": 18,
                "rc": [1500, 1510, 1000, 1495, 1800, None],
                "rc_rssi": 99,
                "servo": [1000, 1000, 1100, 1000],
                "board_v": 4.92,
                "i2c_errors": 0,
            }
            self.assertAlmostEqual(data["telemetry"].pop("roll"), 5.72958, places=4)
            self.assertAlmostEqual(data["telemetry"].pop("pitch"), -11.45916, places=4)
            self.assertAlmostEqual(data["telemetry"].pop("rangefinder_m"), 1.42, places=4)
            self.assertEqual(data["telemetry"].pop("heading"), 0.0)
            self.assertEqual(data["telemetry"], expected)

            data = send(battery(65535, -1))
            self.assertIsNone(data["telemetry"]["battery_pct"])
            self.assertIsNone(data["telemetry"]["voltage_v"])
            self.assertIsNone(data["telemetry"]["current_a"])
            self.assertFalse(select.select([master], [], [], 0.1)[0])

    def test_reconnect_after_usb_loss(self):
        monitor = Telemetry("simulated")
        delays = []
        def pump(*args):
            if not delays:
                monitor.last = time.monotonic()
            raise OSError("simulated USB disconnect")
        def wait(delay):
            delays.append(delay)
            self.assertFalse(monitor.snapshot()["flight_controller"])
            self.assertIsNone(monitor.sender)
            if len(delays) == 4:
                monitor._stop.set()
        with patch.object(monitor, "_open_and_pump_serial", pump), patch.object(monitor._stop, "wait", wait):
            monitor._read()
        self.assertEqual(delays, [0.25, 0.5, 1.0, 1.5])

    def test_stream_requests(self):
        """Verify request_streams emits all six ArduCopter MAV_DATA_STREAM subscriptions."""
        master, monitor = self._open_pty_monitor(request_streams=True)
        os.write(master, self.heartbeat.pack(self.tx))
        self.assertTrue(select.select([master], [], [], 4)[0])
        time.sleep(0.1)

        packets = mav.MAVLink(None).parse_buffer(os.read(master, 1024))
        self.assertEqual(
            [(pkt.req_stream_id, pkt.req_message_rate) for pkt in packets],
            [(2, 2), (3, 5), (6, 5), (10, 10), (11, 5), (12, 2)],
        )
        for pkt in packets:
            self.assertEqual(pkt.get_type(), "REQUEST_DATA_STREAM")
            self.assertEqual((pkt.target_system, pkt.target_component, pkt.start_stop), (1, 1, 1))

        os.write(master, self.gps.pack(self.tx))
        time.sleep(0.5)
        self.assertTrue(monitor.snapshot()["gps"])
        self.assertEqual(monitor.snapshot()["fresh_messages"], ["GPS_RAW_INT"])

    def test_power_fallback_and_statustext(self):
        """Verify BATTERY_STATUS fallback merging, POWER_STATUS/BATTERY2, and STATUSTEXT decay."""
        monitor = Telemetry()
        sys_zero = self.tx.sys_status_encode(0, 0, 0, 0, 0, -1, -1, 0, 0, 0, 0, 0, 0)
        batt_status = self.tx.battery_status_encode(
            0, 1, 2, 3000,
            [4100, 4100, 4100, 65535, 65535, 65535, 65535, 65535, 65535, 65535],
            1250, 420, 0, 81,
        )
        pwr = self.tx.power_status_encode(4980, 5050, 0)
        batt2 = self.tx.battery2_encode(11900, 320)
        txt = self.tx.statustext_encode(4, b"PreArm: RC not calibrated\x00\x00")

        for msg in (self.heartbeat, sys_zero, batt_status, pwr, batt2, txt):
            msg.pack(self.tx)
            monitor.accept(msg, 1.0)

        snap = monitor.snapshot(2.0)
        telemetry = snap["telemetry"]
        self.assertEqual(telemetry["voltage_v"], 12.3)
        self.assertEqual(telemetry["current_a"], 12.5)
        self.assertEqual(telemetry["battery_pct"], 81)
        self.assertEqual(telemetry["mah_used"], 420)
        self.assertEqual(telemetry["board_v"], 4.98)
        self.assertEqual(telemetry["servo_v"], 5.05)
        self.assertEqual(telemetry["battery2_v"], 11.9)
        self.assertEqual(telemetry["battery2_a"], 3.2)
        self.assertEqual(snap["status_text"], "PreArm: RC not calibrated")
        self.assertIsNone(monitor.snapshot(32.0)["status_text"])

    def test_reboot_resets_stream_requests(self):
        """Reset stream subscription attempts when the autopilot reports a booting system status."""
        monitor = Telemetry(request_streams=True)
        hb_standby = self.heartbeat
        hb_boot = self.tx.heartbeat_encode(2, 3, 0, 0, 1)
        hb_standby.pack(self.tx)
        hb_boot.pack(self.tx)

        monitor.accept(hb_standby, 0)
        monitor.attempts = 3
        monitor.next_request = 100
        monitor.accept(hb_boot, 2)
        self.assertEqual(monitor.attempts, 0)
        self.assertEqual(monitor.next_request, 4)

    def test_set_mode(self):
        """Verify disarmed guards, SET_MODE wire frame, heartbeat confirmation, ACK refusal, and timeout."""
        stream = io.BytesIO()
        monitor = Telemetry()
        monitor.sender = mav.MAVLink(stream, srcSystem=254, srcComponent=190)

        def send_hb(armed=0, mode=0, age=0):
            """Feed a heartbeat with configurable arming bit, custom_mode, and monotonic age."""
            hb = self.tx.heartbeat_encode(2, 3, armed, mode, 3)
            hb.pack(self.tx)
            monitor.accept(hb, time.monotonic() - age)

        for armed, age in [(128, 0), (0, 2.0)]:
            send_hb(armed=armed, mode=0, age=age)
            self.assertIn("error", monitor.set_mode(5))

        send_hb(armed=0, mode=0, age=0)
        for bad_mode in [True, 99, 5.0, "Loiter"]:
            self.assertIn("error", monitor.set_mode(bad_mode))

        self.assertEqual(monitor.set_mode(0)["message"], "Mode already Stabilize.")
        self.assertEqual(stream.getvalue(), b"")

        monitor.params.state = "reading"
        self.assertIn("error", monitor.set_mode(5))
        monitor.params.state = "idle"

        def accept_loiter(_timeout):
            """Simulate a matching HEARTBEAT(Loiter) arriving while set_mode waits."""
            hb = self.tx.heartbeat_encode(2, 3, 0, 5, 3)
            hb.pack(self.tx)
            monitor.accept(hb, time.monotonic())
            return monitor.mode_event.is_set()

        with patch.object(monitor.mode_event, "wait", accept_loiter):
            ok = monitor.set_mode(5)
        self.assertEqual(ok, {"mode": 5, "message": "Controller switched to Loiter."})

        (packet,) = self.tx.parse_buffer(stream.getvalue())
        self.assertEqual(packet.get_type(), "SET_MODE")
        self.assertEqual((packet.target_system, packet.base_mode, packet.custom_mode), (1, 1, 5))

        def reject_with_ack(_timeout):
            """Simulate controller STATUSTEXT + non-zero COMMAND_ACK rejecting mode switch."""
            txt = self.tx.statustext_encode(4, b"Mode change failed\x00\x00")
            txt.pack(self.tx)
            monitor.accept(txt, time.monotonic())
            ack = self.tx.command_ack_encode(176, 4)
            ack.pack(self.tx)
            monitor.accept(ack, time.monotonic())
            return monitor.mode_event.is_set()

        with patch.object(monitor.mode_event, "wait", reject_with_ack):
            declined = monitor.set_mode(2)
        self.assertEqual(declined["error"], "Controller declined AltHold (result 4) (Mode change failed).")

        def timeout_with_status(_timeout):
            """Simulate missing confirmation while controller emits a GPS prearm warning."""
            txt = self.tx.statustext_encode(4, b"Need GPS 3D fix\x00\x00")
            txt.pack(self.tx)
            monitor.accept(txt, time.monotonic())
            return False

        with patch.object(monitor.mode_event, "wait", timeout_with_status):
            timed_out = monitor.set_mode(6)
        self.assertEqual(timed_out["error"], "Controller did not switch to RTL (Need GPS 3D fix).")


class PositionTimingTest(unittest.TestCase):
    """Verify per-message sample_age calculation and HDOP/mode extraction."""

    def test_freshness_and_quality(self):
        """Record distinct arrival timestamps across heartbeat, GPS, and global position packets."""
        tx = mav.MAVLink(None, srcSystem=1, srcComponent=1)
        monitor = Telemetry()
        messages = [
            tx.heartbeat_encode(2, 3, 128, 5, 3),
            tx.gps_raw_int_encode(0, 3, 0, 0, 0, 125, 0, 0, 0, 10),
            tx.global_position_int_encode(10, 360000000, -860000000, 0, 1234, 0, 0, 0, 0),
        ]
        for idx, msg in enumerate(messages):
            msg.pack(tx)
            monitor.accept(msg, idx)

        snapshot = monitor.snapshot(3)
        self.assertEqual(snapshot["sample_age"], {"position": 1, "gps": 2, "speed": None})
        self.assertEqual(snapshot["position_stamp"], 2)
        self.assertEqual(snapshot["telemetry"]["hdop"], 1.25)
        self.assertEqual(snapshot["mode"], 5)
