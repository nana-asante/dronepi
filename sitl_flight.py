"""Mac-only virtual flight. A fresh private pseudo-terminal connects only to a child SITL process."""
from http.client import HTTPConnection, HTTPException
import json
import math
import os
from pathlib import Path
import pty
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import tty

from flask import Flask, Response, abort, render_template, request, send_file
from flask_sock import Sock
from pymavlink.dialects.v20 import ardupilotmega as mav

SITL_HTTP_PORT = 18745
SITL_ORIGIN = f"http://127.0.0.1:{SITL_HTTP_PORT}"
WS_MAX_MESSAGE_BYTES = 1024
WS_RECEIVE_TIMEOUT_SECONDS = 0.65
MAX_CLIENT_CLOCK_DRIFT_MS = 350
COMMAND_LEASE_SECONDS = 0.45

ARMED_FLAG = 128
LOITER_CUSTOM_MODE = 5
MIN_GPS_3D_FIX = 3
BOOT_SETTLE_SECONDS = 12
HEARTBEAT_STALE_SECONDS = 3
POSITION_STALE_SECONDS = 1
PREFLIGHT_TIMEOUT_SECONDS = 5
CLIMB_TIMEOUT_SECONDS = 15
CLIMB_TARGET_ALTITUDE_M = 2.7
SERIAL_READ_BYTES = 65536
LOOP_INTERVAL_SECONDS = 0.02

ZERO_AXES = (0, 0, 0, 0)
CLIMB_AXES = (0, 0, 0.85, 0)
RC_CENTER_PWM = 1500
RC_STICK_RANGE = 300
RC_THROTTLE_RANGE = 400
RC_IDLE_THROTTLE = 1000
RC_LAND_MODE_PWM = 1300
RC_LOITER_MODE_PWM = 1700
DEMO_SCHEDULE = (
    (1, ZERO_AXES),
    (3, (0, 0.74, 0, 0)),
    (5, ZERO_AXES),
    (7, (0.74, 0, 0, 0)),
    (9, ZERO_AXES),
    (11, (0, -0.74, 0, 0)),
    (13, ZERO_AXES),
    (15, (-0.74, 0, 0, 0)),
    (17, ZERO_AXES),
)

app = Flask(__name__)
app.config["SOCK_SERVER_OPTIONS"] = {"max_message_size": WS_MAX_MESSAGE_BYTES}
sock = Sock(app)
owner = threading.Lock()
now = time.monotonic


class VirtualCopter:
    """Bridges SITL MAVLink telemetry and UDP RC-override inputs for the SITL flight sandbox."""

    def __init__(self):
        """Initialize disconnected state and zero control axes."""
        self.axes = ZERO_AXES
        self.deadline = 0
        self.last = 0
        self.fix = 0
        self.phase = "Starting"
        self.mode = -1
        self.position = None
        self.armed = False
        self.note = ""
        self.heading = 0
        self.request = None
        self.since = 0
        self.demo = False
        self.speed = 0
        self.velocity = [0, 0, 0]
        self.attitude_at = self.gps_at = 0
        self.cancel_pending = False
        self.gps = 0
        self.hold = False
        self.boot = now()

    def step(self, phase_name):
        """Transition to a new flight phase and record its entry timestamp."""
        self.phase = phase_name
        self.since = now()

    def read(self, msg):
        """Ingest one MAVLink telemetry message emitted by ArduCopter SITL."""
        kind = msg.get_type()
        if kind == "HEARTBEAT":
            self.last = now()
            self.armed = bool(msg.base_mode & ARMED_FLAG)
            self.mode = msg.custom_mode
            return

        if kind == "LOCAL_POSITION_NED":
            # Convert NED (North, East, Down) to dashboard East-South-Up meters.
            self.velocity = [msg.vy, -msg.vx, -msg.vz]
            self.position = [msg.y, -msg.x, max(0, -msg.z)]
            self.fix = now()
            self.speed = math.hypot(msg.vx, msg.vy)
            return

        if kind == "ATTITUDE":
            self.attitude_at = now()
            self.heading = math.degrees(msg.yaw) % 360
            return

        if kind == "GPS_RAW_INT":
            self.gps_at = now()
            self.gps = msg.fix_type
            return

        if kind == "STATUSTEXT":
            self.note = msg.text
            print("SITL", self.note, flush=True)
            return

        if kind == "COMMAND_ACK":
            print("Simulator acknowledgement", msg.command, msg.result, flush=True)

    def snapshot(self):
        """Return the latest telemetry and phase state serialized to the browser."""
        return {
            "phase": self.phase,
            "xyz": self.position,
            "velocity": self.velocity,
            "fresh": self._is_link_fresh(now()),
            "yaw": self.heading,
            "armed": self.armed,
            "speed": self.speed,
            "online": now() - self.last < HEARTBEAT_STALE_SECONDS,
            "mode": self.mode,
            "note": self.note,
            "gps": self.gps,
        }

    def _is_link_fresh(self, timestamp):
        """Verify browser lease, MAVLink heartbeat, and local position freshness."""
        return (
            timestamp < self.deadline
            and timestamp - self.last < HEARTBEAT_STALE_SECONDS
            and bool(self.position)
            and self.gps >= MIN_GPS_3D_FIX
            and timestamp - self.gps_at < HEARTBEAT_STALE_SECONDS
            and timestamp - self.attitude_at < POSITION_STALE_SECONDS
            and timestamp - self.fix < POSITION_STALE_SECONDS
        )

    def _advance_phase(self, radio, timestamp, fresh, action):
        """Update the flight phase state machine cleanly without overlapping stick inputs."""
        if not fresh:
            self.demo = False
            if self.armed and self.phase != "Landing":
                self.step("Landing")

        ready_to_arm = (
            self.phase == "Starting"
            and bool(self.position)
            and self.gps >= MIN_GPS_3D_FIX
            and self.mode == LOITER_CUSTOM_MODE
            and timestamp - self.boot > BOOT_SETTLE_SECONDS
        )
        if ready_to_arm:
            self.step("Ready")

        if action in ("takeoff", "demo") and fresh and self.phase == "Ready" and self.mode == LOITER_CUSTOM_MODE and not self.armed:
            self.cancel_pending = False
            self.demo = action == "demo"
            radio.command_long_send(1, 1, mav.MAV_CMD_COMPONENT_ARM_DISARM, 0, 1, 0, 0, 0, 0, 0, 0)
            self.step("Preflight")

        if self.phase == "Preflight":
            if not fresh or action in ("hold", "land"):
                self.cancel_pending = True
            if self.armed:
                self.step("Landing" if self.cancel_pending else "Climbing")
            elif timestamp - self.since > PREFLIGHT_TIMEOUT_SECONDS:
                self.step("Ready")

        if self.phase == "Ready" and self.armed:
            self.step("Landing")
        if action == "hold" and self.phase == "Climbing":
            self.step("Landing")
        if action == "land" and self.armed:
            self.step("Landing")

        if self.phase == "Landing" and not self.armed:
            self.demo = False
            self.step("Ready")

        if self.phase in ("Manual", "Climbing", "Demo") and not self.armed:
            self.step("Ready")

        if self.phase == "Climbing":
            if self.position[2] >= CLIMB_TARGET_ALTITUDE_M:
                self.step("Demo" if self.demo else "Manual")
            elif timestamp - self.since > CLIMB_TIMEOUT_SECONDS:
                self.step("Landing")

        if self.phase == "Demo" and (any(self.axes) or action == "hold"):
            self.step("Manual")

        if action == "hold" and self.phase == "Manual":
            self.hold = True

        if not any(self.axes):
            self.hold = False

    def _active_axes(self, timestamp, fresh):
        """Select manual, climb, hold, or timed demo stick deflections for the current tick."""
        if self.phase == "Climbing":
            return CLIMB_AXES

        if self.phase == "Manual" and fresh and not self.hold:
            return self.axes

        if self.phase == "Demo":
            elapsed = timestamp - self.since
            for until_seconds, values in DEMO_SCHEDULE:
                if elapsed < until_seconds:
                    return values
            self.step("Landing")

        return ZERO_AXES

    def inputs(self, radio):
        """Advance state and return an 8-channel RC PWM tuple for ArduCopter SITL."""
        timestamp = now()
        fresh = self._is_link_fresh(timestamp)
        action, self.request = self.request, None
        self._advance_phase(radio, timestamp, fresh, action)

        right, fwd, up, yaw = self._active_axes(timestamp, fresh)
        active = self.armed and self.phase in ("Manual", "Demo", "Climbing")
        throttle_pwm = round(RC_CENTER_PWM + RC_THROTTLE_RANGE * up) if active else RC_IDLE_THROTTLE
        mode_pwm = RC_LAND_MODE_PWM if self.phase == "Landing" else RC_LOITER_MODE_PWM

        return (
            round(RC_CENTER_PWM + RC_STICK_RANGE * right),
            round(RC_CENTER_PWM - RC_STICK_RANGE * fwd),
            throttle_pwm,
            round(RC_CENTER_PWM + RC_STICK_RANGE * yaw),
            mode_pwm,
            RC_CENTER_PWM,
            RC_IDLE_THROTTLE,
            RC_CENTER_PWM,
        )

    def run(self, child, master_fd, udp_port):
        """Continuously relay MAVLink frames over PTY and RC PWM frames over UDP while SITL lives."""
        stream = os.fdopen(master_fd, "r+b", buffering=0)
        os.set_blocking(master_fd, False)
        radio = mav.MAVLink(stream, srcSystem=251, srcComponent=190)
        radio.robust_parsing = True

        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sim_rc:
            while child.poll() is None:
                data = stream.read(SERIAL_READ_BYTES)
                if data:
                    for msg in radio.parse_buffer(data) or ():
                        self.read(msg)
                sim_rc.sendto(struct.pack("<8H", *self.inputs(radio)), ("127.0.0.1", udp_port))
                time.sleep(LOOP_INTERVAL_SECONDS)

        self.phase = "Simulator stopped"


vehicle = VirtualCopter()
base = {}
image = None


@app.get("/")
def index():
    """Serve the SITL interactive flight page."""
    return render_template("sitl_flight.html")


def read_camera_frame(stream):
    """Discard the buffered JPEG and wait for the next encoder update."""
    for _ in range(2):
        if stream.readline(80).strip() != b"--frame":
            raise ValueError("Invalid camera boundary")
        if stream.readline(100).strip().lower() != b"content-type: image/jpeg":
            raise ValueError("Expected camera JPEG")
        if stream.readline(4) != b"\r\n":
            raise ValueError("Malformed frame")
        frame = bytearray()
        while len(frame) < 2_000_000:
            part = stream.readline(2_000_000 - len(frame))
            if not part:
                raise ValueError("Camera disconnected")
            frame.extend(part)
            if frame.endswith(b"\xff\xd9\r\n"):
                break
        if not frame.startswith(b"\xff\xd8") or not frame.endswith(b"\xff\xd9\r\n"):
            raise ValueError("Invalid camera frame")
    return bytes(frame[:-2])


@app.get("/sitl-camera")
def sitl_camera():
    """Opt-in, read-only input from the existing local SSH tunnel. No capture writes."""
    if request.host != "127.0.0.1:18745" or request.headers.get("X-SITL-Camera") != "preview":
        abort(403)
    if request.headers.get("Sec-Fetch-Site") != "same-origin":
        abort(403)
    client = HTTPConnection("127.0.0.1", 18080, timeout=1.2)
    try:
        client.request("GET", "/stream", headers={"X-DronePi-Bridge":"1", "Connection":"close"})
        with client.getresponse() as stream:
            if stream.status != 200 or not stream.getheader("Content-Type","").startswith("multipart/x-mixed-replace"):
                abort(503)
            frame = read_camera_frame(stream)
        return Response(frame, mimetype="image/jpeg", headers={"Cache-Control":"no-store"})
    except (OSError, HTTPException, ValueError):
        abort(503)
    finally:
        client.close()


@app.get("/terrain")
def terrain():
    """Expose mapped base image bounds for scaling the SITL ground plane."""
    return {"base": {key: base[key] for key in ("x", "y", "w", "h")}, "grid": image.suffix == ".svg"}


@app.get("/aerial")
def aerial():
    """Serve the offline base terrain JPEG image."""
    return send_file(image)


def _valid_flight_axes(message):
    """Validate client timestamp freshness and normalized [-1, 1] stick axes."""
    axes = message["axes"]
    if type(message["at"]) not in (int, float) or not math.isfinite(message["at"]):
        return False
    if abs(time.time() * 1000 - message["at"]) > MAX_CLIENT_CLOCK_DRIFT_MS:
        return False

    if not isinstance(axes, list) or len(axes) != 4:
        return False

    return all(type(val) in (float, int) and -1 <= val <= 1 for val in axes)


@sock.route("/flight")
def flight(ws):
    """Handle exclusive single-tab WebSocket control streaming for VirtualCopter."""
    if request.headers.get("Origin") != SITL_ORIGIN or not owner.acquire(False):
        ws.send(json.dumps({"error": "Another tab has control."}))
        return

    try:
        while True:
            raw = ws.receive(timeout=WS_RECEIVE_TIMEOUT_SECONDS)
            if raw is None:
                break

            message = json.loads(raw)
            if not _valid_flight_axes(message):
                break

            vehicle.axes = tuple(message["axes"])
            vehicle.deadline = now() + COMMAND_LEASE_SECONDS
            if message.get("action") in ("demo", "takeoff", "hold", "land"):
                vehicle.request = message["action"]
            ws.send(json.dumps(vehicle.snapshot()))
    except (KeyError, ValueError, TypeError):
        pass
    finally:
        vehicle.deadline = 0
        vehicle.axes = ZERO_AXES
        vehicle.request = None
        owner.release()


def _main(ardupilot_root):
    """Launch child ArduCopter SITL binary attached to a private PTY and start Flask."""
    global base, image
    maps_dir = ardupilot_root.parent / "bundle/site/data"
    if (maps_dir / "farm.json").is_file():
        records = json.loads((maps_dir / "farm.json").read_text())
        base = records["base"]
        image = maps_dir / base["id"]
    if not image or not image.is_file():
        base = dict(x=-75, y=-75, w=150, h=150)
        image = Path(__file__).parent / "static/sitl-grid.svg"

    with tempfile.TemporaryDirectory() as scratch:
        extra_parm = Path(scratch) / "flight.parm"
        extra_parm.write_text("LOG_BACKEND_TYPE 0\nSR0_POSITION 10\nSR0_EXTRA1 10\nSR0_EXT_STAT 3\nSR0_RAW_SENS 2\n")
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock_ephemeral:
            sock_ephemeral.bind(("127.0.0.1", 0))
            udp_port = sock_ephemeral.getsockname()[1]

        master_fd, slave_fd = pty.openpty()
        tty.setraw(slave_fd)
        default_params = ardupilot_root / "Tools/autotest/default_params/copter.parm"
        cmd = [
            str(ardupilot_root / "build/sitl/bin/arducopter"),
            "--model", "quad",
            "--instance", "47",
            "--defaults", f"{default_params},{extra_parm}",
            "--rc-in-port", str(udp_port),
            f"--serial0=uart:{os.ttyname(slave_fd)}:115200",
            "--serial1=none",
            "--serial2=none",
        ]
        child = subprocess.Popen(cmd, cwd=scratch)
        try:
            threading.Thread(target=vehicle.run, args=(child, master_fd, udp_port), daemon=True).start()
            app.run(host="127.0.0.1", port=SITL_HTTP_PORT, threaded=True, use_reloader=False)
        finally:
            child.terminate()
            child.wait(timeout=5)


def bench_app():
    """Only the camera reader and local assets, without the flight socket or SITL."""
    bench = Flask(__name__)
    bench.add_url_rule("/sitl-camera", view_func=sitl_camera)
    bench.add_url_rule("/", view_func=lambda: render_template("camera_bench.html", offline=True))
    return bench


if __name__ == "__main__":
    if sys.argv[1:] == ["--camera-bench"]:
        bench_app().run(host="127.0.0.1",port=SITL_HTTP_PORT,threaded=True,use_reloader=False)
    else:
        _main(Path(sys.argv[1]).resolve())
