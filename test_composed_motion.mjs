import test from "node:test";
import assert from "node:assert/strict";
import {onPad,physics,predict,createWindEstimator} from "./static/fpv/dynamics.mjs";
import {tiltDegrees} from "./static/fpv/motion.mjs";
import {planGoal} from "./static/fpv/goal-dialogue.mjs";
import {createShadowSession} from "./static/fpv/flight-preview.mjs";
import {dialogue} from "./static/fpv/dialogue.js";
const rotate=value=>({action:"rotate",value});
const offset=value=>({action:"offset",value});
const plan=(steps,state=onPad())=>planGoal({steps},{state}).steps;
for(const vector of [[360,0,0],[-360,0,0],[0,360,0],[0,-360,0],[360,0,90],[360,360,0]]){
 test("rehearse and recover "+vector,()=>{
  const s=onPad(), queue=plan([rotate(vector)]);
  let peak=0,angle=0;
  for(let i=0;i<3600 && queue.length;i++){
    physics(s,1/120,new Set(),queue,[]);
    peak=Math.max(peak,s.alt);
    angle=Math.max(angle,Math.abs(s.pitch),Math.abs(s.roll));
    assert.ok(s.throttle>=0 && s.throttle<=100);
  }
  assert.equal(queue.length,0);
  assert.ok(peak>3.2 && angle>350);
  assert.equal(s.alt,3);
  assert.equal(s.yaw,vector[2]);
  assert.equal(s.climb,0);
  assert.equal(s.pitch,0);
  assert.equal(s.roll,0);
 });
}
test("composed shape closes after heading changes",()=>{
 const side=offset([0,0,4]),turn=rotate([0,0,120]);
 const end=predict(onPad(),plan([side,turn,side,turn,side]),[]).end;
 assert.ok(Math.hypot(end.x,end.z-4)<.01);
});
test("reject invalid attitude, ceiling, and obstacle",()=>{
 assert.throws(()=>plan([rotate([180,0,0])]),/upright/);
 assert.throws(()=>plan([rotate([360,0,0])],{...onPad(),alt:19.8}),/overhead/);
 assert.throws(()=>predict({...onPad(),alt:3},[["rotate",[360,0,0]]],[[0,4,1,1,5]]),/clearance/);
});
test("shadow mode uses the same predicted recovery",()=>{
 const steps=plan([rotate([0,360,0]),{action:"land",value:0}]);
 const session=createShadowSession({steps,startPoint:{x:0,z:4,yaw:0}});
 let angle=0;
 for(let i=0;i<600 && session.snapshot().running;i++)angle=Math.max(angle,session.tick(.05).roll);
 assert.ok(angle>350);
 assert.equal(session.snapshot().alt,0);
});

import {flightGoal} from "./static/fpv/goal-dialogue.mjs";
import {draft} from "./static/fpv/flight-preview.mjs";
test("same short and follow-up movements on both tabs",async()=>{
 for(const [text,last] of [["fly up",undefined],["more","r"]]){
  const sim=await flightGoal(text,{state:onPad(),last});
  const live=await draft(text,{modelGoal:true,last,z:4});
  assert.deepEqual(live.previous,sim.steps);
  assert.equal(live.seconds,sim.forecast.seconds);
 }
});
test("both tabs discard a pending route for a fresh turn",async t=>{
 const memory={pending:true,frame:[],history:[{user:"do a backflip",assistant:"do a backflip?"}]};
 t.mock.method(globalThis,"fetch",async (url,options)=>{
   assert.equal(url,"/api/simulation/interpret");
   assert.equal(JSON.parse(options.body).text,"turn left instead");
   return {ok:true,json:async()=>({fresh:true,steps:[rotate([0,0,-45])]})};
 });
 const sim=await flightGoal("turn left instead",{state:onPad(),memory});
 const live=await draft("turn left instead",{modelGoal:true,z:4,memory});
 assert.deepEqual(live.previous,sim.steps);
 assert.equal(sim.forecast.end.yaw,315);
 assert.equal(sim.memory,undefined);
 assert.equal(live.memory,undefined);
});
test("closed path must actually close",()=>{
 assert.throws(()=>planGoal({steps:[offset([0,0,4]),rotate([0,0,45]),offset([0,0,4])],closed_path:true},{state:onPad()}),/does not close/);
});
test("both tabs use identical motion and recovery steps",async t=>{
 t.mock.method(globalThis,"fetch",async url=>{
   assert.equal(url,"/api/simulation/interpret");
   return {ok:true,json:async()=>({fresh:true,steps:[rotate([360,0,0])]})};
 });
 const sim=await flightGoal("rotate",{state:onPad()});
 const live=await draft("rotate",{modelGoal:true,z:4});
 assert.deepEqual(live.previous,sim.steps);
 assert.equal(sim.forecast.seconds,live.seconds);
});

test("quaternion motor physics stays gimbal-lock free across combined 3D rotations", () => {
  const s = { ...onPad(), alt: 6 };
  const queue = [["motors", [95, 70, 5, 30, 0.85]], ["stabilize", 0.9]];
  let sawQuat = false;
  let maxTilt = 0;
  for (let i = 0; i < 600 && queue.length; i++) {
    physics(s, 1 / 120, new Set(), queue, []);
    if (s.quat) sawQuat = true;
    maxTilt = Math.max(maxTilt, tiltDegrees(s));
    assert.ok([s.x, s.z, s.alt, s.pitch, s.roll, s.yaw].every(Number.isFinite));
  }
  assert.ok(sawQuat && maxTilt > 165);
  assert.equal(queue.length, 0);
  assert.equal(s.quat, null);
  assert.equal(s.pitch, 0);
  assert.equal(s.roll, 0);
});

test("ground effect boosts near-pad lift and reduces low-altitude hover throttle", () => {
  const low = { ...onPad(), alt: 0.3 };
  const high = { ...onPad(), alt: 4.0 };
  const qLow = [["motors", [46, 46, 46, 46, 0.2]]];
  const qHigh = [["motors", [46, 46, 46, 46, 0.2]]];
  for (let i = 0; i < 24 && qLow.length; i++) physics(low, 1 / 120, new Set(), qLow, []);
  for (let i = 0; i < 24 && qHigh.length; i++) physics(high, 1 / 120, new Set(), qHigh, []);
  assert.ok(low.climb > high.climb);
});

test("online wind estimator recovers crosswind vector from hover tilt residual", () => {
  const s = { ...onPad(), alt: 4 };
  const est = createWindEstimator();
  const empty = new Set();
  for (let i = 0; i < 600; i++) {
    physics(s, 1 / 120, empty, [], [], { wind: 5 });
    est.update(s, 1 / 120);
  }
  const reading = est.read();
  assert.ok(Math.abs(reading.wx - 5) < 0.8, `expected wx ~5, got ${reading.wx}`);
  assert.ok(Math.abs(reading.wz) < 0.4, `expected wz ~0, got ${reading.wz}`);
  assert.ok(Math.abs(reading.speed - 5) < 0.8, `expected speed ~5, got ${reading.speed}`);
});

test("dialogue supports explicit and voice barge-in interruption of active TTS", async () => {
  const prevWindow = globalThis.window;
  const prevUtterance = globalThis.SpeechSynthesisUtterance;
  let canceled = 0;
  let spoken = [];
  class MockRec {
    start() {}
    abort() {}
  }
  class MockUtterance {
    constructor(text) { this.text = text; }
  }
  globalThis.SpeechSynthesisUtterance = MockUtterance;
  globalThis.window = {
    location: { hostname: "example.com" },
    SpeechRecognition: MockRec,
    SpeechSynthesisUtterance: MockUtterance,
    speechSynthesis: {
      speak(u) { spoken.push(u.text); },
      cancel() { canceled++; },
    },
  };
  try {
    const attrs = {};
    const btn = { textContent: "", setAttribute(k, v) { attrs[k] = v; } };
    const calls = [];
    const chat = dialogue(btn, async (t) => { calls.push(t); return "Barge reply"; }, () => {}, { bargeIn: true });
    chat.open("Long spoken status report");
    assert.equal(chat.speaking, true);
    await chat.bargeIn("cancel and fly home");
    assert.equal(canceled, 1);
    assert.deepEqual(calls, ["cancel and fly home"]);
    assert.equal(spoken.at(-1), "Barge reply");
    chat.close();
  } finally {
    globalThis.window = prevWindow;
    globalThis.SpeechSynthesisUtterance = prevUtterance;
  }
});
