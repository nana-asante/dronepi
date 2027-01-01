"""Single-use login agent for a verified FarmDrone connection."""
from datetime import datetime
from pathlib import Path
import os
import re
import socket
import subprocess as sp
import tempfile
import time

BASE = Path(__file__).resolve().parent
LOG = Path.home() / "Library/Logs/F450-portal-update.log"
PENDING = BASE / "pending"
IP = "10.42.0.1"


def log(text):
    with LOG.open("a") as out:
        print(datetime.now().isoformat(timespec="seconds"), text, file=out)


def alert(message):
    log(message)
    sp.run(["/usr/bin/osascript", "-e", 'display notification "' + message + '" with title "F450 portal update"'],
           capture_output=True, timeout=10)


def connected():
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect((IP, 443))
            return s.getsockname()[0].startswith("10.42.0.")
    except OSError:
        return False


def verified(host):
    if not re.fullmatch(r"[a-z0-9-]{1,63}\.duckdns\.org", host):
        return False
    r = sp.run(["/usr/bin/curl", "-q", "--noproxy", "*", "-s", "--max-time", "4",
                "--resolve", f"{host}:443:{IP}", "-o", "/dev/null", "-w", "%{remote_ip} %{http_code}",
                f"https://{host}/"], capture_output=True, text=True)
    return r.returncode == 0 and r.stdout in (IP+" 200", IP+" 401")


def deploy():
    env = dict(os.environ, SSH_ASKPASS=str(BASE/"askpass"), SSH_ASKPASS_REQUIRE="force", DISPLAY="local")
    with tempfile.TemporaryDirectory(dir="/tmp") as folder:
        ssh = ["/usr/bin/ssh", "-T", "-S", folder+"/socket", "-o", "StrictHostKeyChecking=yes",
               "-o", "HostKeyAlias=dronepi.local", "-o", "IdentitiesOnly=yes",
               "-i", str(Path.home()/".ssh/dronepi_ed25519"), "-o", "NumberOfPasswordPrompts=1",
               "-o", "ConnectTimeout=6", "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=3"]
        host = "dronepi@" + IP
        def run(args, **kwargs):
            return sp.run(ssh + args, env=env, stdout=sp.PIPE, stderr=sp.PIPE, **kwargs)
        first = run(["-M", "-o", "ControlPersist=180", host, "umask 077; mktemp -d .f450-portal.XXXXXXXX"],
                    input=b"", timeout=120)
        target = first.stdout.decode().strip()
        if first.returncode or not re.fullmatch(r"\.f450-portal\.[A-Za-z0-9]{8}", target):
            log("SSH preflight failed " + first.stderr.decode(errors="replace")[:350])
            return False
        try:
            def remote(command, data=b"", timeout=25):
                return run(["-o", "BatchMode=yes", host, command], input=data, timeout=timeout)
            payload = sp.check_output(["/usr/bin/tar", "-cf", "-", "apply", "probe.py", "configure.py","welcome.in","SHA256SUMS"],
                                      cwd=BASE, env=dict(env, COPYFILE_DISABLE="1"))
            stage = remote(f"cd {target} && tar -xf - && sha256sum -c SHA256SUMS", payload)
            if stage.returncode:
                log("Staging failed " + stage.stderr.decode(errors="replace")[:350])
                return False
            secret = b""
            if remote("sudo -n -v").returncode:
                answer = sp.run([str(BASE/"askpass")], capture_output=True, timeout=120)
                if answer.returncode:
                    log("Restart authorization cancelled")
                    return False
                secret = answer.stdout
            if not connected():
                return False
            log("Staged and verified. Checking disarm status and link.")
            result = remote(f"cd {target} && bash apply", secret, timeout=190)
            log(result.stdout.decode(errors="replace")[-6000:])
            if result.returncode:
                log(result.stderr.decode(errors="replace")[-1000:])
            return result.returncode == 0 and b"PORTAL_STAGED" in result.stdout
        finally:
            run(["-O","exit",host],timeout=6)


def verify_portal(host):
    import json
    deadline = time.monotonic() + 180
    required = "https://" + host + "/farm-capport"
    time.sleep(9)
    while time.monotonic() < deadline:
        if connected():
            try:
                interface = sp.check_output(["/sbin/route","-n","get",IP], text=True,timeout=4)
                name = re.search(r"interface: (en[0-9]+)", interface)
                if not name:
                    time.sleep(3)
                    continue
                packet = sp.check_output(["/usr/sbin/ipconfig","getpacket",name[1]],text=True, timeout=4)
                def get(path):
                    return sp.check_output(["/usr/bin/curl","-q","--noproxy","*","-fsS",
                       "--max-time","4","https://"+host+path],stderr=sp.DEVNULL)
                info = json.loads(get("/farm-capport"))
                if (info.get("captive") is True and info.get("user-portal-url") == "https://"+host+"/farm-welcome"
                    and b"Welcome to FarmDrone" in get("/farm-welcome")):
                    if required in packet or required.encode().hex() in packet.lower().replace(" ", ""):
                        log("Verified DHCP 114, HTTPS portal API and welcome page")
                        return True
                    log("HTTPS portal working. Waiting for DHCP 114 in Mac lease.")
            except (ValueError, OSError, sp.SubprocessError):
                pass
        time.sleep(5)
    return False


def main():
    os.umask(0o077)
    if not PENDING.exists():
        return
    host = (BASE.parent/"host").read_text().strip()
    log("Waiting for verified FarmDrone Wi-Fi")
    while PENDING.exists():
        if connected() and verified(host) and connected():
            PENDING.rename(BASE/"attempted")
            alert("Checking the Pi. Leave the aircraft disarmed and motor power off.")
            try:
                ok = deploy()
                if ok:
                    alert("Portal installed. Rejoin FarmDrone if Wi-Fi switches away.")
                    ok = verify_portal(host)
            except (OSError, sp.SubprocessError) as exc:
                log(type(exc).__name__)
                ok = False
            alert("FarmDrone welcome page and DHCP verified." if ok else "Update not verified. Check F450-portal-update.log.")
            return
        time.sleep(2)


if __name__ == "__main__":
    main()
