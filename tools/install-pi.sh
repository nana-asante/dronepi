set -euo pipefail
root="$HOME/.local/share/dronepi"
unit=dronepi-dashboard.service
mkdir -p "$root"/{releases,captures,data}
exec 9>"$root/lock"
flock -n 9 || { echo "Another deployment is running."; exit 1; }
release="$root/releases/$1"
mkdir -p "$release"
tar -xzf - -C "$release"
cd "$release"
ln -sfnT "$root/captures" captures
ln -sfnT "$root/data" data
python3 -m venv --system-site-packages .venv
py="$release/.venv/bin/python"
"$py" -m pip install --disable-pip-version-check -r requirements-telemetry.txt
"$py" -c 'import flask, picamera2, libcamera, serial, pymavlink'
"$py" -m unittest -v test_telemetry test_dashboard
printf '%s\n' "$2" "$3" "$4" > .settings
previous=$(readlink "$root/current" || true)
start_dashboard() {
    local dir="$1" settings
    mapfile -t settings < "$dir/.settings"
    systemd-run --user --collect --unit="$unit" --working-directory="$dir" \
        --setenv="DRONE_PORT=${settings[0]}" --setenv="DRONE_BAUD=${settings[1]}" \
        --setenv="DRONE_REQUEST_STREAMS=${settings[2]}" "$dir/.venv/bin/python" "$dir/app.py"
}
if systemctl --user is-active --quiet "$unit"; then
    systemctl --user stop "$unit"
fi
if curl -fsS --max-time 2 http://127.0.0.1:8080/api/status >/dev/null 2>&1; then
    echo "Stop the earlier dashboard on port 8080 first."
    exit 1
fi
if start_dashboard "$release"; then
    for attempt in {1..25}; do
        sleep 1
        systemctl --user is-active --quiet "$unit" || break
        if status=$(curl -fsS --max-time 2 http://127.0.0.1:8080/api/status 2>/dev/null); then
            echo "$status"
            ln -sfnT "$release" "$root/current"
            exit 0
        fi
    done
fi
journalctl --user -u "$unit" -n 15 --no-pager || true
systemctl --user stop "$unit" || true
if [[ -n "$previous" ]]; then start_dashboard "$previous"; fi
exit 1
