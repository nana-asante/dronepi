"""Open a fixed, TLS-verified FarmDrone login once per Wi-Fi connection."""
import http.server
from pathlib import Path
import socket
import subprocess
import sys
import threading
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cockpit

HOST = cockpit.HOST
PI_HOTSPOT_IP = cockpit.PI_HOTSPOT_IP
ORIGIN = f"http://{PI_HOTSPOT_IP}"
ADDRESS = ("127.0.0.1", 18748)
HANDOFF_HOST = "127.0.0.1:18748"
LOG = Path.home() / "Library/Logs/F450-browser.log"
MAX_LOG_BYTES = 32768
LAUNCH_COOLDOWN_SECONDS = 12
WATCH_INTERVAL_SECONDS = 1

gate = threading.Lock()
last_open = -60
joined = False


def record(message):
    """Append one timestamped handoff diagnostic entry, rotating when above MAX_LOG_BYTES."""
    try:
        if LOG.exists() and LOG.stat().st_size > MAX_LOG_BYTES:
            LOG.write_text("")
        with LOG.open("a") as stream:
            print(time.strftime("%F %T"), message, file=stream)
    except OSError:
        pass


def on_hotspot():
    """Return True if our active outbound route to 10.42.0.1 originates on the AP subnet."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        try:
            sock.connect((PI_HOTSPOT_IP, 443))
            return sock.getsockname()[0].startswith("10.42.0.")
        except OSError:
            return False


def launch(automatic=False):
    """Verify live TLS readiness on FarmDrone Wi-Fi and open the Mac cockpit once per join."""
    global joined, last_open
    with gate:
        if not HOST or not on_hotspot():
            joined = False
            return 503

        if automatic and joined:
            return 204

        if joined and time.monotonic() - last_open < LAUNCH_COOLDOWN_SECONDS:
            return 204

        curl_cmd = [
            "/usr/bin/curl", "-q", "--noproxy", "*", "-s",
            "--resolve", f"{HOST}:443:{PI_HOTSPOT_IP}",
            "--max-time", "3",
            "-o", "/dev/null",
            "-w", "%{remote_ip} %{http_code}",
            f"https://{HOST}/#flight",
        ]
        response = subprocess.run(curl_cmd, capture_output=True, text=True)
        if response.returncode or response.stdout not in (f"{PI_HOTSPOT_IP} 401", f"{PI_HOTSPOT_IP} 200"):
            record(f"Waiting for verified Pi HTTPS · curl {response.returncode} · {response.stdout}")
            return 503

        if not on_hotspot():
            return 503

        if subprocess.run(["/usr/bin/open", f"{cockpit.LOCAL}/#flight"], timeout=6).returncode:
            record("Default browser launch failed")
            return 500

        joined = True
        last_open = time.monotonic()
        record("Browser launch accepted · " + ("Wi-Fi join" if automatic else "button"))
        return 204


class Portal(http.server.BaseHTTPRequestHandler):
    """Handles CORS-pinned launch button requests from the Pi's HTTP welcome page."""

    def log_message(self, *args):
        """Silence standard HTTPServer stderr logging."""
        pass

    def respond(self):
        """Validate origin and forward manual cockpit launch button clicks."""
        valid = (
            self.headers.get("Origin") == ORIGIN
            and self.headers.get("Host") == HANDOFF_HOST
            and self.path == "/f450"
            and not self.headers.get("Transfer-Encoding")
            and self.headers.get("Content-Length", "0") == "0"
        )
        if not valid:
            self.send_error(403)
            return

        code = launch() if self.command == "POST" else 204
        self.send_response(code)
        self.send_header("Access-Control-Allow-Origin", ORIGIN)
        self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

    do_POST = respond
    do_OPTIONS = respond


class DashboardServer(http.server.ThreadingHTTPServer):
    # A module load can queue many local requests alongside video and telemetry.
    request_queue_size = 64


def _serve():
    """Run local HTTP handoff + TLS cockpit servers and monitor FarmDrone Wi-Fi joins."""
    if not HOST:
        sys.exit("Set F450_HOST or write the DuckDNS hostname to host before starting handoff.")

    with http.server.ThreadingHTTPServer(ADDRESS, Portal) as portal_server, \
            DashboardServer(cockpit.ADDRESS, cockpit.Cockpit) as relay:
        threading.Thread(target=relay.serve_forever, daemon=True).start()
        threading.Thread(target=portal_server.serve_forever, daemon=True).start()
        record("Watching for FarmDrone")

        while True:
            try:
                launch(automatic=True)
            except (OSError, subprocess.TimeoutExpired):
                record("Retrying browser handoff")
            time.sleep(WATCH_INTERVAL_SECONDS)


if __name__ == "__main__":
    _serve()
