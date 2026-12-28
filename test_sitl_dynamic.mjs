import test from "node:test";
import assert from "node:assert/strict";
import { compileGoal, followGoal, launch } from "./static/sitl-goal.mjs";
import { segmentIsClear } from "./static/fpv/agent.mjs";

const mission = compileGoal(
  "fly to (20, 4) at 4 m then return home and land",
  0,
);
const hover = {
  online: true,
  fresh: true,
  mode: 5,
  phase: "Manual",
  armed: true,
  xyz: [0, 0, 4],
  velocity: [0, 0, 0],
  yaw: 0,
};
const wall = [10, 4, 1.5, 1.5, 25];
function airborne() {
  const run = followGoal(mission, 0);
  run(hover, 0);
  run(hover, 550);
  return run;
}

test("brake on a new obstruction, then plan from the measured stopping point", () => {
  const run = airborne();
  const moving = { ...hover, xyz: [1, 0, 4], velocity: [2, 0, 0] };
  for (const time of [700, 1400, 2100]) {
    const result = run(moving, time, [wall]);
    assert.match(result.label, /Braking/);
    assert.equal(result.axes, undefined);
  }
  const stopped = { ...hover, xyz: [3, 0, 4] };
  run(stopped, 2200, [wall]);
  const result = run(stopped, 2650, [wall]);
  assert.equal(result.detours, 1);
  assert.equal(result.remaining[0].kind, "detour");
  assert.deepEqual(result.remaining.slice(-3), mission.slice(1));
  assert.equal(mission.length, 4);
  let last = { x: 3, z: 0 };
  for (const p of result.remaining) {
    assert.ok(
      segmentIsClear(
        last.x,
        last.z + launch.z,
        p.x,
        p.z + launch.z,
        4,
        [wall],
        1,
      ),
    );
    if (p.kind !== "detour") break;
    last = p;
  }
  assert.equal(run(stopped, 2700, [wall]).detours, 1);
  assert.deepEqual(run(stopped, 2800, []).remaining, mission.slice(1));
});

test("unrelated obstacles do not interrupt movement, removal during braking resumes", () => {
  const run = airborne();
  assert.ok(run(hover, 600, [[10, 15, 1, 1, 25]]).axes);
  run(hover, 700, [wall]);
  run(hover, 800, []);
  assert.match(run(hover, 1250, []).label, /clear/);
  assert.ok(run(hover, 1300, []).axes);
});

test("blocked endpoints and sealed corridors end in hold without claiming completion", () => {
  for (const box of [
    [20, 4, 1, 1, 25],
    [10, 4, 1, 60, 25],
  ]) {
    const run = airborne();
    run(hover, 700, [box]);
    const stop = run(hover, 1200, [box]);
    assert.equal(stop.action, "hold");
    assert.match(stop.label, /Stopped/);
    assert.equal(stop.detours, 0);
  }
});

test("successive edits replace provisional waypoints, bounded by retry limit", () => {
  const run = airborne();
  for (let i = 0; i <= 8; i++) {
    const boxes = [[10, 4 + (i % 2), 1.5, 1.5, 25]];
    run(hover, 700 + 1000 * i, boxes);
    const result = run(hover, 1200 + 1000 * i, boxes);
    if (i === 8) assert.equal(result.action, "hold");
    else {
      assert.equal(result.detours, i + 1);
      assert.deepEqual(
        result.remaining.filter((p) => p.kind !== "detour"),
        mission.slice(1),
      );
    }
  }
});
test("telemetry and mode checks still apply during braking", () => {
  const run = airborne();
  run(hover, 700, [wall]);
  assert.throws(
    () => run({ ...hover, fresh: false }, 800, [wall]),
    /Telemetry/,
  );
  assert.throws(() => run({ ...hover, mode: 9 }, 900, [wall]), /mode/);
});

test("clearing a box never cuts through a fixed hangar from the diverted position", () => {
  const run = airborne();
  run(hover, 600, [wall]);
  assert.equal(run(hover, 1100, [wall]).detours, 1);
  const diverted = { ...hover, xyz: [-23, -12, 4] };
  assert.match(run(diverted, 1200, []).label, /Braking/);
  const result = run(diverted, 1700, []);
  assert.equal(result.detours, 2);
  assert.equal(result.remaining[0].kind, "detour");
});

test("lateral bypass geometry stays clear across 45 placements and sizes", () => {
  for (let x = 6; x <= 14; x += 2)
    for (const offset of [-1, 0, 1])
      for (const span of [1, 1.5, 2]) {
        const run = airborne();
        const box = [x, launch.z + offset, span, span, 25];
        run(hover, 700, [box]);
        const result = run(hover, 1200, [box]);
        assert.equal(result.detours, 1);
        let last = { x: 0, z: 0 };
        for (const p of result.remaining) {
          assert.ok(
            segmentIsClear(
              last.x,
              last.z + launch.z,
              p.x,
              p.z + launch.z,
              4,
              [box],
              1,
            ),
          );
          assert.equal(p.alt, 4);
          if (p.kind !== "detour") break;
          last = p;
        }
      }
});
