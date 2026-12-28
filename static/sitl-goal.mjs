// Only the local virtual flight page loads this adapter. It has no transport of its own.
import { resolveGoalCommand, isPoseSafe } from "./fpv/agent.mjs";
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

export function followGoal(plan, start) {
  let index = 0,
    since = start,
    settled = null,
    airborne = false,
    landing = false;
  return (s, now) => {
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
    const target = plan[index];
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
}
