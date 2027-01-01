import test from "node:test";
import assert from "node:assert/strict";
import {planGoal} from "./static/fpv/goal-dialogue.mjs";
import {onPad,predict} from "./static/fpv/dynamics.mjs";
import {hangars} from "./static/fpv/hangars.mjs";

const state=onPad();
const scene={state,blocks:hangars,visible:hangars.slice(0,2).map(block=>({block}))};
const actions=(...names)=>names.map(action=>({action,value:0}));
for(const [action,count] of [["orbit_visible",5],["orbit_each_visible",10]]) {
  test(action+" uses only the two buildings in view and completes the return",()=>{
    const plan=planGoal({steps:actions(action,"return_home","land")},scene);
    assert.equal(plan.steps.filter(s=>s[0]==="inspect").length,count);
    assert.doesNotMatch(plan.summary,/Hangar [34]/);
    assert.equal(predict(state,plan.steps,hangars).end.alt,0);
  });
}
test("empty frame and out-of-bounds orbit require clarification",()=>{
  assert.ok(planGoal({steps:actions("orbit_visible")},{...scene,visible:[]}).question);
  assert.ok(planGoal({steps:actions("orbit_all")},scene).question);
});
test("live preview requires user measurements",()=>{
  const data={steps:actions("orbit_area"),geometry:[10,12,5,6]};
  const options={state,live:true};
  assert.ok(planGoal(data,options).question);
  const plan=planGoal(data,{...options,words:"10 meters east, 12 north, 5 wide, 6 deep"});
  assert.deepEqual(plan.steps.find(s=>s[0]==="inspect").slice(4),[state.x+10,state.z-12]);
  predict(state,plan.steps,[]);
});
test("a reviewed height answer produces only vertical movement",()=>{
  const plan=planGoal({steps:[{action:"takeoff",value:3}]},
    {...scene,current:"three meters",prior:"way up"});
  assert.deepEqual(plan.steps,[["takeoff",3]]);
  const {end}=predict(state,plan.steps,hangars);
  assert.equal(end.x,state.x);
  assert.equal(end.z,state.z);
  assert.equal(end.alt,3);
});
test("reviewed commands still reject invented numeric distances",()=>{
  assert.throws(()=>planGoal({steps:[{action:"forward",value:8}]},
    {...scene,words:"a short distance"}),/verify/);
});

import {flightGoal} from "./static/fpv/goal-dialogue.mjs";
function script(t,answers){
  const calls=[];
  t.mock.method(globalThis,"fetch",async(url,request)=>{
    assert.equal(url,"/api/simulation/interpret");
    const body=JSON.parse(request.body);
    calls.push(JSON.parse(body.context));
    const result=answers.shift();
    assert.ok(result);
    return {ok:true,json:async()=>result};
  });
  return calls;
}
test("correction after execution is reviewed and recall never repeats motion",async t=>{
 const calls=script(t,[{fresh:true,steps:[{action:"forward",value:5}]},
   {dialogue:"recall"},{resolved:"move forward eight meters",steps:[{action:"forward",value:8}]},
   {dialogue:"cancel"}]);
 const pose={...state,alt:2};
 const first=await flightGoal("move forward five meters",{state:pose});
 const memory={...first.dialogue,executed:true};
 const recall=await flightGoal("what did I ask?",{state:pose,memory});
 assert.equal(recall.steps,undefined);
 assert.match(recall.reply,/five/);
 const changed=await flightGoal("eight instead",{state:first.forecast.end,memory:recall.memory});
 assert.equal(changed.reviewChange,true);
 assert.deepEqual(changed.steps,[["w",8]]);
 assert.equal(calls[2].perception.quantified,true);
 const stopped=await flightGoal("never mind",{state:pose,memory:changed.dialogue});
 assert.equal(stopped.cleared,true);
 assert.equal(stopped.memory,undefined);
});
test("a target clarification binds to the original frame and a replacement discards it",async t=>{
 script(t,[{fresh:true,question:"Which building?"},{resolved:"circle left",sceneTasks:[{op:"orbit",ranks:["left"]}]},
   {fresh:true,steps:[{action:"yaw_right",value:45}]}]);
 const visible=[{block:hangars[1],side:"left"}];
 const ask=await flightGoal("circle a building",{...scene,visible});
 const pose={...state,alt:4};
 const route=await flightGoal("the left one",{...scene,state:pose,visible:[],memory:ask.memory});
 assert.match(route.notes.join(" "),/Hangar 2/);
 const changed=await flightGoal("turn right instead",{state:pose,memory:ask.memory});
 assert.deepEqual(changed.steps,[["e",45]]);
 assert.equal(changed.dialogue.history.length,1);
 assert.doesNotMatch(JSON.stringify(changed.dialogue.history),/building/);
});

test("nudge stays fast after prior executed turns unless pending", async t => {
  t.mock.method(globalThis, "fetch", async () => {
    throw Error("fetch should not be called for standalone nudges");
  });
  const memory = { pending: false, frame: [], history: [{ user: "turn left", assistant: "Yaw left 45°" }] };
  const result = await flightGoal("fly up", { state, memory });
  assert.deepEqual(result.steps, [["takeoff", 1]]);
});

test("Quad-X motor synthesis simulates real physics and refines failed attempts via predict feedback", async t => {
  const payloads = [];
  t.mock.method(globalThis, "fetch", async (_url, request) => {
    const body = JSON.parse(request.body);
    payloads.push(body);
    if (payloads.length === 1) {
      return {
        ok: true,
        json: async () => ({
          fresh: true,
          reasoning: "Under-rotated backflip attempt",
          steps: [
            { action: "motors", value: [92, 92, 8, 8, 0.52] },
            { action: "stabilize", value: 0.9 },
          ],
          geometry: [],
          reverse: false,
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        fresh: true,
        reasoning: "Boosted pitch duration to complete 360 degree backflip",
        steps: [
          { action: "motors", value: [92, 92, 8, 8, 0.68] },
          { action: "stabilize", value: 0.9 },
        ],
        geometry: [],
        reverse: false,
      }),
    };
  });

  const pose = { ...state, alt: 4 };
  const updates = [];
  const result = await flightGoal("do a backflip", {
    state: pose,
    snapshot: "ZmFrZQ==",
    onProgress: (msg) => updates.push(msg),
  });
  assert.equal(payloads.length, 2);
  assert.equal(payloads[0].image, "ZmFrZQ==");
  assert.match(payloads[1].feedback, /Unrecoverable attitude/);
  assert.ok(updates.some((u) => /Refining maneuver/.test(u)));
  assert.equal(result.steps[0][0], "motors");
  assert.equal(result.steps[1][0], "stabilize");
  assert.match(result.summary, /backflip/i);
  assert.ok(result.forecast.end.alt > 1);
  assert.equal(Math.round(result.forecast.end.pitch), 0);
});

import { skillLibrary } from "./static/fpv/skill-memory.mjs";
test("learned skills execute immediately after first verification and re-adapt if blocked", async t => {
  let fetches = 0;
  t.mock.method(globalThis, "fetch", async (_url, req) => {
    fetches++;
    const body = JSON.parse(req.body);
    return {
      ok: true,
      json: async () => ({
        fresh: true,
        reasoning: "Quaternion barrel roll",
        steps: body.feedback
          ? [
              { action: "climb_by", value: 3 },
              { action: "motors", value: [92, 8, 8, 92, 0.68] },
              { action: "stabilize", value: 0.9 },
            ]
          : [
              { action: "motors", value: [92, 8, 8, 92, 0.68] },
              { action: "stabilize", value: 0.9 },
            ],
        geometry: [],
        reverse: false,
      }),
    };
  });
  const skills = skillLibrary();
  const pose = { ...state, alt: 5 };
  const first = await flightGoal("do a barrel roll", { state: pose, skills });
  assert.equal(fetches, 1);
  assert.equal(first.learned, undefined);

  const second = await flightGoal("please barrel roll!", { state: pose, skills });
  assert.equal(fetches, 1);
  assert.equal(second.learned, true);
  assert.equal(Math.round(second.forecast.end.roll), 0);

  // If current pose/obstacle invalidates the cached skill, fall back to the model cleanly.
  const third = await flightGoal("barrel roll", {
    state: { ...state, alt: 2.5 },
    blocks: [[0, 4, 1, 1, 4]],
    skills,
  });
  assert.ok(fetches >= 2);
  assert.equal(third.learned, undefined);

  // Skill editor operations: rename, export/import, and delete.
  assert.equal(skills.rename("barrel roll", "fast roll"), true);
  const exported = skills.exportJson();
  assert.equal(skills.remove("fast roll"), true);
  assert.equal(skills.list().length, 0);
  assert.equal(skills.importJson(exported), 1);
  assert.ok(skills.find("fast roll"));
  assert.equal(skills.remove("fast roll"), true);
});

test("composable chaining combines route visit, motor flip, return home, and land", () => {
  const plan = planGoal({
    reasoning: "Visit Hangar 3, do a backflip, then return home and land",
    steps: [
      { action: "visit_hangar", value: 3 },
      { action: "motors", value: [92, 92, 8, 8, 0.68] },
      { action: "stabilize", value: 0.9 },
      { action: "return_home", value: 0 },
      { action: "land", value: 0 },
    ],
  }, { state: onPad(), blocks: hangars });
  assert.ok(plan.steps.some(([k]) => k === "goto"));
  assert.ok(plan.steps.some(([k]) => k === "motors"));
  assert.equal(plan.steps.at(-1)[0], "land");
  const sim = predict(onPad(), plan.steps, hangars);
  assert.equal(sim.end.alt, 0);
  assert.ok(sim.path.every((pt) => Number.isFinite(pt.alt)));
});

test("streaming SSE endpoint emits live reasoning progress before final result", async t => {
  const sse = [
    'event: reasoning\ndata: {"reasoning":"Planning Hangar 2 visit"}\n\n',
    'event: result\ndata: {"fresh":true,"reasoning":"Planning Hangar 2 visit","steps":[{"action":"visit_hangar","value":2}],"geometry":[],"reverse":false}\n\n',
  ];
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url, "/api/simulation/interpret/stream");
    const encoder = new TextEncoder();
    return {
      ok: true,
      headers: new Headers({ "content-type": "text/event-stream" }),
      body: new ReadableStream({
        start(ctrl) {
          for (const chunk of sse) ctrl.enqueue(encoder.encode(chunk));
          ctrl.close();
        },
      }),
    };
  });
  const streamed = [];
  const res = await flightGoal("visit hangar 2", {
    state: onPad(),
    blocks: hangars,
    stream: true,
    onProgress: (m) => streamed.push(m),
  });
  assert.deepEqual(streamed, ["Planning Hangar 2 visit"]);
  assert.match(res.reasoning, /Hangar 2/);
});

test("skill updates finish in order even when the first upload is delayed", async t => {
  t.mock.method(globalThis, "fetch", async (_, request) => {
    const items = JSON.parse(request.body).skills;
    if (items.length) await new Promise(resolve => setTimeout(resolve, 20));
    uploads.push(items.length);
    return {ok:true};
  });
  const uploads = [];
  const original = globalThis.location;
  globalThis.location = {origin:"http://127.0.0.1"};
  t.after(() => {globalThis.location = original});
  const {skillLibrary} = await import("./static/fpv/skill-memory.mjs");
  const skills = skillLibrary({getItem:()=>null, setItem(){}, removeItem(){}});
  skills.save("reverse offset", [{action:"offset",value:[0,0,-2]}], "back");
  skills.clear();
  await skills.flush();
  assert.deepEqual(uploads,[1,0]);
});
