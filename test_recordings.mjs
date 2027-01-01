/** Unit tests for telemetry snapshot cloning, CSV serialization, mode precedence, and timeline search. */

import test from "node:test";
import assert from "node:assert/strict";
import {
  liveCsv,
  replayCsv,
  readSample,
  simulationMode,
  meanTrackDeviation,
} from "./static/fpv/telemetry.mjs";
import { indexAtOrBefore } from "./static/fpv/timeline.mjs";

const EXPECTED_REPLAY_CSV_HEADER =
  "time,x,z,alt,speed,yaw,roll,pitch,climb,latitude,longitude,satellites,fix,hdop,battery,voltage,armed,mode";

const EXPECTED_LIVE_CSV =
  "time,x,z,alt,yaw,roll,pitch,speed,climb,latitude,longitude,voltage,battery\n0,,,0,,,,,,,,,0";

/** Builds a minimal simulator state containing nested mutable goal and integrator fields. */
function makeMutableSimState() {
  return {
    x: 1,
    z: 2,
    alt: 3,
    speed: 4,
    yaw: 0,
    roll: 0,
    pitch: 0,
    climb: 0,
    goal: { wait: 6 },
    elapsed: 99,
  };
}

test("sample snapshots exclude mutable simulation goals and internal integrator state", () => {
  const state = makeMutableSimState();
  const sample = readSample(state, { telemetry: {} }, 1.234);

  // Mutating the source goal after sampling verifies snapshot isolation.
  state.goal.wait = 0;
  assert.ok(!("goal" in sample));
  assert.ok(!("elapsed" in sample));
  assert.equal(sample.time, 1.23);
  assert.equal(sample.x, 1);
});

test("live export retains its column order and distinguishes zero from missing values", () => {
  assert.equal(liveCsv([{ time: 0, alt: 0, battery: 0 }]), EXPECTED_LIVE_CSV);
});

test("replay retains its own column order and quotes text containing CSV delimiters", () => {
  const [header, row] = replayCsv([{ mode: 'test, "hold"' }]).split("\n");
  assert.equal(header, EXPECTED_REPLAY_CSV_HEADER);
  assert.ok(row.endsWith(',"test, ""hold"""'));
});

test("automatic plans take precedence over manual or idle mode labels", () => {
  const aircraft = { alt: 3, speed: 1 };
  assert.equal(
    simulationMode(aircraft, { hasPlan: true, manual: true }),
    "Plan",
  );
  assert.equal(simulationMode(aircraft, { manual: true }), "Manual");
  assert.equal(simulationMode(aircraft, { bank: true }), "Bank");
  assert.equal(simulationMode(aircraft, {}), "Braking");
  assert.equal(simulationMode({ ...aircraft, speed: 0 }, {}), "Hover");
  assert.equal(simulationMode({ ...aircraft, alt: 0 }, {}), "Ground");
});

test("timeline selects the last matching sample, including duplicate timestamps", () => {
  const points = [1, 2, 2, 4].map((time) => ({ time }));
  assert.equal(indexAtOrBefore([], 1), -1);
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5].map((t) => indexAtOrBefore(points, t)),
    [-1, 0, 2, 2, 3, 3],
  );
});

test("meanTrackDeviation measures planned vs actual horizontal path error", () => {
  const planned = [{ x: 0, z: 0 }, { x: 10, z: 0 }];
  const actual = [{ x: 0, z: 1.5 }, { x: 10, z: -0.5 }];
  assert.equal(meanTrackDeviation(actual, planned), 1);
  assert.equal(meanTrackDeviation([], planned), null);
});
