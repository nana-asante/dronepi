import test from "node:test";
import assert from "node:assert/strict";
import {
  connection,
  benchIntent,
  FLIGHT_MODES,
  QUAD_X,
} from "./static/fpv/bench.mjs";
import {
  createShadowSession,
  draft,
  localPreviewPath,
  overlay,
  report,
} from "./static/fpv/flight-preview.mjs";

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
    sample_age: { gps: 0.4, position: 0.3 },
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

/** Verify Flight test Goal preview prerequisite resolution, far-GPS coordinates, and closed-loop shadow rehearsal stay strictly preview-only. */
test("Flight test solves grounded goals locally and runs closed-loop shadow simulation without touching live drone", async () => {
  const signal = new AbortController().signal;
  const status = {
    flight_controller: true,
    armed: false,
    gps: true,
    sample_age: { gps: 0.4, position: 0.3 },
    heartbeat_age: 0.5,
    telemetry: { heading: 0 },
  };

  // Grounded forward command auto-solves takeoff 3 m without Ollama when Goal preview is enabled.
  const autoPlan = await draft("forward 6 meters", { altitude: 0 }, signal);
  assert.equal(autoPlan.previous[0][0], "takeoff");
  assert.equal(autoPlan.previous[1][0], "w");
  assert.ok(autoPlan.notes.some((n) => n.includes("Auto-takeoff")));

  // Strict preview preserves explicit grounded validation without calling an LLM.
  await assert.rejects(draft("forward 6 meters", { altitude: 0, goalAgent: false }, signal), /Grounded/);

  // Coordinate goal anchored far from origin rebases cleanly onto live GPS map fix.
  const point = { x: 120, z: -80, yaw: 0 };
  const coordDraft = await draft("fly to (130, -90) at 6m", { altitude: 0, ...point }, signal);
  assert.deepEqual(coordDraft.target, { x: 130, z: -90, alt: 6 });

  const gpsPlot = overlay(coordDraft.previous, point, status, 0, coordDraft.anchor);
  assert.ok(gpsPlot.path);
  assert.ok(Math.hypot(gpsPlot.path.at(-1).x - 130, gpsPlot.path.at(-1).z - -90) < 0.15);

  // Indoor preview path still builds cleanly before GPS lock exists.
  const indoorPath = localPreviewPath(autoPlan.previous, autoPlan.anchor, 0);
  assert.ok(indoorPath && indoorPath.length >= 2);

  // Closed-loop shadow session executes steps purely in memory without mutating external aircraft state.
  const shadow = createShadowSession({
    steps: coordDraft.previous,
    startPoint: point,
    target: coordDraft.target,
    anchor: coordDraft.anchor,
  });
  let snap = shadow.snapshot();
  for (let i = 0; i < 400 && snap.running; i++) {
    snap = shadow.tick(0.05);
  }
  assert.equal(snap.running, false);
  assert.ok(Math.hypot(snap.x - 130, snap.z - -90) < 0.35);
  assert.ok(Math.abs(snap.alt - 6) < 0.25);
  assert.match(snap.note, /Shadow complete/);
});

test("a heartbeat alone cannot validate a GPS route or provide controller home", async () => {
  const point = {x:120,z:-80,yaw:0};
  const status = { flight_controller:true, gps:true, armed:false, heartbeat_age:0.1 };
  const steps = [["takeoff",3],["goto",125,-80,3]];
  for (const sample_age of [undefined,{gps:4,position:0},{gps:0,position:2.9}]) {
    assert.equal(overlay(steps,point,{...status,sample_age},0.2).path, undefined);
  }
  await assert.rejects(draft("fly to (125, -80) then return home and land",point), /home coordinates/);
  assert.throws(() => createShadowSession({steps:[["home",0]]}), /home coordinates/);
  const shadow = createShadowSession({steps,anchor:{x:118,z:-80},startPoint:point,target:{x:125,z:-80,alt:3}});
  let result = shadow.snapshot();
  for(let i=0;i<500 && result.running;i++) result = shadow.tick(0.05);
  assert.match(result.note,/Shadow complete/);
  assert.equal(result.x,125);
});
