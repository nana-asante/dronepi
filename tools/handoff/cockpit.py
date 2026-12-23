"""Loopback-only HTTP to fixed HTTPS Pi. Never resolve the Pi through public DNS."""
import http.client
import http.cookies
import http.server
import json
import os
from pathlib import Path
import queue
import select
import socket
import ssl
import sys
import time

_HERE = Path(__file__).resolve().parent
for _candidate in (_HERE, _HERE.parent.parent):
    if (_candidate / "sim_language.py").is_file() and str(_candidate) not in sys.path:
        sys.path.append(str(_candidate))
        break

import sim_language

def _load_host():
    """Load the configured Pi DuckDNS hostname from F450_HOST or an adjacent host file."""
    env_host = os.environ.get("F450_HOST", "").strip()
    if env_host:
        return env_host

    host_file = _HERE / "host"
    if host_file.is_file():
        return host_file.read_text().strip()

    return ""


HOST = _load_host()
PI_HOTSPOT_IP = "10.42.0.1"
ADDRESS = ("127.0.0.1", 18749)
LOCAL = "http://127.0.0.1:18749"
TLS = ssl.create_default_context()
POOL = queue.LifoQueue(maxsize=4)

POOL_MAX_AGE_SECONDS = 10
REUSED_SOCKET_TIMEOUT_SECONDS = 1.2
STREAM_TIMEOUT_SECONDS = 15
STREAM_CONNECT_TIMEOUT_SECONDS = 4
MAX_RELAY_BODY_BYTES = 32 * 1024 * 1024
MAX_INTERPRET_BYTES = 10_000
MAX_VISION_BYTES = 700_000
STREAM_CHUNK_BYTES = 65536
COOKIE_NAME = "__Host-F450"
ALLOWED_REDIRECTS = ("/", "/#flight", "/account")
FORWARDED_REQUEST_HEADERS = ("Content-Type", "Authorization", "Accept", "Range", "X-Bench-Confirm", "X-Farm-Action")
FORWARDED_RESPONSE_HEADERS = (
    "Content-Type", "Content-Length", "WWW-Authenticate", "Content-Disposition",
    "Content-Range", "Accept-Ranges", "Cache-Control",
)


class Pi(http.client.HTTPSConnection):
    """HTTPS connection pinned to the Pi hotspot IP while validating the DuckDNS certificate."""

    def __init__(self, timeout=5, connect_timeout=2.5):
        """Initialize pinned TLS connection parameters for the Pi gateway."""
        super().__init__(HOST, timeout=timeout, context=TLS)
        self.connect_timeout = connect_timeout

    def connect(self):
        """Connect directly to 10.42.0.1 TCP port 443 and verify TLS against HOST."""
        if not HOST:
            raise OSError("Set F450_HOST before connecting to the Pi cockpit.")

        raw = socket.create_connection((PI_HOTSPOT_IP, 443), timeout=self.connect_timeout)
        try:
            raw.settimeout(self.timeout)
            self.sock = TLS.wrap_socket(raw, server_hostname=HOST)
        except Exception:
            raw.close()
            raise


def _take():
    """Pop a healthy idle TLS connection from POOL or construct a fresh Pi connection."""
    while True:
        try:
            conn, stamp = POOL.get_nowait()
        except queue.Empty:
            return Pi(), False

        sock = conn.sock
        if time.monotonic() - stamp < POOL_MAX_AGE_SECONDS and sock is not None:
            try:
                readable, _, _ = select.select([sock], [], [], 0)
            except (OSError, ValueError):
                readable = True

            # Discard sockets that are already readable (EOF or unexpected server data).
            if not readable:
                return conn, True

        conn.close()


def _release(conn):
    """Return an idle keep-alive Pi TLS connection back to POOL if space remains."""
    try:
        POOL.put_nowait((conn, time.monotonic()))
    except queue.Full:
        conn.close()


class Cockpit(http.server.BaseHTTPRequestHandler):
    """Local HTTP proxy serving local AI/vision routes directly and relaying Pi calls over TLS."""

    def log_message(self, *args):
        """Silence standard HTTPServer stderr logging."""
        pass

    def _local_ai(self, route_path, length):
        """Handle local Ollama planning and vision endpoints directly on the Mac."""
        if self.command != "POST":
            self.send_error(405)
            return

        max_len = MAX_INTERPRET_BYTES if route_path == "/api/simulation/interpret" else MAX_VISION_BYTES
        byte_len = int(length)
        if not byte_len or byte_len > max_len:
            self.send_error(413)
            return

        body = self.rfile.read(byte_len)
        if len(body) != byte_len:
            self.send_error(400)
            return

        if route_path == "/api/simulation/interpret":
            status, payload = sim_language.handle_interpret(body, self.headers.get("X-F450-Simulation"))
        else:
            ctype = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
            status, payload = sim_language.handle_vision(body, ctype, self.headers.get("X-F450-Vision"))

        if payload is None:
            self.send_error(status)
            return

        self._write_local_json(status, payload)

    def _write_local_json(self, status, payload):
        """Serialize a local JSON response with strict security headers."""
        raw = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(raw)

    def _is_valid_relay_request(self):
        """Verify Host, Origin, Sec-Fetch-Site, and length smuggling protections."""
        return (
            self.headers.get("Host") == LOCAL[7:]
            and self.path.startswith("/")
            and not self.headers.get("Transfer-Encoding")
            and len(self.headers.get_all("Content-Length", [])) <= 1
            and self.headers.get("Sec-Fetch-Site") in (None, "none", "same-origin")
            and self.headers.get("Origin") in (None, LOCAL)
            and not (self.command == "POST" and self.headers.get("Origin") != LOCAL)
        )

    def _build_upstream_headers(self):
        """Filter incoming browser headers and rewrite Origin to the Pi's fixed host."""
        headers = {key: self.headers[key] for key in FORWARDED_REQUEST_HEADERS if key in self.headers}
        cookies = http.cookies.SimpleCookie()
        cookies.load(self.headers.get("Cookie", ""))
        if COOKIE_NAME in cookies:
            headers["Cookie"] = cookies[COOKIE_NAME].OutputString()

        if self.command == "POST":
            headers["Origin"] = "https://" + HOST

        return headers

    def _send_upstream_request(self, streaming_req, body, headers):
        """Execute an upstream request using the keep-alive pool with a single safe GET/HEAD retry."""
        if streaming_req:
            headers["Connection"] = "close"
            upstream = Pi(timeout=STREAM_TIMEOUT_SECONDS, connect_timeout=STREAM_CONNECT_TIMEOUT_SECONDS)
            upstream.request(self.command, self.path, body, headers)
            return upstream, upstream.getresponse()

        upstream, reused = _take()
        try:
            if reused and upstream.sock is not None:
                upstream.sock.settimeout(REUSED_SOCKET_TIMEOUT_SECONDS)
            upstream.request(self.command, self.path, body, headers)
            response = upstream.getresponse()
            if reused and upstream.sock is not None:
                upstream.sock.settimeout(upstream.timeout)
            return upstream, response
        except (OSError, http.client.HTTPException):
            upstream.close()
            if not reused or self.command not in ("GET", "HEAD"):
                raise
            # Retry idempotent reads once on a fresh socket when a pooled keep-alive connection went stale.
            upstream = Pi()
            upstream.request(self.command, self.path, body, headers)
            return upstream, upstream.getresponse()

    def _forward_upstream_response(self, response, streaming_req):
        """Copy allowed upstream status, headers, cookies, redirects, and body back to Chrome."""
        self.send_response(response.status)
        for field in FORWARDED_RESPONSE_HEADERS:
            if field in response.headers:
                self.send_header(field, response.headers[field])

        cookie = response.getheader("Set-Cookie", "")
        if cookie.startswith(f"{COOKIE_NAME}="):
            self.send_header("Set-Cookie", cookie)

        location = response.getheader("Location")
        if location in ALLOWED_REDIRECTS:
            self.send_header("Location", location)

        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("Connection", "close")
        self.end_headers()

        content_type = response.getheader("Content-Type", "")
        if self.command == "HEAD":
            response.read()
        elif not streaming_req and not content_type.startswith("multipart/") and (response.length is not None or response.chunked):
            data = response.read()
            if data:
                self.wfile.write(data)
        else:
            while True:
                data = response.read1(STREAM_CHUNK_BYTES)
                if not data:
                    break
                self.wfile.write(data)

    def relay(self):
        """Route incoming requests either to local AI handlers or over TLS to the Pi."""
        if not self._is_valid_relay_request():
            self.send_error(403)
            return

        length = self.headers.get("Content-Length", "0")
        if not length.isdigit() or len(length) > 8 or int(length) > MAX_RELAY_BODY_BYTES:
            self.send_error(413)
            return

        route_path = self.path.split("?", 1)[0]
        if route_path in ("/api/simulation/interpret", "/api/vision"):
            self._local_ai(route_path, length)
            return

        try:
            headers = self._build_upstream_headers()
        except http.cookies.CookieError:
            self.send_error(400)
            return

        streaming_req = route_path == "/stream"
        upstream = None
        started = False
        try:
            self.connection.settimeout(STREAM_TIMEOUT_SECONDS)
            byte_len = int(length)
            body = self.rfile.read(byte_len) if byte_len else None
            if body is not None and len(body) != byte_len:
                self.send_error(400)
                return

            upstream, response = self._send_upstream_request(streaming_req, body, headers)
            started = True
            self._forward_upstream_response(response, streaming_req)

            if not streaming_req and not response.will_close and response.isclosed():
                _release(upstream)
                upstream = None
        except (OSError, http.client.HTTPException):
            if not started:
                self.send_error(502, "Join FarmDrone and retry. Secure Pi connection unavailable.")
        finally:
            if upstream is not None:
                upstream.close()

    do_GET = do_POST = do_HEAD = relay
