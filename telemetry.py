"""MAVLink 1 monitor for a single ArduPilot USB connection."""
import logging
import math
import threading
import time

from controller_params import Parameters

FRESHNESS_SECONDS = 5
STATUS_TEXT_SECONDS = 30
ARDUPILOT_AUTOPILOT = 3
PRIMARY_AUTOPILOT_COMPONENT = 1
ARMED_FLAG = 128
FLIGHT_MODES = {0: "Stabilize", 2: "AltHold", 5: "Loiter", 6: "RTL", 9: "Land"}

MAV_UINT16_INVALID = 65535
MAV_UINT8_INVALID = 255
GCS_SYSTEM_ID = 254
GCS_COMPONENT_ID = 190
SERIAL_READ_TIMEOUT_SECONDS = 0.3
SERIAL_WRITE_TIMEOUT_SECONDS = 1
PORT_RETRY_SECONDS = 1.5
COPTER_VEHICLE_TYPE = 2
SYSTEM_STATUS_STANDBY = 3
BOOT_SYSTEM_STATUSES = (1, 2)

MAV_CMD_DO_MOTOR_TEST = 209
MAV_CMD_SET_MODE_LEGACY = 11
MAV_CMD_DO_SET_MODE = 176
MAV_MODE_FLAG_CUSTOM_MODE = 1

BENCH_HEARTBEAT_MAX_AGE_SECONDS = 1.5
MOTOR_TEST_THROTTLE_PCT = 5
MOTOR_TEST_DURATION_SECONDS = 1
MOTOR_COOLDOWN_SECONDS = 10
ACK_WAIT_SECONDS = 1.5
MODE_ACK_WAIT_SECONDS = 2.2
RECENT_STATUSTEXT_SECONDS = 3

MAX_STREAM_ATTEMPTS = 3
STREAM_RETRY_SECONDS = 10
MAX_RANGEFINDER_METERS = 1000
RC_CHANNEL_COUNT = 6
SERVO_OUTPUT_COUNT = 4
GPS_3D_FIX = 3
MAX_LAT_INT = 900_000_000
MAX_LON_INT = 1_800_000_000


def _decode_sys_status(msg):
    """Decode main battery voltage, current, and remaining percentage from SYS_STATUS."""
    millivolts = msg.voltage_battery
    remaining = msg.battery_remaining
    current = getattr(msg, "current_battery", -1)
    return {
        "voltage_v": millivolts / 1000 if 0 < millivolts < MAV_UINT16_INVALID else None,
        "current_a": current / 100 if 0 <= current < MAV_UINT16_INVALID else None,
        "battery_pct": remaining if 0 <= remaining <= 100 else None,
    }


def _decode_power_status(msg):
    """Decode autopilot 5V rail and servo rail voltages from POWER_STATUS."""
    readings = {}
    if 0 < msg.Vcc < MAV_UINT16_INVALID:
        readings["board_v"] = msg.Vcc / 1000

    if 0 < msg.Vservo < MAV_UINT16_INVALID:
        readings["servo_v"] = msg.Vservo / 1000

    return readings


def _decode_hwstatus(msg):
    """Decode APM board voltage and I2C error count from HWSTATUS."""
    readings = {}
    if 0 < msg.Vcc < MAV_UINT16_INVALID:
        readings["board_v"] = msg.Vcc / 1000

    if getattr(msg, "I2Cerr", 0) >= 0:
        readings["i2c_errors"] = msg.I2Cerr

    return readings


def _decode_battery2(msg):
    """Decode secondary battery telemetry from BATTERY2."""
    readings = {}
    if 0 < msg.voltage < MAV_UINT16_INVALID:
        readings["battery2_v"] = msg.voltage / 1000

    if 0 <= msg.current_battery < MAV_UINT16_INVALID:
        readings["battery2_a"] = msg.current_battery / 100

    return readings


def _decode_battery_status(msg):
    """Decode cell voltages, current, consumed mAh, and state of charge from BATTERY_STATUS."""
    cells = [mv for mv in getattr(msg, "voltages", ()) if 0 < mv < MAV_UINT16_INVALID]
    readings = {}
    if cells:
        readings["battery_cells_v"] = sum(cells) / 1000

    current = getattr(msg, "current_battery", -1)
    if 0 <= current < MAV_UINT16_INVALID:
        readings["battery_status_a"] = current / 100

    consumed = getattr(msg, "current_consumed", -1)
    if consumed >= 0:
        readings["mah_used"] = consumed

    remaining = getattr(msg, "battery_remaining", -1)
    if 0 <= remaining <= 100:
        readings["battery_status_pct"] = remaining

    return readings


def _decode_gps_raw_int(msg):
    """Decode GPS fix type, satellite count, and HDOP from GPS_RAW_INT."""
    satellites = msg.satellites_visible
    fix = {
        "fix": msg.fix_type,
        "satellites": satellites if satellites != MAV_UINT8_INVALID else None,
    }
    eph = getattr(msg, "eph", 0)
    if 0 < eph < MAV_UINT16_INVALID:
        fix["hdop"] = eph / 100

    return fix


def _decode_global_position_int(msg):
    """Decode relative altitude and valid WGS84 coordinates from GLOBAL_POSITION_INT."""
    readings = {"relative_alt_m": msg.relative_alt / 1000}
    has_fix = (msg.lat or msg.lon) and abs(msg.lat) <= MAX_LAT_INT and abs(msg.lon) <= MAX_LON_INT
    if has_fix:
        readings["position"] = [msg.lat / 1e7, msg.lon / 1e7]

    return readings


def _decode_attitude(msg):
    """Decode finite roll, pitch, and compass heading in degrees from ATTITUDE."""
    if not all(math.isfinite(val) for val in (msg.roll, msg.pitch, msg.yaw)):
        return {}

    return {
        "roll": math.degrees(msg.roll),
        "pitch": math.degrees(msg.pitch),
        "heading": math.degrees(msg.yaw) % 360,
    }


def _decode_vfr_hud(msg):
    """Decode ground speed, climb rate, and throttle percentage from VFR_HUD."""
    throttle = getattr(msg, "throttle", MAV_UINT16_INVALID)
    return {
        "speed_mps": msg.groundspeed if math.isfinite(msg.groundspeed) else None,
        "climb": msg.climb if math.isfinite(msg.climb) else None,
        "throttle": throttle if 0 <= throttle <= 100 else None,
    }


def _decode_rc_channels(msg):
    """Decode the first six RC PWM channel pulse widths and link RSSI."""
    channels = [
        value if 0 < (value := getattr(msg, f"chan{index}_raw", MAV_UINT16_INVALID)) < MAV_UINT16_INVALID else None
        for index in range(1, RC_CHANNEL_COUNT + 1)
    ]
    readings = {"rc": channels}

    rssi = getattr(msg, "rssi", MAV_UINT8_INVALID)
    if 0 <= rssi < MAV_UINT8_INVALID:
        readings["rc_rssi"] = rssi

    return readings


def _decode_servo_output(msg):
    """Decode the first four motor servo PWM outputs if at least one is active."""
    motors = [
        value if 0 < (value := getattr(msg, f"servo{index}_raw", MAV_UINT16_INVALID)) < MAV_UINT16_INVALID else None
        for index in range(1, SERVO_OUTPUT_COUNT + 1)
    ]
    return {"servo": motors} if any(val is not None for val in motors) else {}


def _decode_rangefinder(msg):
    """Decode finite positive rangefinder altitude in meters."""
    distance = getattr(msg, "distance", None)
    if distance is not None and math.isfinite(distance) and 0 < distance < MAX_RANGEFINDER_METERS:
        return {"rangefinder_m": distance}

    return {}


_DECODERS = {
    "SYS_STATUS": _decode_sys_status,
    "POWER_STATUS": _decode_power_status,
    "HWSTATUS": _decode_hwstatus,
    "BATTERY2": _decode_battery2,
    "BATTERY_STATUS": _decode_battery_status,
    "GPS_RAW_INT": _decode_gps_raw_int,
    "GLOBAL_POSITION_INT": _decode_global_position_int,
    "ATTITUDE": _decode_attitude,
    "VFR_HUD": _decode_vfr_hud,
    "RC_CHANNELS_RAW": _decode_rc_channels,
    "RC_CHANNELS": _decode_rc_channels,
    "SERVO_OUTPUT_RAW": _decode_servo_output,
    "RANGEFINDER": _decode_rangefinder,
}


def decode_readings(msg):
    """Translate supported MAVLink fields to dashboard units and discard invalid values."""
    decoder = _DECODERS.get(msg.get_type())
    return decoder(msg) if decoder else {}


def _merge_battery_fallbacks(data):
    """Fill missing SYS_STATUS battery fields from BATTERY_STATUS fallback keys and strip temporaries."""
    fallbacks = (
        ("voltage_v", "battery_cells_v"),
        ("current_a", "battery_status_a"),
        ("battery_pct", "battery_status_pct"),
    )
    for primary_key, fallback_key in fallbacks:
        if data.get(primary_key) is None and fallback_key in data:
            data[primary_key] = data[fallback_key]
        data.pop(fallback_key, None)


class Telemetry:
    """Thread-safe MAVLink reader, stream subscriber, parameter reader, and disarmed bench helper."""

    def __init__(self, port=None, baud=115200, request_streams=False):
        """Configure telemetry serial parameters and synchronization primitives."""
        self.request_streams = request_streams
        self.port = port
        self.baud = baud
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread = None
        self.cooldown = 0
        self.ack = threading.Event()
        self.mode_event = threading.Event()
        self._reset("Opening port" if port else "Disabled")

    def _reset(self, state):
        """Reset all flight-controller session state while preserving the status label."""
        with self._lock:
            self._motor_trace = None
            self.sender = None
            self.standby = False
            self.state = state
            self.params = Parameters()
            self.source = None
            self.mode = None
            self._target_mode = None
            self._mode_ack = None
            self.mode_event.clear()
            self.last = None
            self.values = {}
            self.status_text = None
            self.status_text_at = None
            self.attempts = 0
            self.next_request = None

    def start(self):
        """Spawn the background daemon thread that reads MAVLink packets from serial."""
        if self.port:
            self._thread = threading.Thread(target=self._read, daemon=True)
            self._thread.start()

    def stop(self):
        """Signal the reader thread to exit and wait briefly for clean shutdown."""
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=2)

    def _read(self):
        """Open the configured serial device and continuously pump MAVLink frames."""
        try:
            import serial
            from pymavlink.dialects.v10 import ardupilotmega as mav
        except ImportError:
            logging.exception("Install telemetry dependencies")
            self._reset("Missing dependencies")
            return

        delay = PORT_RETRY_SECONDS
        while not self._stop.is_set():
            try:
                self._open_and_pump_serial(serial, mav)
            except (OSError, ValueError) as exc:
                logging.warning("Telemetry unavailable: %s", exc)
                # A USB device that just disappeared may re-enumerate quickly.
                # Keep the normal retry interval if it stays unavailable.
                if self.last is not None:
                    delay = 0.25
                self._reset("Port unavailable")
                self._stop.wait(delay)
                delay = min(PORT_RETRY_SECONDS, delay * 2)

    def _open_and_pump_serial(self, serial_mod, mav_mod):
        """Hold one exclusive serial session until disconnected or stopped."""
        with serial_mod.Serial(
            self.port,
            self.baud,
            timeout=SERIAL_READ_TIMEOUT_SECONDS,
            write_timeout=SERIAL_WRITE_TIMEOUT_SECONDS,
            exclusive=True,
        ) as link:
            decoder = mav_mod.MAVLink(None)
            decoder.robust_parsing = True
            sender = mav_mod.MAVLink(link, srcSystem=GCS_SYSTEM_ID, srcComponent=GCS_COMPONENT_ID)
            self._reset("Waiting for heartbeat")

            while not self._stop.is_set():
                self._pump_serial_step(link, decoder, sender)

    def _pump_serial_step(self, link, decoder, sender):
        """Read available serial bytes, feed parameter polling, and request missing streams."""
        chunk = link.read(1)
        if chunk:
            waiting = link.in_waiting
            if waiting:
                chunk += link.read(waiting)
            for msg in decoder.parse_buffer(chunk) or ():
                self.accept(msg, time.monotonic())

        with self._lock:
            self.sender = sender
            self.params.poll(sender, self.source, self.last, time.monotonic())

        if self.request_streams:
            self._subscribe(sender, time.monotonic())

    def _subscribe(self, sender, now):
        """Request ArduPilot telemetry streams when absent or after controller reboot."""
        # ArduCopter 3.2.1 groups SYS_STATUS and GPS_RAW_INT together.
        from pymavlink.dialects.v10 import ardupilotmega as mav

        streams = {
            mav.MAV_DATA_STREAM_EXTENDED_STATUS: (2, ("SYS_STATUS", "GPS_RAW_INT")),
            mav.MAV_DATA_STREAM_RC_CHANNELS: (5, ("RC_CHANNELS_RAW", "RC_CHANNELS")),
            mav.MAV_DATA_STREAM_POSITION: (5, ("GLOBAL_POSITION_INT",)),
            mav.MAV_DATA_STREAM_EXTRA1: (10, ("ATTITUDE",)),
            mav.MAV_DATA_STREAM_EXTRA2: (5, ("VFR_HUD",)),
            mav.MAV_DATA_STREAM_EXTRA3: (2, ("HWSTATUS", "BATTERY2", "RANGEFINDER")),
        }

        with self._lock:
            if (self.next_request is None or now < self.next_request
                    or self.attempts >= MAX_STREAM_ATTEMPTS or not self._online(now)):
                return

            needed = [
                (group, rate)
                for group, (rate, names) in streams.items()
                if self.attempts == 0 or not any(
                    name in self.values and now - self.values[name][0] <= FRESHNESS_SECONDS
                    for name in names
                )
            ]
            if not needed:
                return

            target = self.source
            self.attempts += 1
            self.next_request = now + STREAM_RETRY_SECONDS

        # Serialize each write with parameter and bench messages without
        # holding the telemetry lock across the entire subscription burst.
        for group, rate in needed:
            with self._lock:
                if self.source != target or not self._online(now):
                    return
                sender.request_data_stream_send(*target, group, rate, 1)

    def _online(self, now):
        """Return True while a valid primary autopilot heartbeat remains fresh."""
        return self.last is not None and now - self.last <= FRESHNESS_SECONDS

    def _heartbeat(self, msg, source, now):
        """Track primary ArduPilot heartbeats, arming state, mode changes, and reboots."""
        if msg.autopilot != ARDUPILOT_AUTOPILOT or source[1] != PRIMARY_AUTOPILOT_COMPONENT:
            return

        system_status = getattr(msg, "system_status", None)
        if not self._online(now):
            self.params = Parameters()
            self.values.clear()
            self.status_text = None
            self.status_text_at = None
            self.source = source
            self.attempts = 0
            self.next_request = now + 1
        elif source == self.source and system_status in BOOT_SYSTEM_STATUSES:
            # Re-request telemetry streams if the flight controller rebooted mid-session.
            self.attempts = 0
            self.next_request = now + 2

        if source != self.source:
            return

        self.standby = (
            source[0] > 0
            and getattr(msg, "type", None) == COPTER_VEHICLE_TYPE
            and system_status == SYSTEM_STATUS_STANDBY
        )
        self.mode = getattr(msg, "custom_mode", None)
        if self._target_mode is not None and self.mode == self._target_mode:
            self.mode_event.set()

        self.params.armed = bool(msg.base_mode & ARMED_FLAG)
        self.last = now

    def accept(self, msg, now):
        """Ingest one parsed MAVLink message under the telemetry lock."""
        kind = msg.get_type()
        if kind == "BAD_DATA":
            return

        source = (msg.get_srcSystem(), msg.get_srcComponent())
        with self._lock:
            if kind == "HEARTBEAT":
                self._heartbeat(msg, source, now)
                return

            if source != self.source or not self._online(now):
                return

            if kind == "COMMAND_ACK":
                self._accept_command_ack(msg)
                return

            if kind == "PARAM_VALUE":
                self.params.accept(msg, now)
                return

            if kind == "STATUSTEXT":
                self._accept_statustext(msg, now)
                return

            readings = decode_readings(msg)
            if kind == "SERVO_OUTPUT_RAW" and readings and self._motor_trace:
                trace = self._motor_trace
                if 0 <= now - trace["start"] <= MOTOR_TEST_DURATION_SECONDS:
                    trace["samples"] += 1
                    for i, value in enumerate(readings.get("servo", ())):
                        if value is not None:
                            trace["peak"][i] = max(value, trace["peak"][i] or 0)
            if readings:
                self.values[kind] = (now, readings)

    def _accept_command_ack(self, msg):
        """Route motor-test and flight-mode acknowledgements to waiting threads."""
        if msg.command == MAV_CMD_DO_MOTOR_TEST:
            self.result = msg.result
            self.ack.set()
            return

        if msg.command in (MAV_CMD_SET_MODE_LEGACY, MAV_CMD_DO_SET_MODE) and msg.result != 0:
            self._mode_ack = msg.result
            self.mode_event.set()

    def _accept_statustext(self, msg, now):
        """Normalize and cache the latest non-empty controller STATUSTEXT alert."""
        raw = msg.text
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", errors="replace")

        text = str(raw).rstrip("\x00 ").strip()
        if text:
            self.status_text = text
            self.status_text_at = now

    def snapshot(self, now=None):
        """Return a thread-safe dashboard snapshot with per-field freshness pruning."""
        with self._lock:
            if now is None:
                now = time.monotonic()

            online = self._online(now)
            fresh, data, state = self._fresh_telemetry(online, now)
            position = data.pop("position", None)
            gps = data.get("fix", 0) >= GPS_3D_FIX
            sample_age = self._sample_ages(fresh, now)
            status_text = self._active_statustext(online, now)
            trace = self._motor_trace
            observation = None
            if trace and MOTOR_TEST_DURATION_SECONDS <= now - trace["start"] < MOTOR_COOLDOWN_SECONDS:
                observation = dict(sequence=trace["sequence"], samples=trace["samples"],
                                   peak=list(trace["peak"]), baseline=trace["baseline"])

            return {
                "armed": self.params.armed if online else None,
                "mode": self.mode if online else None,
                "heartbeat_age": now - self.last if self.last is not None else None,
                "position": position if gps else None,
                "sample_age": sample_age,
                "position_stamp": self.values["GLOBAL_POSITION_INT"][0] if position else None,
                "flight_controller": online,
                "gps": gps,
                "link": state,
                "status_text": status_text,
                "telemetry": data,
                "stream_requests": self.attempts,
                "motor_observation": observation,
                "fresh_messages": sorted(fresh),
            }

    def _fresh_telemetry(self, online, now):
        """Collect unexpired decoded fields and determine the human-readable link state."""
        state = self.state
        if not online:
            return {}, {}, ("Heartbeat lost" if self.last is not None else state)

        fresh = {
            name: fields
            for name, (stamp, fields) in self.values.items()
            if now - stamp <= FRESHNESS_SECONDS
        }
        state = "Connected" if fresh else "Heartbeat only"
        data = {}
        for readings in fresh.values():
            data.update(readings)

        _merge_battery_fallbacks(data)
        return fresh, data, state

    def _sample_ages(self, fresh, now):
        """Compute ages in seconds for GPS, global position, and ground-speed samples."""
        keys = (
            ("gps", "GPS_RAW_INT"),
            ("position", "GLOBAL_POSITION_INT"),
            ("speed", "VFR_HUD"),
        )
        return {
            label: now - self.values[kind][0] if kind in fresh else None
            for label, kind in keys
        }

    def _active_statustext(self, online, now):
        """Return recent controller status text while the controller link remains online."""
        if (not online or self.status_text_at is None
                or now - self.status_text_at > STATUS_TEXT_SECONDS):
            return None

        return self.status_text

    def parameters(self, start=False):
        """Poll parameter read progress or start a read if disarmed with a fresh heartbeat."""
        with self._lock:
            now = time.monotonic()
            if start:
                if self.last is None or now - self.last > 3 or self.params.armed is not False:
                    return {"error": "Wait for a fresh disarmed controller heartbeat."}
                self.params.start(now)

            return self.params.result()

    def motor_test(self, motor):
        """Command a single 5% one-second bench motor test while disarmed in standby."""
        # Write synchronously under the serial writer lock. Never queue or retry.
        with self._lock:
            now = time.monotonic()
            if type(motor) is not int or motor not in range(1, SERVO_OUTPUT_COUNT + 1):
                return {"error": "Choose motor 1–4."}

            ready = (
                self.sender
                and self.standby
                and self.last is not None
                and now - self.last <= BENCH_HEARTBEAT_MAX_AGE_SECONDS
                and self.params.armed is False
            )
            if not ready:
                return {"error": "Need a fresh disarmed quadcopter heartbeat in standby."}

            if self.params.state == "reading" or now < self.cooldown:
                return {"error": "Controller busy. Wait at least 10 seconds between tests."}

            self.cooldown = now + MOTOR_COOLDOWN_SECONDS
            self.ack.clear()
            # Capture controller-reported PWM before browser polling can miss
            # a short change. This is not a rotation or RPM measurement.
            stamp, data = self.values.get("SERVO_OUTPUT_RAW", (None, {}))
            baseline = data.get("servo") if stamp is not None and 0 <= now - stamp <= 1 else None
            self._motor_trace = dict(start=now, sequence=motor, baseline=baseline,
                                     samples=0, peak=[None] * SERVO_OUTPUT_COUNT)
            try:
                # MAV_CMD_DO_MOTOR_TEST: percentage mode, one motor, one second.
                self.sender.command_long_send(
                    *self.source,
                    MAV_CMD_DO_MOTOR_TEST,
                    0,
                    motor,
                    0,
                    MOTOR_TEST_THROTTLE_PCT,
                    MOTOR_TEST_DURATION_SECONDS,
                    1,
                    0,
                    0,
                )
            except (OSError, ValueError):
                return {"error": "Serial write uncertain. Disconnect motor power and inspect."}

        if not self.ack.wait(ACK_WAIT_SECONDS):
            return {"error": "No acknowledgement. Motor state unknown. Disconnect motor power."}

        if self.result != 0:
            return {"error": f"Controller declined test (result {self.result})."}

        return {"message": "Controller accepted test. Check rotation and stop visually."}

    def set_mode(self, mode):
        """Switch ArduCopter flight mode while disarmed with a fresh controller heartbeat."""
        # Write synchronously under the serial writer lock while disarmed.
        with self._lock:
            now = time.monotonic()
            if type(mode) is not int or mode not in FLIGHT_MODES:
                return {"error": "Unsupported flight mode."}

            ready = (
                self.sender
                and self.source
                and self.source[0] > 0
                and self.last is not None
                and now - self.last <= BENCH_HEARTBEAT_MAX_AGE_SECONDS
                and self.params.armed is False
            )
            if not ready:
                return {"error": "Need a fresh disarmed controller heartbeat."}

            if self.params.state == "reading" or self._target_mode is not None:
                return {"error": "Controller busy. Try again in a moment."}

            if self.mode == mode:
                return {"mode": mode, "message": f"Mode already {FLIGHT_MODES[mode]}."}

            self._target_mode = mode
            self._mode_ack = None
            self.mode_event.clear()
            try:
                # MAV_MODE_FLAG_CUSTOM_MODE_ENABLED (1) with ArduCopter custom mode id.
                self.sender.set_mode_send(self.source[0], MAV_MODE_FLAG_CUSTOM_MODE, mode)
            except (OSError, ValueError):
                self._target_mode = None
                return {"error": "Serial write failed while setting mode."}

        self.mode_event.wait(MODE_ACK_WAIT_SECONDS)
        return self._mode_result(mode)

    def _mode_result(self, mode):
        """Read back the final outcome after waiting for a confirming heartbeat or rejection."""
        with self._lock:
            self._target_mode = None
            ack_error = self._mode_ack
            if self.mode == mode:
                return {"mode": mode, "message": f"Controller switched to {FLIGHT_MODES[mode]}."}

            notice = ""
            if (self.status_text and self.status_text_at is not None
                    and time.monotonic() - self.status_text_at <= RECENT_STATUSTEXT_SECONDS):
                notice = f" ({self.status_text})"

            if ack_error is not None:
                return {"error": f"Controller declined {FLIGHT_MODES[mode]} (result {ack_error}){notice}."}

            return {"error": f"Controller did not switch to {FLIGHT_MODES[mode]}{notice}."}
