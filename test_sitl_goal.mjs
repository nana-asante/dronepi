import test from "node:test";
import assert from "node:assert/strict";
import { compileGoal, compileNaturalGoal, followGoal } from "./static/sitl-goal.mjs";

const ready = {
  online: true,
  fresh: true,
  phase: "Ready",
  mode: 5,
  armed: false,
  xyz: [0, 0, 0],
  velocity: [0, 0, 0],
  yaw: 0,
};
const flying = { ...ready, armed: true, phase: "Manual", xyz: [0, 0, 3] };
const plan = compileGoal("fly to (4, 0) at 3 m then return home and land", 0);

test("SITL transforms the simulator launch and retains the detour and landing", () => {
  assert.deepEqual(
    plan.map((p) => [p.x, p.z]),
    [
      [0, 0],
      [4, -4],
      [0, 0],
      [0, 0],
    ],
  );
  const detour = compileGoal(
    "fly to (-12, -20) at 4m then return home and land",
    0,
  );
  assert.equal(detour.length, 6);
  assert.equal(detour.at(-1).kind, "land");
  assert.ok(compileGoal("patrol hangars and land", 0).length >= 7);
  assert.equal(
    compileGoal("inspect hangar 1 and land", 0).filter(
      (p) => p.kind === "inspect",
    ).length,
    5,
  );
});

test("SITL rejects unreachable and ambiguous requests before takeoff", () => {
  for (const text of [
    "",
    "arm",
    "fly to (60, 0)",
    "fly to (-12, -8) at 3 m",
    "take off to 1 m",
    "take off then land then take off",
  ])
    assert.throws(() => compileGoal(text, 0), text);
});

test("SITL feedback rejects stale data, invalid poses, unexpected mode and deadlines", () => {
  for (const patch of [
    { fresh: false },
    { online: false },
    { mode: 9 },
    { armed: false },
    { xyz: [NaN, 0, 3] },
    { velocity: [0, Infinity, 0] },
    { xyz: [-12, -12, 3] },
    { xyz: [51, 0, 3] },
  ])
    assert.throws(() => followGoal(plan, 0)({ ...flying, ...patch }, 100));
  assert.throws(() => followGoal(plan, 0)(ready, 2000), /not confirmed/);
  assert.throws(() => followGoal(plan, 0)(flying, 91000), /timed out/);
});

test("SITL progress requires settled feedback and confirmed disarm", () => {
  const run = followGoal([plan[0], plan.at(-1)], 0);
  run(flying, 0);
  run({ ...flying, velocity: [2, 0, 0] }, 450);
  assert.equal(run(flying, 600).action, undefined);
  run(flying, 1150);
  assert.equal(run(flying, 1200).action, "land");
  assert.equal(run({ ...flying, phase: "Landing" }, 1500).done, undefined);
  assert.throws(
    () => run({ ...ready, xyz: [2, 2, 0] }, 3000),
    /outside tolerance/,
  );
  assert.ok(run(ready, 3500).done);
});

test("SITL feedback stays bounded and waits for a full hold", () => {
  const run = followGoal([{ ...plan[0], wait: 2 }], 0);
  const axes = run({ ...flying, xyz: [20, -10, 10], yaw: 160 }, 0).axes;
  assert.ok(axes.every((x) => Number.isFinite(x) && Math.abs(x) <= 1));
  run(flying, 100);
  assert.equal(run(flying, 2500).done, undefined);
  assert.equal(run(flying, 2600).done, true);
});

test("SITL natural goal bridge translates model plans, splits large turns, and blocks motor stunts", async t => {
  t.mock.method(globalThis, "fetch", async () => ({
    ok: true,
    json: async () => ({
      fresh: true,
      steps: [
        { action: "forward", value: 4 },
        { action: "yaw_right", value: 180 },
        { action: "land", value: 0 },
      ],
      geometry: [],
      reverse: false,
    }),
  }));
  const { mission } = await compileNaturalGoal("move ahead four meters, spin around, and set down", 0);
  assert.equal(mission[0].kind, "takeoff");
  assert.equal(mission.filter((m) => m.kind === "e").length, 2);
  assert.equal(mission.at(-1).kind, "land");

  t.mock.method(globalThis, "fetch", async () => ({
    ok: true,
    json: async () => ({
      fresh: true,
      steps: [
        { action: "motors", value: [92, 92, 8, 8, 0.68] },
        { action: "stabilize", value: 0.9 },
      ],
      geometry: [],
      reverse: false,
    }),
  }));
  await assert.rejects(() => compileNaturalGoal("do a backflip", 0), /Loiter sandbox/);

  // GUIDED setpoint mode and opt-in ACRO rotation support.
  const guidedRun = followGoal([{ kind: "goto", x: 10, z: -6, alt: 4, yaw: 90, wait: 0 }], 0, { mode: "guided" });
  guidedRun(flying, 0);
  const cmd = guidedRun(flying, 50);
  assert.equal(cmd.action, "guided");
  assert.deepEqual(cmd.guided, [10, 6, 4, 90]);

  t.mock.method(globalThis, "fetch", async () => ({
    ok: true,
    json: async () => ({
      fresh: true,
      steps: [{ action: "rotate", value: [360, 0, 0] }],
      geometry: [],
      reverse: false,
    }),
  }));
  const acroPlan = await compileNaturalGoal("do a flip", 0, { allowAcro: true });
  assert.ok(acroPlan.mission.some((m) => m.kind === "acro"));

  const autoMission = compileGoal("fly forward 6 meters", 0);
  const autoStep = followGoal(autoMission, 0, { mode: "auto" });
  const uploadCmd = autoStep(
    { online: true, fresh: true, phase: "Manual", armed: true, mode: 5, xyz: [0, 0, 3], velocity: [0, 0, 0], yaw: 0 },
    1000,
    [],
  );
  assert.equal(uploadCmd.action, "mission");
  assert.ok(Array.isArray(uploadCmd.mission) && uploadCmd.mission.length >= 2);
  const activeCmd = autoStep(
    { online: true, fresh: true, phase: "Manual", armed: true, mode: 3, mission_seq: 1, xyz: [0, -6, 3], velocity: [0, 0, 0], yaw: 0 },
    2000,
    [],
  );
  assert.match(activeCmd.label, /AUTO/);
});
