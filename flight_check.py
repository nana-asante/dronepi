"""Read-only Flight Test. Track Pi and video arrivals independently of browser rendering."""
from datetime import datetime
from pathlib import Path
import socket
import logging
from threading import Lock, Thread
from time import monotonic, sleep

from flask import Flask, render_template, request, abort
from pi_bridge import PiBridge

app = Flask(__name__)
bridge = PiBridge(18080)
log = Path(__file__).parent / "data" / "flight-check.log"
last = {}
lock = Lock()
PORT = 19875
frames = 0
last_frame = None
last_status = None
last_heartbeat = None
stream_id = 0
stream_open = False
snapshot = {"link": "Connecting", "check_only": True, "direct_pi": True}


def record(key, value, repeat=10):
    now = monotonic()
    with lock:
        previous, at = last.get(key, (None, 0))
        if previous == value and now-at < repeat:
            return
        last[key] = value, now
        log.parent.mkdir(exist_ok=True)
        with log.open("a") as out:
            print(datetime.now().isoformat(timespec="seconds"), key, value, file=out)


def hotspot():
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(("10.42.0.1", 443))
            return sock.getsockname()[0].startswith("10.42.0.")
    except OSError:
        return False


def refresh():
    global snapshot, last_status, last_heartbeat
    result = bridge.status()
    online = result.get("pi_online") is True
    camera = result.get("camera") is True
    controller = result.get("flight_controller") is True
    now = monotonic()
    if online:
        last_status = now
        age = result.get("heartbeat_age")
        if controller and isinstance(age, (int, float)) and 0 <= age < 3:
            last_heartbeat = now-age
    result.update(bench_ready=False, direct_pi=True, check_only=True)
    result["link"] = "Pi online" if online else "Pi offline"
    snapshot = result
    record("status", f"FarmDrone={hotspot()} Pi={online} camera={camera} controller={controller} GPS={bool(result.get('gps'))}")
    if stream_open and last_frame is not None and now-last.get("frames",(None,0))[1]>=10:
        record("frames", f"total={frames} last={now-last_frame:.2f}s")


def poll():
    while True:
        try:
            refresh()
        except Exception as exc:
            record("poll error", type(exc).__name__)
        sleep(.5)


@app.before_request
def local():
    if request.host != f"127.0.0.1:{PORT}" or request.headers.get("Sec-Fetch-Site") == "cross-site":
        abort(403)


@app.get("/")
def index():
    return render_template("fpv.html", check_only=True)


@app.get("/api/status")
def status():
    return snapshot, 200, {"Cache-Control":"no-store"}


@app.get("/health")
def health():
    now = monotonic()
    def age(t):
        return None if t is None else max(0, now-t)
    record("browser poll", "health requested")
    return dict(status=snapshot, network=hotspot(), online=snapshot.get("pi_online",False),
                pi=age(last_status), camera=snapshot.get("camera",False),
                video=age(last_frame), frames=frames, streaming=stream_open,
                apm=age(last_heartbeat)), 200, {"Cache-Control":"no-store"}


@app.post("/view/<event>")
def view(event):
    if event not in {"timeout","network","invalid","http","fallback","recovered","render","hidden","visible","retry","closed","offline","flight","simulation","logs"}:
        abort(404)
    record("browser",event)
    return "",204


@app.get("/stream")
def stream():
    global stream_id, stream_open
    stream_id += 1
    current = stream_id
    stream_open = False
    record("video", f"request {current}")
    failure = []
    try:
        response = bridge.stream(on_error=lambda exc: failure.append(type(exc).__name__))
    except Exception:
        record("video", "failed to open upstream stream")
        raise
    source = response.response

    def monitor():
        global frames, last_frame, stream_open
        count = 0
        reason = "upstream ended"
        tail = b""
        try:
            for chunk in source:
                if current != stream_id:
                    reason = "replaced by newer request"
                    break
                buf = tail + chunk
                # Count JPEG end markers across reads, allowing padding before CRLF.
                n = buf.count(b"\xff\xd9")
                tail = buf[-1:]
                if n:
                    if not count:
                        record("video", f"receiving stream {current}")
                    count += n
                    frames += n
                    last_frame = monotonic()
                    stream_open = True
                yield chunk
        except GeneratorExit:
            reason = "browser closed response"
            raise
        finally:
            if current == stream_id:
                stream_open = False
            if failure:
                reason = "upstream " + failure[0]
            record("video", f"stream {current} closed after {count} frames · {reason}")
    response.response = monitor()
    response.headers["Cache-Control"] = "no-store"
    return response


if __name__ == "__main__":
    logging.getLogger("werkzeug").setLevel(logging.WARNING)
    record("session", "Flight Test opened")
    Thread(target=poll, daemon=True).start()
    app.run(host="127.0.0.1", port=PORT, threaded=True, use_reloader=False)
