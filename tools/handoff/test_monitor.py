import io
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import monitor


class MonitorTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        for name, value in (("LOG", Path(tmp.name)/"events.log"), ("previous", {}),
                            ("state", monitor.state.copy())):
            mock = patch.object(monitor, name, value)
            mock.start()
            self.addCleanup(mock.stop)

    def test_privacy_and_freshness(self):
        with patch.object(monitor.time, "monotonic", return_value=100):
            monitor.telemetry(200, b'{"camera":true,"flight_controller":true,"heartbeat_age":0.3,"position":[32,41],"secret":"private"}')
        with patch.object(monitor.time, "monotonic", return_value=105):
            result = monitor.snapshot()
        self.assertEqual(result["status"], 5)
        self.assertEqual(result["heartbeat"], 5.3)
        self.assertNotIn("position", result)
        self.assertNotIn("private", monitor.LOG.read_text())

    def test_errors(self):
        monitor.telemetry(200, b"broken")
        self.assertEqual(monitor.snapshot()["code"], 0)
        monitor.telemetry(401, b"")
        self.assertEqual(monitor.snapshot()["code"], 401)

    def test_split_markers_and_padding(self):
        output = io.BytesIO()
        source = unittest.mock.Mock()
        source.read1.side_effect = [b"jpeg\xff", b"\xd9padding\xff\xd9", b""]
        monitor.forward(source, output)
        self.assertEqual(output.getvalue(), b"jpeg\xff\xd9padding\xff\xd9")
        self.assertEqual(monitor.snapshot()["frames"], 2)
        self.assertFalse(monitor.snapshot()["active"])

    def test_timeout(self):
        source = unittest.mock.Mock()
        source.read1.side_effect = TimeoutError()
        with self.assertRaises(TimeoutError):
            monitor.forward(source, io.BytesIO())
        self.assertFalse(monitor.snapshot()["active"])
        self.assertIn("upstream read failed", monitor.LOG.read_text())

    def test_legacy_guard_is_scoped_and_idempotent(self):
        original = b'if (status.camera && !document.hidden) { img.src = "/stream"; }'
        guarded = monitor.guard_camera(original)
        self.assertTrue(guarded.startswith(b"if (img.dataset.cameraOwner) return;"))
        self.assertTrue(guarded.endswith(original))
        self.assertEqual(monitor.guard_camera(guarded), guarded)
        self.assertEqual(monitor.guard_camera(b"unrelated"), b"unrelated")

    def test_telemetry_failure_does_not_end_video(self):
        monitor.state.update(active=True, frames=47, stream=7)
        for code, body in [(502, b""), (200, b'{"camera":false}'), (200, b"?")]:
            monitor.telemetry(code, body)
            data = monitor.snapshot()
            self.assertTrue(data["active"])
            self.assertEqual((data["frames"], data["stream"]), (47, 7))

    def test_camera_feed_resumes_with_only_the_latest_frame(self):
        feed = monitor.CameraFeed("test")
        feed.write(b"headers\xff")
        feed.write(b"\xd8abc\xff")
        feed.write(b"\xd9\r\nheaders\xff\xd8new\xff\xd9")
        self.assertEqual(feed.sequence, 2)
        self.assertEqual(feed.latest, b"\xff\xd8new\xff\xd9")
        feed.expires = 0
        with self.assertRaises(StopIteration):
            feed.write(b"\xff\xd8end\xff\xd9")
        self.assertTrue(feed.closed)
