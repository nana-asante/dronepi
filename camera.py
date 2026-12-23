"""Picamera2 MJPEG capture and rate-paced live HTTP streaming."""
import io
import time
from threading import Condition

from libcamera import controls
from picamera2 import Picamera2
from picamera2.encoders import JpegEncoder
from picamera2.outputs import FileOutput

CAMERA_RESOLUTION = (1280, 720)
CAMERA_CAPTURE_FPS = 24
FRAME_STALE_SECONDS = 5
STREAM_WAIT_TIMEOUT_SECONDS = 10
LIVE_STREAM_FPS = 8


class StreamingOutput(io.BufferedIOBase):
    """Thread-safe latest-frame buffer notified by Picamera2's encoder thread."""

    def __init__(self):
        """Initialize the shared frame state and synchronization condition."""
        self.frame = None
        self.sequence = 0
        self.updated = 0
        self.condition = Condition()

    def write(self, buf):
        """Store the newest encoded JPEG frame and wake any waiting stream readers."""
        with self.condition:
            self.frame = bytes(buf)
            self.sequence += 1
            self.updated = time.monotonic()
            self.condition.notify_all()

        return len(buf)


class DroneCamera:
    """Wrapper around Picamera2 providing snapshots and rate-limited MJPEG streaming."""

    def __init__(self):
        """Configure continuous autofocus, 720p capture, and start MJPEG encoding."""
        self.output = StreamingOutput()
        self.camera = Picamera2()

        config = self.camera.create_video_configuration(
            main={"size": CAMERA_RESOLUTION},
            controls={"FrameRate": CAMERA_CAPTURE_FPS},
        )
        self.camera.configure(config)
        self.camera.set_controls({"AfMode": controls.AfModeEnum.Continuous})
        self.camera.start_recording(JpegEncoder(), FileOutput(self.output))

    def get_frame(self):
        """Return the most recent JPEG frame if fresh, or None if capture has stalled."""
        with self.output.condition:
            if time.monotonic() - self.output.updated > FRAME_STALE_SECONDS:
                return None
            return self.output.frame

    def stream(self):
        """Yield MJPEG multipart chunks capped at LIVE_STREAM_FPS to preserve Wi-Fi headroom."""
        sequence = -1
        next_frame_at = 0.0

        while True:
            remaining_wait = next_frame_at - time.monotonic()
            if remaining_wait > 0:
                time.sleep(remaining_wait)

            frame, sequence = self._wait_for_next_frame(sequence)
            if frame is None:
                return

            # Pace live HTTP streaming independently of the 24 FPS local recorder.
            next_frame_at = time.monotonic() + (1 / LIVE_STREAM_FPS)
            yield (
                b"--frame\r\n"
                b"Content-Type: image/jpeg\r\n\r\n"
                + frame
                + b"\r\n"
            )

    def _wait_for_next_frame(self, last_sequence):
        """Block until a newer frame sequence arrives or the wait timeout expires."""
        with self.output.condition:
            ready = self.output.condition.wait_for(
                lambda: self.output.sequence != last_sequence and self.output.frame is not None,
                timeout=STREAM_WAIT_TIMEOUT_SECONDS,
            )
            if not ready:
                return None, last_sequence

            return self.output.frame, self.output.sequence

    def stop(self):
        """Stop background MJPEG encoding and release the camera device."""
        self.camera.stop_recording()
        self.camera.close()
