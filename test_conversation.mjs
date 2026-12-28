import assert from "node:assert/strict";
import test from "node:test";
import {
  checkedPlan,
  interpret,
  normalizeSpeech,
  nudge,
  parseFlight,
} from "./static/fpv/conversation.mjs";
import { predict, onPad } from "./static/fpv/dynamics.mjs";

/** Construct a complete validated LLM plan proposal fixture from [action, value] pairs. */
const proposal = (...pairs) => ({
  question: "",
  steps: pairs.map(([action, value]) => ({ action, value })),
});

test("plain English numbers become a verified route and preview never moves the aircraft", () => {
  const plan = checkedPlan(
    proposal(
      ["takeoff", 3],
      ["forward", 5],
      ["hold", 2],
      ["return_home", 0],
      ["land", 0],
    ),
    "Hey, get us up three meters, scoot ahead five, wait two seconds and come home and land.",
  );
  const pad = onPad();
  const { end } = predict(pad, plan, []);
  assert.deepEqual(pad, onPad());
  assert.deepEqual([end.x, end.z, end.alt, end.armed], [0, 4, 0, false]);
});

test("AI cannot add unrequested movement values or omit named actions", () => {
  for (const [reply, text] of [
    [proposal(["climb_by", 2]), "Go a little higher"],
    [proposal(["forward", 7]), "Scoot ahead four meters"],
    [proposal(["yaw_left", 90]), "turn right ninety degrees"],
    [proposal(["land", 0]), "Hold still"],
    [proposal(["takeoff", 3]), "Forward please"],
    [proposal(["takeoff", 3]), "Lift off then land"],
    [proposal(["arm", 0]), "Arm"],
    [proposal(["back", -2]), "back 2"],
    [proposal(["altitude", 22]), "go to 22 m"],
    [proposal(["hold", 4]), "wait 4 then come home"],
  ]) {
    assert.throws(() => checkedPlan(reply, text), text);
  }
});

test("negation, conditions and unsupported controls do not reach inference", async () => {
  for (const text of [
    "don't land",
    "go forward if safe",
    "disable motors",
    "fly 2 kilometers",
    "take off slowly",
  ]) {
    await assert.rejects(
      interpret(text, { altitude: 0 }),
      /please|only|preset|meters/i,
    );
  }
});

test("imperial units work in speech normalization, revisions, and checked plans", async () => {
  assert.equal(
    normalizeSpeech("Scoot ahead ten feet and climb half a yard"),
    "scoot ahead 3.048 meters and climb 0.4572 meters",
  );
  assert.deepEqual(
    checkedPlan(
      proposal(["takeoff", 3.048], ["forward", 1.8288]),
      "Get up ten feet and scoot ahead two yards",
    ),
    [
      ["takeoff", 3.048],
      ["w", 1.8288],
    ],
  );

  const revised = await interpret("actually make that 12 feet", {
    previous: [["takeoff", 2]],
    altitude: 0,
  });
  assert.deepEqual(revised.steps, [["takeoff", 3.6576]]);
});

test("word fractions and turns normalize without turning distances into headings", () => {
  assert.equal(
    normalizeSpeech("Slide right by two and do a half turn"),
    "slide right by 2 and do 180 degree turn",
  );
  assert.deepEqual(
    checkedPlan(
      proposal(["back", 2], ["face", 270], ["hold", 4]),
      "Back up two meters, look west and wait there for four seconds",
    ),
    [
      ["s", 2],
      ["heading", 270],
      ["hold", 4],
    ],
  );
});

test("compound plans defer vague distances to dialogue while standalone nudges still work", () => {
  assert.throws(
    () => parseFlight("take off to two meters then head forward a bit", 0),
    /distance/,
  );
  assert.deepEqual(parseFlight("forward a bit", 2), [["w", 0.5]]);
});

test("the answer to a distance question retains the other movements", async () => {
  const question = await interpret(
    "Lift off to two meters then head forward a bit",
    { altitude: 0 },
  );
  assert.match(question.question, /meters/);

  await assert.rejects(
    interpret("four seconds", { altitude: 0, ...question }),
    /meters/,
  );

  const { steps } = await interpret("three meters", {
    altitude: 0,
    ...question,
  });
  assert.deepEqual(steps, [
    ["takeoff", 2],
    ["w", 3],
  ]);
});

test("local edits preserve unaffected steps and reject ambiguous replacements", async () => {
  const previous = [
    ["takeoff", 2],
    ["hold", 0],
    ["q", 90],
  ];
  const { steps } = await interpret("actually make that four meters", {
    previous,
    altitude: 0,
  });
  assert.deepEqual(steps, [
    ["takeoff", 4],
    ["hold", 0],
    ["q", 90],
  ]);
  assert.equal(previous[0][1], 2);

  await assert.rejects(
    interpret("make that five meters", {
      previous: [...previous, ["w", 2]],
      altitude: 0,
    }),
    /Which step/,
  );
});

test("reordered numbers are rejected", () => {
  assert.throws(
    () =>
      checkedPlan(
        proposal(["climb_by", 5], ["forward", 3]),
        "climb three, then go forward five",
      ),
    /order/,
  );
});

test("spoken directions and relative edits wait for amounts", async () => {
  /** Submit a vague phrase, check clarification unit, then supply the scalar answer. */
  async function answer(text, state, quantity) {
    const clarification = await interpret(text, state);
    assert.equal(clarification.unit, "meters");
    return (await interpret(quantity, { ...state, ...clarification })).steps;
  }

  const previous = await answer("Fly up.", { altitude: 0 }, "three");
  assert.deepEqual(previous, [["takeoff", 3]]);
  assert.deepEqual(await answer("go forward", { altitude: 3 }, "two"), [
    ["w", 2],
  ]);

  for (const [word, qty] of [
    ["more", 4],
    ["less", 2],
  ]) {
    assert.deepEqual(
      await answer(
        word,
        { previous, context: "Draft: takeoff", altitude: 0 },
        "one",
      ),
      [["takeoff", qty]],
    );
  }

  assert.deepEqual(
    await answer(
      "more",
      { previous, context: "Last plan: takeoff", altitude: 3 },
      "one",
    ),
    [["r", 1]],
  );
});

test("hands-free nudges fly small distances and never infer compound moves", () => {
  let aircraft = onPad();
  let last;

  for (const [phrase, alt, z] of [
    ["fly up", 1, 4],
    ["go forward", 1, 3.5],
    ["more", 1, 3],
    ["less", 1, 3.25],
  ]) {
    const move = nudge(phrase, aircraft.alt, last);
    last = move.direction;
    aircraft = predict(aircraft, [move.step], []).end;
    assert.equal(aircraft.alt, alt);
    assert.equal(aircraft.z, z);
  }

  for (const phrase of [
    "don't go forward",
    "fly up three meters",
    "fly up then land",
    "go forward 20",
  ]) {
    assert.equal(nudge(phrase, 1), undefined);
  }
  assert.equal(nudge("down", 0.5).step, undefined);
});

test("unitless chains track altitude and previous direction", () => {
  assert.deepEqual(parseFlight("fly up, go forward, more, less", 0), [
    ["takeoff", 1],
    ["w", 0.5],
    ["w", 0.5],
    ["s", 0.25],
  ]);
  assert.deepEqual(parseFlight("Fly up then land", 0), [
    ["takeoff", 1],
    ["land", 0],
  ]);
});

test("default turns and waits execute in order with landing", () => {
  const start = predict(onPad(), parseFlight("take off", 0), []).end;
  assert.equal(start.alt, 1);

  const steps = parseFlight("Turn right and land", start.alt);
  assert.deepEqual(steps, [
    ["e", 45],
    ["land", 0],
  ]);

  const { end } = predict(start, steps, []);
  assert.deepEqual([end.yaw, end.alt, end.armed], [45, 0, false]);
  assert.deepEqual(parseFlight("turn slightly left and wait", 1), [
    ["q", 15],
    ["hold", 3],
  ]);
  assert.deepEqual(parseFlight("turn left then more then less", 1), [
    ["q", 45],
    ["q", 45],
    ["e", 15],
  ]);
  assert.deepEqual(
    parseFlight("turn right 75 degrees then hover for 4 seconds", 1),
    [
      ["e", 75],
      ["hold", 4],
    ],
  );
});
