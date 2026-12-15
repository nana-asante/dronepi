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
    def setUp(self):
        self.tx = mav.MAVLink(None, srcSystem=1, srcComponent=1)
        self.heartbeat = self.tx.heartbeat_encode(2, 3, 0, 0, 3)
        self.gps = self.tx.gps_raw_int_encode(0, 3, 0, 0, 0, 0, 0, 0, 0, 11)

    def test_freshness(self):
        monitor = Telemetry()
        for msg, stamp in [(self.heartbeat, 0), (self.gps, 1), (self.heartbeat, 4)]:
            msg.pack(self.tx)
            monitor.accept(msg, stamp)
        self.assertTrue(monitor.snapshot(4)["gps"])
        self.assertEqual(monitor.snapshot(7)["link"], "Heartbeat only")
        self.assertFalse(monitor.snapshot(10)["flight_controller"])
        monitor.accept(self.heartbeat, 11)
        self.assertEqual(monitor.snapshot(11)["telemetry"], {})

    def test_usb_to_api(self):
        master, slave = pty.openpty()
        self.addCleanup(os.close, master)
        self.addCleanup(os.close, slave)
        monitor = Telemetry(os.ttyname(slave))
        monitor.start()
        self.addCleanup(monitor.stop)
        with patch.object(app, "monitor", monitor):
            client = app.app.test_client()
            self.assertEqual(client.get("/").status_code, 200)
            for _ in range(50):
                if monitor.snapshot()["link"] == "Waiting for heartbeat":
                    break
                time.sleep(.05)

            def send(*messages):
                os.write(master, b"junk" + b"".join(m.pack(self.tx) for m in messages))
                time.sleep(.5)
                return client.get("/api/status").get_json()

            def battery(mv, pct):
                return self.tx.sys_status_encode(0, 0, 0, 0, mv, -1, pct, 0, 0, 0, 0, 0, 0)

            data = send(self.heartbeat, self.gps, battery(12450, 72),
                        self.tx.global_position_int_encode(0, 0, 0, 0, 1234, 0, 0, 0, 0),
                        self.tx.vfr_hud_encode(0, 2.5, 0, 0, 0, 0))
            self.assertTrue(data["flight_controller"])
            self.assertEqual(data["telemetry"], dict(fix=3, satellites=11, voltage_v=12.45,
                             battery_pct=72, relative_alt_m=1.234, speed_mps=2.5))
            data = send(battery(65535, -1))
            self.assertIsNone(data["telemetry"]["battery_pct"])
            self.assertIsNone(data["telemetry"]["voltage_v"])
            self.assertFalse(select.select([master], [], [], .1)[0])

    def test_stream_requests(self):
        master, slave = pty.openpty()
        self.addCleanup(os.close, master)
        self.addCleanup(os.close, slave)
        monitor = Telemetry(os.ttyname(slave), request_streams=True)
        monitor.start()
        self.addCleanup(monitor.stop)
        for _ in range(60):
            if monitor.snapshot()["link"] == "Waiting for heartbeat":
                break
            time.sleep(.05)
        os.write(master, self.heartbeat.pack(self.tx))
        self.assertTrue(select.select([master], [], [], 4)[0])
        time.sleep(.1)
        packets = mav.MAVLink(None).parse_buffer(os.read(master, 1024))
        self.assertEqual([p.req_stream_id for p in packets], [2, 6, 11])
        for p in packets:
            self.assertEqual(p.get_type(), "REQUEST_DATA_STREAM")
            self.assertEqual((p.target_system, p.target_component, p.req_message_rate,
                              p.start_stop), (1, 1, 1, 1))
        os.write(master, self.gps.pack(self.tx))
        time.sleep(.5)
        self.assertTrue(monitor.snapshot()["gps"])
        self.assertEqual(monitor.snapshot()["fresh_messages"], ["GPS_RAW_INT"])
