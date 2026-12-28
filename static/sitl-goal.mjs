// Only the local virtual flight page loads this adapter. It has no transport of its own.
import {
  resolveGoalCommand,
  isPoseSafe,
  planLeg,
  segmentIsClear,
} from "./fpv/agent.mjs";
import { onPad, predict } from "./fpv/dynamics.mjs";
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

export function followGoal(mission, start) {
  const plan = mission.slice();
  let braking = false,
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
    if (!s.armed || s.phase !== "Manual" || s.mode !== 5)
      throw Error("Unexpected simulator mode");
    airborne = true;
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
