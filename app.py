from flask import Flask, Response, render_template, send_file
from datetime import datetime
from pathlib import Path
import os
from telemetry import Telemetry

app = Flask(__name__)

CAPTURES = Path(__file__).parent / "captures"
CAPTURES.mkdir(exist_ok=True)

camera = None
monitor = Telemetry(os.getenv("DRONE_PORT"), int(os.getenv("DRONE_BAUD", "115200")),
                    request_streams=os.getenv("DRONE_REQUEST_STREAMS") == "1")


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/stream")
def stream():
    return Response(
        camera.stream(),
        mimetype="multipart/x-mixed-replace; boundary=frame"
    )


@app.route("/capture", methods=["POST"])
def capture():
    frame = camera.get_frame()

    if frame is None:
        return "Camera unavailable", 503

    filename = datetime.now().strftime(
        "%Y%m%d_%H%M%S_%f.jpg"
    )

    path = CAPTURES / filename
    path.write_bytes(frame)

    return send_file(path, as_attachment=True)


@app.route("/api/status")
def status():
    return {
        "camera": camera is not None and camera.get_frame() is not None,
        **monitor.snapshot()
    }


if __name__ == "__main__":
    from camera import DroneCamera
    camera = DroneCamera()
    monitor.start()

    try:
        app.run(
            host="127.0.0.1",
            port=8080,
            threaded=True,
            debug=False
        )
    finally:
        monitor.stop()
        camera.stop()
