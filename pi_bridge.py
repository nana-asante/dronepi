"""Desktop-only adapter for the fixed loopback port forwarded by SSH."""
from http.client import HTTPConnection, HTTPException
import json
import re
import subprocess
from threading import Lock
import time
from urllib.parse import urlsplit

from flask import Response, abort, request

BRIDGE_TIMEOUT_SECONDS = 2.5
BENCH_TIMEOUT_SECONDS = 3
MAX_STATUS_BYTES = 65536
MAX_CAPTURE_BYTES = 16 * 1024 * 1024
MAX_PARAM_BYTES = 1024 * 1024
MAX_BENCH_RESPONSE_BYTES = 2048
STREAM_CHUNK_BYTES = 65536
LAUNCH_COOLDOWN_SECONDS = 12
JPEG_SOI_MARKER = b"\xff\xd8"
JPEG_EOI_MARKER = b"\xff\xd9"
BOUNDARY_PATTERN = re.compile(r"[\w.-]{1,70}")


def _offline_status():
    """Return a clean offline status payload when the Pi SSH bridge is unreachable."""
    return {
        "bridge": True,
        "pi_online": False,
        "camera": False,
        "flight_controller": False,
        "link": "Pi offline",
        "telemetry": {},
        "gps": False,
        "position": None,
        "fresh_messages": [],
    }


def _has_valid_status_shape(data):
    """Validate that a parsed Pi /api/status response contains required core fields."""
    return (
        isinstance(data, dict)
        and type(data.get("camera")) is bool
        and type(data.get("flight_controller")) is bool
        and isinstance(data.get("telemetry"), dict)
        and isinstance(data.get("link"), str)
    )


class PiBridge:
    """Forwards approved local browser requests to the Pi over the fixed SSH loopback tunnel."""

    def __init__(self, port, launcher=None):
        """Bind the adapter to the loopback tunnel port and optional Mac connect app."""
        self.port = int(port)
        self.launcher = launcher
        self._opening = Lock()
        self._last_launch = float("-inf")

    def _request(self, method, path):
        """Issue one raw HTTP request to the fixed loopback tunnel without redirects."""
        # Never follow redirects or accept a host, path or port from the browser.
        headers = {"X-DronePi-Bridge": "1", "Connection": "close"}
        if path == "/api/parameters":
            headers["X-Farm-Action"] = "read-parameters"

        client = HTTPConnection("127.0.0.1", self.port, timeout=BRIDGE_TIMEOUT_SECONDS)
        try:
            client.request(method, path, headers=headers)
            return client.getresponse()
        finally:
            client.close()

    def status(self):
        """Fetch live telemetry and camera health from the Pi or report offline."""
        try:
            with self._request("GET", "/api/status") as response:
                if response.status != 200:
                    raise ValueError()

                data = json.loads(response.read(MAX_STATUS_BYTES))
                if not _has_valid_status_shape(data):
                    raise ValueError()

                return {**data, "bridge": True, "pi_online": True}
        except (OSError, HTTPException, ValueError):
            return _offline_status()

    def connect(self):
        """Launch the local SSH tunnel helper after verifying same-origin intent."""
        # Only the same-origin dashboard can request the installed Mac helper.
        origin = urlsplit(request.headers.get("Origin", ""))
        valid_origin = (
            origin.scheme == "http"
            and origin.hostname in ("127.0.0.1", "localhost")
            and origin.netloc == request.host
            and request.headers.get("X-Farm-Action") == "connect"
        )
        if not valid_origin:
            abort(403)

        current = self.status()
        if current["pi_online"] or not self.launcher:
            return current

        with self._opening:
            if time.monotonic() - self._last_launch >= LAUNCH_COOLDOWN_SECONDS:
                subprocess.run(["/usr/bin/open", self.launcher], timeout=5, check=True)
                self._last_launch = time.monotonic()

        return {**current, "opening": True}

    def capture(self):
        """Trigger a still capture on the Pi and return validated JPEG bytes or None."""
        try:
            with self._request("POST", "/capture") as response:
                if response.status == 200 and response.headers.get_content_type() == "image/jpeg":
                    image = response.read(MAX_CAPTURE_BYTES)
                    if image.startswith(JPEG_SOI_MARKER) and image.endswith(JPEG_EOI_MARKER):
                        return image
        except (OSError, HTTPException):
            pass

        return None

    def stream(self, on_error=None):
        """Proxy the Pi's multipart MJPEG video stream to the local browser."""
        try:
            response = self._request("GET", "/stream")
        except (OSError, HTTPException):
            abort(503)

        boundary = response.headers.get_boundary() or ""
        valid_stream = (
            response.status == 200
            and response.headers.get_content_type() == "multipart/x-mixed-replace"
            and bool(BOUNDARY_PATTERN.fullmatch(boundary))
        )
        if not valid_stream:
            response.close()
            abort(503)

        def chunks():
            """Yield raw MJPEG stream chunks until the Pi or browser disconnects."""
            with response:
                try:
                    while data := response.read1(STREAM_CHUNK_BYTES):
                        yield data
                except (OSError, HTTPException) as exc:
                    if on_error:
                        on_error(exc)
                    return

        stream_response = Response(
            chunks(),
            content_type=f"multipart/x-mixed-replace; boundary={boundary}",
        )
        stream_response.call_on_close(response.close)
        return stream_response

    def parameters(self, start):
        """Start or poll a read-only parameter dump over the Pi bridge."""
        method = "POST" if start else "GET"
        try:
            with self._request(method, "/api/parameters") as response:
                data = json.loads(response.read(MAX_PARAM_BYTES))
                if isinstance(data, dict):
                    return data
        except (OSError, HTTPException, ValueError):
            pass

        return {"error": "Pi parameter service unavailable."}

    def _bench_post(self, path, payload, key, fallback_error, timeout=BENCH_TIMEOUT_SECONDS):
        """Send an authenticated JSON bench command (motor test or mode switch) to the Pi."""
        client = HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        headers = {
            "Content-Type": "application/json",
            "X-Bench-Key": key,
            "X-DronePi-Bridge": "1",
            "Connection": "close",
        }
        try:
            client.request("POST", path, json.dumps(payload), headers)
            response = client.getresponse()
            if response.status in (403, 404):
                return {"error": "Pi bench endpoint missing or unpaired."}
            return json.loads(response.read(MAX_BENCH_RESPONSE_BYTES))
        except (OSError, HTTPException, ValueError):
            return {"error": fallback_error}
        finally:
            client.close()

    def motor_test(self, motor, key):
        """Request a single disarmed bench motor spin on the Pi."""
        return self._bench_post(
            "/api/motor-test",
            {"motor": motor},
            key,
            "No Pi response. Test state unknown. Disconnect motor power.",
        )

    def set_mode(self, mode, key):
        """Request a disarmed controller flight-mode switch on the Pi."""
        return self._bench_post(
            "/api/mode",
            {"mode": mode},
            key,
            "No Pi response while setting flight mode.",
        )
