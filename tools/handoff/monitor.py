"""Passive diagnostics for the Mac relay. Never store payloads or credentials."""
import http.client
import json
import math
from pathlib import Path
import threading
import time

LOG = Path.home() / "Library/Logs/F450-flight.log"
lock = threading.RLock()
previous = {}
state = dict(status=None, heartbeat=None, camera=False, controller=False,
             gps=False, code=None, frames=0, frame=None, active=False, stream=0)


def record(kind, detail):
    now = time.monotonic()
    with lock:
        value, at = previous.get(kind, (None, 0))
        if value == detail and now - at < 15:
            return
        previous[kind] = detail, now
        try:
            if LOG.exists() and LOG.stat().st_size > 512000:
                LOG.replace(LOG.with_suffix(".log.1"))
            with LOG.open("a") as out:
                print(time.strftime("%F %T"), kind, detail, file=out)
        except OSError:
            pass


bench_until = 0
last_sample = "no sample"


def motor_event(event):
    global bench_until
    with lock:
        bench_until = time.monotonic() + 15
        record("motor", f"{event} last sample {last_sample}")


def bench_sample(result):
    metrics = result.get("telemetry") or {}
    if not isinstance(metrics, dict):
        return "no sample"
    def number(value):
        return round(value, 3) if type(value) in (int, float) and abs(value) < 1e6 else None
    outputs = metrics.get("servo")
    pwm = [number(v) for v in outputs[:4]] if isinstance(outputs, list) else None
    return (f"heartbeat_s={number(result.get('heartbeat_age'))} "
            f"board_v={number(metrics.get('board_v'))} battery_v={number(metrics.get('voltage_v'))} "
            f"servo_us={pwm}")


def telemetry(code, data):
    global last_sample
    with lock:
        state["code"] = code
        if code != 200:
            record("status", f"HTTP {code}")
            return
        try:
            result = json.loads(data)
            if not isinstance(result, dict) or "camera" not in result:
                raise ValueError()
        except (TypeError, ValueError):
            state["code"] = 0
            record("status", "invalid JSON or missing camera flag")
            return
        now = time.monotonic()
        last_sample = bench_sample(result)
        if now < bench_until:
            record("bench telemetry", last_sample)
            trace = result.get("motor_observation")
            if isinstance(trace, dict) and isinstance(trace.get("peak"), list):
                fields = [trace.get("sequence"), trace.get("samples"), *trace["peak"][:4]]
                if all(v is None or type(v) is int for v in fields):
                    record("sequence, samples, peak PWM", str(fields))
        age = result.get("heartbeat_age")
        controller = result.get("flight_controller") is True
        if controller and isinstance(age, (int, float)) and math.isfinite(age) and age >= 0:
            state["heartbeat"] = now - age
        if controller != state["controller"]:
            link = result.get("link")
            if link not in ("Heartbeat lost", "Port unavailable", "Waiting for heartbeat", "Connected", "Heartbeat only"):
                link = "unknown"
            record("APM", f"online={controller} link={link} {last_sample}")
        state.update(status=now, controller=controller, camera=result["camera"] is True,
                     gps=result.get("gps") is True)
        record("status", "Pi online camera={camera} controller={controller} GPS={gps}".format(**state))


def snapshot():
    with lock:
        data = state.copy()
        now = time.monotonic()
        for key in ("status", "frame", "heartbeat"):
            if data[key] is not None:
                data[key] = round(now - data[key], 2)
        return data


def forward(response, output):
    with lock:
        state["stream"] += 1
        number = state["stream"]
        state.update(active=True, frame=None, frames=0)
    record("video", f"opened {number}")
    tail = b""
    count = 0
    last_report = 0
    reason = "upstream ended"
    try:
        while True:
            reason = "upstream read failed"
            chunk = response.read1(65536)
            if not chunk:
                reason = "upstream ended"
                break
            reason = "viewer grace expired" if isinstance(output, CameraFeed) else "browser disconnected"
            output.write(chunk)
            buf = tail + chunk
            tail = buf[-1:]
            n = buf.count(b"\xff\xd9")
            if n:
                count += n
                now = time.monotonic()
                with lock:
                    if number == state["stream"]:
                        state.update(frame=now, frames=count)
                if not last_report or now - last_report >= 10:
                    record("frames", f"stream={number} received={count}")
                    last_report = now
    finally:
        with lock:
            if number == state["stream"]:
                state["active"] = False
        record("video", f"closed {number} frames={count} {reason}")


def guard_camera(script):
    """Make legacy decks respect camera ownership without replacing Pi modules."""
    marker = b"if (status.camera && !document.hidden) {"
    if b"img.dataset.cameraOwner" in script:
        return script
    if script.count(marker) != 1:
        record("dashboard", "unrecognized camera logic")
        return script
    return script.replace(marker, b"if (img.dataset.cameraOwner) return;\n  " + marker)


# The upstream reader must never wait for a browser socket. Retain only the
# newest complete JPEG, and allow a short gap for the same viewer to reconnect.
viewers = {}
GRACE = 12


class CameraFeed:
    def __init__(self, key):
        self.key = key
        self.changed = threading.Condition()
        self.closed = False
        self.users = 0
        self.expires = time.monotonic() + GRACE
        self.latest = None
        self.sequence = 0
        self.buffer = bytearray()

    def write(self, chunk):
        self.buffer.extend(chunk)
        if len(self.buffer) > 5 * 1024 * 1024:
            raise ValueError("camera frame too large")
        while True:
            end = self.buffer.find(b"\xff\xd9")
            if end == -1:
                return
            start = self.buffer.find(b"\xff\xd8", 0, end)
            jpeg = bytes(self.buffer[start:end+2]) if start >= 0 else None
            del self.buffer[:end+2]
            if jpeg:
                with self.changed:
                    if not self.users and time.monotonic() >= self.expires:
                        self.closed = True
                        raise StopIteration()
                    self.latest = jpeg
                    self.sequence += 1
                    self.changed.notify_all()

    def read_pi(self, connection, response):
        try:
            forward(response, self)
        except StopIteration:
            record("camera", "viewer grace expired")
        except (OSError, ValueError, http.client.HTTPException) as exc:
            record("camera", type(exc).__name__)
        finally:
            with self.changed:
                self.closed = True
                self.changed.notify_all()
            with lock:
                if viewers.get(self.key) is self:
                    del viewers[self.key]
            response.close()
            connection.close()

    def send(self, handler):
        with self.changed:
            self.users += 1
            # Wait for a fresh frame even on reconnect.
            seen = self.sequence
        try:
            handler.send_response(200)
            handler.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
            handler.send_header("Cache-Control", "no-store")
            handler.send_header("Connection", "close")
            handler.end_headers()
            while True:
                with self.changed:
                    self.changed.wait_for(lambda: self.closed or self.sequence != seen)
                    if self.closed:
                        return
                    seen, jpeg = self.sequence, self.latest
                handler.wfile.write(b"--frame\r\nContent-Type: image/jpeg\r\n\r\n" + jpeg + b"\r\n")
        except OSError:
            record("browser", "viewer detached")
        finally:
            with self.changed:
                self.users -= 1
                self.expires = time.monotonic() + GRACE
