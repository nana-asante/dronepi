// Only the local virtual flight page loads this adapter. It has no transport of its own.
import {
  resolveGoalCommand,
  isPoseSafe,
  planLeg,
  segmentIsClear,
} from "./fpv/agent.mjs";
import { onPad, predict } from "./fpv/dynamics.mjs";
import { flightGoal } from "./fpv/goal-dialogue.mjs";
import { launch } from "./fpv/navigation.mjs";
import { parse } from "./fpv/pilot.mjs";

import { hangars } from "./fpv/hangars.mjs";
export { hangars, launch };
const clamp = (x, limit) => Math.max(-limit, Math.min(limit, x));

export function compileGoal(text, yaw) {
  if (!text.trim() || text.length > 500 || !Number.isFinite(yaw))
    throw Error("Check goal and heading");
  let pose = { ...onPad(), yaw };
  const { steps } = resolveGoalCommand(text, pose, hangars, [], parse);
  if (!steps.length || steps[0][0] !== "takeoff")
    throw Error("Start with a takeoff or destination");
  // Freeze each planned endpoint before flying. Rehearsal never supplies measured positions.
  return steps.map((step, i) => {
    const kind = step[0];
    if (["q", "e"].includes(kind) && step[1] >= 180)
      throw Error("Split long SITL turns into turns under 180 degrees");
    if (
      (i && kind === "takeoff") ||
      (kind === "land" && i !== steps.length - 1)
    )
      throw Error("Use one flight per run");
    pose = predict(pose, [step], hangars).end;
    if (kind !== "land" && pose.alt < 2)
      throw Error("Use at least 2 m for this sandbox");
    return {
      kind,
      x: pose.x - launch.x,
      z: pose.z - launch.z,
      alt: pose.alt,
      yaw: pose.yaw,
      wait: kind === "hold" ? step[1] : 0,
    };
  });
}

/** Compile natural-language or model-assisted goals into verified SITL Loiter waypoints. */
export async function compileNaturalGoal(text, yaw, options = {}) {
  try {
    return { mission: compileGoal(text, yaw), summary: text.trim() };
  } catch (localError) {
    const hardError = /outside ±|obstructed|boundary|Use one flight|Use at least 2 m|Check goal and heading/i.test(
      localError.message,
    );
    if (hardError || options.useModel === false) throw localError;
  }

  const startPose = { ...onPad(), yaw };
  const result = await flightGoal(text, {
    state: startPose,
    blocks: hangars,
    visible: options.visible || [],
    skills: options.skills,
    signal: options.signal,
  });
  if (result.question || result.reply) {
    throw Error(result.question || result.reply);
  }
  if (result.steps.some(([k]) => k === "motors" || k === "stabilize" || k === "rotate")) {
    if (!options.allowAcro) {
      throw Error("SITL Loiter sandbox flies navigation waypoints; rehearse aerobatic motor plans in Simulation or Shadow loop.");
    }
  }

  const expanded = [];
  if (result.steps[0]?.[0] !== "takeoff") expanded.push(["takeoff", 3]);
  for (const step of result.steps) {
    if (["q", "e"].includes(step[0]) && step[1] >= 180) {
      let rem = step[1];
      while (rem > 0) {
        const chunk = Math.min(135, rem);
        expanded.push([step[0], chunk]);
        rem -= chunk;
      }
    } else {
      expanded.push(step);
    }
  }

  let pose = { ...onPad(), yaw };
  const mission = expanded.map((step, i) => {
    const kind = step[0];
    if ((i && kind === "takeoff") || (kind === "land" && i !== expanded.length - 1)) {
      throw Error("Use one flight per run");
    }
    if (kind === "rotate" && options.allowAcro) {
      const [pitch, roll, yawDeg] = step[1];
      const dur = 1.0;
      return {
        kind: "acro",
        x: pose.x - launch.x,
        z: pose.z - launch.z,
        alt: pose.alt,
        yaw: (pose.yaw + yawDeg + 360) % 360,
        wait: 0,
        acro: [roll / dur, pitch / dur, yawDeg / dur, 62, dur],
      };
    }
    pose = predict(pose, [step], hangars).end;
    if (kind !== "land" && pose.alt < 2) {
      throw Error("Use at least 2 m for this sandbox");
    }
    return {
      kind,
      x: pose.x - launch.x,
      z: pose.z - launch.z,
      alt: pose.alt,
      yaw: pose.yaw,
      wait: kind === "hold" ? step[1] : 0,
    };
  });
  return { mission, summary: result.summary || text.trim() };
}

// Dynamic obstacles are sandbox boxes in FPV scene coordinates. Keep the
// original mission immutable and replace only the active detour on each edit.
const MAX_DETOURS = 8;
const clearance = 1.0;
function lateralPath(x, z, h, target, boxes) {
  const floor = Math.min(h, target.alt);
  // No height changes to bypass a new hazard. Project intersecting obstacles
  // through the ceiling so the shared planner can only choose a lateral route.
  const walls = [...hangars, ...boxes]
    .filter((b) => floor < b[4] + 0.9)
    .map(([cx, cz, w, d]) => [cx, cz, w + 0.65, d + 0.65, 25]);
  const start = { x: x + launch.x, z: z + launch.z, alt: 3 };
  const end = { x: target.x + launch.x, z: target.z + launch.z, alt: 3 };
  const legs = planLeg(start, end, walls);
  return legs.slice(0, -1).map(([, wx, wz]) => ({
    kind: "detour",
    x: wx - launch.x,
    z: wz - launch.z,
    alt: target.alt,
    yaw: target.yaw,
    wait: 0,
  }));
}

export function followGoal(mission, start, options = {}) {
  const plan = mission.slice();
  const useGuided = options.mode === "guided";
  const useAuto = options.mode === "auto";
  if(useAuto && (plan.length>32 || plan[0]?.kind!=="takeoff" || plan.some(p=>["acro","q","e","inspect"].includes(p.kind))))
    throw Error("AUTO requires a waypoint route starting with takeoff");
  let braking = false,
    missionSent = false,
    quietSince = null,
    detours = 0;
  let lastMap = "[]";

  let index = 0,
    since = start,
    settled = null,
    airborne = false,
    landing = false;
  const tick = (s, now, boxes) => {
    if (
      !s?.online ||
      !s.fresh ||
      !Array.isArray(s.xyz) ||
      s.xyz.length !== 3 ||
      !Array.isArray(s.velocity) ||
      s.velocity.length !== 3 ||
      ![...s.xyz, ...s.velocity, s.yaw].every(Number.isFinite)
    )
      throw Error("Telemetry unavailable");
    let target = plan[index];
    const revision = JSON.stringify(boxes);
    if (revision !== lastMap) {
      lastMap = revision;
      // A changed map invalidates provisional nodes, never mission endpoints.
      while (plan[index]?.kind === "detour") plan.splice(index, 1);
      target = plan[index];
      quietSince = null;
    }

    const [x, z, h] = s.xyz;
    const [vx, vz, vh] = s.velocity;
    const dx = target.x - x,
      dz = target.z - z,
      dh = target.alt - h;
    const dist = Math.hypot(dx, dz);
    const label =
      index +
      1 +
      "/" +
      plan.length +
      " · " +
      target.kind +
      " · " +
      dist.toFixed(2) +
      " m away";
    if (now - since > (90 + target.wait) * 1000) throw Error("Step timed out");
    if(useAuto && boxes.length) return {done:true,action:"hold",label:"Stopped · AUTO map changed"};
    if(useAuto && missionSent && (landing || s.mission_seq===plan.length-1) && plan.at(-1).kind==="land"){
      landing=true;
      const end=plan.at(-1);
      if(!s.armed && s.phase==="Ready"){
        if(Math.hypot(x-end.x,z-end.z)>1 || h>.6) throw Error("Landing outside tolerance");
        return {done:true,action:"loiter",label:"Complete · AUTO landed and disarmed"};
      }
      return {label:"AUTO · landing"};
    }
    if (landing) {
      if (s.phase === "Ready" && !s.armed) {
        if (dist > 1 || h > 0.6) throw Error("Landing outside tolerance");
        return { done: true, label: "Complete · landed and disarmed" };
      }
      return { label, action: "land" };
    }
    if (!airborne && ["Ready", "Preflight", "Climbing"].includes(s.phase)) {
      if (s.phase === "Ready" && now - start > 1200)
        throw Error("Takeoff not confirmed");
      return { label };
    }
    if (!s.armed || s.phase !== "Manual" || ![5, 4, 3, 1].includes(s.mode))
      throw Error("Unexpected simulator mode");
    airborne = true;
    if (useAuto) {
      if (!missionSent) {
        missionSent = true;
        return {
          label: label + " · AUTO mission",
          action: "mission",
          mission: plan.map((p) => ({
            east: p.x,
            north: -p.z,
            alt: p.alt,
            wait: p.wait || 0,
            kind: p.kind,
          })),
        };
      }
      if (Number.isFinite(s.mission_seq) && s.mission_seq > index) {
        if (s.mission_seq >= plan.length) throw Error("Unexpected mission index");
        index = s.mission_seq;
        since = now;
        settled = null;
        return {label: "AUTO · advancing"};
      }
      if (s.mission_seq===plan.length-1 && index===plan.length-1 && dist<.6 && Math.abs(dh)<.4 && Math.hypot(vx,vz,vh)<.4){
        settled ??= now;
        if(now-settled>=500+target.wait*1000) return {done:true,action:"loiter",label:"Complete · AUTO holding"};
      } else settled=null;
      return {label:label+" · AUTO"};
    }
    if (target.kind === "acro" && target.acro) {
      if (settled === null) {
        settled = now;
        return { label: label + " · ACRO", action: "acro", acro: target.acro };
      }
      if (now - settled >= target.acro[4] * 1000 + 250) {
        index++;
        since = now;
        settled = null;
        if (index === plan.length) return { done: true, action: "loiter", label: "Complete · holding in SITL" };
        return { label, action: "loiter" };
      }
      return { label: label + " · ACRO" };
    }
    if (!isPoseSafe(x + launch.x, z + launch.z, h, hangars, 0.25))
      throw Error("Virtual boundary reached");
    // After a diversion the aircraft may be on the other side of a hangar.
    // Clearing a temporary box must not create a shortcut through that hangar.
    const blocked = !segmentIsClear(
      x + launch.x,
      z + launch.z,
      target.x + launch.x,
      target.z + launch.z,
      Math.min(h, target.alt),
      detours ? [...hangars, ...boxes] : boxes,
      clearance,
    );
    if (blocked || braking) {
      settled = null;
      braking = true;
      if (Math.hypot(vx, vz) > 0.22) quietSince = null;
      else quietSince ??= now;
      if (quietSince === null || now - quietSince < 400)
        return { label: "Braking · obstacle on route" };
      if (blocked) {
        if (detours >= MAX_DETOURS)
          return {
            done: true,
            action: "hold",
            label: "Stopped · detour limit · holding",
          };
        try {
          const bypass = lateralPath(x, z, h, target, boxes);
          if (!bypass.length) throw Error("No lateral detour");
          plan.splice(index, 0, ...bypass);
          detours++;
        } catch (error) {
          return {
            done: true,
            action: "hold",
            label: "Stopped · holding · " + error.message,
          };
        }
      }
      braking = false;
      quietSince = null;
      return { label: blocked ? "Replanned · lateral bypass" : "Route clear" };
    }
    if (target.kind === "land") {
      if (dist > 1) throw Error("Landing point missed");
      landing = true;
      return { label, action: "land" };
    }
    const angle = (s.yaw * Math.PI) / 180;
    const yawError = ((target.yaw - s.yaw + 540) % 360) - 180;
    const close =
      dist < 0.6 &&
      Math.abs(dh) < 0.4 &&
      Math.hypot(vx, vz) < 0.4 &&
      Math.abs(vh) < 0.32 &&
      Math.abs(yawError) < 6;
    if (close) settled ??= now;
    else settled = null;
    if (settled !== null && now - settled >= 500 + target.wait * 1000) {
      index++;
      since = now;
      settled = null;
      if (index === plan.length)
        return { done: true, label: "Complete · holding in SITL" };
      return { label };
    }
    // Loiter inputs are body-relative. Brake using measured velocity on approach.
    const gain = Math.min(0.8, 2.5 / Math.max(dist, 0.01));
    const east = (dx * gain - vx) * 0.24,
      south = (dz * gain - vz) * 0.24;
    const stick = (v) =>
      Math.abs(v) < 0.018 ? 0 : clamp(v + Math.sign(v) * 0.08, 0.55);
    return {
      label,
      ...(useGuided ? { action: "guided", guided: [target.x, -target.z, target.alt, target.yaw] } : {}),
      axes: [
        stick(east * Math.cos(angle) + south * Math.sin(angle)),
        stick(east * Math.sin(angle) - south * Math.cos(angle)),
        Math.abs(dh) < 0.16
          ? 0
          : clamp(0.42 * dh - 0.18 * vh + Math.sign(dh) * 0.2, 0.75),
        Math.abs(yawError) < 3
          ? 0
          : clamp(yawError * 0.012 + Math.sign(yawError) * 0.07, 0.48),
      ],
    };
  };
  return (s, now, boxes = []) => {
    const result = tick(s, now, boxes);
    return { ...result, remaining: plan.slice(index), detours };
  };
}
