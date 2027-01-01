import test from "node:test";
import assert from "node:assert/strict";
import {sessionMemory} from "./static/fpv/session-memory.mjs";
import {flightGoal} from "./static/fpv/goal-dialogue.mjs";
import {onPad} from "./static/fpv/dynamics.mjs";

test("bounded history retains opening request and recent turns, without reusing IDs",()=>{
 const log=sessionMemory();
 for(let i=1;i<=55;i++) log.add("turn "+i,"ack "+i);
 assert.equal(log.index().length,32);
 assert.equal(log.index()[0][0],1);
 assert.equal(log.index()[1][0],25);
 assert.match(log.recall(1),/ack 1/);
 assert.match(log.recall(55),/ack 55/);
 assert.match(log.recall(3),/can't identify/);
 log.clear();
 assert.deepEqual(log.index(),[]);
});
test("archive recall cannot execute a stored instruction or erase a pending goal",async t=>{
 const journal=sessionMemory(),memory={pending:true,history:[{user:"orbit",assistant:"Which one?"}]};
 journal.add("turn left","yaw 45","voice");
 for(let i=0;i<31;i++) journal.add("A very long detail ".repeat(20),"x".repeat(400));
 t.mock.method(globalThis,"fetch",async(url,options)=>{
   const ctx=JSON.parse(JSON.parse(options.body).context);
   assert.equal(ctx.archive.length,32);
   assert.ok(options.body.length<10000);
   return {ok:true,json:async()=>({dialogue:"recall",id:1,steps:[{action:"land",value:0}]})};
 });
 const r=await flightGoal("what came first?",{state:onPad(),journal,memory});
 assert.equal(r.memory,memory);
 assert.match(r.reply,/yaw 45/);
 assert.equal(r.steps,undefined);
});

test("durable text survives reopening without transferring simulator authority",()=>{
 const records=new Map();
 const storage={getItem:k=>records.get(k),setItem:(k,v)=>records.set(k,v),removeItem:k=>records.delete(k)};
 const sim=sessionMemory("simulation",storage),bench=sessionMemory("flight",storage);
 sim.add("preview climb","Awaiting approval","preview");
 bench.add("where are we?","No GPS");
 const opened=sessionMemory("simulation",storage);
 assert.deepEqual(opened.index(),[[1,"preview","preview climb"]]);
 assert.match(opened.recall(1),/Awaiting approval/);
 assert.deepEqual(bench.index(),[[1,"goal","where are we?"]]);
 opened.clear();
 assert.deepEqual(sim.index(),[]);
 assert.equal(bench.index().length,1);
});
test("unavailable browser storage keeps the conversation in RAM",()=>{
 const log=sessionMemory("simulation",{getItem(){throw Error("blocked")}});
 log.add("hello","hi");
 assert.equal(log.persistent,false);
 assert.match(log.recall(1),/hello/);
});
