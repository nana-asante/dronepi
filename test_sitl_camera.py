"""Test the read-only SITL camera adapter without Pi hardware."""
import io
import unittest
from unittest.mock import patch
from sitl_flight import app, read_camera_frame, SITL_ORIGIN

HEADERS = {"X-SITL-Camera": "preview", "Sec-Fetch-Site": "same-origin"}
JPEG = b"\xff\xd8sample\nbytes\xff\xd9"


def chunk(data):
    return b"--frame\r\nContent-Type: image/jpeg\r\n\r\n" + data + b"\r\n"


class Stream(io.BytesIO):
    status = 200

    def getheader(self, key, default):
        return "multipart/x-mixed-replace; boundary=frame"


class CameraTests(unittest.TestCase):
    def setUp(self):
        self.client = app.test_client()

    def test_waits_for_new_frame(self):
        stream = Stream(chunk(b"\xff\xd8old\xff\xd9") + chunk(JPEG))
        self.assertEqual(read_camera_frame(stream), JPEG)

    def test_rejects_incomplete_non_image_and_oversized_frames(self):
        for payload in (b"", chunk(JPEG), chunk(JPEG) + chunk(b"bad"),
                        chunk(JPEG) + chunk(b"\xff\xd8" + b"a"*2000000 + b"\xff\xd9")):
            with self.assertRaises(ValueError):
                read_camera_frame(Stream(payload))

    @patch("sitl_flight.HTTPConnection")
    def test_camera_cannot_be_requested_cross_site(self, connect):
        for origin, headers in [(SITL_ORIGIN, {}), ("http://other.test", HEADERS),
                                (SITL_ORIGIN, {**HEADERS, "Sec-Fetch-Site": "cross-site"})]:
            res = self.client.get("/sitl-camera", base_url=origin, headers=headers)
            self.assertEqual(res.status_code, 403)
        connect.assert_not_called()

    @patch("sitl_flight.HTTPConnection")
    def test_fixed_read_only_stream_and_no_caching(self, connect):
        client = connect.return_value
        client.getresponse.return_value = Stream(chunk(JPEG)*2)
        res = self.client.get("/sitl-camera?url=elsewhere", base_url=SITL_ORIGIN, headers=HEADERS)
        self.assertEqual(res.data, JPEG)
        self.assertEqual(res.headers["Cache-Control"], "no-store")
        connect.assert_called_once_with("127.0.0.1", 18080, timeout=1.2)
        self.assertEqual(client.request.call_args.args, ("GET", "/stream"))
        client.close.assert_called_once()

    @patch("sitl_flight.HTTPConnection")
    def test_disconnect_returns_unavailable(self, connect):
        connect.return_value.request.side_effect = TimeoutError()
        res = self.client.get("/sitl-camera", base_url=SITL_ORIGIN, headers=HEADERS)
        self.assertEqual(res.status_code, 503)

    def test_real_chunked_http_stream(self):
        from http.client import HTTPConnection
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        from threading import Thread

        paths = []

        class Fixture(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_GET(self):
                paths.append(self.path)
                self.send_response(200)
                self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                body = chunk(b"\xff\xd8old\xff\xd9") + chunk(JPEG)
                for part in (body[:8], body[8:55], body[55:]):
                    self.wfile.write(b"%x\r\n" % len(part) + part + b"\r\n")
                self.wfile.write(b"0\r\n\r\n")

        with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                with patch("sitl_flight.HTTPConnection", return_value=HTTPConnection(*server.server_address, timeout=2)):
                    response = self.client.get("/sitl-camera", base_url=SITL_ORIGIN, headers=HEADERS)
                self.assertEqual(response.data, JPEG)
                self.assertEqual(paths, ["/stream"])
            finally:
                server.shutdown()
                thread.join()


class OfflineCameraTests(unittest.TestCase):
    def test_offline_bench_does_not_register_flight_controls(self):
        from sitl_flight import bench_app
        client = bench_app().test_client()
        page = client.get("/")
        self.assertIn(b"FarmDrone camera bench", page.data)
        self.assertNotIn(b"runGoal", page.data)
        for path in ("/flight", "/api/bench", "/terrain", "/aerial"):
            self.assertEqual(client.get(path).status_code, 404)
        self.assertEqual(client.get("/sitl-camera").status_code, 403)
