"""Unit tests for USDA NAIP area planning and wireless WebSocket camera commands."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

import app
import area

try:
    import wireless as w
except ImportError:
    w = None


class AreaTests(unittest.TestCase):
    """Verify offline NAIP coverage geometry and validation guards."""

    def test_area(self):
        """Compute expected pixel dimensions and WGS84 bounds for a valid field rectangle."""
        source = {
            "origin": [40, -92],
            "fields": [{"id": "A", "points": [[0, 0], [120, 0], [120, 240]]}],
        }
        info = area.coverage(source, "A", 0.6)
        self.assertEqual(info["size"], [400, 600])
        self.assertLess(info["bounds"][0], -92)
        self.assertGreater(info["bounds"][3], 40)

        with self.assertRaises(ValueError):
            area.coverage(source, "missing", 1.2)


@unittest.skipUnless(w, "Install Flask-Sock for wireless tests")
class LinkTests(unittest.TestCase):
    """Verify idempotent photo captures and storage-reserve enforcement on wireless.py."""

    def setUp(self):
        """Redirect DATA/CAPTURES to a temporary directory with a stubbed camera frame."""
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        camera = Mock()
        camera.get_frame.return_value = b"frame"
        patcher = patch.multiple(app, DATA=Path(temp.name), CAPTURES=Path(temp.name), camera=camera)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.msg = {"id": str(uuid4()), "action": "photo"}

    @patch("wireless.free", return_value=2_000_000_000)
    def test_duplicate(self, _free):
        """Replay identical UUID commands from SQLite without capturing duplicate photos."""
        res = w.command(self.msg)
        self.assertTrue(res["ok"])
        self.assertEqual(w.command(self.msg), res)
        self.assertEqual(len(list(app.CAPTURES.glob("*.jpg"))), 1)

        with self.assertRaises(ValueError):
            w.command(dict(self.msg, action="move"))

    @patch("wireless.free", return_value=500)
    def test_storage(self, _free):
        """Block captures with HTTP 507 or ok=False when disk free space is below reserve."""
        with self.assertLogs(app.app.logger):
            self.assertFalse(w.command(self.msg)["ok"])

        self.assertEqual(app.app.test_client().post("/capture").status_code, 507)
        self.assertFalse(list(app.CAPTURES.glob("*.jpg")))
