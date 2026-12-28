#!/bin/zsh
set -eu
cd "${0:A:h}/.."
py="${DRONE_PYTHON:-python3}"
if [[ -x .venv/bin/python ]]; then py=.venv/bin/python; fi
"$py" -c "import flask,flask_sock,pymavlink"
if ! curl -fs --max-time 2 http://127.0.0.1:18080/api/status >/dev/null; then
  echo "Join FarmDrone Wi-Fi. Waiting for the Pi hotspot…"
  until "$py" -c 'import socket,sys;s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);s.connect(("10.42.0.1",443));sys.exit(not s.getsockname()[0].startswith("10.42.0."))' 2>/dev/null; do sleep 2; done
  tools/f450-ui connect
fi
"$py" -B sitl_flight.py --camera-bench &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
for i in {1..40}; do
  if curl -fs --max-time 1 http://127.0.0.1:18745/ | grep -q 'FarmDrone camera bench'; then
    open -a "Google Chrome" http://127.0.0.1:18745/
    echo "Save your report, then press Control-C here to stop the camera bench."
    wait "$pid"
    exit
  fi
  sleep .3
done
echo "Camera bench could not start. Close any existing SITL server first."
exit 1
