#!/bin/zsh
set -eu
umask 077
cd "${0:A:h}/.."
py="${DRONE_PYTHON:-python3}"
mkdir -p data
log="$PWD/data/flight-check.log"
say_status() {
  echo "$(date '+%Y-%m-%d %T') $1" | tee -a "$log"
}
ready() {
  curl --noproxy '*' -fs --max-time 3 http://127.0.0.1:18080/api/status >/dev/null
}
"$py" -c 'import flask'
url=http://127.0.0.1:19875
if ! curl --noproxy '*' -fs --max-time 1 "$url/" | grep -q 'FarmDrone · Live check'; then
  "$py" -B flight_check.py &
  pid=$!
  trap 'kill "$pid" 2>/dev/null || true' EXIT
  for i in {1..40}; do
    if curl --noproxy '*' -fs --max-time 1 "$url/" | grep -q 'FarmDrone · Live check'; then break; fi
    sleep .25
  done
fi
if ! curl --noproxy '*' -fs --max-time 1 "$url/" | grep -q 'FarmDrone · Live check'; then
  say_status "Live check could not start on port 19875."
  exit 1
fi
open -a 'Google Chrome' "$url/#flight"
say_status "Use FarmDrone · Live check. The colored strip updates automatically."
say_status "Waiting for FarmDrone. Join its Wi-Fi now. Leave this window open."
until "$py" -c 'import socket,sys;s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);s.connect(("10.42.0.1",443));sys.exit(not s.getsockname()[0].startswith("10.42.0."))' 2>/dev/null; do sleep 2; done
say_status "FarmDrone network detected. Checking Pi service…"
if ! ready; then
  if ! tools/f450-ui connect; then
    say_status "SSH or Pi service unavailable. Retrying after network settles."
    sleep 5
    if ! ready && ! tools/f450-ui connect; then
      say_status "Connection failed. Check the SSH message above. Return to your usual Wi-Fi."
      if [[ -n "${pid:-}" ]]; then wait "$pid"; fi
      exit 1
    fi
  fi
fi
say_status "Pi status endpoint connected."
say_status "Watch the frame count. Press Control-C here when finished."
if [[ -n "${pid:-}" ]]; then wait "$pid"; fi
