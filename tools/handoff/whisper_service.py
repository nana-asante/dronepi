"""Mac-only speech recognition. Audio is raw mono PCM at 16 kHz, held in RAM."""
import base64
import json
from pathlib import Path
import select
import subprocess
import sys
import threading

ROOT = Path(__file__).resolve().parent
MAX_BYTES = 16000 * 2 * 25
_lock = threading.Lock()
_process = None


def transcribe(body):
    global _process
    if not 6400 <= len(body) <= MAX_BYTES or len(body) % 2:
        return 400, {"error": "Invalid PCM length"}
    if not _lock.acquire(False):
        return 503, {"error": "Whisper busy"}
    try:
        if _process is None or _process.poll() is not None:
            python = ROOT / "speech-env/bin/python"
            _process = subprocess.Popen([str(python), "-I", "-B", "-u", __file__],
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, cwd=ROOT)
        _process.stdin.write(base64.b64encode(body) + b"\n")
        _process.stdin.flush()
        if not select.select([_process.stdout], [], [], 25)[0]:
            raise TimeoutError()
        result = json.loads(_process.stdout.readline(16384))
        return (200 if "text" in result else 503), result
    except (OSError, ValueError):
        if _process is not None:
            _process.kill()
            _process.wait()
            _process = None
        return 503, {"error": "Local Whisper unavailable"}
    finally:
        _lock.release()


DOMAIN_PROMPT = (
    "F450 quadcopter commands: takeoff, climb, descend, forward, back, strafe left, strafe right, "
    "yaw left, yaw right, turn left a bit, turn right, hover, return home, land, preview, run plan, "
    "hangar 1, hangar 2, hangar 3, hangar 4, H1, H2, H3, H4, circle the building, "
    "backflip, barrel roll, track target, meters, feet, degrees, seconds, status, Loiter, AltHold."
)

if __name__ == "__main__":
    import os
    os.environ["HF_HUB_OFFLINE"] = "1"
    import numpy as np
    from faster_whisper import WhisperModel
    model = WhisperModel(str(ROOT / "speech-model"), device="cpu", cpu_threads=4,
                         compute_type="int8", local_files_only=True)
    for line in sys.stdin.buffer:
        try:
            audio = np.frombuffer(base64.b64decode(line), dtype="<i2").astype("f") / 32768
            text = ""
            if np.max(np.abs(audio)) > .01:
                segments, _ = model.transcribe(audio, language="en", beam_size=3,
                                               initial_prompt=DOMAIN_PROMPT,
                                               condition_on_previous_text=False, vad_filter=True,
                                               vad_parameters={"min_silence_duration_ms":650})
                parts = list(segments)
                if parts and all(s.no_speech_prob < .65 and s.avg_logprob > -1 for s in parts):
                    text = " ".join(s.text.strip() for s in parts)
            print(json.dumps({"text":text}), flush=True)
        except Exception:
            print(json.dumps({"error":"Recognition failed"}),flush=True)
