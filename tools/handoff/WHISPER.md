# Mac voice setup

Open the dashboard at the Mac relay origin (127.0.0.1:18749). Hands-free uses local Whisper there. Other hosts retain browser speech services. While hands-free interruption is enabled, the microphone also listens during spoken replies. Sustained speech silences playback. Only cancellation or stop requests are accepted during playback to prevent the speaker from approving its own plan. Wait for Listening before giving a replacement command. Chrome needs microphone permission and a local English system voice for spoken replies. Audio is sent as mono 16 kHz PCM to the loopback relay only. The relay passes it in memory to a dedicated process. The 25-second turn limit rejects overlong input instead of sending a partial command.

The Mac installation retains speech-env and speech-model across dashboard updates. For a new Mac, run the following once while online with Python 3.11, then run install-mac from this directory.

```sh
dir="$HOME/Library/Application Support/F450"
mkdir -p "$dir"
python3.11 -m venv "$dir/speech-env"
"$dir/speech-env/bin/python" -m pip install faster-whisper
"$dir/speech-env/bin/python" -c 'from faster_whisper.utils import download_model; import sys; download_model("base.en",output_dir=sys.argv[1])' "$dir/speech-model"
```

The runtime only loads local model files. The microphone service never fetches a missing model. Chrome keeps up to 32 text exchanges (opening turn plus latest 31) in local storage per mode and origin. This includes spoken status reports. Use Memory → Forget history in the relevant mode to delete them. Private browser profiles may discard storage. Only text can be recalled after reopening. A fresh plan is needed to move.
