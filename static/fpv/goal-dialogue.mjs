import {rankedView,planScene,describeView} from "./perception.mjs";
import {rotationHeight} from "./motion.mjs";
// The model chooses goals, never controller commands. Geometry and path checks stay local.
import {discoverBuildings, planBuildingOrbit, planLeg, buildTargetGoalPlan,
  standoffPointForBuilding, solvePlanPrerequisites} from "./agent.mjs";
import {compileGoal, normalizeSpeech, planText, nudge} from "./conversation.mjs";
import {launch, horizontalLimit} from "./navigation.mjs";
import {predict} from "./dynamics.mjs";

const orbitTools = new Set(["orbit_visible","orbit_each_visible","orbit_all","orbit_each_all","orbit_hangar","orbit_area"]);
const areaQuestion = "I need measured bounds for a preview. How far east and north is the group’s center, and how wide and deep is it in meters?";

function enclosing(items) {
  const left = Math.min(...items.map(b => b.cx-b.halfW));
  const right = Math.max(...items.map(b => b.cx+b.halfW));
  const near = Math.min(...items.map(b => b.cz-b.halfD));
  const far = Math.max(...items.map(b => b.cz+b.halfD));
  return {cx:(left+right)/2, cz:(near+far)/2, halfW:(right-left)/2, halfD:(far-near)/2,
    label: items.map(b => b.label).join(", ")};
}

function verifiedNumbers(geometry, history) {
  const spoken = normalizeSpeech(history).match(/-?\d+(?:\.\d+)?/g)?.map(Number) || [];
  return geometry.every(n => {
    const i = spoken.indexOf(n);
    if (i < 0) return false;
    spoken.splice(i,1);
    return true;
  });
}

// Compile relative motion in the current heading frame. Rehearse each leg on
// a detached state so the next one starts at the actual predicted endpoint.
function composeMotion(actions, state, blocks) {

  const steps = [];
  let pose = {...state};
  function add(batch) {
    if (!batch.length) return;
    const allowUnlevelEnd = batch.some(([k]) => k === "motors");
    pose = predict(pose, batch, blocks, { allowUnlevelEnd }).end;
    steps.push(...batch);
  }
  const notes = [];
  for (const {action,value} of actions) {
    if (action === "motors") {
      if (!Array.isArray(value) || value.length !== 5 || !value.every(Number.isFinite))
        throw Error("Invalid motor command");
      const [m1, m2, m3, m4, dur] = value;
      if ([m1, m2, m3, m4].some((v) => v < 0 || v > 100) || dur <= 0 || dur > 5)
        throw Error("Motor throttle or duration out of range");
      if (!pose.alt) add([["takeoff", 4]]);
      else if (pose.alt < 4) add([["above", 4]]);
      add([["motors", [m1, m2, m3, m4, dur]]]);
    } else if (action === "stabilize") {
      if (!Number.isFinite(value) || value <= 0 || value > 5)
        throw Error("Invalid stabilize duration");
      add([["stabilize", value]]);
    } else if (action === "offset" || action === "rotate") {
      if (!Array.isArray(value) || value.length!==3 || !value.every(Number.isFinite))
        throw Error("Invalid motion vector");
      if (action === "rotate") {
        const [pitch,roll,yaw]=value;
        if (!pitch && !roll) {
          if (!yaw || Math.abs(yaw)>720) throw Error("Turn angle out of range");
          if (!pose.alt) add([["takeoff",3]]);
          add([[yaw>0?"e":"q",Math.abs(yaw)]]);
        } else {
          const height=rotationHeight(value,pose.alt);
          if (height>pose.alt) add([[pose.alt?"above":"takeoff",height]]);
          add([["hold",0.5],["rotate",value]]);
          notes.push("Level recovery checked in simulation");
        }
      } else {
        const heading = pose.yaw * Math.PI / 180;
        const [right,up,forward]=value;
        if (!pose.alt && up<=0) add([["takeoff",3]]);
        const dest={x:pose.x+right*Math.cos(heading)+forward*Math.sin(heading),
          z:pose.z+right*Math.sin(heading)-forward*Math.cos(heading),alt:pose.alt+up};
        if (dest.alt<=0) throw Error("Use a landing step to touch down");
        if (!pose.alt) add([["takeoff",dest.alt]]);
        // Preserve the commanded heading even on sideways moves.
        add(planLeg(pose,dest,blocks,{cx:dest.x+Math.sin(heading)*10,cz:dest.z-Math.cos(heading)*10}));
      }
    } else if (action==="land" && value===0) add([["land",0]]);
    else if (action==="return_home" && value===0) add(planLeg(pose,{...launch,alt:pose.alt},blocks));
    else throw Error("I couldn’t combine those movements into one verified path.");
  }
  if (!steps.length) throw Error("The path has no movement.");
  return {steps,notes,target:pose,summary:planText(steps)};
}

function composeMixedPlan(result, ctx) {
  const { steps, geometry = [], reverse = false } = result;
  const combined = [];
  const notes = [];
  let pose = { ...ctx.state };
  const runSegment = (segSteps, segGeo = []) => {
    const sub = planGoal({ steps: segSteps, geometry: segGeo, reverse }, { ...ctx, state: pose });
    if (sub.question) return sub;
    const allowUnlevelEnd = sub.steps.some(([k]) => k === "motors");
    pose = predict(pose, sub.steps, ctx.blocks || [], { allowUnlevelEnd }).end;
    combined.push(...sub.steps);
    if (sub.notes?.length) notes.push(...sub.notes);
    return null;
  };
  let idx = 0;
  while (idx < steps.length) {
    const act = steps[idx].action;
    if (orbitTools.has(act) || ["visit_hangar", "patrol", "goto_point"].includes(act)) {
      const seg = [steps[idx++]];
      while (idx < steps.length && ["return_home", "land"].includes(steps[idx].action)) {
        seg.push(steps[idx++]);
      }
      const q = runSegment(seg, act === "goto_point" || act === "orbit_area" ? geometry : []);
      if (q) return q;
      continue;
    }
    if (["offset", "rotate", "motors", "stabilize"].includes(act)) {
      const seg = [steps[idx++]];
      while (idx < steps.length && ["offset", "rotate", "motors", "stabilize"].includes(steps[idx].action)) {
        seg.push(steps[idx++]);
      }
      const q = runSegment(seg);
      if (q) return q;
      continue;
    }
    const seg = [steps[idx++]];
    while (idx < steps.length && !orbitTools.has(steps[idx].action) && !["visit_hangar", "patrol", "goto_point", "offset", "rotate", "motors", "stabilize"].includes(steps[idx].action)) {
      seg.push(steps[idx++]);
    }
    const q = runSegment(seg);
    if (q) return q;
  }
  return { steps: combined, notes, target: pose, summary: result.reasoning || notes.join(" · ") || planText(combined) };
}

export function planGoal(result, {state, blocks=[], visible=[], live=false, anchor, words="", current=words, prior=""}) {
  if (result.question) return {question:result.question};
  const {steps,geometry=[],reverse=false} = result;
  const first = steps[0].action;
  if (live && steps.some(s=>s.action==="return_home"))
    return {question:"I don’t have a verified controller home. What relative destination should the preview end at?"};
  const hasRoute = steps.some(s => orbitTools.has(s.action) || ["visit_hangar", "patrol", "goto_point"].includes(s.action));
  const hasMotion = steps.some(s => ["offset", "rotate", "motors", "stabilize"].includes(s.action));
  const routeTail = steps.slice(1).every(s => ["return_home", "land"].includes(s.action));
  if ((hasRoute && hasMotion) || (hasRoute && steps.length > 1 && !routeTail)) {
    return composeMixedPlan(result, { state, blocks, visible, live, anchor, words, current, prior });
  }
  if (hasMotion) {
    const plan = composeMotion(steps,state,blocks);
    if (result.reasoning) {
      plan.reasoning = result.reasoning;
      plan.summary = result.reasoning;
    }
    if (result.closed_path && Math.hypot(plan.target.x-state.x,plan.target.z-state.z)>0.1)
      throw Error("The proposed path does not close at its starting point.");
    return plan;
  }
  const buildings = discoverBuildings(blocks);
  const inFrame = buildings.filter(b => visible.some(v=>v.block===b.block));
  if (!orbitTools.has(first) && !["visit_hangar","patrol","goto_point"].includes(first)) {
    const basic = compileGoal(steps, current, prior);
    return solvePlanPrerequisites(basic, state, blocks);
  }
  const finish = steps.slice(1).map(s=>s.action).join(",");
  if (!["","return_home","land","return_home,land"].includes(finish))
    return {question:"I can plan the inspection, then hold, return, or land. Which ending would you like?"};
  const home = finish.includes("return_home"), land = finish.endsWith("land");
  const suffix = {returnHome:home, land, targetAlt:null, holdSeconds:0};
  if (first==="goto_point") {
    if (geometry.length!==2 || !verifiedNumbers(geometry,words))
      return {question:"Which X and Z coordinates should I use, in meters?"};
    return buildTargetGoalPlan(state,{x:geometry[0]+(live?state.x-anchor.x:0),z:geometry[1]+(live?state.z-anchor.z:0)},blocks,null,"Destination",suffix);
  }
  if (live && first !== "orbit_area") return {question:areaQuestion};
  const specified = buildings.find(b=>b.index===steps[0].value);
  if (first==="visit_hangar" || first==="patrol") {
    const list = first==="patrol" ? buildings : [specified].filter(Boolean);
    if (!list.length) return {question:"Which hangar should I visit?"};
    let pose=state;
    const itinerary=[];
    for (const b of list) {
      const dest=standoffPointForBuilding(pose,b,8,blocks);
      const leg=buildTargetGoalPlan(pose,dest,blocks,b,b.label,
        {targetAlt:8,...(b===list.at(-1)?{returnHome:home || first==="patrol",land}:{})});
      itinerary.push(...leg.steps);
      pose=leg.target;
    }
    return {steps:itinerary,target:pose,notes:["Visit "+list.map(b=>b.label).join(", ")]};
  }
  let selected;
  if(first==="orbit_area"){
    if(geometry.length!==4 || !verifiedNumbers(geometry,words)) return {question:areaQuestion};
    const [east,north,width,depth]=geometry;
    if(width<=0 || depth<=0) return {question:"What are the positive width and depth in meters?"};
    selected=[{cx:state.x+east,cz:state.z-north,halfW:width/2,halfD:depth/2,label:"measured area"}];
  } else if(first==="orbit_hangar") selected=specified?[specified]:[];
  else selected=first.endsWith("_visible")?inFrame:buildings;
  if(!selected.length) return {question:"I can’t identify a building in that view. Which mapped hangar should I use instead?"};
  const outside=selected.filter(b=>Math.max(Math.abs(b.cx)+b.halfW,Math.abs(b.cz)+b.halfD)+4>horizontalLimit);
  if(outside.length) return {question:outside.map(b=>b.label).join(", ")+" extends too close to the map edge for a full loop. Which other hangar should I circle?"};
  const each=first.includes("_each_");
  const loops=each?selected:[enclosing(selected)];
  let pose=state;
  const itinerary=[];
  for(const b of loops){
    const leg=planBuildingOrbit(b,pose,blocks,reverse,null);
    itinerary.push(...leg.steps);
    pose=leg.target;
  }
  if(home){
    const end={...launch,alt:pose.alt};
    itinerary.push(...planLeg(pose,end,blocks));
    pose=end;
  }
  if(land){itinerary.push(["land",0]);pose={...pose,alt:0};}
  const summary=(reverse?"Counterclockwise":"Clockwise")+" · "+
    (each?"one loop each":"one perimeter")+" around "+selected.map(b=>b.label).join(", ")+
    (home?" · return to launch":"")+(land?" and land":"");
  return {steps:itinerary,notes:[summary],target:pose,summary};
}

export const GOAL_TIMEOUT_MS = 85000;

export function flightRequest(original) {
  const trimmed = original.trim();
  const text = trimmed.replace(/^(?:please )?(?:preview|plan|show me a plan for|make a plan to)[:,]? +/i, "");
  return {text,preview:text!==trimmed};
}

// One input and planning path for both cockpit tabs. Device-specific state
// (map, home, pose, sensors) belongs to the caller and never crosses tabs.
export async function flightGoal(original, options) {
  const {text} = flightRequest(original);
  const {state,blocks=[],last,wind=0,skills,onProgress} = options;
  const move = options.memory?.pending ? null : nudge(text,state.alt,last);
  if (move && !move.step) return {question:move.message};
  if (!move && !options.memory?.pending && skills) {
    const learned = skills.find(text);
    if (learned) {
      try {
        onProgress?.("Checking learned skill in physics…");
        const compiled = planGoal(
          { steps: learned.steps, reasoning: learned.reasoning, geometry: [], reverse: false },
          { state, blocks, visible: options.visible || [], live: Boolean(options.live), anchor: options.anchor, words: text },
        );
        const forecast = predict(state, compiled.steps, blocks, { wind });
        const key = compiled.steps.at(-1)[0];
        return {
          ...compiled,
          learned: true,
          forecast,
          summary: compiled.summary || learned.reasoning || planText(compiled.steps),
          last: key === "takeoff" ? "r" : key,
          dialogue: { frame: options.visible, pending: false, history: [{ user: text, assistant: compiled.summary || learned.reasoning }] },
        };
      } catch {
        /* Re-synthesize via model if current pose/obstacles invalidate the cached skill. */
      }
    }
  }
  const plan = move ? {steps:[move.step],message:move.message,dialogue:{frame:options.visible,pending:false,history:[{user:text,assistant:planText([move.step])}]}} : await goalTurn(text,options);
  if (plan.question || plan.reply) return plan;
  if (!plan.steps?.length) return {question:"Already at the requested goal."};
  const forecast = predict(state,plan.steps,blocks,{wind});
  if (skills && plan._rawSteps?.length) {
    skills.save(text, plan._rawSteps, plan.summary);
  }
  const key = plan.steps.at(-1)[0];
  return {...plan,forecast,summary:plan.summary||planText(plan.steps),
    last:key==="takeoff"?"r":key};
}

async function postInterpret(bodyObj, signal, stream, onProgress) {
  const url = stream ? "/api/simulation/interpret/stream" : "/api/simulation/interpret";
  const response = await fetch(url, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json", "X-F450-Simulation": "preview" },
    body: JSON.stringify(bodyObj),
  });
  const ctype = response.headers?.get?.("content-type") || "";
  if (!stream || !ctype.includes("text/event-stream") || !response.body?.getReader) {
    const data = await response.json();
    if (!response.ok) throw Error(data.error || "Local Goal Agent unavailable.");
    return data;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buf = "", eventType = "message", finalResult = null;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buf.indexOf("\n\n")) !== -1) {
      const block = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      let dataStr = "";
      eventType = "message";
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) eventType = line.slice(6).trim();
        else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
      }
      if (!dataStr) continue;
      const parsed = JSON.parse(dataStr);
      if (eventType === "reasoning" && parsed.reasoning) onProgress?.(parsed.reasoning);
      else if (eventType === "error") throw Error(parsed.error || "Local Goal Agent unavailable.");
      else if (eventType === "result") finalResult = parsed;
    }
  }
  if (!finalResult) throw Error("Incomplete stream from Local Goal Agent.");
  return finalResult;
}

async function goalTurn(text,{state,blocks=[],visible=[],live=false,anchor,memory,signal,recent=[],observation,journal,snapshot,onProgress,stream=false}) {
  if(!text.trim() || text.length>1200) throw Error("Please give me a shorter goal.");
  const history=memory?.history || [];

  // Resolve the scene locally only after the requested goal has been checked.
  const view=live?[]:rankedView(state,blocks,visible);
  const perception=live ? {source:"camera",description:observation?.description?.slice(0,250)} :
    {source:"sim",buildings:view.map(b=>[b.index,b.side,Math.round(b.distance)]),
     recent:recent.map(b=>b.relativeSide && Number.isFinite(b.distance)?[b.index,b.relativeSide,Math.round(b.distance)]:b.index)};

  perception.quantified=/[0-9]/.test(normalizeSpeech(text));
  const turns = history.slice(-3);
  while (turns.length && JSON.stringify({conversation:turns,perception}).length > 2300) turns.shift();
  const archive=journal?.index()||[];
  const encode=()=>JSON.stringify({conversation:turns,perception,dialogue:1,pending:!!memory?.pending,archive});
  while(archive.length>1 && (encode().length>6000 || new TextEncoder().encode(encode()).length>7500)) archive.splice(1,1);
  const context=encode();
  const interpretPayload = (extra = {}) => {
    const body = {goal:true,fast:true,text,altitude:state.alt||0,context,...extra};
    if (typeof snapshot === "string" && snapshot) body.image = snapshot;
    return body;
  };
  let raw = await postInterpret(interpretPayload(), signal, stream, onProgress);
  if(raw.dialogue==="cancel") return {reply:"Goal cleared.",cleared:true};
  if(raw.dialogue==="recall" && journal && raw.id!==undefined)
    return {reply:journal.recall(raw.id),memory,recall:true};
  if(raw.dialogue==="recall" && history.length){
    const previous=history.at(-1);
    return {reply:"You asked “"+previous.user+"”. "+previous.assistant,memory};
  }
  if(raw.dialogue) return {question:"I’m unsure which earlier goal you mean. What should I do now?",memory};
  const frame=!raw.fresh && memory?.pending && memory?.frame && !live ? memory.frame : visible;
  const relevant = raw.fresh ? [] : history;
  const prior = relevant.map(t=>t.user).join(" ");
  const words = prior + " " + text;
  let plan;
  const compileAndCheck = () => {
    if (raw.sceneTasks && live) {
      const currentFrame=observation && Date.now()-observation.at<15000 && observation.fresh();
      const spatial=observation?.spatial?.();
      const detail=[currentFrame ? "Camera · "+observation.description : "",spatial].filter(Boolean).join(" ") || "No fresh camera description.";
      if (raw.sceneTasks[0].op==="describe") return {reply:detail+" Building ranges are unverified."};
      if(raw.sceneTasks[0].op!=="orbit" || raw.sceneTasks[0].ranks.length>1)
        return {question:detail+" I need measured building positions and clearances for that route. Would you like a camera description instead?"};
      return {question:detail+" I can’t measure clearance from that image. "+areaQuestion};
    } else if (raw.sceneTasks) {
      const scenePlan=planScene(raw.sceneTasks,state,blocks,frame===visible?view:rankedView(state,blocks,frame));
      if(scenePlan.reply && recent.length) scenePlan.reply+=" Out of view: "+recent.map(b=>`${b.label} (${b.relativeSide||b.side}, ${Math.round(b.distance)}m)`).join(", ")+".";
      if(raw.reasoning) scenePlan.reasoning = raw.reasoning;
      return scenePlan;
    }
    const built = planGoal(raw,{state,blocks,visible:frame,live,anchor,words,current:text,prior});
    if(raw.reasoning && !built.reasoning) built.reasoning = raw.reasoning;
    return built;
  };
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        plan = compileAndCheck();
        if(plan.reply) return {...plan,memory:memory?.pending?memory:{
          frame:visible,pending:false,history:[{user:text.slice(0,400),assistant:plan.reply.slice(0,250)}]}};
        if (plan.steps) predict(state, plan.steps, blocks);
        break;
      } catch (simError) {
        const hasMotors = raw.steps?.some((s) => s.action === "motors" || s.action === "stabilize");
        if (attempt >= 2 || !hasMotors) throw simError;
        onProgress?.(`Refining maneuver (${simError.message})…`);
        const refined = await postInterpret(
          interpretPayload({feedback: simError.message, prior_steps: raw.steps}),
          signal, stream, onProgress,
        );
        if (refined.question || !refined.steps?.length) throw simError;
        raw = refined;
      }
    }
  } catch(error) {
    plan={question:error.message.includes("?")?error.message:error.message+" What should I change?"};
  }
  const answer=plan.question||plan.summary||planText(plan.steps);
  if(!plan.question) return {...plan,_rawSteps:raw.steps,reviewChange:Boolean(raw.resolved && memory?.executed && !raw.repeat),dialogue:{frame,pending:false,
    history:[{user:(raw.resolved||text).slice(0,400),assistant:(plan.summary||plan.notes?.join(", ")||answer).slice(0,250)}]}};
  const normalizeQ = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (raw.closed || relevant.some(t=>normalizeQ(t.assistant)===normalizeQ(answer)))
    return {...plan,memory:undefined};
  return {...plan,memory:{frame,pending:true,visualPending:Boolean(raw.sceneTasks || raw.visualPending),
    history:[...relevant,{user:text.slice(0,400),assistant:answer.slice(0,250)}].slice(-3)}};
}
