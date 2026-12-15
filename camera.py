import io
import time
from threading import Condition
from picamera2 import Picamera2
from picamera2.encoders import JpegEncoder
from picamera2.outputs import FileOutput
from libcamera import controls


class StreamingOutput(io.BufferedIOBase):
    def __init__(self):
        self.frame = None
        self.sequence = 0
        self.updated = 0
        self.condition = Condition()

    def write(self, buf):
        with self.condition:
            self.frame = bytes(buf)
            self.sequence += 1
            self.updated = time.monotonic()
            self.condition.notify_all()
        return len(buf)


class DroneCamera:
    def __init__(self):
        self.output = StreamingOutput()
        self.camera = Picamera2()

        config = self.camera.create_video_configuration(
            main={"size": (1280, 720)},
            controls={"FrameRate": 24}
        )

        self.camera.configure(config)
        self.camera.set_controls({
            "AfMode": controls.AfModeEnum.Continuous
        })

        self.camera.start_recording(
            JpegEncoder(),
            FileOutput(self.output)
        )

    def get_frame(self):
        with self.output.condition:
            if time.monotonic() - self.output.updated > 5:
                return None
            return self.output.frame

    def stream(self):
        sequence = -1

        while True:
            with self.output.condition:
                ready = self.output.condition.wait_for(
                    lambda: self.output.sequence != sequence
                    and self.output.frame is not None,
                    timeout=10
                )

                if not ready:
                    return

                frame = self.output.frame
                sequence = self.output.sequence

            yield (
                b"--frame\r\n"
                b"Content-Type: image/jpeg\r\n\r\n"
                + frame + b"\r\n"
            )

    def stop(self):
        self.camera.stop_recording()
        self.camera.close()
