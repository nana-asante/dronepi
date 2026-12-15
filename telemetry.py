"""Passive MAVLink 1 monitor for a single ArduPilot USB connection."""
import logging
import math
import threading
import time


class Telemetry:
    def __init__(self, port=None, baud=115200):
        self.port = port
        self.baud = baud
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread = None
        self._reset("Opening port" if port else "Disabled")

    def _reset(self, state):
        with self._lock:
            self.state = state
            self.source = None
            self.last = None
            self.values = {}

    def start(self):
        if self.port:
            self._thread = threading.Thread(target=self._read, daemon=True)
            self._thread.start()

    def stop(self):
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=2)

    def _read(self):
        try:
            import serial
            from pymavlink.dialects.v10 import ardupilotmega as mav
        except ImportError:
            logging.exception("Install telemetry dependencies")
            self._reset("Missing dependencies")
            return
        while not self._stop.is_set():
            try:
                with serial.Serial(self.port, self.baud, timeout=0.3, exclusive=True) as link:
                    decoder = mav.MAVLink(None)
                    decoder.robust_parsing = True
                    self._reset("Waiting for heartbeat")
                    while not self._stop.is_set():
                        chunk = link.read(512)
                        if chunk:
                            for msg in decoder.parse_buffer(chunk) or ():
                                self.accept(msg, time.monotonic())
            except (OSError, ValueError) as exc:
                logging.warning("Telemetry unavailable: %s", exc)
                self._reset("Port unavailable")
                self._stop.wait(5)

    def accept(self, msg, now):
        kind = msg.get_type()
        if kind == "BAD_DATA":
            return
        source = (msg.get_srcSystem(), msg.get_srcComponent())
        with self._lock:
            if kind == "HEARTBEAT":
                # MAV_AUTOPILOT_ARDUPILOTMEGA, MAV_COMP_ID_AUTOPILOT1
                if msg.autopilot != 3 or source[1] != 1:
                    return
                if self.last is None or now - self.last > 5:
                    self.values.clear()
                    self.source = source
                if source == self.source:
                    self.last = now
                return
            if source != self.source or now - self.last > 5:
                return
            if kind == "SYS_STATUS":
                fields = dict(voltage_v=msg.voltage_battery / 1000
                              if 0 < msg.voltage_battery < 65535 else None,
                              battery_pct=msg.battery_remaining
                              if 0 <= msg.battery_remaining <= 100 else None)
            elif kind == "GPS_RAW_INT":
                fields = dict(fix=msg.fix_type, satellites=msg.satellites_visible
                              if msg.satellites_visible != 255 else None)
            elif kind == "GLOBAL_POSITION_INT":
                fields = dict(relative_alt_m=msg.relative_alt / 1000)
            elif kind == "VFR_HUD":
                fields = dict(speed_mps=msg.groundspeed if math.isfinite(msg.groundspeed) else None)
            else:
                return
            self.values[kind] = (now, fields)

    def snapshot(self, now=None):
        with self._lock:
            if now is None:
                now = time.monotonic()
            state = self.state
            data = {}
            online = self.last is not None and now - self.last <= 5
            if online:
                for stamp, fields in self.values.values():
                    if now - stamp <= 5:
                        data.update(fields)
                state = "Connected" if data else "Heartbeat only"
            elif self.last is not None:
                state = "Heartbeat lost"
            return dict(flight_controller=online, gps=data.get("fix", 0) >= 3,
                        link=state, telemetry=data)
