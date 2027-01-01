import test from "node:test";
import assert from "node:assert/strict";
import {onPad,predict} from "./static/fpv/dynamics.mjs";
import {sceneTracker,rankedView,planScene,resolveRecentBuilding} from "./static/fpv/perception.mjs";
import {resolveGoalCommand,bearingDegrees,discoverBuildings,standoffPointForBuilding} from "./static/fpv/agent.mjs";
import {liveScene} from "./static/fpv/live-scene.mjs";
import {flightGoal} from "./static/fpv/goal-dialogue.mjs";
import {hangars} from "./static/fpv/hangars.mjs";

const state={...onPad(),x:-22.5,z:5.5,alt:12,yaw:38};
const blocks=[...hangars,[-11.946,-19.24,1,1,4.33]];
const visible=[blocks[3],blocks[0],blocks[1]].map((block,i)=>({block,side:["center","center","left"][i]}));
const view=rankedView(state,blocks,visible);
const tasks=[{op:"gap",ranks:[1,2]},{op:"orbit",ranks:[3]}];

test("rank by distance rather than screen coverage, remember and expire out-of-frame IDs",()=>{
 const tracker=sceneTracker();
 assert.deepEqual(tracker.update(state,blocks,visible,0).map(b=>b.index),[1,2,4]);
 tracker.update(state,blocks,visible.slice(1),1000);
 assert.deepEqual(tracker.recent().map(b=>b.index),[4]);
 tracker.update(state,blocks,[],32000);
 assert.deepEqual(tracker.recent(),[]);
});
test("screenshot geometry clears the tree and returns an alternative for the outlying hangar",()=>{
 const result=planScene(tasks,state,blocks,view);
 assert.match(result.alternative,/Hangar 4.*boundary/);
 assert.ok(result.steps.some(s=>s[0]==="goto" && s[2]===-20 && s[3]>5.23 && s[3]<7));
 predict(state,result.steps,blocks);
});
test("a reachable third building gets its own complete loop then a return",()=>{
 const local=blocks.slice(0,3);
 const sightings=rankedView(state,local,local.map(block=>({block})));
 const result=planScene([...tasks,{op:"home",ranks:[]}],state,local,sightings);
 assert.equal(result.steps.filter(s=>s[0]==="inspect").length,5);
 const end=predict(state,result.steps,local).end;
 assert.equal(end.x,0);assert.equal(end.z,4);
});
test("missing subjects, crowded sides and impenetrable gaps do not produce partial routes",()=>{
 assert.throws(()=>planScene(tasks,state,blocks,view.slice(0,2)),/reference/);
 assert.throws(()=>planScene([{op:"behind",ranks:["center"]}],state,blocks,view),/reference/);
 assert.throws(()=>planScene(tasks,state,[...blocks,[-12,-20,1,1,10]],view),/obstructed/);
});
test("camera monitoring has one in-flight sample and rejects stale data even after reconnection",async()=>{
 let now=1000,calls=0,finish;
 const camera={naturalWidth:640,hidden:false,dataset:{frameAt:"1000"}};
 const live=liveScene({camera,now:()=>now,read:()=>new Promise(r=>{calls++;finish=r;})});
 live.update(true);live.update(true);
 assert.equal(calls,1);
 now=5000;assert.equal(live.update(true).stale,true);
 camera.dataset.frameAt="5000";
 finish({description:"old"});await live.forGoal();
 assert.equal(live.snapshot(),undefined);
 const next=live.sample();finish({description:"new"});await next;
 assert.equal(live.snapshot().description,"new");
 camera.hidden=true;
 assert.equal(live.snapshot(),undefined);
});
test("unmeasured live camera cannot seed a simulated building route",async t=>{
 t.mock.method(globalThis,"fetch",async()=>({ok:true,json:async()=>({sceneTasks:tasks,fresh:true})}));
 const result=await flightGoal("move through the buildings",{state,live:true,
   observation:{at:Date.now(),fresh:()=>true,description:"Hangars on the left"}});
 assert.match(result.question,/Hangars on the left/);assert.equal(result.steps,undefined);
});

test("a frame still decoding does not start a blank capture",async()=>{
 const camera={naturalWidth:640,hidden:false,complete:false,dataset:{frameAt:"1000"}};
 let calls=0;
 const live=liveScene({camera,now:()=>1000,read:async()=>{calls++;return {description:"river"};}});
 live.update(true);
 assert.equal(calls,0);
 camera.complete=true;
 await live.sample();
 assert.equal(live.snapshot().description,"river");
});
test("live scene replies include current region evidence without authorizing a route",async t=>{
 t.mock.method(globalThis,"fetch",async()=>({ok:true,json:async()=>({sceneTasks:[{op:"describe",ranks:["all"]}],fresh:true})}));
 const result=await flightGoal("what is closest?",{state,live:true,
   observation:{at:Date.now()-17000,fresh:()=>true,description:"obsolete",spatial:()=>"T3 left"}});
 assert.match(result.reply,/T3 left/);
 assert.doesNotMatch(result.reply,/obsolete/);
 assert.equal(result.steps,undefined);
});
test("camera left selects only the left building after flying 20 meters",()=>{
 const pose={...onPad(),alt:1,x:0,z:-16};
 const seen=rankedView(pose,blocks,[{block:blocks[1],side:"left"},{block:blocks[3],side:"right"}]);
 const route=planScene([{op:"orbit",ranks:["left"]}],pose,blocks,seen);
 assert.deepEqual(route.notes,["orbit · Hangar 2"]);
 predict(pose,route.steps,blocks);
});

test("pose-aware landmark memory updates behind bearing after turning around",()=>{
 const tracker=sceneTracker();
 const [h1]=discoverBuildings(blocks);
 const facingYaw=bearingDegrees(0,0,h1.cx,h1.cz);
 const h1Pose={...onPad(),x:0,z:0,alt:8,yaw:facingYaw};
 tracker.update(h1Pose,blocks,[{block:h1.block,side:"center"}],0);
 const turned={...h1Pose,yaw:(facingYaw+180)%360};
 tracker.update(turned,blocks,[],1500);
 const recent=tracker.recent(turned);
 assert.equal(recent[0].index,1);
 assert.equal(recent[0].relativeSide,"behind");
 const hit=resolveRecentBuilding(recent,"the hangar behind me");
 assert.equal(hit.index,1);
 const plan=resolveGoalCommand("go back to the hangar behind me",turned,blocks,[],null,{recent});
 const expectedStandoff=standoffPointForBuilding(turned,h1,8,blocks);
 assert.ok(plan?.steps?.some((s)=>s[0]==="goto"));
 assert.ok(Math.hypot(plan.target.x-expectedStandoff.x,plan.target.z-expectedStandoff.z)<0.01);
});
