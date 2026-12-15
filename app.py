from flask import Flask, Response, render_template, send_file
from datetime import datetime
from pathlib import Path
from camera import DroneCamera

app = Flask(__name__)

CAPTURES = Path(__file__).parent / "captures"
CAPTURES.mkdir(exist_ok=True)

camera = None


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
        "camera": camera.get_frame() is not None,
        "flight_controller": False,
        "gps": False
    }


if __name__ == "__main__":
    camera = DroneCamera()

    try:
        app.run(
            host="127.0.0.1",
            port=8080,
            threaded=True,
            debug=False
        )
    finally:
        camera.stop()
