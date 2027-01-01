"""Unit tests for disarmed bench motor testing and flight-mode switching."""
import io
import time
import unittest
from unittest.mock import patch

from pymavlink.dialects.v10 import ardupilotmega as mav

import app
from telemetry import Telemetry

BENCH_KEY = "a" * 64


class BenchTest(unittest.TestCase):
    """Verify Telemetry safety interlocks and Flask bench HTTP authorization."""

    def setUp(self):
        """Attach an in-memory MAVLink output buffer to a fresh Telemetry monitor."""
        self.monitor = Telemetry()
        self.stream = io.BytesIO()
        self.monitor.sender = mav.MAVLink(self.stream, srcSystem=254, srcComponent=190)
        self.tx = mav.MAVLink(None, srcSystem=1, srcComponent=1)

    def beat(self, armed=0, state=3, age=0):
        """Inject a synthetic ArduCopter heartbeat with configurable arming, state, and age."""
        msg = self.tx.heartbeat_encode(2, 3, armed, 0, state)
        msg.pack(self.tx)
        self.monitor.accept(msg, time.monotonic() - age)

    def test_guards(self):
        """Reject motor test when armed, out of standby, stale, invalid motor ID, or reading params."""
        for args in [(128,), (0, 4), (0, 3, 2)]:
            self.beat(*args)
            self.assertIn("error", self.monitor.motor_test(1))

        self.beat()
        for motor in [True, 0, 5, 1.0, "1"]:
            self.assertIn("error", self.monitor.motor_test(motor))

        self.monitor.params.state = "reading"
        self.assertIn("error", self.monitor.motor_test(1))
        self.assertEqual(self.stream.getvalue(), b"")

    def test_single_packet(self):
        """Verify motor test emits exactly one MAV_CMD_DO_MOTOR_TEST packet and enforces cooldown."""
        self.beat()

        def acknowledge(_timeout):
            """Feed an accepted COMMAND_ACK for MAV_CMD_DO_MOTOR_TEST (209)."""
            msg = self.tx.command_ack_encode(209, 0)
            msg.pack(self.tx)
            self.monitor.accept(msg, time.monotonic())
            return self.monitor.ack.is_set()

        with patch.object(self.monitor.ack, "wait", acknowledge):
            self.assertIn("message", self.monitor.motor_test(3))

        self.assertIn("error", self.monitor.motor_test(3))
        (packet,) = self.tx.parse_buffer(self.stream.getvalue())
        self.assertEqual((packet.command, packet.target_system, packet.target_component), (209, 1, 1))
        self.assertEqual([getattr(packet, f"param{i}") for i in range(1, 8)], [3, 0, 5, 1, 1, 0, 0])

    def test_capture_short_output_change(self):
        self.beat()
        def output(at, pwm):
            msg = self.tx.servo_output_raw_encode(0, 0, pwm, 1097, 1097, 1097, 0, 0, 0, 0)
            msg.pack(self.tx)
            self.monitor.accept(msg, at)
        output(time.monotonic(), 1097)
        with patch.object(self.monitor.ack, "wait", return_value=False):
            self.assertIn("error", self.monitor.motor_test(1))
        t = self.monitor._motor_trace["start"]
        output(t + .15, 1140)
        output(t + .6, 1097)
        output(t + 1.2, 1500)
        self.assertIsNone(self.monitor.snapshot(t + .8)["motor_observation"])
        result = self.monitor.snapshot(t + 2)["motor_observation"]
        self.assertEqual(result, dict(sequence=1, baseline=[1097]*4, samples=2,
                                      peak=[1140,1097,1097,1097]))
        self.assertIsNone(self.monitor.snapshot(t + 11)["motor_observation"])

    def test_pi_access(self):
        """Verify /api/motor-test rejects bad keys or Origin headers before invoking Telemetry."""
        client = app.app.test_client()
        with patch.object(app, "bench_key", return_value=BENCH_KEY), \
                patch.object(app, "bridge", None), \
                patch.object(app, "monitor") as monitor:
            monitor.motor_test.return_value = {"message": "mock"}
            bad_headers = [{}, {"X-Bench-Key": "b" * 64}, {"X-Bench-Key": BENCH_KEY, "Origin": "https://example.com"}]
            for headers in bad_headers:
                self.assertEqual(client.post("/api/motor-test", json={"motor": 1}, headers=headers).status_code, 403)

            headers = {"X-Bench-Key": BENCH_KEY}
            self.assertEqual(
                client.post("/api/motor-test", json={"motor": 1, "power": 99}, headers=headers).status_code,
                400,
            )
            monitor.motor_test.assert_not_called()
            self.assertEqual(client.post("/api/motor-test", json={"motor": 1}, headers=headers).status_code, 200)
            monitor.motor_test.assert_called_once_with(1)

    def test_mode_endpoint(self):
        """Verify /api/mode auth across bench_key, TLS hotspot, and PiBridge paths."""
        client = app.app.test_client()
        with patch.object(app, "bench_key", return_value=BENCH_KEY), \
                patch.object(app, "bridge", None), \
                patch.object(app, "monitor") as monitor:
            monitor.set_mode.return_value = {"mode": 5, "message": "Controller switched to Loiter."}
            bad_headers = [{}, {"X-Bench-Key": "b" * 64}, {"X-Bench-Key": BENCH_KEY, "Origin": "https://example.com"}]
            for headers in bad_headers:
                self.assertEqual(client.post("/api/mode", json={"mode": 5}, headers=headers).status_code, 403)

            headers = {"X-Bench-Key": BENCH_KEY}
            for payload in [{"mode": 99}, {"mode": True}, {"mode": "Loiter"}, {"mode": 5, "extra": 1}]:
                self.assertEqual(client.post("/api/mode", json=payload, headers=headers).status_code, 400)
            monitor.set_mode.assert_not_called()

            res = client.post("/api/mode", json={"mode": 5}, headers=headers)
            self.assertEqual(res.status_code, 200)
            self.assertEqual(res.get_json()["mode"], 5)
            monitor.set_mode.assert_called_once_with(5)

            monitor.set_mode.return_value = {"error": "Need a fresh disarmed controller heartbeat."}
            self.assertEqual(client.post("/api/mode", json={"mode": 2}, headers=headers).status_code, 409)

        with patch.object(app, "hotspot", return_value=True), \
                patch.object(app, "bridge", None), \
                patch.object(app, "monitor") as monitor:
            monitor.set_mode.return_value = {"mode": 2, "message": "Controller switched to AltHold."}
            self.assertEqual(
                client.post("/api/mode", json={"mode": 2}, headers={"Origin": "https://10.42.0.1"}).status_code,
                403,
            )
            self.assertEqual(
                client.post("/api/mode", json={"mode": 2}, headers={"X-Farm-Action": "set-mode"}).status_code,
                403,
            )
            res = client.post(
                "/api/mode",
                json={"mode": 2},
                headers={"Origin": "https://10.42.0.1", "X-Farm-Action": "set-mode"},
            )
            self.assertEqual(res.status_code, 200)
            monitor.set_mode.assert_called_once_with(2)

        with patch.object(app, "hotspot", return_value=False), \
                patch.object(app, "bench_key", return_value=BENCH_KEY), \
                patch.object(app, "bridge") as bridge:
            bridge.set_mode.return_value = {"mode": 6, "message": "Controller switched to RTL."}
            self.assertEqual(
                client.post(
                    "/api/mode",
                    json={"mode": 6},
                    headers={"Host": "127.0.0.1:18747", "Origin": "http://127.0.0.1:18747"},
                ).status_code,
                403,
            )
            res = client.post(
                "/api/mode",
                json={"mode": 6},
                headers={"Host": "127.0.0.1:18747", "Origin": "http://127.0.0.1:18747", "X-Farm-Action": "set-mode"},
            )
            self.assertEqual(res.status_code, 200)
            bridge.set_mode.assert_called_once_with(6, BENCH_KEY)
