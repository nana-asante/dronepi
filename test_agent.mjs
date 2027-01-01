/** Unit tests for the deterministic goal-seeking planner, A* obstacle routing, and feedback-loop supervisor. */

import assert from "node:assert/strict";
import test from "node:test";
import {
  createSupervisor,
  discoverBuildings,
  parseGoalRequest,
  planLeg,
  resolveGoalCommand,
  solvePlanPrerequisites,
} from "./static/fpv/agent.mjs";
import { onPad, physics, predict } from "./static/fpv/dynamics.mjs";
import { parse } from "./static/fpv/pilot.mjs";

const SCENE_BLOCKS = [
  [-12, -8, 6.5, 9.5, 7],
  [-12, -32, 6.5, 9.5, 7],
  [17, 26, 6.5, 9.5, 7],
  [22, -45, 6.5, 9.5, 7],
  [0, -4, 1.2, 1.2, 6],
];

test("discoverBuildings identifies hangars separately from trees", () => {
  const hangars = discoverBuildings(SCENE_BLOCKS);
  assert.equal(hangars.length, 4);
  assert.equal(hangars[0].label, "Hangar 1");
  assert.deepEqual([hangars[1].cx, hangars[1].cz], [-12, -32]);
});

test("grounded commands automatically resolve takeoff prerequisites and reach obstacles safely", () => {
  const pad = onPad();
  const resolved = resolveGoalCommand("forward 12m", pad, SCENE_BLOCKS, [], parse);
  assert.equal(resolved.steps[0][0], "takeoff");
  assert.ok(resolved.notes.some((n) => n.includes("Auto-takeoff")));

  const { end } = predict(pad, resolved.steps, SCENE_BLOCKS);
  assert.equal(end.armed, true);
  assert.ok(Math.abs(end.x) < 0.05);
  assert.ok(Math.abs(end.z - -8) < 0.1);
});

test("A* planner routes cleanly around both hangars and trees without collisions", () => {
  const start = { x: 0, z: 4, alt: 3, yaw: 0, roll: 0, pitch: 0, climb: 0 };
  const detour = planLeg(start, { x: -12, z: -20, alt: 3 }, SCENE_BLOCKS);
  assert.ok(detour.length >= 2);

  const { end } = predict(start, detour, SCENE_BLOCKS);
  assert.ok(Math.hypot(end.x - -12, end.z - -20) < 0.15);
  assert.ok(Math.abs(end.alt - 3) < 0.05);
});

test("coordinate navigation, hangar visits, and building orbits work offline without AI", () => {
  const pad = onPad();
  const coordGoal = parseGoalRequest("fly to (10, -18) at 6 meters and hover 2 seconds", pad, SCENE_BLOCKS, []);
  assert.ok(coordGoal);
  const coordEnd = predict(pad, coordGoal.steps, SCENE_BLOCKS).end;
  assert.ok(Math.hypot(coordEnd.x - 10, coordEnd.z - -18) < 0.15);
  assert.equal(coordEnd.alt, 6);

  const hangarGoal = parseGoalRequest("visit hangar 2 then return home and land", pad, SCENE_BLOCKS, []);
  assert.ok(hangarGoal);
  const hangarEnd = predict(pad, hangarGoal.steps, SCENE_BLOCKS).end;
  assert.deepEqual([hangarEnd.x, hangarEnd.z, hangarEnd.alt, hangarEnd.armed], [0, 4, 0, false]);

  const orbitGoal = parseGoalRequest("inspect hangar 1 counterclockwise and land", pad, SCENE_BLOCKS, []);
  assert.ok(orbitGoal);
  const orbitEnd = predict(pad, orbitGoal.steps, SCENE_BLOCKS).end;
  assert.deepEqual([orbitEnd.x, orbitEnd.z, orbitEnd.alt, orbitEnd.armed], [0, 4, 0, false]);
});

test("patrol goal visits hangars safely around obstacles and returns home", () => {
  const pad = onPad();
  const patrol = parseGoalRequest("patrol the hangars and land", pad, SCENE_BLOCKS, []);
  assert.ok(patrol);
  const { end } = predict(pad, patrol.steps, SCENE_BLOCKS);
  assert.deepEqual([end.x, end.z, end.alt, end.armed], [0, 4, 0, false]);
});

test("solvePlanPrerequisites upgrades redundant airborne takeoff and checks redundant landing", () => {
  const hover = { x: 0, z: 4, alt: 2, yaw: 0 };
  const adjusted = solvePlanPrerequisites([["takeoff", 5], ["w", 2]], hover, []);
  assert.equal(adjusted.steps[0][0], "above");
  assert.equal(adjusted.steps[0][1], 5);

  assert.throws(() => solvePlanPrerequisites([["land", 0]], onPad(), []), /Already landed/);
});

test("live closed-loop supervisor detects newly blocking obstacle and replans mid-flight", () => {
  const state = {
    x: 0,
    z: 2,
    alt: 3,
    yaw: 0,
    angle: 0,
    roll: 0,
    pitch: 0,
    vx: 0,
    vz: -3.5,
    climb: 0,
    rate: 0,
    speed: 3.5,
    armed: true,
    goal: null,
  };
  const queue = [["goto", 0, -14, 3]];
  const dynamicBlocks = [[0, -4, 2, 2, 6]];
  const supervisor = createSupervisor();
  supervisor.begin({ x: 0, z: -14, alt: 3 });

  // Advance timers cleanly through cooldown + 5 Hz check interval.
  let update = null;
  for (let i = 0; i < 6; i++) {
    update = supervisor.tick(state, queue, dynamicBlocks, 0.2);
    if (update) break;
  }
  assert.match(update || "", /Re-routed/);
  assert.ok(queue.length >= 2);

  // Confirm replanned queue finishes cleanly at exact target without crashing.
  const { end } = predict({ ...state, vx: 0, vz: 0, speed: 0 }, queue, dynamicBlocks);
  assert.ok(Math.hypot(end.x - 0, end.z - -14) < 0.15);
});

test("live closed-loop supervisor trims residual wind drift after arrival", () => {
  const supervisor = createSupervisor();
  const target = { x: 10, z: -10, alt: 5 };
  supervisor.begin(target);

  const driftedState = { x: 10.8, z: -9.4, alt: 5 };
  const queue = [];
  const trim = supervisor.verifyCompletion(driftedState, queue);
  assert.match(trim || "", /Trimming/);
  assert.deepEqual(queue, [["goto", 10, -10, 5]]);
});

test("unit conversion integrates cleanly with goal navigation requests", () => {
  const pad = onPad();
  const goal = parseGoalRequest("fly to hangar 1 at 20 feet", pad, SCENE_BLOCKS, []);
  assert.ok(goal);
  const { end } = predict(pad, goal.steps, SCENE_BLOCKS);
  assert.ok(Math.abs(end.alt - 6.096) < 0.05);
});

test("descend only after crossing a roof, even when starting high", () => {
  const start = { ...onPad(), alt: 12, armed: true };
  const roof = [[0, -6, 3, 5, 9]];
  const steps = planLeg(start, { x: 0, z: -18, alt: 2 }, roof);
  assert.equal(steps[0][3], 12);
  assert.deepEqual(steps.at(-1), ["below", 2]);
  for (const wind of [0, 2, 5]) assert.equal(predict(start, steps, roof, { wind }).end.alt, 2);
});

test("unreachable goals, invalid coordinates and exhausted corrections never report success", () => {
  const start = { ...onPad(), alt: 3, armed: true };
  assert.throws(() => planLeg(start, {x:NaN,z:1,alt:3}), /outside/);
  assert.throws(() => planLeg(start, {x:0,z:-10,alt:3}, [[0,-2,60,1,22]]), /No collision-free/);
  const loop = createSupervisor();
  loop.begin({x:4,z:4,alt:3});
  for(let i=0;i<3;i++) assert.match(loop.verifyCompletion(start, []), /Trimming/);
  assert.throws(() => loop.verifyCompletion(start, []), /not reached/);
  loop.begin({x:4,z:4,alt:0});
  assert.throws(() => loop.verifyCompletion(onPad(), []), /not reached/);
});

test("a new obstruction during a relative leg preserves the original endpoint and heading", () => {
  const state = {...onPad(), alt:3, armed:true};
  const steps = [["w", 20], ["d", 2]];
  const keys = new Set();
  const loop = createSupervisor();
  loop.begin(null);
  let rerouted = false;
  for(let i=0; i<120*60 && steps.length; i++){
    const blocks = i>240 ? [[0,-5,2,1,8]] : [];
    if(i%2===0 && loop.tick(state,steps,blocks,1/60)) rerouted = true;
    physics(state,1/120,keys,steps,blocks);
  }
  assert.ok(rerouted);
  assert.equal(steps.length,0);
  assert.ok(Math.hypot(state.x-2,state.z+16)<0.1);
});

test("H1-H4 labels, distant visible buildings, and 'to your left' orbits resolve locally", () => {
  const pose = onPad();
  const h3 = parseGoalRequest("fly to H3", pose, SCENE_BLOCKS);
  assert.equal(h3.label, "Visit Hangar 3");

  const orbitH3 = parseGoalRequest("circle h3", pose, SCENE_BLOCKS);
  assert.equal(orbitH3.label, "Inspect Hangar 3");

  const visible = [
    { block: SCENE_BLOCKS[0], side: "left" },
    { block: SCENE_BLOCKS[2], side: "center" },
  ];
  const distant = parseGoalRequest("fly to the building in the distance", pose, SCENE_BLOCKS, visible);
  assert.equal(distant.label, "Visit Hangar 3");

  const leftOrbit = parseGoalRequest("circle the building to your left", pose, SCENE_BLOCKS, visible);
  assert.equal(leftOrbit.label, "Inspect Hangar 1");
});
