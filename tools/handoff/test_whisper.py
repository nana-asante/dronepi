import unittest
from unittest.mock import patch
import whisper_service as ws

class OfflineWhisperTests(unittest.TestCase):
    @patch("whisper_service.subprocess.Popen")
    def test_invalid_audio_never_starts_worker(self,spawn):
        for size in [0,6399,6401,ws.MAX_BYTES+2]:
            self.assertEqual(ws.transcribe(bytes(size))[0],400)
        spawn.assert_not_called()

    def test_busy_rejects_instead_of_queuing_old_commands(self):
        with ws._lock:
            self.assertEqual(ws.transcribe(bytes(6400))[0],503)
