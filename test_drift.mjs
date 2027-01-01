import test from "node:test";
import assert from "node:assert/strict";
import { driftWatch, loiterAssignments, auditParameters, modeName } from "./static/fpv/drift.mjs";

const LIVE_STATUS = {
  flight_controller: true,
  mode: 5,
  armed: true,
  gps: true,
  heartbeat_age: 0.3,
};

/** Advance a driftWatch observer through five stationary low-speed samples so reference settles. */
function createSettledWatcher() {
  const watch = driftWatch();
  for (let t = 0; t <= 4; t++) {
    watch.update(LIVE_STATUS, { x: 10, z: 10, speed: 0.1 }, t);
  }
  return watch;
}

test("Loiter displacement is measured from settled position, with persistence and hysteresis", () => {
  const watch = createSettledWatcher();
  const step = (x, time) => watch.update(LIVE_STATUS, { x, z: 10, speed: 1 }, time);

  assert.equal(modeName(5), "Loiter");
  assert.equal(step(14, 5).alert, false);
  assert.equal(step(10, 6).meters, 0);

  for (let t = 7; t < 10; t++) assert.equal(step(14, t).alert, false);
  assert.equal(step(14, 10).alert, true);
  assert.equal(step(14, 11).alert, false);
  assert.equal(step(12.5, 12).alarm, true);
  assert.equal(step(11, 13).alarm, false);
});

test("no hold claim on stale link, motion, lost fix, mode changes, or replayed samples", () => {
  const disruptions = [
    { armed: false },
    { gps: false },
    { heartbeat_age: 4 },
    { mode: 2 },
    { sample_age: { position: 4, gps: 0.1 } },
  ];

  for (const change of disruptions) {
    const watch = createSettledWatcher();
    assert.equal(
      watch.update({ ...LIVE_STATUS, ...change }, { x: 20, z: 10, speed: 0.1 }, 5).reference,
      undefined,
    );
    assert.equal(
      watch.update(LIVE_STATUS, { x: 20, z: 10, speed: 0.1 }, 6).reference,
      undefined,
    );
  }

  const watch = driftWatch();
  for (let t = 0; t < 8; t++) {
    assert.equal(
      watch.update({ ...LIVE_STATUS, position_stamp: 1 }, { x: 1, z: 2, speed: 0 }, t).reference,
      undefined,
    );
  }
  assert.equal(watch.update(LIVE_STATUS, { x: 1, z: 2, speed: 2 }, 8).reference, undefined);
});

test("missing slots are not reported as verified", () => {
  assert.equal(loiterAssignments([]), "Loiter slots unknown");
  assert.equal(
    loiterAssignments([
      { name: "FLTMODE6", value: 5 },
      { name: "FLTMODE5", value: 5 },
    ]),
    "Loiter slots 5, 6",
  );
});

test("auditParameters flags disabled failsafes and missing Loiter slots", () => {
  const ok = auditParameters([
    { name: "BATT_MONITOR", value: 4 },
    { name: "FS_THR_ENABLE", value: 1 },
    { name: "FS_GCS_ENABLE", value: 1 },
    { name: "FS_GPS_ENABLE", value: 1 },
    { name: "ARMING_CHECK", value: 1 },
    { name: "FLTMODE1", value: 0 },
    { name: "FLTMODE5", value: 5 },
  ]);
  assert.equal(ok.ok, true);
  assert.equal(ok.summary, "Failsafe audit: OK");

  const bad = auditParameters([
    { name: "BATT_MONITOR", value: 0 },
    { name: "FS_GPS_ENABLE", value: 0 },
    { name: "FLTMODE1", value: 0 },
  ]);
  assert.equal(bad.ok, false);
  assert.ok(bad.warnings.some((w) => w.includes("BATT_MONITOR=0")));
  assert.ok(bad.warnings.some((w) => w.includes("FS_GPS_ENABLE=0")));
  assert.ok(bad.warnings.some((w) => w.includes("No Loiter mode slot")));
  assert.ok(bad.remediations.some((r) => r.includes("BATT_MONITOR=4")));
  assert.ok(bad.remediations.some((r) => r.includes("FLTMODE5=5")));
});
