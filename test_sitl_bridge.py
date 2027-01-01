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

    def test_guided_and_acro_mode_transitions(self):
        from sitl_flight import GUIDED_CUSTOM_MODE, RC_ACRO_MODE_PWM
        v = self.vehicle
        v.guided_target = (8.0, 4.0, 5.0, 90.0)
        v.request = "guided"
        v.inputs(self.radio)
        self.radio.set_position_target_local_ned_send.assert_called_once()
        v.mode = GUIDED_CUSTOM_MODE
        v.request = "loiter"
        v.inputs(self.radio)
        self.assertIsNone(v.guided_target)

        v.acro_segment = (0.0, 1.0, 0.2, 0.0, now() + 1.0)
        v.request = "acro"
        out = v.inputs(self.radio)
        self.assertEqual(out[4], RC_ACRO_MODE_PWM)

    def test_auto_mission_upload_and_start(self):
        from unittest.mock import MagicMock
        from sitl_flight import AUTO_CUSTOM_MODE
        import pymavlink.dialects.v20.ardupilotmega as mav

        v = self.vehicle
        v.mission_items = [
            (mav.MAV_CMD_NAV_WAYPOINT, 4.0, 10.0, 5.0, 1.0),
            (mav.MAV_CMD_NAV_LAND, 0.0, 0.0, 0.0, 0.0),
        ]
        v.request = "mission"
        v.inputs(self.radio)
        self.radio.mission_count_send.assert_called_once_with(1, 1, 2)

        req0 = MagicMock(spec=["get_type", "seq"])
        req0.get_type.return_value = "MISSION_REQUEST_INT"
        req0.seq = 0
        v.read(req0, self.radio)
        req1 = MagicMock(spec=["get_type", "seq"])
        req1.get_type.return_value = "MISSION_REQUEST_INT"
        req1.seq = 1
        v.read(req1, self.radio)
        self.assertEqual(self.radio.mission_item_int_send.call_count, 2)

        ack = MagicMock(spec=["get_type", "type"])
        ack.get_type.return_value = "MISSION_ACK"
        ack.type = 0
        v.read(ack, self.radio)
        v.inputs(self.radio)
        self.assertEqual(v.mode != AUTO_CUSTOM_MODE and v.mission_started, True)
        self.assertTrue(any(c.args[5] == AUTO_CUSTOM_MODE for c in self.radio.command_long_send.call_args_list if len(c.args) > 5))
        self.assertFalse(any(c.args[2] == mav.MAV_CMD_MISSION_START for c in self.radio.command_long_send.call_args_list))
