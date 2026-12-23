"""Unit tests for the local Flask dashboard routes and Mac PiBridge proxy."""
import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from pymavlink.dialects.v10 import ardupilotmega as mav

import app
from telemetry import Telemetry


class DashboardTest(unittest.TestCase):
    """Verify dashboard workspace state, capture handling, media safety, and GPS freshness."""

    def setUp(self):
        """Isolate DATA/CAPTURES directories and reset telemetry state per test."""
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        (root / "captures").mkdir()

        patches = patch.multiple(
            app,
            DATA=root,
            CAPTURES=root / "captures",
            camera=None,
            monitor=Telemetry(),
        )
        patches.start()
        self.addCleanup(patches.stop)
        self.client = app.app.test_client()

    def test_fpv_only(self):
        """Ensure root serves the FPV cockpit shell while legacy farm routes return 404."""
        html = self.client.get("/").get_data(as_text=True)
        self.assertIn("/static/fpv/deck.js", html)
        self.assertNotIn("/farm", html)

        for url in ("/farm", "/static/app.js", "/static/plans.js", "/static/records.js"):
            self.assertEqual(self.client.get(url).status_code, 404)

    def test_empty_workspace_and_no_hardware(self):
        """Ensure missing hardware reports safe unavailable status without failing empty lists."""
        self.assertFalse(self.client.get("/api/status").json["camera"])
        self.assertEqual(self.client.get("/stream").status_code, 503)
        self.assertEqual(self.client.post("/capture").status_code, 503)
        self.assertEqual(self.client.get("/api/farm").json["fields"], [])
        self.assertEqual(self.client.get("/api/photos").json["photos"], [])

    def test_camera_startup_failure_keeps_telemetry_available(self):
        """Ensure camera probe errors report issue codes without blocking telemetry endpoints."""
        cases = [
            (RuntimeError("No camera number 0 found"), "not_detected"),
            (RuntimeError("Device or resource busy"), "startup_failed"),
        ]
        for error, issue in cases:
            module = Mock()
            module.DroneCamera.side_effect = error
            with patch.dict("sys.modules", {"camera": module}), self.assertLogs(app.app.logger):
                camera, reason = app.open_camera()

            with patch.multiple(app, camera=camera, camera_issue=reason), patch.object(
                app.monitor, "snapshot", return_value={"flight_controller": True}
            ):
                status = self.client.get("/api/status").json
                self.assertTrue(status["flight_controller"])
                self.assertFalse(status["camera"])
                self.assertEqual(status["camera_issue"], issue)
                self.assertEqual(self.client.get("/stream").status_code, 503)
                self.assertEqual(self.client.post("/capture").status_code, 503)

    def test_prevent_lost_updates(self):
        """Verify optimistic concurrency version checks on PUT /api/farm."""
        farm = self.client.get("/api/farm").json
        farm["name"] = "First change"
        self.assertEqual(self.client.put("/api/farm", json=farm).json["version"], 1)

        farm["name"] = "Stale change"
        self.assertEqual(self.client.put("/api/farm", json=farm).status_code, 409)
        self.assertEqual(self.client.get("/api/farm").json["name"], "First change")

    def test_capture_metadata_and_download(self):
        """Verify POST /capture writes GPS metadata sidecar and serves the saved photo."""
        with patch.object(app, "camera") as camera, patch.object(app.monitor, "snapshot") as status:
            camera.get_frame.return_value = b"frame bytes"
            status.return_value = {"position": [40.0, -91.0]}

            with self.client.post("/capture") as response:
                self.assertEqual(response.data, b"frame bytes")
                self.assertIn("attachment", response.headers["Content-Disposition"])

            photo = self.client.get("/api/photos").json["photos"][0]
            self.assertEqual(photo["gps"], [40.0, -91.0])
            with self.client.get("/media/" + photo["id"]) as result:
                self.assertEqual(result.data, b"frame bytes")

    def test_assign_archived_photo_without_changing_file(self):
        """Verify field tagging creates sidecar JSON while leaving archived JPEGs byte-identical."""
        name = "20261215_160820_177030.jpg"
        path = app.CAPTURES / name
        path.write_bytes(b"unchanged")

        farm = self.client.get("/api/farm").json
        farm["fields"].append(
            {"id": "west", "name": "West", "points": [[0, 0], [50, 0], [50, 50]]}
        )
        self.client.put("/api/farm", json=farm)

        url = "/api/photos/" + name
        self.assertEqual(self.client.patch(url, json={"field": "missing"}).status_code, 400)
        self.assertEqual(self.client.patch(url, json={"field": "west"}).status_code, 200)
        self.assertEqual(self.client.get("/api/photos").json["photos"][0]["field"], "west")
        self.assertEqual(path.read_bytes(), b"unchanged")

    def test_import_and_private_files(self):
        """Verify non-JPEG photo rejection, path traversal protection, and cross-site blocks."""
        bad_upload = {"image": (io.BytesIO(b"not an image"), "file.jpg")}
        self.assertEqual(self.client.post("/api/photos", data=bad_upload).status_code, 400)
        self.assertEqual(self.client.get("/media/farm.json").status_code, 404)
        self.assertEqual(self.client.get("/media/../app.py").status_code, 404)
        self.assertEqual(
            self.client.post("/api/map", headers={"Sec-Fetch-Site": "cross-site"}).status_code,
            403,
        )

    def test_position_requires_both_fresh_fix_and_coordinates(self):
        """Ensure snapshot positions require both fresh GPS_RAW_INT 3D fix and GLOBAL_POSITION_INT."""
        tx = mav.MAVLink(None, srcSystem=1, srcComponent=1)
        monitor = Telemetry()

        def accept(msg, stamp):
            """Pack and feed a synthetic MAVLink packet at the given monotonic timestamp."""
            msg.pack(tx)
            monitor.accept(msg, stamp)

        heartbeat = tx.heartbeat_encode(2, 3, 0, 0, 3)
        position = tx.global_position_int_encode(0, 400000000, -910000000, 0, 0, 0, 0, 0, 0)
        fix = tx.gps_raw_int_encode(0, 3, 0, 0, 0, 0, 0, 0, 0, 11)

        accept(heartbeat, 0)
        accept(position, 1)
        self.assertIsNone(monitor.snapshot(1)["position"])

        accept(fix, 2)
        self.assertEqual(monitor.snapshot(2)["position"], [40.0, -91.0])

        accept(heartbeat, 5)
        self.assertIsNone(monitor.snapshot(7)["position"])

        accept(position, 8)
        self.assertIsNone(monitor.snapshot(8)["position"])


class PiBridgeTest(unittest.TestCase):
    """Verify Mac PiBridge launcher guards, offline handling, status parsing, and stream proxy."""

    def setUp(self):
        """Patch a local PiBridge instance onto the Flask app."""
        self.bridge = app.PiBridge(18080, "/test/Connect DronePi.command")
        target = patch.object(app, "bridge", self.bridge)
        target.start()
        self.addCleanup(target.stop)
        self.client = app.app.test_client()
        self.headers = {"Origin": "http://localhost", "X-Farm-Action": "connect"}

    def test_connect_requires_local_origin_and_explicit_click(self):
        """Reject POST /api/connect requests lacking local origin or action header."""
        with patch("pi_bridge.subprocess.run") as launch:
            self.assertEqual(self.client.post("/api/connect").status_code, 403)
            self.assertEqual(
                self.client.post(
                    "/api/connect",
                    headers={**self.headers, "Origin": "https://example.org"},
                ).status_code,
                403,
            )
            launch.assert_not_called()

    def test_lost_tunnel_clears_data_and_only_click_opens_terminal(self):
        """Verify unreachable tunnel returns offline status and rate-limits connect helper launches."""
        with patch.object(self.bridge, "_request", side_effect=ConnectionRefusedError), \
                patch("pi_bridge.subprocess.run") as launch:
            result = self.client.get("/api/status").json
            self.assertFalse(result["pi_online"])
            self.assertEqual(result["telemetry"], {})
            launch.assert_not_called()

            for _ in range(2):
                self.assertTrue(self.client.post("/api/connect", headers=self.headers).json["opening"])
            launch.assert_called_once()

    def test_camera_health_independent_of_controller(self):
        """Verify controller connectivity remains online when camera reports False."""
        with patch.object(self.bridge, "_request") as remote, patch("pi_bridge.subprocess.run") as launch:
            response = remote.return_value.__enter__.return_value
            response.status = 200
            response.read.return_value = (
                b'{"camera":false,"flight_controller":true,'
                b'"link":"Connected","telemetry":{"fix":1}}'
            )

            result = self.client.post("/api/connect", headers=self.headers).json
            self.assertTrue(result["pi_online"])
            self.assertTrue(result["flight_controller"])
            self.assertFalse(result["camera"])
            launch.assert_not_called()

    def test_stream_forwards_chunks_and_closes(self):
        """Verify multipart MJPEG stream forwarding closes the upstream socket on completion."""
        with patch.object(self.bridge, "_request") as remote:
            source = remote.return_value
            source.status = 200
            source.headers.get_content_type.return_value = "multipart/x-mixed-replace"
            source.headers.get_boundary.return_value = "frame"
            source.read1.side_effect = [b"--frame\r\n", b"second chunk", b""]

            with self.client.get("/stream") as result:
                self.assertEqual(result.data, b"--frame\r\nsecond chunk")
            source.close.assert_called_once()
