/** Unit tests for vision-guided perimeter flight planning, cruise braking, and hazard detection. */

import assert from "node:assert/strict";
import test from "node:test";
import { benchIntent } from "./static/fpv/bench.mjs";
import { brake, onPad, physics, predict } from "./static/fpv/dynamics.mjs";
import {
  continuous,
  cruiseHazard,
  inspection,
  perimeter,
} from "./static/fpv/vision.mjs";

const TEST_BUILDINGS = [
  [-12, -8, 6.5, 9.5, 7],
  [-12, -32, 6.5, 9.5, 7],
  [17, 26, 6.5, 9.5, 7],
];

const VISIBLE_BLOCKS = [
  { block: TEST_BUILDINGS[0], side: "left" },
  { block: TEST_BUILDINGS[2], side: "right" },
];

const CRUISE_STEP_COUNT = 600;
const CRUISE_DT_S = 1 / 120;
const EXPECTED_INWARD_YAW_DEG = 322.125;
const YAW_TOLERANCE_DEG = 0.1;

/** Returns an airborne starting state predicted immediately after a 1 m takeoff. */
function launchTestAircraft() {
  return predict(onPad(), [["takeoff", 1]], TEST_BUILDINGS).end;
}

test("image-guided perimeter with clearance and inward heading", () => {
  const start = launchTestAircraft();
  const req = inspection("Circled the perimeter of the building");
  const steps = perimeter(start, VISIBLE_BLOCKS, req, "left");
  assert.equal(steps.length, 6);

  const { end } = predict(start, steps, TEST_BUILDINGS);
  assert.equal(end.alt, 12);
  assert.equal(end.x, steps[1][2]);
  assert.equal(end.z, steps[1][3]);
  assert.ok(Math.abs(end.yaw - EXPECTED_INWARD_YAW_DEG) < YAW_TOLERANCE_DEG);

  const other = perimeter(
    start,
    VISIBLE_BLOCKS,
    inspection("orbit the right building and land"),
    "left",
  );
  assert.equal(other[1][4], 17);
  assert.equal(predict(start, other, TEST_BUILDINGS).end.armed, false);

  assert.throws(() => perimeter(start, [], req, "left"), /No matching/);
  assert.throws(() => perimeter(onPad(), VISIBLE_BLOCKS, req), /Take off/);
  assert.equal(inspection("do not circle the building"), null);
});

test("sustained movement brakes cleanly", () => {
  const aircraft = launchTestAircraft();
  const key = continuous("Keep going forward");
  assert.equal(key, "w");

  for (let i = 0; i < CRUISE_STEP_COUNT; i++) {
    physics(aircraft, CRUISE_DT_S, new Set([key]), [], TEST_BUILDINGS, {
      cruise: true,
    });
  }
  assert.ok(aircraft.z < 0 && aircraft.speed < 1.6);

  brake(aircraft);
  assert.equal(aircraft.speed, 0);
  assert.equal(continuous("keep going forward five meters"), undefined);
  assert.equal(continuous("continue turning left"), "q");
  assert.equal(benchIntent("What do you see?"), "vision");
  assert.equal(benchIntent("keep going forward"), "preview");
});

test("autonomous takeoff, perimeter, return to launch and landing", () => {
  const steps = perimeter(
    onPad(),
    VISIBLE_BLOCKS,
    inspection("Take off and circle the building then land"),
    "left",
  );
  const { end } = predict(onPad(), steps, TEST_BUILDINGS);
  assert.deepEqual([end.x, end.z, end.alt, end.armed], [0, 4, 0, false]);

  assert.ok(
    cruiseHazard(
      { ...launchTestAircraft(), vx: -1.4, x: -5, z: -8 },
      TEST_BUILDINGS,
    ),
  );
  assert.ok(!cruiseHazard(launchTestAircraft(), TEST_BUILDINGS));
});
