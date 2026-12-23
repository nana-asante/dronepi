/** Unit tests for the legacy 2D PracticeFlight kinematics, dip compensation, and mode state machine. */

const test = require("node:test");
const assert = require("node:assert/strict");
const PracticeFlight = require("./static/simulation.js");

const INITIAL_HOME = [15, -20];
const TAKEOFF_SETTLE_S = 5;
const HOVER_ALT_M = 2;
const FULL_DIAGONAL_SPEED_MPS = 5;

/** Launches a PracticeFlight instance at INITIAL_HOME and settles into a 2 m hover. */
function launchPracticeFlight() {
  const sim = new PracticeFlight();
  sim.setHome(INITIAL_HOME);
  sim.action("takeoff");
  sim.advance(TAKEOFF_SETTLE_S);
  assert.equal(sim.phase, "manual");
  assert.equal(sim.z, HOVER_ALT_M);
  return sim;
}

test("home is explicit and grounded keys cannot move the marker", () => {
  const sim = new PracticeFlight();
  sim.action("takeoff");
  sim.advance(2, { forward: 1 });
  assert.equal(sim.home, null);

  sim.setHome([12, -3]);
  sim.advance(1, { forward: 1, yaw: 1 });
  assert.deepEqual([sim.x, sim.y, sim.yaw], [12, -3, 0]);

  sim.action("takeoff");
  sim.advance(0.25);
  assert.ok(sim.z > 0 && sim.z < 0.2);

  // Home cannot be relocated once a flight has begun.
  sim.setHome([50, 0]);
  assert.deepEqual(sim.home, [12, -3]);
});

test("acceleration, diagonal speed limit, and braking", () => {
  const sim = launchPracticeFlight();
  sim.advance(0.1, { forward: 1 });
  assert.ok(sim.speed > 0 && sim.speed < 0.3 && sim.distance < 0.02);

  sim.advance(4, { forward: 1, right: 1 });
  assert.ok(Math.abs(sim.speed - FULL_DIAGONAL_SPEED_MPS) < 0.001);

  sim.advance(0.1);
  assert.ok(sim.speed > 4 && sim.speed < FULL_DIAGONAL_SPEED_MPS);

  sim.advance(2);
  assert.equal(sim.speed, 0);
});

test("equivalent motion at different frame rates", () => {
  const positions = [30, 60, 144].map((fps) => {
    const sim = launchPracticeFlight();
    for (let i = 0; i < fps * 3; i++) {
      sim.advance(1 / fps, { forward: 1, yaw: 0.5 });
    }
    return sim;
  });

  const baseline = positions[0];
  for (const sim of positions) {
    assert.ok(Math.hypot(sim.x - baseline.x, sim.y - baseline.y) < 0.05);
    assert.ok(Math.abs(sim.yaw - baseline.yaw) < 0.05);
    assert.ok(Math.abs(sim.z - baseline.z) < 0.002);
    assert.ok(Math.abs(sim.vz - baseline.vz) < 0.002);
  }
});

test("return flies back gradually, holds, then lands", () => {
  const sim = launchPracticeFlight();
  sim.advance(4, { right: 1 });
  const startX = sim.x;

  sim.action("return");
  sim.advance(0.1);
  assert.ok(Math.abs(sim.x - startX) < 0.51);

  sim.advance(16);
  assert.equal(sim.phase, "hold");
  assert.equal(sim.distance, 0);
  assert.equal(sim.z, HOVER_ALT_M);

  sim.action("land");
  sim.advance(0.25);
  assert.ok(sim.z > 1.8 && sim.z < HOVER_ALT_M);

  sim.advance(5);
  assert.equal(sim.phase, "ground");
  assert.equal(sim.z, 0);
});

test("hold cancels automatic movement, resume and descend stop on ground", () => {
  const sim = launchPracticeFlight();
  sim.advance(2, { forward: 1 });
  sim.action("return");
  sim.advance(1);
  sim.action("hold");
  sim.advance(2, { forward: 1 });
  assert.equal(sim.speed, 0);
  assert.ok(sim.distance > 0);

  sim.action("hold");
  sim.advance(4, { climb: -1, forward: 1 });
  assert.equal(sim.z, 0);
  assert.equal(sim.speed, 0);
});

test("acceleration and braking cause small temporary dips in all directions", () => {
  const directions = [
    { forward: 1 },
    { forward: -1 },
    { right: 1 },
    { right: -1 },
    { forward: 1, right: 1 },
  ];
  for (const input of directions) {
    const sim = launchPracticeFlight();
    sim.advance(1, input);
    assert.ok(sim.z < 1.98 && sim.z > 1.85 && sim.vz < 0);

    sim.advance(1.3, input);
    assert.ok(sim.vz > 0);

    sim.advance(8, input);
    assert.ok(Math.abs(sim.z - HOVER_ALT_M) < 0.001);

    sim.advance(1);
    assert.ok(sim.z < 1.98 && sim.z > 1.85);

    sim.advance(8);
    assert.equal(sim.z, HOVER_ALT_M);
    assert.equal(sim.vz, 0);
  }
});

test("yaw alone stays level and repeated turns do not accumulate height errors", () => {
  const sim = launchPracticeFlight();
  sim.advance(3, { yaw: 1 });
  assert.equal(sim.z, HOVER_ALT_M);

  for (let i = 0; i < 30; i++) {
    sim.advance(1, { forward: 1, yaw: i % 2 ? 1 : -1 });
    assert.ok(Math.abs(sim.z - HOVER_ALT_M) < 0.15);
  }
  sim.action("hold");
  sim.advance(10);
  assert.equal(sim.z, HOVER_ALT_M);
});

test("climbing and descending while moving set the same final height as in a hover", () => {
  for (const climb of [1, -1]) {
    const moving = launchPracticeFlight();
    const hover = launchPracticeFlight();
    moving.advance(1, { right: 1, climb });
    hover.advance(1, { climb });
    assert.ok(moving.z < hover.z);

    moving.advance(10);
    hover.advance(10);
    assert.ok(Math.abs(moving.z - hover.z) < 0.001);
    assert.ok((moving.z - HOVER_ALT_M) * climb > 0);
  }
});

test("landing during a dip clears height corrections for the next takeoff", () => {
  const sim = launchPracticeFlight();
  sim.advance(1, { forward: 1 });
  sim.action("land");
  sim.advance(4);
  assert.equal(sim.phase, "ground");
  assert.equal(sim.z, 0);
  assert.equal(sim.vz, 0);

  sim.action("takeoff");
  sim.advance(5);
  assert.equal(sim.z, HOVER_ALT_M);
  assert.equal(sim.vz, 0);
});
