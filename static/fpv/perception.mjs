import {discoverBuildings,bearingDegrees,planLeg,segmentIsClear,planBuildingOrbit,standoffPointForBuilding} from "./agent.mjs";
import {predict} from "./dynamics.mjs";
import {launch,horizontalLimit} from "./navigation.mjs";

// Only ray hits count as sightings. IDs come from map identity, not apparent size.
export function rankedView(state,blocks,visible) {
  const mapped = new Map(discoverBuildings(blocks).map(b=>[b.block,b]));
  return visible.flatMap(v=>{
    const b=mapped.get(v.block);
    if (!b) return [];
    const distance=Math.hypot(b.cx-state.x,b.cz-state.z);
    return [{...b,distance,side:v.side,x:v.screenX,y:v.screenY}];
  }).sort((a,b)=>a.distance-b.distance || a.index-b.index);
}

/** Compute horizontal distance, compass bearing, and body-relative sector to (cx, cz). */
export function relativePoseTo(pose, cx, cz) {
  const distance = Math.hypot(cx - pose.x, cz - pose.z);
  const bearing = bearingDegrees(pose.x, pose.z, cx, cz);
  const relDeg = ((((bearing - (pose.yaw || 0)) % 360) + 540) % 360) - 180;
  let relativeSide = "ahead";
  if (Math.abs(relDeg) >= 135) relativeSide = "behind";
  else if (relDeg > 45) relativeSide = "right";
  else if (relDeg < -45) relativeSide = "left";
  return { distance, bearing, relDeg: Math.round(relDeg), relativeSide };
}

/** Resolve an out-of-frame recently seen building by index, relative sector, or recency. */
export function resolveRecentBuilding(recentList = [], specifier = "") {
  if (!Array.isArray(recentList) || !recentList.length) return null;
  const clean = (specifier || "").toLowerCase();
  const numMatch = clean.match(/\b(?:h\s*([1-4])|(1|2|3|4|first|second|third|fourth))\b/);
  if (numMatch) {
    const map = { first: 1, second: 2, third: 3, fourth: 4 };
    const idx = numMatch[1] ? Number(numMatch[1]) : (map[numMatch[2]] || Number(numMatch[2]));
    return recentList.find((b) => b.index === idx) || null;
  }
  const byRecency = [...recentList].sort((a, b) => (b.at || 0) - (a.at || 0));
  if (/\b(behind|back|rear)\b/.test(clean)) {
    return byRecency.find((b) => b.relativeSide === "behind") || byRecency[0];
  }
  if (/\bleft\b/.test(clean)) {
    return byRecency.find((b) => b.relativeSide === "left" || b.side === "left") || null;
  }
  if (/\bright\b/.test(clean)) {
    return byRecency.find((b) => b.relativeSide === "right" || b.side === "right") || null;
  }
  if (/\b(earlier|previous|passed|last|recent)\b/.test(clean)) {
    return byRecency[0];
  }
  return null;
}

export function sceneTracker() {
  const seen = new Map();
  let current = [];
  let lastPose = null;
  return {
    update(state, blocks, visible, now) {
      lastPose = { x: state.x, z: state.z, yaw: state.yaw || 0 };
      current = rankedView(state, blocks, visible).map((b) => ({
        ...b,
        ...relativePoseTo(lastPose, b.cx, b.cz),
        seenAt: lastPose,
      }));
      for (const b of current) seen.set(b.index, { ...b, at: now });
      for (const [id, b] of seen) if (now - b.at > 30000 || !blocks.includes(b.block)) seen.delete(id);
      return current;
    },
    recent(pose = lastPose) {
      return [...seen.values()]
        .filter((b) => !current.some((c) => c.index === b.index))
        .map((b) => (pose && Number.isFinite(pose.x) && Number.isFinite(pose.z)
          ? { ...b, ...relativePoseTo(pose, b.cx, b.cz) }
          : b))
        .sort((a, b) => (b.at || 0) - (a.at || 0));
    },
    clear() { current = []; seen.clear(); lastPose = null; }
  };
}

export function describeView(view) {
  if (!view.length) return "No mapped buildings visible in the camera.";
  return "Nearest first, horizontal distance to center. "+view.map(b=>
    b.label+", "+b.side+", "+b.distance.toFixed(1)+" meters").join(". ")+".";
}

function select(view,ranks) {
  if(!view.length) throw Error("No buildings are visible. Which way should I look?");
  if (!ranks.length) {
    if(view.length===1) return view;
    throw Error("Which building? "+describeView(view));
  }
  if(ranks.length===1 && ranks[0]==="all") return view;
  const selected=ranks.map(rank=>{
    if (rank==="farthest") return view.at(-1);
    if (Number.isInteger(rank) && rank>0 && rank<=view.length) return view[rank-1];
    const side=view.filter(b=>b.side===rank);
    if(side.length===1) return side[0];
    throw Error("I can’t resolve that reference. "+describeView(view));
  });
  if (new Set(selected).size!==selected.length) throw Error("The requested targets overlap. Which distinct buildings did you mean?");
  return selected;
}

// Use the shortest line between two footprints, not the midpoint of their centers.
function edges(a,wa,b,wb) {
  if (a+wa<b-wb) return [a+wa,b-wb];
  if (b+wb<a-wa) return [a-wa,b+wb];
  const middle=(Math.max(a-wa,b-wb)+Math.min(a+wa,b+wb))/2;
  return [middle,middle];
}

function passage(pose,a,b,blocks) {
  const [ax,bx]=edges(a.cx,a.halfW,b.cx,b.halfW);
  const [az,bz]=edges(a.cz,a.halfD,b.cz,b.halfD);
  const width=Math.hypot(bx-ax,bz-az);
  if (width<3) throw Error("That gap is too narrow in the map. Would you like an outside view?");
  const x=(ax+bx)/2,z=(az+bz)/2;
  const ceiling=Math.min(a.height,b.height)-0.5;
  const dx=(bz-az)/width,dz=(ax-bx)/width;
  for (const alt of [5,6,ceiling]) for (const length of [5,3,2]) {
    if(alt>ceiling || alt<2) continue;
    const ends=[-length,length].map(k=>({x:x+dx*k,z:z+dz*k,alt}));
    ends.sort((u,v)=>Math.hypot(u.x-pose.x,u.z-pose.z)-Math.hypot(v.x-pose.x,v.z-pose.z));
    const [start,end]=ends;
    if(!segmentIsClear(start.x,start.z,end.x,end.z,alt,blocks,1)) continue;
    return [...planLeg(pose,start,blocks),["goto",end.x,end.z,alt]];
  }
  throw Error("The gap is obstructed. Should I route around the buildings instead?");
}

function farSide(pose,b) {
  const dx=b.cx-pose.x,dz=b.cz-pose.z;
  const scale=Math.max(Math.abs(dx)/(b.halfW+4),Math.abs(dz)/(b.halfD+4));
  if (scale<0.001) throw Error("I’m directly over the building. Which side should I inspect?");
  return {x:b.cx+dx/scale,z:b.cz+dz/scale,alt:Math.max(8,b.height+1)};
}

export function planScene(tasks,state,blocks,view) {
  if (!Array.isArray(tasks)||!tasks.length||tasks.length>8) throw Error("Invalid scene plan.");
  if(tasks.length===1 && tasks[0].op==="describe") return {reply:describeView(view)};
  const steps=[],notes=[],alternatives=[];
  let pose={...state};
  function add(batch) {
    if(!batch.length) return;
    pose=predict(pose,batch,blocks).end;
    steps.push(...batch);
  }
  if(!pose.alt) add([["takeoff",3]]);
  for (const [i,{op,ranks}] of tasks.entries()) {
    if(op==="land" && i===tasks.length-1 && i>0){add([["land",0]]);continue;}
    if(op==="home" && i>0){add(planLeg(pose,{...launch,alt:pose.alt},blocks));continue;}
    const selected=select(view,ranks);
    const [b,c]=selected;
    if(op==="gap" && selected.length===2) add(passage(pose,b,c,blocks));
    else if(op==="behind" && selected.length===1) add(planLeg(pose,farSide(pose,b),blocks,b));
    else if(op==="approach" && selected.length===1)
      add(planLeg(pose,{...standoffPointForBuilding(pose,b,8,blocks),alt:8},blocks,b));
    else if(op==="each" || op==="orbit"){
      let targets=selected;
      if(op==="orbit" && selected.length>1){
        const left=Math.min(...selected.map(t=>t.cx-t.halfW)),right=Math.max(...selected.map(t=>t.cx+t.halfW));
        const near=Math.min(...selected.map(t=>t.cz-t.halfD)),far=Math.max(...selected.map(t=>t.cz+t.halfD));
        targets=[{cx:(left+right)/2,cz:(near+far)/2,halfW:(right-left)/2,halfD:(far-near)/2,label:"Group"}];
      }
      for(const target of targets) {
        const reach=Math.max(Math.abs(target.cx)+target.halfW,Math.abs(target.cz)+target.halfD)+4;
        if(reach<=horizontalLimit){
          add(planBuildingOrbit(target,pose,blocks,false,null).steps);
          continue;
        }
        const group=target.label==="Group"?selected:[target];
        const names=group.map(t=>t.label).join(", ");
        alternatives.push("The loop around "+names+" crosses the map boundary. I can approach "+(group.length>1?"each building":"it")+" instead.");
        for(const t of group){
          const vantage=standoffPointForBuilding(pose,t,8,blocks);
          add(planLeg(pose,vantage,blocks,t));
        }
      }
    } else throw Error("I couldn’t verify the targets for that movement.");
    notes.push(op+" · "+selected.map(t=>t.label).join(", "));
  }
  if(alternatives.length) return {steps,notes:[],target:pose,alternative:alternatives.join(" ")};
  return {steps,notes,target:pose};
}
