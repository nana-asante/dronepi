"""One threaded worker owns the Pi devices. Only camera commands are accepted."""
import atexit
from contextlib import closing
from datetime import datetime, timezone
from fractions import Fraction
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import threading
import time
from uuid import UUID

from flask import abort, request, send_file
from flask_sock import Sock
from simple_websocket import ConnectionClosed

import app as core

# Preserve 10.42.0.1 host literal so tools/account/apply can rewrite it during deploy.
HOTSPOT_ORIGIN = "https://10.42.0.1"
WS_MAX_MESSAGE_BYTES = 4096
WS_PING_INTERVAL_SECONDS = 12
STORAGE_RESERVE_BYTES = 1_000_000_000
STATION_POLL_INTERVAL_SECONDS = 5
VIDEO_WIDTH = 1280
VIDEO_HEIGHT = 720
VIDEO_FPS = 24
MAX_VIDEO_DURATION_MS = 300_000
FRAME_POLL_INTERVAL_SECONDS = 0.012
STOP_WAIT_SECONDS = 8
START_WAIT_SECONDS = 6
WS_RECEIVE_TIMEOUT_SECONDS = 1
VIDEO_NAME_PATTERN = re.compile(r"\d{8}_\d{6}_\d{6}\.mov")
STATION_SIGNAL_PATTERN = re.compile(r"Station ([0-9a-f:]+).*?signal:\s+(-?\d+)", re.S)

app = core.app
app.config["SOCK_SERVER_OPTIONS"] = {
    "max_message_size": WS_MAX_MESSAGE_BYTES,
    "ping_interval": WS_PING_INTERVAL_SECONDS,
}
sock = Sock(app)
guard = threading.Lock()
reserve = STORAGE_RESERVE_BYTES
recording = None
last_error = ""
signal = {}
started = time.monotonic()


def free():
    """Return available bytes on the filesystem backing DATA and CAPTURES."""
    return shutil.disk_usage(core.DATA).free


def check_space():
    """Raise ValueError if disk space drops below the safety reserve."""
    if free() < reserve:
        raise ValueError("Storage low. Free at least 1 GB before saving media.")


@app.before_request
def private_writes():
    """Block unauthorized origins and reject uploads when storage is near full."""
    if request.method in ("GET", "HEAD", "OPTIONS"):
        return

    if not core.bridge and request.headers.get("Origin") not in (None, HOTSPOT_ORIGIN):
        abort(403)

    if request.path in ("/capture", "/api/photos", "/api/map", "/api/area"):
        if free() < reserve + (request.content_length or 0):
            return "Storage low. Keep 1 GB available.", 507


def _read_station_signals():
    """Query ARP neighbors and iw station dump to map peer IPs to RSSI dBm."""
    peers = {}
    neigh_lines = subprocess.check_output(
        ["/usr/sbin/ip", "neigh", "show", "dev", "wlan0"],
        text=True,
        timeout=2,
    ).splitlines()
    for line in neigh_lines:
        parts = line.split()
        if "lladdr" in parts:
            peers[parts[parts.index("lladdr") + 1]] = parts[0]

    dump = subprocess.check_output(
        ["/usr/sbin/iw", "dev", "wlan0", "station", "dump"],
        text=True,
        timeout=2,
        stderr=subprocess.DEVNULL,
    )
    return {
        peers[mac]: int(dbm)
        for mac, dbm in STATION_SIGNAL_PATTERN.findall(dump)
        if mac in peers
    }


def stations():
    """Background loop refreshing Wi-Fi client RSSI for dashboard link diagnostics."""
    global signal
    while True:
        try:
            signal = _read_station_signals()
        except (OSError, subprocess.SubprocessError):
            signal = {}

        time.sleep(STATION_POLL_INTERVAL_SECONDS)


def snapshot():
    """Merge core controller telemetry with Pi wireless, storage, and recording state."""
    data = core.status()
    return dict(
        data,
        pi_online=True,
        wireless=True,
        free=free(),
        reserve=reserve,
        recording=bool(recording),
        record_error=last_error,
        signal=signal.get(request.headers.get("X-Real-IP")),
        uptime=int(time.monotonic() - started),
        version=core.farm()["version"],
    )


class Movie:
    """Writes live MJPEG camera frames directly into a timestamped QuickTime container."""

    def __init__(self):
        """Allocate target paths and worker synchronization events without starting yet."""
        import av

        self.av = av
        self.stop = threading.Event()
        self.name = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S_%f.mov")
        self.path = core.CAPTURES / self.name
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.done = threading.Event()
        self.ready = threading.Event()
        self.error = ""

    def run(self):
        """Mux camera frames to a temporary .part file until stopped or capped at 5 minutes."""
        global recording, last_error
        try:
            with self.av.open(str(self.path) + ".part", "w", format="mov") as dest:
                stream = self._configure_stream(dest)
                self._write_frames(dest, stream)
        except Exception as exc:
            app.logger.exception("Recording stopped")
            self.error = str(exc) if isinstance(exc, ValueError) else "Video could not be saved."
        finally:
            self._finalize_recording()

    def _configure_stream(self, container):
        """Initialize a 720p 24 FPS MJPEG video track on the output MOV container."""
        stream = container.add_stream("mjpeg", rate=VIDEO_FPS)
        stream.width = VIDEO_WIDTH
        stream.height = VIDEO_HEIGHT
        stream.pix_fmt = "yuvj420p"
        return stream

    def _write_frames(self, container, stream):
        """Read unique frames from the camera and mux monotonic timestamped packets."""
        start = time.monotonic()
        previous = None
        last_pts_ms = -1

        while not self.stop.is_set():
            check_space()
            frame = core.camera.get_frame()
            if not frame:
                raise ValueError("Camera stopped sending frames.")

            # Compare object identity to avoid re-muxing the exact same encoded JPEG frame.
            if previous is frame:
                self.stop.wait(FRAME_POLL_INTERVAL_SECONDS)
                continue

            previous = frame
            packet = self.av.Packet(frame)
            packet.stream = stream
            packet.time_base = Fraction(1, 1000)
            last_pts_ms = max(last_pts_ms + 1, round((time.monotonic() - start) * 1000))
            packet.pts = packet.dts = last_pts_ms
            packet.is_keyframe = True
            container.mux(packet)
            self.ready.set()
            self.stop.wait(1 / VIDEO_FPS)
            if last_pts_ms > MAX_VIDEO_DURATION_MS:
                break

    def _finalize_recording(self):
        """Promote the completed .part file, publish status flags, and wake waiters."""
        global recording, last_error
        try:
            if self.ready.is_set():
                os.replace(str(self.path) + ".part", self.path)
        except OSError:
            self.error = "Video could not be finalized."

        last_error = self.error
        recording = None
        self.done.set()
        self.ready.set()


def _stop_active_recording():
    """Stop the active movie writer and wait for MOV trailer finalization."""
    movie = recording
    if not movie:
        raise ValueError("No recording is active.")

    movie.stop.set()
    if not movie.done.wait(STOP_WAIT_SECONDS) or movie.error:
        raise ValueError(movie.error or "Still finalizing video. Check recordings.")

    return {"video": movie.name}


def _save_camera_photo(message, frame):
    """Save one camera frame tagged with live GPS position and optional field id."""
    field = message.get("field", "")
    if field and field not in [row["id"] for row in core.farm()["fields"]]:
        raise ValueError("Select an existing field.")

    position = core.monitor.snapshot().get("position")
    saved = core.save_photo(frame, "Camera", position, field)
    return {"photo": saved["id"]}


def _start_recording():
    """Start a new background Movie recorder and wait until the first frame is written."""
    global recording, last_error
    if recording:
        raise ValueError("Already recording.")

    last_error = ""
    movie = Movie()
    recording = movie
    movie.thread.start()
    if not movie.ready.wait(START_WAIT_SECONDS) or movie.error:
        movie.stop.set()
        raise ValueError(movie.error or "Camera took too long.")

    return {"started": movie.name}


def perform(message):
    """Execute a validated camera command (`photo`, `start`, or `stop`)."""
    action = message["action"]
    if action == "stop":
        return _stop_active_recording()

    check_space()
    frame = core.camera.get_frame() if core.camera else None
    if not frame:
        raise ValueError("Camera unavailable.")

    if action == "photo":
        return _save_camera_photo(message, frame)

    if action == "start":
        return _start_recording()

    raise ValueError("Unknown camera action.")


def _mark_hotspot_client_seen():
    """Record when a client on the FarmDrone subnet first connects over WebSocket."""
    if request.headers.get("X-Real-IP", "").startswith("10.42.0.") and Path("/run/farm-confirm").is_dir():
        marker = Path("/run/farm-confirm/ok")
        if not marker.exists():
            marker.touch()


def command(message):
    """Execute a WebSocket command once per UUID idempotency key."""
    key = str(UUID(message["id"]))
    action = message["action"]
    if action == "status":
        _mark_hotspot_client_seen()
        return {"id": key, "ok": True, "status": snapshot()}

    if action not in ("photo", "start", "stop"):
        raise ValueError("Unsupported command.")

    with guard, closing(sqlite3.connect(core.DATA / "commands.sqlite")) as db:
        db.execute("CREATE TABLE IF NOT EXISTS commands (id TEXT PRIMARY KEY, result TEXT)")
        row = db.execute("SELECT result FROM commands WHERE id=?", (key,)).fetchone()
        if row:
            return json.loads(row[0]) if row[0] else {
                "id": key,
                "ok": False,
                "error": "Outcome unknown. Check saved media.",
            }

        db.execute("INSERT INTO commands VALUES (?,NULL)", (key,))
        db.commit()
        try:
            result = dict(id=key, ok=True, **perform(message))
        except Exception as exc:
            app.logger.exception("Camera command failed")
            error_msg = str(exc) if isinstance(exc, ValueError) else "Camera command failed."
            result = {"id": key, "ok": False, "error": error_msg}

        db.execute("UPDATE commands SET result=? WHERE id=?", (json.dumps(result), key))
        db.commit()
        return result


@sock.route("/ws")
def channel(ws):
    """Push periodic telemetry snapshots and handle camera commands over WebSocket."""
    if request.headers.get("Origin") != HOTSPOT_ORIGIN:
        ws.close(1008)
        return

    try:
        while True:
            if request.headers.get("X-Forwarded-Proto") == "https" and not core.current_pilot():
                ws.close(1008)
                return

            ws.send(json.dumps({"status": snapshot()}))
            raw = ws.receive(timeout=WS_RECEIVE_TIMEOUT_SECONDS)
            if raw is None:
                continue

            try:
                reply = command(json.loads(raw))
            except (ValueError, KeyError, AttributeError, TypeError, sqlite3.Error):
                reply = {"ok": False, "error": "Invalid or unavailable command."}

            ws.send(json.dumps(reply))
    except ConnectionClosed:
        pass


@app.get("/api/videos")
def videos():
    """List recorded MOV filenames newest first, ignoring symlinks."""
    files = sorted(
        (path.name for path in core.CAPTURES.glob("*.mov") if not path.is_symlink()),
        reverse=True,
    )
    return {"files": files}


@app.get("/videos/<name>")
def video(name):
    """Download a validated MOV recording by timestamp filename."""
    path = core.CAPTURES / name
    if not VIDEO_NAME_PATTERN.fullmatch(name) or not path.is_file() or path.is_symlink():
        abort(404)

    return send_file(path, as_attachment=True)


def shutdown():
    """Stop any in-progress recording, telemetry polling, and camera hardware on exit."""
    if recording:
        movie = recording
        if movie:
            movie.stop.set()
            movie.done.wait(5)

    core.monitor.stop()
    if core.camera:
        core.camera.stop()


if os.getenv("FARM_HARDWARE") == "1":
    core.camera, core.camera_issue = core.open_camera()
    core.monitor.start()
    threading.Thread(target=stations, daemon=True).start()
    atexit.register(shutdown)
