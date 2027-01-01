"""Unit tests for the macOS cockpit HTTP-to-TLS relay pool and browser handoff launcher."""
import http.client
import http.server
import json
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import cockpit
import handoff as app


class BrowserTest(unittest.TestCase):
    """Verify automatic FarmDrone browser launch debouncing and TLS certificate gating."""

    def setUp(self):
        """Reset module launch state and stub configured host, hotspot, and subprocess checks."""
        app.joined = False
        app.last_open = -60
        host_patch = patch.object(app, "HOST", "example.duckdns.org")
        host_patch.start()
        self.addCleanup(host_patch.stop)
        for name in ("record", "on_hotspot", "socket.gethostbyname_ex", "subprocess.run"):
            mock = patch("handoff." + name)
            setattr(self, name.split(".")[-1], mock.start())
            self.addCleanup(mock.stop)

        self.on_hotspot.return_value = True
        self.gethostbyname_ex.return_value = ("", [], ["10.42.0.1"])
        self.run.return_value = SimpleNamespace(returncode=0, stdout="10.42.0.1 401")

    def test_one_launch_per_join(self):
        """Ensure automatic polling launches the cockpit once per Wi-Fi association."""
        for _ in range(3):
            self.assertEqual(app.launch(True), 204)

        self.assertEqual(self.run.call_count, 2)
        self.run.assert_called_with(["/usr/bin/open", app.cockpit.LOCAL + "/#flight"], timeout=6)

        self.on_hotspot.return_value = False
        app.launch(True)
        self.on_hotspot.return_value = True
        app.launch(True)
        self.assertEqual(self.run.call_count, 4)

    def test_wrong_dns_is_ignored_but_invalid_certificate_blocks_launch(self):
        """Ignore poisoned external DNS while blocking launch if TLS verification fails."""
        self.gethostbyname_ex.return_value = ("", [], ["192.168.1.1"])
        self.assertEqual(app.launch(True), 204)

        app.joined = False
        self.run.reset_mock()
        self.run.return_value = SimpleNamespace(returncode=60, stdout="10.42.0.1 000")
        self.assertEqual(app.launch(True), 503)
        self.assertTrue(all(call.args[0][0] == "/usr/bin/curl" for call in self.run.call_args_list))

        with patch.object(app, "HOST", ""):
            self.run.reset_mock()
            self.assertEqual(app.launch(True), 503)
            self.run.assert_not_called()


@patch.object(cockpit.monitor, "record", lambda *_: None)
class RelayPoolTest(unittest.TestCase):
    """Verify connection pool reuse, stale-socket retry, and local Ollama route isolation."""

    def _start_server(self, handler_cls):
        """Start a daemon ThreadingHTTPServer bound to an ephemeral loopback port."""
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        return server.server_address[1]

    @staticmethod
    def _request_relay(port, method, path, body=None, headers=None):
        """Issue one loopback HTTP request against the local Cockpit relay."""
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
        try:
            conn.request(method, path, body, {"Host": cockpit.LOCAL[7:], **(headers or {})})
            res = conn.getresponse()
            return res.status, res.read()
        finally:
            conn.close()

    def test_skill_replication_and_origin_checks(self):
        import json
        import tempfile
        from pathlib import Path

        port = self._start_server(cockpit.Cockpit)
        headers = {"Origin": cockpit.LOCAL, "Content-Type": "application/json"}
        items = [{"trigger":"rise", "reasoning":"up", "steps":[{"action":"offset","value":[0,1,0]}]}]
        body = json.dumps({"skills": items}).encode()
        with tempfile.TemporaryDirectory() as root, patch.object(
            cockpit.skill_store, "PATH", Path(root) / "skills.json"
        ), patch.object(cockpit, "Pi") as pi:
            self.assertEqual(self._request_relay(port, "PUT", "/api/skills", body)[0], 403)
            self.assertEqual(self._request_relay(port, "PUT", "/api/status", body, headers)[0], 405)
            pi.assert_not_called()
            response = pi.return_value.getresponse.return_value
            response.status = 200
            response.read.return_value = body
            status, result = self._request_relay(port, "PUT", "/api/skills", body, headers)
            self.assertEqual(status, 200)
            self.assertTrue(json.loads(result)["synced"])
            self.assertEqual(pi.return_value.request.call_args.args[:3], ("PUT", "/api/skills", body))
            pi.return_value.request.side_effect = TimeoutError()
            status, result = self._request_relay(port, "GET", "/api/skills")
            self.assertEqual(json.loads(result), {"skills": items, "synced": False})

    def test_offline_assets_and_request_guards(self):
        port = self._start_server(cockpit.Cockpit)
        with patch.object(cockpit, "Pi", side_effect=AssertionError("unexpected Pi connection")):
            for name in ("deck.js", "depth-worker.js", "tn/major.gz", "depth.onnx",
                         "ort-wasm-simd-threaded.wasm", "tennessee-aerial/progress.json"):
                self.assertEqual(self._request_relay(port, "HEAD", "/static/fpv/" + name), (200, b""))
            status, body = self._request_relay(port, "GET", "/static/fpv/deck.js")
            self.assertEqual(status, 200)
            self.assertIn(b"img.dataset.cameraOwner", body)
            status, _ = self._request_relay(port, "GET", "/static/fpv/deck.js", headers={"Origin":"https://invalid.example"})
            self.assertEqual(status, 403)
        for name in ("../cockpit.py", "tn/../../host", ".env", "tennessee-aerial/download.lock"):
            self.assertFalse(cockpit.flight_assets.serve(None, "/static/fpv/" + name))

    def test_reuses_keepalive_connection_and_retries_stale_socket(self):
        """Reuse healthy idle sockets and retry once on dropped keep-alive connections."""
        connections = []
        drops = []

        class Upstream(http.server.BaseHTTPRequestHandler):
            """Stub Pi upstream handler supporting JSON endpoints and closing MJPEG streams."""

            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                """Silence test server stderr logging."""
                pass

            def do_GET(self):
                """Serve /api/status, /stream, or simulate a stale closed keep-alive socket."""
                if drops and drops.pop(0):
                    self.connection.close()
                    self.close_connection = True
                    return

                body = b'{"ok":true}' if self.path == "/api/status" else b"--frame\r\n"
                if self.path == "/stream":
                    self.send_response(200)
                    self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(body)
                    self.close_connection = True
                    return

                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        upstream_port = self._start_server(Upstream)

        class PlainPi(http.client.HTTPConnection):
            """Substitute plain HTTP to the local test server in place of pinned TLS."""

            def __init__(self, timeout=5, connect_timeout=2.5):
                """Record connection allocations and connect to the stub upstream server."""
                connections.append(self)
                super().__init__("127.0.0.1", upstream_port, timeout=timeout)

        def drain_pool():
            """Close and clear all pooled sockets before and after the test."""
            while not cockpit.POOL.empty():
                cockpit.POOL.get_nowait()[0].close()

        drain_pool()
        self.addCleanup(drain_pool)
        relay_port = self._start_server(cockpit.Cockpit)

        with patch.object(cockpit, "Pi", PlainPi):
            self.assertEqual(self._request_relay(relay_port, "GET", "/api/status"), (200, b'{"ok":true}'))
            self.assertEqual(self._request_relay(relay_port, "GET", "/api/status"), (200, b'{"ok":true}'))
            self.assertEqual(len(connections), 1)

            drops.append(True)
            self.assertEqual(self._request_relay(relay_port, "GET", "/api/status"), (200, b'{"ok":true}'))
            self.assertEqual(len(connections), 2)

            self.assertEqual(self._request_relay(relay_port, "GET", "/stream"), (200, b"--frame\r\n"))
            self.assertEqual(len(connections), 3)

    def test_local_ai_and_vision_bypass_pi(self):
        """Ensure /api/simulation/interpret and /api/vision run locally without opening a Pi socket."""
        connections = []

        class NeverPi(http.client.HTTPConnection):
            """Fail immediately if local AI routes attempt to connect to the Pi."""

            def __init__(self, timeout=5, connect_timeout=2.5):
                """Raise AssertionError on accidental upstream dial."""
                connections.append(self)
                raise AssertionError("Local AI must not touch the Pi")

        relay_port = self._start_server(cockpit.Cockpit)
        fake_plan = {"question": "", "steps": [{"action": "takeoff", "value": 3}]}
        fake_vision = {"building": "left", "description": "A barn on the left."}

        with patch.object(cockpit, "Pi", NeverPi), \
                patch("sim_language.translate", return_value=fake_plan) as translate_mock, \
                patch("sim_language.vision_translate", return_value=fake_vision) as vision_mock:
            status_code, raw = self._request_relay(
                relay_port,
                "POST",
                "/api/simulation/interpret",
                json.dumps({"text": "pop up three meters", "altitude": 0}).encode(),
                {"Origin": cockpit.LOCAL, "Content-Type": "application/json", "X-F450-Simulation": "preview"},
            )
            self.assertEqual(status_code, 200)
            self.assertEqual(json.loads(raw), fake_plan)
            translate_mock.assert_called_once()

            status_code, _ = self._request_relay(
                relay_port,
                "POST",
                "/api/simulation/interpret",
                b'{"text":"hi","altitude":0}',
                {"Origin": cockpit.LOCAL, "Content-Type": "application/json"},
            )
            self.assertEqual(status_code, 403)

            status_code, raw = self._request_relay(
                relay_port,
                "POST",
                "/api/vision",
                b"\xff\xd8jpg\xff\xd9",
                {"Origin": cockpit.LOCAL, "Content-Type": "image/jpeg", "X-F450-Vision": "observe"},
            )
            self.assertEqual(status_code, 200)
            self.assertEqual(json.loads(raw), fake_vision)
            vision_mock.assert_called_once()
            self.assertEqual(connections, [])
