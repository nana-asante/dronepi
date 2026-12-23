import test from "node:test";
import assert from "node:assert/strict";
import { physics, predict, brake, onPad } from "./static/fpv/dynamics.mjs";
import { parse } from "./static/fpv/pilot.mjs";

/** Build a hovering aircraft fixture 3 m above launch facing north. */
function createHoverState() {
  return { alt: 3, x: 0, z: 4, roll: 0, pitch: 0, yaw: 0, climb: 0 };
}

test("speech and compounds", () => {
  assert.deepEqual(
    parse("Please turn right 30 degrees then fly forward two meters."),
    [
      ["e", 30],
      ["w", 2],
    ],
  );
  assert.deepEqual(parse("Take off to 5 m, hover and land"), [
    ["takeoff", 5],
    ["hold", 3],
    ["land", 0],
  ]);
});

test("reject the entire instruction on ambiguity or limits", () => {
  for (const text of [
    "fly forward 2 meters then arm",
    "turn right -20",
    "go up 99 m",
    "take off to 100 feet",
    "go forward 200 feet",
    "fly forward 20-5 feet",
    "go left feet",
    "turn left 400 degrees",
    "land now or fly",
  ]) {
    assert.throws(() => parse(text));
  }
});

test("imperial distances convert cleanly to meters", () => {
  assert.deepEqual(
    parse(
      "take off to 10 feet, go left 3 feet, fly forward 2 yards, climb 12 inches, then fly a 10-foot square",
    ),
    [
      ["takeoff", 3.048],
      ["a", 0.9144],
      ["w", 1.8288],
      ["r", 0.3048],
      ["w", 3.048],
      ["e", 90],
      ["w", 3.048],
      ["e", 90],
      ["w", 3.048],
      ["e", 90],
      ["w", 3.048],
      ["e", 90],
    ],
  );
  assert.deepEqual(
    parse("climb 5 feet 6 inches, move half a foot right, go 6in back"),
    [
      ["r", 1.6764],
      ["d", 0.1524],
      ["s", 0.1524],
    ],
  );
});

test("compound from simulator screenshot", () => {
  const initial = createHoverState();
  const plan = parse(
    "fly forward 3 meters, fly backwards 6 meters, then spin 180 degrees and fly up 6 meters",
  );
  const { end } = predict(initial, plan, []);
  assert.deepEqual([end.x, end.z, end.yaw, end.alt], [0, 7, 180, 9]);
  assert.deepEqual(initial, createHoverState());
});

test("return, wait and land", () => {
  const { end } = predict(
    createHoverState(),
    parse("fly 2 meters forward, wait 3 seconds then return home and land"),
    [],
  );
  assert.deepEqual([end.z, end.alt], [4, 0]);
});

test("reject an obstructed path, ground movement or an unreachable altitude before running", () => {
  assert.throws(
    () => predict(createHoverState(), parse("forward 6m"), [[0, 1, 1, 1, 5]]),
    /Obstacle/,
  );
  assert.throws(
    () => predict(createHoverState(), parse("land then go forward 3m"), []),
    /Grounded/,
  );
  assert.throws(() => predict(createHoverState(), parse("climb 19m"), []), /Target/);
});

test("assisted builds up speed and brakes progressively, bank coasts", () => {
  for (const bank of [true, false]) {
    const state = createHoverState();
    for (let i = 0; i < 120; i++) physics(state, 1 / 120, new Set("w"), [], [], { bank });
    assert.ok(state.speed > 0 && state.speed < 5);

    const zAfterCruise = state.z;
    for (let i = 0; i < 360; i++) physics(state, 1 / 120, new Set(), [], [], { bank });
    assert.ok(state.z < zAfterCruise);
    assert.ok(bank ? state.speed > 0.5 : state.speed < 0.05);
  }
});

test("relative, absolute and compass commands use separate reference frames", () => {
  const { end } = predict(
    createHoverState(),
    parse(
      "climb to seven meters, descend by two meters, face east then fly north three meters",
    ),
    [],
  );
  assert.equal(end.alt, 5);
  assert.equal(end.yaw, 90);
  assert.equal(end.z, 1);
  assert.equal(end.x, 0);
  assert.throws(() => predict(createHoverState(), parse("climb to 1 meter"), []), /above/);
});

test("word numbers, metric decimals, degrees and punctuation", () => {
  assert.deepEqual(
    parse(
      "Could you please move forward three and a half metres. Spin counter-clockwise by forty-five degrees; wait for 2 seconds, then head back .5m?",
    ),
    [
      ["w", 3.5],
      ["q", 45],
      ["hold", 2],
      ["s", 0.5],
    ],
  );
  assert.deepEqual(
    parse("turn one hundred and eighty degrees left\nmove two point five meters ahead"),
    [
      ["q", 180],
      ["w", 2.5],
    ],
  );
  assert.deepEqual(parse("takeoff to 5m and fly up half a meter"), [
    ["takeoff", 5],
    ["r", 0.5],
  ]);
});

test("closed square returns to its starting pose", () => {
  const { end } = predict(
    createHoverState(),
    parse("fly a 3 meter square counterclockwise"),
    [],
  );
  assert.ok(Math.abs(end.x) < 1e-6);
  assert.ok(Math.abs(end.z - 4) < 1e-6);
  assert.equal(end.yaw, 0);
});

test("ambiguous values and partial or negative instructions fail closed", () => {
  for (const text of [
    "",
    "fly forward 20-5 m",
    "turn left 30 right",
    "hover for 70 seconds",
    "do not land",
    "forward 1m then",
    "up 2, stop the motors",
    "land if safe",
    Array(13).fill("left 1m").join(", "),
  ]) {
    assert.throws(() => parse(text), text);
  }
  assert.throws(() => parse("fly forward 1m, land if safe"), /Step 2/);
});

test("invalid square sides report the offending step like other commands", () => {
  assert.throws(
    () => parse("hover, fly a 51 meter square"),
    /Step 2.*50 meters/,
  );
});

test("a new session is stationary and disarmed even in wind with keys held", () => {
  const pad = onPad();
  for (let i = 0; i < 240; i++) physics(pad, 1 / 120, new Set("wre"), [], [], { wind: 5 });
  assert.deepEqual(
    [pad.alt, pad.throttle, pad.speed, pad.yaw, pad.x, pad.z, pad.armed],
    [0, 0, 0, 0, 0, 4, false],
  );

  for (const text of [
    "fly forward 3m",
    "climb 2m",
    "turn right 90 degrees",
    "go to 4m",
  ]) {
    assert.throws(() => predict(pad, parse(text), []), /Grounded/);
  }
});

test("takeoff preview leaves the pad untouched, then execution spools up before climbing", () => {
  const state = onPad();
  const plan = parse("take off to 2m");
  const { end } = predict(state, plan, []);
  assert.equal(end.alt, 2);
  assert.deepEqual(state, onPad());

  for (let i = 0; i < 60; i++) physics(state, 1 / 120, new Set(), plan, []);
  assert.equal(state.alt, 0);
  assert.equal(state.armed, true);

  brake(state);
  assert.equal(state.armed, false);
  assert.equal(state.throttle, 0);
});

test("landing cuts throttle and stays grounded until a new takeoff", () => {
  const { end } = predict(onPad(), parse("take off to 1m then land"), []);
  assert.deepEqual(
    [end.alt, end.climb, end.throttle, end.armed],
    [0, 0, 0, false],
  );
  assert.equal(predict(end, parse("take off to 2m"), []).end.alt, 2);
});
