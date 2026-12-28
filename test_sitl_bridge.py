"""Exercise the private simulator phase machine without opening a serial device."""
import unittest
from unittest.mock import Mock
from sitl_flight import VirtualCopter, now, RC_LAND_MODE_PWM, _valid_flight_axes
import time


class SimulatorLeaseTests(unittest.TestCase):
    def setUp(self):
        self.vehicle = v = VirtualCopter()
        v.last = v.fix = v.attitude_at = v.gps_at = now()
        v.deadline = now() + 1
        v.gps = 3
        v.position = [0, 0, 3]
        v.mode = 5
        v.phase = "Manual"
        v.armed = True
        self.radio = Mock()

    def test_stale_channels_end_control(self):
        for attr in ("last", "fix", "attitude_at", "gps_at", "deadline", "gps"):
            with self.subTest(attr=attr):
                self.vehicle.phase = "Manual"
                original = getattr(self.vehicle, attr)
                setattr(self.vehicle, attr, 0)
                self.assertEqual(self.vehicle.inputs(self.radio)[4], RC_LAND_MODE_PWM)
                setattr(self.vehicle, attr, original)

    def test_cancel_pending_arm(self):
        v = self.vehicle
        v.armed = False
        v.step("Preflight")
        v.request = "land"
        v.inputs(self.radio)
        v.armed = True
        self.assertEqual(v.inputs(self.radio)[4], RC_LAND_MODE_PWM)
        self.assertEqual(v.phase, "Landing")

    def test_axes_require_finite_values(self):
        for axes in ([0]*3, [0]*5, [0,0,0,float("nan")], [0,0,False,0], [0,0,2,0]):
            self.assertFalse(_valid_flight_axes({"at":time.time()*1000,"axes":axes}))
