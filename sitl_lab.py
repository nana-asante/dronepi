"""Mac-only ArduCopter simulator input bench. Never imported by the Pi service."""
import json
import math
import os
from pathlib import Path
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time

from flask import Flask, render_template, request
from flask_sock import Sock
from pymavlink.dialects.v20 import ardupilotmega as mav

LAB_HTTP_PORT = 18744
LAB_ORIGIN = f"http://127.0.0.1:{LAB_HTTP_PORT}"
WS_MAX_MESSAGE_BYTES = 1024
WS_RECEIVE_TIMEOUT_SECONDS = 0.3
MAX_CLOCK_DRIFT_MS = 250
INPUT_LEASE_SECONDS = 0.25
HEARTBEAT_STALE_SECONDS = 3
RC_TICK_INTERVAL_SECONDS = 0.02
RECV_BUFFER_BYTES = 65535
RC_CENTER_PWM = 1500
RC_STICK_RANGE = 350
IDLE_RC_CHANNELS = (1500, 1500, 1000, 1500)

app = Flask(__name__)
app.config["SOCK_SERVER_OPTIONS"] = {"max_message_size": WS_MAX_MESSAGE_BYTES}
sock = Sock(app)
owner = threading.Lock()
idle = IDLE_RC_CHANNELS
observed = None
heartbeat = 0
desired = IDLE_RC_CHANNELS
expires = 0


def channels(values):
    """Validate four finite [-1, 1] stick axes and convert to 1150–1850 us PWM values."""
    if len(values) != 4 or any(type(val) not in (int, float) or not math.isfinite(val) or abs(val) > 1 for val in values):
        raise ValueError()

    right, forward, climb, yaw = values
    return tuple(round(RC_CENTER_PWM + RC_STICK_RANGE * val) for val in (right, -forward, climb, yaw))


@app.get("/")
def index():
    """Serve the SITL input lab page."""
    return render_template("sitl.html")


@sock.route("/input")
def input_stream(ws):
    """Stream normalized RC stick inputs from a single exclusive loopback browser tab."""
    global desired, expires
    if request.headers.get("Origin") != LAB_ORIGIN or not owner.acquire(False):
        ws.close(1008)
        return

    try:
        while True:
            raw = ws.receive(timeout=WS_RECEIVE_TIMEOUT_SECONDS)
            if raw is None:
                return

            message = json.loads(raw)
            if abs(time.time() * 1000 - message["at"]) > MAX_CLOCK_DRIFT_MS:
                return

            desired = channels(message["axes"])
            expires = time.monotonic() + INPUT_LEASE_SECONDS
            ws.send(json.dumps({"rc": observed, "online": time.monotonic() - heartbeat < HEARTBEAT_STALE_SECONDS}))
    except (KeyError, TypeError, ValueError):
        return
    finally:
        desired = IDLE_RC_CHANNELS
        expires = 0
        owner.release()


def _handle_sitl_packet(parser, data, now):
    """Parse SITL UDP MAVLink packets and record latest heartbeat and RC echo."""
    global observed, heartbeat
    for msg in parser.parse_buffer(data) or ():
        kind = msg.get_type()
        if kind == "HEARTBEAT":
            heartbeat = now
        if kind in ("RC_CHANNELS", "RC_CHANNELS_RAW"):
            observed = [getattr(msg, f"chan{index}_raw") for index in range(1, 5)]


def communications(child, receiver, port):
    """Relay 50 Hz RC PWM inputs to SITL and ingest returning telemetry packets."""
    parser = mav.MAVLink(None)
    parser.robust_parsing = True
    receiver.settimeout(0.01)

    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sender:
        next_tick = 0
        while child.poll() is None:
            now = time.monotonic()
            if now >= next_tick:
                axes = desired if now < expires and now - heartbeat < HEARTBEAT_STALE_SECONDS else IDLE_RC_CHANNELS
                sender.sendto(struct.pack("<8H", *axes, 1500, 1500, 1000, 1500), ("127.0.0.1", port))
                next_tick = now + RC_TICK_INTERVAL_SECONDS

            try:
                data = receiver.recv(RECV_BUFFER_BYTES)
            except socket.timeout:
                continue

            _handle_sitl_packet(parser, data, now)

    os._exit(1)


def main(root):
    """Start child ArduCopter SITL binary connected over local UDP and serve the web bench."""
    binary = root / "build/sitl/bin/arducopter"
    params = root / "Tools/autotest/default_params/copter.parm"

    with tempfile.TemporaryDirectory() as scratch, socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as receiver:
        receiver.bind(("127.0.0.1", 0))
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as ephemeral:
            ephemeral.bind(("127.0.0.1", 0))
            port = ephemeral.getsockname()[1]

        extra = Path(scratch) / "lab.parm"
        extra.write_text("SR0_RC_CHAN 10\nSR0_EXT_STAT 1\n")
        cmd = [
            str(binary),
            "--model", "quad",
            "--speedup", "1",
            "--instance", "43",
            "--defaults", f"{params},{extra}",
            "--rc-in-port", str(port),
            f"--serial0=udpclient:127.0.0.1:{receiver.getsockname()[1]}",
            "--serial1=none",
            "--serial2=none",
        ]
        child = subprocess.Popen(cmd, cwd=scratch)
        try:
            threading.Thread(target=communications, args=(child, receiver, port), daemon=True).start()
            app.run(host="127.0.0.1", port=LAB_HTTP_PORT, threaded=True, use_reloader=False)
        finally:
            child.terminate()
            child.wait(timeout=5)


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
