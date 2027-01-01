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
import sim_language

SITL_HTTP_PORT = 18745
SITL_ORIGIN = f"http://127.0.0.1:{SITL_HTTP_PORT}"
WS_MAX_MESSAGE_BYTES = 1024
WS_RECEIVE_TIMEOUT_SECONDS = 0.65
MAX_CLIENT_CLOCK_DRIFT_MS = 350
COMMAND_LEASE_SECONDS = 0.45

ARMED_FLAG = 128
ACRO_CUSTOM_MODE = 1
AUTO_CUSTOM_MODE = 3
GUIDED_CUSTOM_MODE = 4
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
RC_ACRO_MODE_PWM = 1100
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
        self.guided_target = None
        self.acro_segment = None
        self.home_coords = None
        self.mission_items = []
        self.mission_requests = []
        self.mission_uploaded = False
        self.mission_started = False
        self.mission_seq = -1
        self.boot = now()

    def step(self, phase_name):
        """Transition to a new flight phase and record its entry timestamp."""
        self.phase = phase_name
        self.since = now()

    def read(self, msg, radio=None):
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

        if kind == "GLOBAL_POSITION_INT":
            if self.home_coords is None and (getattr(msg, "lat", 0) or getattr(msg, "lon", 0)):
                self.home_coords = (msg.lat / 1e7, msg.lon / 1e7)
            return

        if kind == "ATTITUDE":
            self.attitude_at = now()
            self.heading = math.degrees(msg.yaw) % 360
            return

        if kind == "GPS_RAW_INT":
            self.gps_at = now()
            self.gps = msg.fix_type
            return

        if kind in ("MISSION_REQUEST_INT", "MISSION_REQUEST"):
            seq = getattr(msg, "seq", -1)
            if 0 <= seq < len(self.mission_items):
                if radio is not None:
                    self._send_mission_item(radio, seq)
                else:
                    self.mission_requests.append(seq)
            return

        if kind == "MISSION_ACK":
            if getattr(msg, "type", 1) == 0 and self.mission_items:
                self.mission_uploaded = True
            return

        if kind == "MISSION_CURRENT":
            self.mission_seq = getattr(msg, "seq", self.mission_seq)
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
            "mission_seq": self.mission_seq,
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

    def _send_mission_item(self, radio, seq):
        """Send one validated MAV_CMD_NAV_WAYPOINT/LAND MISSION_ITEM_INT for seq."""
        cmd, east_m, north_m, alt_m, wait_s = self.mission_items[seq]
        home_lat, home_lon = self.home_coords or (0.0, 0.0)
        d_lat = north_m / 111320.0
        d_lon = east_m / (111320.0 * max(0.1, math.cos(math.radians(home_lat))))
        lat_int = round((home_lat + d_lat) * 1e7)
        lon_int = round((home_lon + d_lon) * 1e7)
        radio.mission_item_int_send(
            1, 1, seq, mav.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
            cmd, 0, 1, float(wait_s), 0.5, 0.0, 0.0,
            lat_int, lon_int, float(alt_m),
        )

    def _set_custom_mode(self, radio, custom_mode):
        """Request an ArduCopter custom flight mode via MAV_CMD_DO_SET_MODE."""
        radio.command_long_send(
            1, 1, mav.MAV_CMD_DO_SET_MODE, 0,
            mav.MAV_MODE_FLAG_CUSTOM_MODE_ENABLED, custom_mode, 0, 0, 0, 0, 0,
        )

    def _advance_phase(self, radio, timestamp, fresh, action):
        """Update the flight phase state machine cleanly without overlapping stick inputs."""
        if not fresh:
            self.demo = False
            self.guided_target = None
            self.acro_segment = None
            self.mission_items = []
            self.mission_requests.clear()
            self.mission_uploaded = False
            self.mission_started = False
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

        if action in ("hold", "land", "loiter") or (self.phase == "Manual" and any(self.axes)):
            self.guided_target = None
            self.acro_segment = None
            self.mission_items = []
            self.mission_requests.clear()
            self.mission_uploaded = False
            self.mission_started = False
            if self.phase in ("Manual", "Ready") and fresh and self.mode in (GUIDED_CUSTOM_MODE, AUTO_CUSTOM_MODE, ACRO_CUSTOM_MODE):
                self._set_custom_mode(radio, LOITER_CUSTOM_MODE)

        if self.acro_segment and timestamp >= self.acro_segment[4]:
            self.acro_segment = None
            if self.phase == "Manual" and fresh and self.mode != LOITER_CUSTOM_MODE:
                self._set_custom_mode(radio, LOITER_CUSTOM_MODE)

        while self.mission_requests:
            seq = self.mission_requests.pop(0)
            if 0 <= seq < len(self.mission_items):
                self._send_mission_item(radio, seq)

        if self.phase == "Manual" and fresh:
            if action == "mission" and self.mission_items:
                self.mission_uploaded = False
                self.mission_started = False
                radio.mission_count_send(1, 1, len(self.mission_items))
            elif self.mission_uploaded and not self.mission_started and self.mission_items:
                self.mission_started = True
                if self.mode != AUTO_CUSTOM_MODE:
                    self._set_custom_mode(radio, AUTO_CUSTOM_MODE)
                # An airborne Copter starts the uploaded route on entering AUTO.
            elif action == "guided" and self.guided_target:
                east, north, alt, yaw_deg = self.guided_target
                if self.mode != GUIDED_CUSTOM_MODE:
                    self._set_custom_mode(radio, GUIDED_CUSTOM_MODE)
                radio.set_position_target_local_ned_send(
                    0, 1, 1, mav.MAV_FRAME_LOCAL_NED,
                    0b0000101111111000,
                    north, east, -alt, 0, 0, 0, 0, 0, 0, math.radians(yaw_deg), 0,
                )
            elif action == "acro" and self.acro_segment and self.mode != ACRO_CUSTOM_MODE:
                self._set_custom_mode(radio, ACRO_CUSTOM_MODE)

        if action == "hold" and self.phase == "Manual":
            self.hold = True

        if not any(self.axes):
            self.hold = False

    def _active_axes(self, timestamp, fresh):
        """Select manual, climb, hold, acro, or timed demo stick deflections for the current tick."""
        if self.phase == "Climbing":
            return CLIMB_AXES

        if self.phase == "Manual" and fresh and self.acro_segment and timestamp < self.acro_segment[4]:
            return self.acro_segment[:4]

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
        if self.phase == "Landing":
            mode_pwm = RC_LAND_MODE_PWM
        elif self.acro_segment and timestamp < self.acro_segment[4]:
            mode_pwm = RC_ACRO_MODE_PWM
        else:
            mode_pwm = RC_LOITER_MODE_PWM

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
                        self.read(msg, radio)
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


@app.post("/api/simulation/interpret")
def sitl_interpret():
    """Translate natural SITL goals locally via sim_language without exposing live aircraft."""
    if request.remote_addr != "127.0.0.1" or request.host.split(":")[0] not in ("127.0.0.1", "localhost"):
        abort(403)
    status, payload = sim_language.handle_interpret(request.get_data(), request.headers.get("X-F450-Simulation"))
    if payload is None:
        abort(status)
    return payload, status


@app.route("/api/skills", methods=["GET", "PUT"])
def sitl_skills():
    """Share Goal Agent learned skills JSON with the main dashboard over loopback."""
    if request.remote_addr != "127.0.0.1" or request.host.split(":")[0] not in ("127.0.0.1", "localhost"):
        abort(403)
    from tools.handoff import skill_store
    try:
        if request.method == "GET":
            return {"skills": skill_store.read()}
        if request.headers.get("Origin") != request.host_url.rstrip("/"):
            abort(403)
        items = skill_store.checked(request.get_json(silent=True))
        skill_store.save(items)
    except ValueError:
        abort(400)
    return {"skills": items}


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


@app.get("/clock")
def simulator_clock():
    return {"ms": time.time() * 1000}, 200, {"Cache-Control": "no-store"}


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
                print("Simulator browser input timed out")
                break

            message = json.loads(raw)
            if not _valid_flight_axes(message):
                print("Rejected simulator input, age ms", time.time()*1000-message["at"])
                break

            vehicle.axes = tuple(message["axes"])
            vehicle.deadline = now() + COMMAND_LEASE_SECONDS
            req_action = message.get("action")
            if req_action == "guided":
                target = message.get("guided")
                if (isinstance(target, list) and len(target) == 4
                        and all(type(v) in (int, float) and math.isfinite(v) for v in target)
                        and abs(target[0]) <= 50 and abs(target[1]) <= 50 and 2 <= target[2] <= 20):
                    vehicle.guided_target = tuple(target)
                    vehicle.request = "guided"
            elif req_action == "acro":
                acro = message.get("acro")
                if (isinstance(acro, list) and len(acro) == 5
                        and all(type(v) in (int, float) and math.isfinite(v) for v in acro)
                        and all(abs(v) <= 400 for v in acro[:3])
                        and 0 <= acro[3] <= 100 and 0.05 <= acro[4] <= 3.0):
                    roll_n = max(-1.0, min(1.0, acro[0] / 200.0))
                    pitch_n = max(-1.0, min(1.0, acro[1] / 200.0))
                    yaw_n = max(-1.0, min(1.0, acro[2] / 200.0))
                    thr_n = max(-1.0, min(1.0, (acro[3] - 50.0) / 50.0))
                    vehicle.acro_segment = (roll_n, pitch_n, thr_n, yaw_n, now() + acro[4])
                    vehicle.request = "acro"
            elif req_action == "mission":
                raw_items = message.get("mission")
                if isinstance(raw_items, list) and 1 <= len(raw_items) <= 32:
                    validated = []
                    for entry in raw_items:
                        if not isinstance(entry, dict):
                            validated = []
                            break
                        east = entry.get("east", 0.0)
                        north = entry.get("north", 0.0)
                        alt = entry.get("alt", 2.0)
                        wait_s = entry.get("wait", 0.0)
                        kind = str(entry.get("kind", "waypoint"))
                        if not all(type(v) in (int, float) and math.isfinite(v) for v in (east, north, alt, wait_s)):
                            validated = []
                            break
                        if abs(east) > 50 or abs(north) > 50 or not (0 <= alt <= 20) or wait_s < 0:
                            validated = []
                            break
                        cmd = (
                            mav.MAV_CMD_NAV_LAND if kind == "land"
                            else mav.MAV_CMD_NAV_WAYPOINT
                        )
                        validated.append((cmd, float(east), float(north), float(alt), float(wait_s)))
                    if validated:
                        vehicle.mission_seq = -1
                        vehicle.mission_items = validated
                        vehicle.mission_requests.clear()
                        vehicle.mission_uploaded = False
                        vehicle.mission_started = False
                        vehicle.request = "mission"
            elif req_action in ("demo", "takeoff", "hold", "land", "loiter"):
                vehicle.request = req_action
            ws.send(json.dumps(vehicle.snapshot()))
    except (KeyError, ValueError, TypeError) as exc:
        print("Invalid simulator message", type(exc).__name__, str(exc)[:100])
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
