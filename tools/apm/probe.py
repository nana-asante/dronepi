"""Read-only Pi preflight and diagnostic snapshot. No flight commands."""
import json
import sys
import time
from urllib.request import build_opener, ProxyHandler

local = build_opener(ProxyHandler({}))


def read(path):
    with local.open("http://127.0.0.1:8080/api/" + path, timeout=2) as response:
        return json.load(response)


def ready(s):
    age = s.get("heartbeat_age")
    return (s.get("armed") is False and s.get("flight_controller") is True
            and type(age) in (int, float) and 0 <= age <= 1.5)


def sample(s):
    data = s.get("telemetry") or {}
    result = {k: s.get(k) for k in ("flight_controller", "armed", "heartbeat_age", "camera", "link")}
    result.update({k: data.get(k) for k in ("board_v", "servo_v", "voltage_v", "current_a", "servo", "i2c_errors")})
    print(json.dumps(result), flush=True)


def check(mode):
    deadline = time.monotonic() + (40 if mode == "after" else 18)
    last = {}
    good = 0
    while time.monotonic() < deadline:
        try:
            last = read("status")
            if last.get("armed") is True:
                sys.exit("Armed controller. Update blocked.")
            if ready(last):
                good += 1
                if good >= 3:
                    sample(last)
                    return
            else:
                good = 0
        except (OSError, ValueError):
            good = 0
        time.sleep(.5)
    sample(last)
    sys.exit("No fresh disarmed controller heartbeat")


def inspect():
    # Only fetch a parameter list when the controller is already disarmed.
    # Give the controller time to repopulate sensors after the service restart.
    for _ in range(25):
        status = read("status")
        if status.get("armed") is True:
            return
        if ready(status) and (status.get("telemetry") or {}).get("servo"):
            break
        time.sleep(1)
    else:
        print("No fresh disarmed output data for parameter inspection")
        return
    from urllib.request import Request
    req = Request("http://127.0.0.1:8080/api/parameters", method="POST",
                  headers={"X-Farm-Action": "read-parameters"}, data=b"")
    with local.open(req, timeout=3) as response:
        result = json.load(response)
    for _ in range(45):
        if result.get("state") != "reading":
            break
        time.sleep(1)
        s = read("status")
        if s.get("armed") is not False or not s.get("flight_controller"):
            print("Parameter observation stopped. Heartbeat or disarm state changed.")
            return
        if _ % 5 == 0:
            sample(s)
        result = read("parameters")
    keys = {"FRAME", "FRAME_CLASS", "FRAME_TYPE", "MOT_SPIN_ARMED", "MOT_SPIN_MIN",
            "MOT_PWM_MIN", "MOT_PWM_MAX", "MOT_PWM_TYPE", "BRD_SAFETYENABLE", "THR_MIN",
            "ESC_CALIBRATION","RC_SPEED","BATT_MONITOR"}
    keys.update(f"{prefix}{n}_{field}" for prefix in ("RC", "SERVO") for n in range(1,5)
                for field in ("MIN", "MAX", "FUNCTION", "REVERSED"))
    print("Read-only parameters", result.get("state"),
          {r["name"]:r["value"] for r in result.get("rows",[]) if r["name"] in keys})


if __name__ == "__main__":
    mode = sys.argv[1]
    if mode == "inspect":
        inspect()
    else:
        check(mode)
