import test from "node:test";
import assert from "node:assert/strict";
import {
  connection,
  benchIntent,
  FLIGHT_MODES,
  QUAD_X,
} from "./static/fpv/bench.mjs";
import { draft, overlay, report } from "./static/fpv/flight-preview.mjs";

/** Verify supported custom flight modes exposed to the Flight test selector. */
test("flight mode list exposes disarmed bench modes", () => {
  assert.deepEqual(FLIGHT_MODES, [
    [0, "Stabilize"],
    [2, "AltHold"],
    [5, "Loiter"],
    [6, "RTL"],
    [9, "Land"],
  ]);
});

/** Verify Quad-X front-left clockwise UI motor numbering and ArduPilot sequence map. */
test("quad-x motor layout numbers front-left 1..4 clockwise and maps ArduPilot sequences", () => {
  assert.deepEqual(
    QUAD_X.map(({ id, pos, dir, out, seq }) => [id, pos, dir, out, seq]),
    [
      [1, "Front-Left", "CW", 3, 4],
      [2, "Front-Right", "CCW", 1, 1],
      [4, "Rear-Left", "CCW", 2, 3],
      [3, "Rear-Right", "CW", 4, 2],
    ],
  );
});

/** Verify bench controls require a fresh disarmed heartbeat under 3 s old. */
test("readback requires a fresh disarmed heartbeat", () => {
  const online = { flight_controller: true, heartbeat_age: 1, armed: false };
  assert.ok(connection(online).ready);
  assert.equal(connection(online, 2.1).ready, false);

  for (const flag of [true, undefined, null]) {
    assert.equal(connection({ ...online, armed: flag }).ready, false);
  }
  for (const age of [null, -1, 4, NaN]) {
    assert.equal(connection({ ...online, heartbeat_age: age }).ready, false);
  }
});

/** Verify read-only queries vs blocked execution verbs in Flight test commands. */
test("bench speech and text accept only complete supported requests", () => {
  assert.equal(benchIntent("Please read controller."), "read");
  assert.equal(benchIntent("Take a photo!"), "photo");
  assert.equal(benchIntent("Status"), "status");

  for (const phrase of [
    "arm",
    "run plan",
    "read controller then launch",
    "don't take a photo",
    "motor test",
  ]) {
    assert.equal(benchIntent(phrase), "locked");
  }
});

/** Verify local preview plotting, power summaries, and unit conversions stay read-only. */
test("commands preview locally and are never treated as authorization to send", async () => {
  const signal = new AbortController().signal;
  const status = {
    flight_controller: true,
    armed: false,
    gps: true,
    heartbeat_age: 0.6,
    telemetry: { heading: 90 },
  };
  const point = { x: 2, z: 3, yaw: 90 };

  assert.equal(benchIntent("turn right and land"), "preview");
  assert.equal(benchIntent("keep going forward"), "preview");

  const planDraft = await draft(
    "take off then go forward 5 meters",
    { altitude: 0 },
    signal,
  );
  assert.equal(planDraft.previous.length, 2);

  const route = overlay(planDraft.previous, point, status, 0);
  assert.ok(Math.abs(route.path.at(-1).x - 7) < 0.1);
  assert.equal(overlay(planDraft.previous, point, status, 4).path, undefined);
  assert.equal(overlay(planDraft.previous, { x: 0, z: 0 }, status, 0).path, undefined);
  assert.equal(
    overlay(planDraft.previous, point, { ...status, armed: true }, 0).path,
    undefined,
  );

  assert.match(report(status, point, 0), /90.0 degrees/);
  const powerReport = report(
    {
      ...status,
      telemetry: {
        heading: 90,
        voltage_v: 12.4,
        battery_pct: 78,
        current_a: 1.5,
        board_v: 4.95,
      },
    },
    point,
    0,
  );
  assert.match(
    powerReport,
    /Battery 12\.4 volts\. Charge 78 percent\. Current 1\.5 amps\. Board 5V 4\.95 volts/,
  );
  assert.match(report(status, point, 4), /unknown/);
  assert.equal(benchIntent("what's our heading?"), "status");
  assert.equal(benchIntent("watch camera"), "watch");
  assert.equal(benchIntent("stop"), "stop");

  const imperial = await draft("take off to 10 ft then forward 5 yards", { altitude: 0 }, signal);
  assert.deepEqual(imperial.previous, [
    ["takeoff", 3.048],
    ["w", 4.572],
  ]);
  await assert.rejects(draft("run plan", { altitude: 0 }, signal));
});
