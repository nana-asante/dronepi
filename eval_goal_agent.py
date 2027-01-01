"""Offline/live benchmark evaluating Goal Agent multi-turn prompts against sim_language."""
import json
import sys
import time
from unittest.mock import patch

import sim_language

CASES = [
    {
        "name": "hud_h3_visit",
        "request": "fly to H3",
        "altitude_m": 0,
        "perception": {"source": "sim", "buildings": [[1, "left", 14], [3, "center", 35]]},
        "mock": {"relation": "new", "reasoning": "Fly to Hangar 3", "question": "", "reverse": False, "geometry": [], "sceneTasks": [], "steps": [{"action": "visit_hangar", "value": 3}]},
        "check": lambda r: r.get("steps") == [{"action": "visit_hangar", "value": 3}],
    },
    {
        "name": "building_in_distance",
        "request": "fly to the building in the distance",
        "altitude_m": 3,
        "perception": {"source": "sim", "buildings": [[1, "left", 14], [3, "center", 35]]},
        "mock": {"relation": "new", "reasoning": "Approach farthest visible building", "question": "", "reverse": False, "geometry": [], "sceneTasks": [{"op": "approach", "ranks": ["farthest"]}], "steps": []},
        "check": lambda r: r.get("sceneTasks") == [{"op": "approach", "ranks": ["farthest"]}],
    },
    {
        "name": "slight_turn_15",
        "request": "turn left a bit",
        "altitude_m": 3,
        "perception": {"source": "sim", "buildings": []},
        "mock": {"relation": "new", "reasoning": "Slight left yaw 15 deg", "question": "", "reverse": False, "geometry": [], "sceneTasks": [], "steps": [{"action": "yaw_left", "value": 15}]},
        "check": lambda r: r.get("steps") == [{"action": "yaw_left", "value": 15}],
    },
    {
        "name": "repeat_orbit_no_review",
        "request": "circle the building to your left",
        "altitude_m": 12,
        "perception": {"source": "sim", "buildings": [[1, "left", 14]]},
        "conversation": [{"user": "circle the building to your left", "assistant": "Clockwise around Hangar 1"}],
        "mock": {"relation": "new", "reasoning": "Orbit left building again", "question": "", "reverse": False, "geometry": [], "sceneTasks": [{"op": "orbit", "ranks": ["left"]}], "steps": []},
        "check": lambda r: bool(r.get("sceneTasks")) and "resolved" not in r,
    },
    {
        "name": "novel_backflip_motors",
        "request": "do a backflip",
        "altitude_m": 4,
        "perception": {"source": "sim", "buildings": []},
        "mock": {"relation": "new", "reasoning": "Pitch nose up with front motors 1 & 2 and stabilize", "question": "", "reverse": False, "geometry": [], "sceneTasks": [], "steps": [{"action": "motors", "value": [92, 92, 8, 8, 0.68]}, {"action": "stabilize", "value": 0.9}]},
        "check": lambda r: any(s.get("action") == "motors" for s in r.get("steps", [])),
    },
    {
        "name": "cancel_intent",
        "request": "never mind",
        "altitude_m": 3,
        "perception": {"source": "sim", "buildings": []},
        "conversation": [{"user": "fly to H3", "assistant": "Which building?"}],
        "pending": True,
        "mock": {"relation": "cancel", "reasoning": "", "question": "", "reverse": False, "geometry": [], "sceneTasks": [], "steps": []},
        "check": lambda r: r.get("dialogue") == "cancel" and r.get("steps") == [],
    },
]


def run_eval(use_mock=False):
    """Execute benchmark cases via unified_translate and return pass/fail counts."""
    passed = 0
    results = []
    for case in CASES:
        envelope = {
            "dialogue": 1,
            "pending": case.get("pending", False),
            "perception": case["perception"],
            "conversation": case.get("conversation", []),
        }
        ctx = {
            "goal": True,
            "fast": True,
            "altitude_m": case["altitude_m"],
            "request": case["request"],
            "context": json.dumps(envelope),
        }
        t0 = time.perf_counter()
        if use_mock:
            with patch("sim_language._post_ollama_chat", side_effect=[case["mock"], {"matches":True}]):
                out = sim_language.translate(ctx)
        else:
            try:
                out = sim_language.translate(ctx)
            except (ValueError,TypeError,KeyError) as exc:
                out = {"error":str(exc),"steps":[]}
        ms = round((time.perf_counter() - t0) * 1000, 1)
        ok = bool(case["check"](out))
        if ok:
            passed += 1
        results.append({"name": case["name"], "ok": ok, "ms": ms, "out": out})
    return passed, len(CASES), results


if __name__ == "__main__":
    mock_mode = "--mock" in sys.argv
    passed, total, details = run_eval(use_mock=mock_mode)
    for row in details:
        print(f"{'PASS' if row['ok'] else 'FAIL'} {row['name']} ({row['ms']} ms)")
    print(f"Summary: {passed}/{total} passed")
    sys.exit(0 if passed == total else 1)
