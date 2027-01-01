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
import threading

_HERE = Path(__file__).resolve().parent
for _candidate in (_HERE, _HERE.parent.parent):
    if (_candidate / "sim_language.py").is_file() and str(_candidate) not in sys.path:
        sys.path.append(str(_candidate))
        break

import sim_language
import whisper_service
import monitor
import flight_assets
import skill_store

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
CAMERA_OPEN = threading.Lock()

POOL_MAX_AGE_SECONDS = 10
REUSED_SOCKET_TIMEOUT_SECONDS = 1.2
STREAM_TIMEOUT_SECONDS = 15
STREAM_CONNECT_TIMEOUT_SECONDS = 4
MAX_RELAY_BODY_BYTES = 32 * 1024 * 1024
MAX_INTERPRET_BYTES = sim_language.MAX_INTERPRET_BODY_BYTES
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


def record_result(kind, status, payload, started):
    data = payload if isinstance(payload, dict) else {}
    elapsed = round((time.monotonic() - started) * 1000)
    detail = f"status={status} ms={elapsed}"
    if kind == "speech":
        detail += f" detected={bool(data.get('text'))}"
    elif kind == "vision":
        objects = data.get("objects") or []
        ranged = sum(isinstance(item, dict) and item.get("meters") is not None for item in objects)
        detail += f" objects={len(objects)} ranged={ranged}"
    else:
        count = len(data.get("steps") or data.get("sceneTasks") or [])
        detail += f" actions={count} clarification={bool(data.get('question'))}"
    monitor.record(kind, detail)


class Cockpit(http.server.BaseHTTPRequestHandler):
    """Local HTTP proxy serving local AI/vision routes directly and relaying Pi calls over TLS."""

    def log_message(self, *args):
        """Silence standard HTTPServer stderr logging."""
        pass

    def _skills(self, length):
        if self.command not in ("GET", "PUT") or length > 262144:
            return self.send_error(400)
        writing = self.command == "PUT"
        body = self.rfile.read(length) if writing else None
        try:
            if writing:
                items = skill_store.checked(json.loads(body))
                skill_store.save(items)
            else:
                items = skill_store.read()
        except ValueError:
            return self.send_error(400)
        except OSError:
            return self.send_error(500)
        synced = False
        pi = Pi()
        try:
            pi.request(self.command, "/api/skills", body, self._build_upstream_headers())
            response = pi.getresponse()
            if response.status == 200:
                remote = skill_store.checked(json.loads(response.read(262145)))
                if not writing:
                    known = {item["trigger"] for item in items}
                    items = (items + [item for item in remote if item["trigger"] not in known])[:32]
                    skill_store.save(items)
                synced = remote == items
        except (OSError, ValueError, http.client.HTTPException):
            monitor.record("skills", "Pi unavailable")
        finally:
            pi.close()
        self._write_local_json(200, {"skills": items, "synced": synced})

    def _local_ai(self, route_path, length):
        """Handle local Ollama planning and vision endpoints directly on the Mac."""
        if self.command != "POST":
            self.send_error(405)
            return

        max_len = MAX_INTERPRET_BYTES if route_path in ("/api/simulation/interpret", "/api/simulation/interpret/stream") else MAX_VISION_BYTES
        started = time.monotonic()
        if route_path == "/_f450/transcribe":
            if self.headers.get("Content-Type") != "audio/pcm" or self.headers.get("X-F450-Audio") != "mono-16000":
                self.send_error(415)
                return
            max_len = whisper_service.MAX_BYTES
        byte_len = int(length)
        if not byte_len or byte_len > max_len:
            self.send_error(413)
            return

        body = self.rfile.read(byte_len)
        if len(body) != byte_len:
            self.send_error(400)
            return

        started = time.monotonic()
        if route_path == "/_f450/transcribe":
            status, payload = whisper_service.transcribe(body)
        elif route_path == "/api/simulation/interpret/stream":
            status, gen = sim_language.handle_interpret_stream(body, self.headers.get("X-F450-Simulation"))
            if gen is None or isinstance(gen, dict):
                record_result("goal", status, gen, started)
                if gen is None:
                    self.send_error(status)
                else:
                    self._write_local_json(status, gen)
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            for chunk in gen:
                if chunk.startswith(("event: result", "event: error")):
                    status = 200 if chunk.startswith("event: result") else 422
                    record_result("goal", status, json.loads(chunk.split("data: ", 1)[1]), started)
                self.wfile.write(chunk.encode())
                self.wfile.flush()
            return
        elif route_path == "/api/simulation/interpret":
            status, payload = sim_language.handle_interpret(body, self.headers.get("X-F450-Simulation"))
        else:
            ctype = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
            status, payload = sim_language.handle_vision(body, ctype, self.headers.get("X-F450-Vision"))

        kind = {"/_f450/transcribe": "speech", "/api/vision": "vision"}.get(route_path, "goal")
        record_result(kind, status, payload, started)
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
            and not (self.command in ("POST", "PUT") and self.headers.get("Origin") != LOCAL)
        )

    def _build_upstream_headers(self):
        """Filter incoming browser headers and rewrite Origin to the Pi's fixed host."""
        headers = {key: self.headers[key] for key in FORWARDED_REQUEST_HEADERS if key in self.headers}
        cookies = http.cookies.SimpleCookie()
        cookies.load(self.headers.get("Cookie", ""))
        if COOKIE_NAME in cookies:
            headers["Cookie"] = cookies[COOKIE_NAME].OutputString()

        if self.command in ("POST", "PUT"):
            headers["Origin"] = "https://" + HOST

        return headers

    def _send_upstream_request(self, streaming_req, body, headers):
        """Execute an upstream request using the keep-alive pool with a single safe GET/HEAD retry."""
        if streaming_req:
            headers["Connection"] = "close"
            upstream = Pi(timeout=STREAM_TIMEOUT_SECONDS, connect_timeout=STREAM_CONNECT_TIMEOUT_SECONDS)
            upstream.request(self.command, self.path, body, headers)
            return upstream, upstream.getresponse()

        # Mutations are never retried. A reused read socket has a 1.2s
        # deadline, shorter than the controller acknowledgement window.
        upstream, reused = (Pi(), False) if self.command in ("POST", "PUT") else _take()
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
        route = self.path.split("?", 1)[0]
        body = None
        if self.command == "GET" and route in ("/", "/api/status", "/static/fpv/deck.js"):
            body = response.read()
            if route == "/api/status":
                monitor.telemetry(response.status, body)
            elif route == "/static/fpv/deck.js" and response.status == 200:
                # Older Pi builds tie the image lifetime to applyLiveStatus.
                body = monitor.guard_camera(body)
            elif response.status == 200 and b"/static/fpv/deck.js" in body:
                body = body.replace(b'"/static/fpv/deck.js"', b'"/static/fpv/deck.js?camera=2"')
                body += b'<script src="/_f450/monitor.js"></script>'
                monitor.record("dashboard", "monitor installed")
        self.send_response(response.status)
        if body is not None:
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
        for field in FORWARDED_RESPONSE_HEADERS:
            if body is not None and field in ("Content-Length", "Cache-Control"):
                continue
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
        if body is not None:
            self.wfile.write(body)
        elif self.command == "HEAD":
            response.read()
        elif streaming_req and response.status == 200:
            monitor.forward(response, self.wfile)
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
        if route_path == "/api/skills":
            return self._skills(int(length))
        if self.command == "PUT":
            return self.send_error(405)
        if route_path == "/_f450/event":
            if self.command != "POST" or int(length) > 32:
                return self.send_error(400)
            event = self.rfile.read(int(length))
            if event not in (b"started", b"completed", b"cancelled", b"tracking", b"lost"):
                return self.send_error(400)
            monitor.record("dashboard", event.decode())
            return self._write_local_json(200, {})
        if self.command in ("GET", "HEAD") and route_path.startswith("/static/fpv/"):
            try:
                if flight_assets.serve(self, route_path):
                    return
            except (BrokenPipeError, ConnectionResetError):
                return
        if route_path in ("/_f450/monitor.js", "/_f450/camera-worker.js", "/_f450/health"):
            if self.command != "GET":
                self.send_error(405)
                return
            script = route_path.endswith(".js")
            if not script:
                monitor.record("browser", "monitor polling")
            raw = (_HERE / route_path.split("/")[-1]).read_bytes() if script else json.dumps(monitor.snapshot()).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/javascript" if script else "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return
        if route_path in ("/api/simulation/interpret", "/api/simulation/interpret/stream", "/api/vision", "/_f450/transcribe"):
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

            motor_request = self.command in ("POST", "PUT") and route_path == "/api/motor-test"
            if motor_request:
                monitor.motor_event("requested")
            viewer = self.command == "GET" and self.path.startswith("/stream?camera=")
            if viewer:
                # Only share an already authorized stream within the same
                # signed-in session. Never pool anonymous viewers across tabs.
                cookie = headers.get("Cookie")
                key = (cookie, headers.get("Authorization"), None if cookie else self.path)
                with CAMERA_OPEN:
                    with monitor.lock:
                        feed = monitor.viewers.get(key)
                    if feed is not None and not feed.closed:
                        monitor.record("browser", "reattached to live Pi stream")
                    else:
                        feed = None
                        upstream, response = self._send_upstream_request(True, body, headers)
                        if response.status == 200 and response.getheader("Content-Type", "").startswith("multipart/"):
                            feed = monitor.CameraFeed(key)
                            with monitor.lock:
                                monitor.viewers[key] = feed
                            threading.Thread(target=feed.read_pi, args=(upstream, response), daemon=True).start()
                            upstream = None
                if feed is not None:
                    feed.send(self)
                    return
            else:
                upstream, response = self._send_upstream_request(streaming_req, body, headers)
            if motor_request:
                monitor.motor_event(f"response HTTP {response.status}")
            if streaming_req and self.path.startswith("/stream?retry="):
                monitor.record("browser", "camera retry")
            if streaming_req and response.status != 200:
                monitor.record("video", f"HTTP {response.status}")
            started = True
            self._forward_upstream_response(response, streaming_req)

            if not streaming_req and not response.will_close and response.isclosed():
                _release(upstream)
                upstream = None
        except (OSError, http.client.HTTPException) as exc:
            if route_path == "/api/motor-test":
                monitor.motor_event("response uncertain " + type(exc).__name__)
            if route_path in ("/", "/api/status", "/stream"):
                monitor.record("relay", route_path + " " + type(exc).__name__)
            if not started:
                if route_path == "/api/status":
                    monitor.telemetry(502, b"")
                self.send_error(502, "Join FarmDrone and retry. Secure Pi connection unavailable.")
        finally:
            if upstream is not None:
                upstream.close()

    do_GET = do_PUT = do_POST = do_HEAD = relay
