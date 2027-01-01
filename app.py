"""Local DronePi dashboard. No flight-command endpoints."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import secrets
from tempfile import NamedTemporaryFile
from threading import Lock
from uuid import uuid4

from flask import Flask, Response, abort, g, has_request_context, render_template, request, send_file

import cockpit_auth
from pi_bridge import PiBridge
from sim_language import language
from telemetry import FLIGHT_MODES, Telemetry

MAX_UPLOAD_BYTES = 32 * 1024 * 1024
MIN_AREA_FREE_BYTES = 1_000_000_000 + 16 * 1024 * 1024
DEFAULT_BAUD_RATE = 115200
LOCAL_PORT = 8080
BENCH_KEY_LENGTH = 64
JPEG_MAGIC = b"\xff\xd8\xff"
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
ID_PATTERN = re.compile(r"[\w-]{1,80}")
PHOTO_NAME_PATTERN = re.compile(r"[\w.-]+\.jpg")
MEDIA_HASH_PATTERN = re.compile(r"[0-9a-f]{32}\.(png|jpg)")

app = Flask(__name__)
app.register_blueprint(language)
app.config["MAX_CONTENT_LENGTH"] = MAX_UPLOAD_BYTES

ROOT = Path(__file__).resolve().parent
CAPTURES = ROOT / "captures"
DATA = ROOT / "data"
CAPTURES.mkdir(exist_ok=True)
DATA.mkdir(exist_ok=True)

current_pilot = cockpit_auth.install(app, DATA)
lock = Lock()
camera = None
camera_issue = None
bridge = None

if __name__ != "__main__" and os.getenv("DRONE_BRIDGE_PORT"):
    bridge = PiBridge(os.environ["DRONE_BRIDGE_PORT"], os.getenv("DRONE_CONNECT_HELPER"))

monitor = Telemetry(
    os.getenv("DRONE_PORT"),
    int(os.getenv("DRONE_BAUD", str(DEFAULT_BAUD_RATE))),
    request_streams=os.getenv("DRONE_REQUEST_STREAMS") == "1",
)


@app.before_request
def local_writes():
    """Block bridged request loops and cross-site state mutations."""
    if request.headers.get("X-DronePi-Bridge") and bridge:
        abort(508)

    if request.method != "GET" and request.headers.get("Sec-Fetch-Site") == "cross-site":
        abort(403)


@app.route("/")
def index():
    """Serve the single-page cockpit shell."""
    return render_template("fpv.html")


@app.route("/stream")
def stream():
    """Serve the live camera MJPEG stream locally or via the Mac SSH bridge."""
    if bridge:
        return bridge.stream()

    if camera is None or camera.get_frame() is None:
        return "Camera unavailable", 503

    return Response(camera.stream(), mimetype="multipart/x-mixed-replace; boundary=frame")


def farm():
    """Load the persisted farm geometry and mission store, or return an empty default."""
    path = DATA / "farm.json"
    if path.exists():
        return json.loads(path.read_text())

    return {
        "version": 0,
        "name": "My Farm",
        "origin": None,
        "base": None,
        "fields": [],
        "places": [],
        "findings": [],
        "plans": [],
    }


def write_json(path, value):
    """Atomically write finite JSON data to disk via a temporary file in DATA."""
    with NamedTemporaryFile(mode="w", dir=DATA, delete=False) as temp_file:
        json.dump(value, temp_file, allow_nan=False)

    os.replace(temp_file.name, path)


def _has_valid_farm_collection(rows):
    """Verify every collection entry is a dict with a unique safe identifier."""
    if not isinstance(rows, list):
        return False

    seen_ids = set()
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("id"), str):
            return False
        row_id = row["id"]
        if not ID_PATTERN.fullmatch(row_id) or row_id in seen_ids:
            return False
        seen_ids.add(row_id)

    return True


@app.route("/api/farm", methods=["GET", "PUT"])
def workspace():
    """Read or optimistically update the persisted farm workspace."""
    with lock:
        current = farm()
        if request.method == "GET":
            return current

        updated = request.get_json()
        if not isinstance(updated, dict) or updated.keys() != current.keys():
            abort(400)

        if updated["version"] != current["version"]:
            return "Farm changed in another window. Reload before saving.", 409

        if any(not _has_valid_farm_collection(updated[key]) for key in ("fields", "places", "findings", "plans")):
            abort(400)

        updated["version"] += 1
        write_json(DATA / "farm.json", updated)
        return updated


def _valid_skills_payload(items):
    """Validate persisted Goal Agent learned skills array strictly."""
    if not isinstance(items, list) or len(items) > 32:
        return False
    for entry in items:
        if not isinstance(entry, dict):
            return False
        if not isinstance(entry.get("trigger"), str) or not (1 <= len(entry["trigger"]) <= 160):
            return False
        if not isinstance(entry.get("reasoning"), str) or len(entry["reasoning"]) > 240:
            return False
        steps = entry.get("steps")
        if not isinstance(steps, list) or not (1 <= len(steps) <= 12):
            return False
    return True


@app.route("/api/skills", methods=["GET", "PUT"])
def skills_store():
    """Read or update shared Goal Agent learned skills JSON on local storage."""
    path = DATA / "skills.json"
    with lock:
        if request.method == "GET":
            if path.is_file():
                try:
                    return {"skills": json.loads(path.read_text())}
                except ValueError:
                    return {"skills": []}
            return {"skills": []}
        body = request.get_json(silent=True) or {}
        items = body.get("skills")
        if not _valid_skills_payload(items):
            abort(400)
        write_json(path, items)
        return {"skills": items}


def photo_info(path):
    """Read sidecar metadata for a captured photo or synthesize fallback archive metadata."""
    meta = DATA / (path.name + ".json")
    if meta.exists():
        return json.loads(meta.read_text())

    # Old captures have no GPS or field assignment.
    try:
        stamp = datetime.strptime(path.stem, "%Y%m%d_%H%M%S_%f")
    except ValueError:
        stamp = datetime.fromtimestamp(path.stat().st_mtime)

    return {
        "id": path.name,
        "time": stamp.astimezone().isoformat(),
        "gps": None,
        "field": "",
        "source": "Archive",
    }


def save_photo(frame, source, gps=None, field=None):
    """Persist a JPEG frame and its metadata sidecar to captures and DATA."""
    now = datetime.now(timezone.utc)
    name = now.strftime("%Y%m%d_%H%M%S_%f.jpg")
    if field is None:
        field = request.form.get("field", "")

    if field and field not in [row["id"] for row in farm()["fields"]]:
        abort(400)

    info = {"id": name, "time": now.isoformat(), "field": field, "gps": gps, "source": source}
    with lock:
        write_json(DATA / (name + ".json"), info)
        (CAPTURES / name).write_bytes(frame)

    return info


@app.route("/capture", methods=["POST"])
def capture():
    """Capture a still JPEG from the camera, save it, and return it as a download."""
    if bridge:
        frame = bridge.capture()
        position = bridge.status().get("position") if frame else None
    else:
        frame = camera.get_frame() if camera else None
        position = monitor.snapshot().get("position")

    if frame is None:
        return "Camera unavailable", 503

    info = save_photo(frame, "Camera", position)
    return send_file(CAPTURES / info["id"], as_attachment=True)


@app.route("/api/photos", methods=["GET", "POST"])
def photos():
    """List captured photos or import a validated JPEG photograph."""
    if request.method == "POST":
        image = request.files["image"].read()
        if not image.startswith(JPEG_MAGIC):
            return "Choose a JPEG photograph.", 400
        return save_photo(image, "Import"), 201

    with lock:
        items = [
            photo_info(path)
            for path in sorted(CAPTURES.glob("*.jpg"), reverse=True)
            if not path.is_symlink()
        ]
        return {"photos": items}


@app.route("/api/photos/<name>", methods=["PATCH"])
def assign_photo(name):
    """Attach or clear a field assignment on an existing captured photo."""
    if not PHOTO_NAME_PATTERN.fullmatch(name):
        abort(404)

    path = CAPTURES / name
    if path.is_symlink() or not path.is_file():
        abort(404)

    field = request.get_json().get("field")
    with lock:
        if field != "" and field not in [row["id"] for row in farm()["fields"]]:
            abort(400)

        info = photo_info(path)
        info["field"] = field
        write_json(DATA / (name + ".json"), info)
        return info


@app.post("/api/area")
def offline_area():
    """Estimate or download north-up USDA NAIP offline imagery for a mapped field."""
    import shutil
    import area

    args = request.get_json()
    try:
        info = area.coverage(farm(), args.get("field"), args.get("detail"))
        available = shutil.disk_usage(DATA).free
        if not args.get("download"):
            return dict(info, free=available)

        if available < MIN_AREA_FREE_BYTES:
            return "Storage low. Keep 1 GB free.", 507

        info, image = area.download(info)
        (DATA / info["id"]).write_bytes(image)
        return info
    except (ValueError, OSError, ArithmeticError):
        return "Could not prepare imagery. Check coverage, field size and internet access.", 422


@app.route("/api/map", methods=["POST"])
def upload_map():
    """Store an uploaded PNG or JPEG overlay map and return its generated filename."""
    image = request.files["image"].read()
    if not image.startswith((JPEG_MAGIC, PNG_MAGIC)):
        return "Choose a PNG or JPEG map.", 400

    extension = ".png" if image.startswith(b"\x89") else ".jpg"
    name = uuid4().hex + extension
    (DATA / name).write_bytes(image)
    return {"id": name}, 201


@app.route("/media/<name>")
def media(name):
    """Serve private cached aerial map overlays and still captures."""
    if MEDIA_HASH_PATTERN.fullmatch(name):
        path = DATA / name
    elif PHOTO_NAME_PATTERN.fullmatch(name):
        path = CAPTURES / name
    else:
        abort(404)

    if path.is_symlink() or not path.is_file():
        abort(404)

    result = send_file(path, max_age=86400)
    result.cache_control.public = False
    result.cache_control.private = True
    result.headers["X-Content-Type-Options"] = "nosniff"
    return result


@app.route("/api/connect", methods=["POST"])
def connect():
    """Trigger the Mac SSH bridge launcher if needed, or return live status."""
    if bridge:
        return bridge.connect()

    return status()


@app.route("/api/parameters", methods=["GET", "POST"])
def parameters():
    """Poll read-only controller parameters or start a new parameter dump."""
    start = request.method == "POST"
    if start and request.headers.get("X-Farm-Action") != "read-parameters":
        abort(403)

    data = bridge.parameters(start) if bridge else monitor.parameters(start)
    return data, 409 if data.get("error") else 200, {"Cache-Control": "no-store"}


def hotspot():
    """Return True only for authenticated pilot sessions on the fixed HTTPS gateway."""
    return (
        has_request_context()
        and os.getenv("FARM_HARDWARE") == "1"
        and bridge is None
        and request.remote_addr == "127.0.0.1"
        and request.host == "10.42.0.1"
        and request.headers.get("X-Forwarded-Proto") == "https"
        and bool(getattr(g, "pilot", None))
    )


def bench_key():
    """Read the 64-character shared secret authorizing loopback bench commands."""
    # Keep all bench routes grouped ahead of the status route below for tools/stage_bench.py.
    try:
        key = (DATA / "bench.key").read_text().strip()
        return key if len(key) == BENCH_KEY_LENGTH else None
    except OSError:
        return None


def _authorize_bench_caller(header_name, header_value, key):
    """Enforce direct TLS, Mac relay, or SSH-bridge authentication for bench mutations."""
    if hotspot():
        if (request.headers.get("Origin") != "https://10.42.0.1"
                or request.headers.get(header_name) != header_value):
            abort(403)
        return True

    if bridge:
        valid_bridge = (
            request.host == "127.0.0.1:18747"
            and request.headers.get("Origin") == "http://127.0.0.1:18747"
            and request.headers.get(header_name) == header_value
        )
        if not valid_bridge:
            abort(403)
        return False

    if (request.headers.get("Origin") or request.headers.get("X-Forwarded-For")
            or not secrets.compare_digest(request.headers.get("X-Bench-Key", ""), key)):
        abort(403)

    return False


def _bench_request(expected_key, valid, header_name, header_value, run_local, run_bridge):
    """Validate bench command transport security and payload shape before dispatch."""
    if request.remote_addr != "127.0.0.1" or not request.is_json:
        abort(403)

    direct = hotspot()
    key = bench_key()
    if not direct and not key:
        return {"error": "Bench bridge has not been paired."}, 403

    direct = _authorize_bench_caller(header_name, header_value, key)
    payload = request.get_json()
    if type(payload) is not dict or set(payload) != {expected_key} or not valid(payload[expected_key]):
        abort(400)

    value = payload[expected_key]
    result = run_bridge(value, key) if bridge and not direct else run_local(value)
    return result, 409 if "error" in result else 200, {"Cache-Control": "no-store"}


@app.post("/api/motor-test")
def motor_test():
    """Spin a single prop-off motor for one second at 5% while disarmed in standby."""
    return _bench_request(
        "motor",
        lambda motor: type(motor) is int and motor in range(1, 5),
        "X-Bench-Confirm",
        "props-off",
        monitor.motor_test,
        lambda motor, key: bridge.motor_test(motor, key),
    )


@app.post("/api/mode")
def set_mode():
    """Switch the flight controller's custom mode while disarmed."""
    return _bench_request(
        "mode",
        lambda mode: type(mode) is int and mode in FLIGHT_MODES,
        "X-Farm-Action",
        "set-mode",
        monitor.set_mode,
        lambda mode, key: bridge.set_mode(mode, key),
    )


@app.get("/portal-status")
def portal_status():
    """Minimal hotspot readout. Never publish coordinates, frames or commands."""
    snapshot = monitor.snapshot()
    metrics = snapshot["telemetry"]
    payload = {
        "connected": snapshot["flight_controller"],
        "armed": snapshot["armed"],
        "battery": metrics.get("battery_pct"),
        "satellites": metrics.get("satellites"),
        "altitude": metrics.get("relative_alt_m"),
    }
    return payload, 200, {"Cache-Control": "no-store"}


@app.route("/api/status")
def status():
    """Return telemetry, link health, camera status, and bench readiness."""
    if bridge:
        data = bridge.status()
        data["bench_ready"] = bool(data.get("bench_ready") and bench_key())
        return data

    direct = hotspot()
    return {
        "direct_pi": direct,
        "bench_ready": direct or bool(bench_key()),
        "camera": camera is not None and camera.get_frame() is not None,
        "camera_issue": camera_issue, **monitor.snapshot(),
    }


def open_camera():
    """Keep the status service usable when camera hardware is absent or busy."""
    try:
        from camera import DroneCamera
        return DroneCamera(), None
    except (ImportError, OSError, RuntimeError, IndexError) as exc:
        app.logger.warning("Camera unavailable: %s", exc)
        missing = isinstance(exc, IndexError) or "no camera number" in str(exc).lower()
        return None, "not_detected" if missing else "startup_failed"


if __name__ == "__main__":
    camera, camera_issue = open_camera()
    monitor.start()
    try:
        app.run(host="127.0.0.1", port=LOCAL_PORT, threaded=True, debug=False)
    finally:
        monitor.stop()
        if camera:
            camera.stop()
