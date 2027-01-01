// Virtual model only. A free-rotation interval has no translational thrust.
// Symmetric acceleration before/after coasting gives zero net vertical impulse.
import {outsideAirspace, altitudeLimit} from "./navigation.mjs";

const gravity = 9.81;
const radians = Math.PI/180;
export function rotationProfile([pitch,roll,yaw]) {
  const degrees = Math.hypot(pitch,roll,yaw);
  if (![pitch,roll,yaw].every(Number.isFinite) || pitch%360 || roll%360 || !degrees || degrees>720)
    throw Error("Rotation must finish upright within two revolutions");
  // Smoothstep has peak rate 1.5 * angle / duration, peak acceleration 6 * angle / duration².
  const coast = Math.max(1.5*degrees/780, Math.sqrt(6*degrees/3600));
  const boost = coast/2;
  const rise = gravity*boost*boost;
  return {coast,boost,rise,duration:coast+2*boost};
}

export function advanceRotation(s,dt,blocks,wind) {
  const goal=s.goal;
  const [pitch,roll,yaw]=goal.step[1];
  const {coast,boost,duration}=rotationProfile(goal.step[1]);
  let t=goal.time||0;
  if (!t && (s.alt<2 || Math.abs(s.climb)>0.1 || s.speed>0.15))
    throw Error("A steady entry with more clearance is needed");
  const end=Math.min(t+dt,duration);
  while(t<end){
    const powered=t<boost || t>=boost+coast;
    const h=Math.min(end,t<boost?boost:t<boost+coast?boost+coast:duration)-t;
    const accel=powered?gravity:-gravity;
    s.alt+=s.climb*h+0.5*accel*h*h;
    s.climb+=accel*h;
    const drag=0.065*Math.hypot(s.vx-wind,s.vz);
    s.vx-=drag*(s.vx-wind)*h;
    s.vz-=drag*s.vz*h;
    s.x+=s.vx*h;
    s.z+=s.vz*h;
    s.throttle=powered?91.8:0;
    t+=h;
    if(outsideAirspace(s.x,s.z,s.alt) || s.alt<1 ||
       blocks.some(([x,z,w,d,height])=>Math.abs(s.x-x)<w+0.7 && Math.abs(s.z-z)<d+0.7 && s.alt<height+0.7))
      throw Error("Insufficient maneuver clearance");
  }
  goal.time=end;
  const u=Math.max(0,Math.min(1,(end-boost)/coast));
  const fraction=u*u*(3-2*u);
  s.pitch=pitch*fraction;
  s.roll=roll*fraction;
  s.angle=goal.yaw-yaw*(1-fraction);
  s.yaw=(s.angle%360+360)%360;
  s.speed=Math.hypot(s.vx,s.vz);
  s.elapsed=(s.elapsed||0)+dt;
  if(end===duration){
    s.pitch=s.roll=0;
    goal.recovering=true;
  }
}

export function rotationHeight(angles,alt) {
  const {rise}=rotationProfile(angles);
  const height=Math.max(3,alt);
  if(height+rise>altitudeLimit-0.25) throw Error("Insufficient overhead clearance. Descend before rotating.");
  return height;
}

const HOVER_MOTOR_NORM = 0.459;
const PITCH_TORQUE_DEG_S2 = 2400;
const ROLL_TORQUE_DEG_S2 = 2400;
const YAW_TORQUE_DEG_S2 = 600;
const ANGULAR_DAMPING = 2.2;
const LINEAR_DRAG = 0.065;
const SUBSTEP_S = 1 / 240;

const clampUnit = (v) => Math.max(-1, Math.min(1, v));

function quatNormalize([w, x, y, z]) {
  const n = Math.hypot(w, x, y, z) || 1;
  return [w / n, x / n, y / n, z / n];
}

function quatMul(a, b) {
  return [
    a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
    a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
    a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
    a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
  ];
}

/** Build unit quaternion [w, x, y, z] matching Three.js Euler(pitch, -yaw, -roll, "YXZ"). */
export function quatFromYXZ(pitchDeg, yawDeg, rollDeg) {
  const hx = (pitchDeg * radians) / 2;
  const hy = (-yawDeg * radians) / 2;
  const hz = (-rollDeg * radians) / 2;
  const c1 = Math.cos(hx), s1 = Math.sin(hx);
  const c2 = Math.cos(hy), s2 = Math.sin(hy);
  const c3 = Math.cos(hz), s3 = Math.sin(hz);
  return quatNormalize([
    c1 * c2 * c3 + s1 * s2 * s3,
    s1 * c2 * c3 + c1 * s2 * s3,
    c1 * s2 * c3 - s1 * c2 * s3,
    c1 * c2 * s3 - s1 * s2 * c3,
  ]);
}

/** Extract (pitch, yaw, roll) in degrees from unit quaternion [w, x, y, z] using YXZ order. */
export function yxzFromQuat([w, x, y, z]) {
  const m23 = 2 * (y * z - w * x);
  const pitchRad = Math.asin(clampUnit(-m23));
  let yawRad, rollRad;
  if (Math.abs(m23) < 0.999999) {
    yawRad = Math.atan2(2 * (x * z + w * y), 1 - 2 * (x * x + y * y));
    rollRad = Math.atan2(2 * (x * y + w * z), 1 - 2 * (x * x + z * z));
  } else {
    yawRad = Math.atan2(-2 * (x * z - w * y), 1 - 2 * (y * y + z * z));
    rollRad = 0;
  }
  const yaw = ((-yawRad / radians) % 360 + 360) % 360;
  return { pitch: pitchRad / radians, yaw, roll: -rollRad / radians };
}

function bodyUpWorld([w, x, y, z]) {
  return [
    2 * (x * y - w * z),
    1 - 2 * (x * x + z * z),
    2 * (y * z + w * x),
  ];
}

function integrateBodyQuat(q, wx, wy, wz, h) {
  const theta = Math.hypot(wx, wy, wz) * h;
  if (theta <= 1e-9) return q;
  const half = theta / 2;
  const scale = Math.sin(half) / (theta / h);
  const dq = [Math.cos(half), wx * scale, wy * scale, wz * scale];
  return quatNormalize(quatMul(q, dq));
}

function syncEulerFromQuat(s) {
  const { pitch, yaw, roll } = yxzFromQuat(s.quat);
  const prev = s.yaw ?? 0;
  const delta = ((yaw - prev + 540) % 360) - 180;
  s.pitch = pitch;
  s.roll = roll;
  s.angle = (s.angle ?? prev) + delta;
  s.yaw = yaw;
}

/**
 * Simulate open-loop Quad-X 4-motor rigid-body physics via unit-quaternion SO(3) integration.
 * Motor layout (UI/bench numbering): 1 Front-Left CW, 2 Front-Right CCW, 3 Rear-Right CW, 4 Rear-Left CCW.
 */
export function advanceMotors(s, dt, blocks, wind) {
  const goal = s.goal;
  const [m1, m2, m3, m4, duration] = goal.step[1];
  if (![m1, m2, m3, m4, duration].every(Number.isFinite) || duration <= 0 || duration > 5) {
    throw Error("Invalid motor segment");
  }
  const u = [m1, m2, m3, m4].map((v) => Math.max(0, Math.min(1, v / 100)));
  const collective = (u[0] + u[1] + u[2] + u[3]) / 4;
  const sagFactor = 1 - 0.04 * Math.max(0, collective - 0.7);
  const pitchCmd = ((u[0] + u[1]) - (u[2] + u[3])) / 2;
  const rollCmd = ((u[0] + u[3]) - (u[1] + u[2])) / 2;
  const yawCmd = ((u[1] + u[3]) - (u[0] + u[2])) / 2;

  s.pitchRate ??= 0;
  s.rollRate ??= 0;
  s.rate ??= 0;
  s.quat ??= quatFromYXZ(s.pitch || 0, s.yaw || 0, s.roll || 0);

  let t = goal.time || 0;
  const end = Math.min(t + dt, duration);
  while (t < end - 1e-9) {
    const h = Math.min(SUBSTEP_S, end - t);
    const groundBoost = s.alt < 0.7 ? 1 + 0.16 * (1 - s.alt / 0.7) : 1;
    const thrustAccel = gravity * (collective / HOVER_MOTOR_NORM) * sagFactor * groundBoost;
    const propwash = s.climb < -1.2 && Math.hypot(s.vx, s.vz) < 1.2 ? Math.sin((s.elapsed || 0) * 17) * 6 : 0;
    s.pitchRate += (PITCH_TORQUE_DEG_S2 * pitchCmd + propwash - ANGULAR_DAMPING * s.pitchRate) * h;
    s.rollRate += (ROLL_TORQUE_DEG_S2 * rollCmd - propwash - ANGULAR_DAMPING * s.rollRate) * h;
    s.rate += (YAW_TORQUE_DEG_S2 * yawCmd - ANGULAR_DAMPING * s.rate) * h;

    s.quat = integrateBodyQuat(
      s.quat,
      s.pitchRate * radians,
      -s.rate * radians,
      -s.rollRate * radians,
      h,
    );

    const [wx, wy, wz] = bodyUpWorld(s.quat);
    const airVx = s.vx - wind;
    const drag = LINEAR_DRAG * Math.hypot(airVx, s.vz);
    s.vx += (thrustAccel * wx - drag * airVx) * h;
    s.vz += (thrustAccel * wz - drag * s.vz) * h;
    s.climb += (thrustAccel * wy - gravity - LINEAR_DRAG * Math.abs(s.climb) * s.climb) * h;

    s.x += s.vx * h;
    s.z += s.vz * h;
    s.alt += s.climb * h;
    t += h;

    if (s.alt <= 0.15) throw Error(`Crashed into ground at t=${t.toFixed(2)}s`);
    if (outsideAirspace(s.x, s.z, s.alt)) throw Error(`Left airspace at t=${t.toFixed(2)}s`);
    if (blocks.some(([x, z, w, d, height]) => Math.abs(s.x - x) < w + 0.7 && Math.abs(s.z - z) < d + 0.7 && s.alt < height + 0.7)) {
      throw Error(`Obstacle collision during maneuver at t=${t.toFixed(2)}s`);
    }
  }

  syncEulerFromQuat(s);
  goal.time = end;
  s.throttle = Math.min(100, collective * 100);
  s.speed = Math.hypot(s.vx, s.vz);
  s.elapsed = (s.elapsed || 0) + dt;
  return end >= duration - 1e-9;
}

/** Measure total tilt angle (degrees) between body-up and world-up from quaternion or Euler pose. */
export function tiltDegrees(s) {
  const q = s.quat ?? quatFromYXZ(s.pitch || 0, s.yaw || 0, s.roll || 0);
  const [, wy] = bodyUpWorld(q);
  return Math.acos(clampUnit(wy)) / radians;
}

/**
 * Recover level hover after an open-loop motor sequence, rejecting unrecoverable inverted poses.
 */
export function advanceStabilize(s, dt, blocks, wind) {
  const goal = s.goal;
  const duration = Math.max(0.2, Math.min(4, Number(goal.step[1]) || 0.8));
  if (!goal.checked) {
    s.quat ??= quatFromYXZ(s.pitch || 0, s.yaw || 0, s.roll || 0);
    syncEulerFromQuat(s);
    const tilt = tiltDegrees(s);
    if (tilt > 75) {
      throw Error(
        `Unrecoverable attitude before stabilize (${Math.round(s.pitch)}° pitch, ${Math.round(s.roll)}° roll)`,
      );
    }
    goal.checked = true;
  }

  let t = goal.time || 0;
  const end = Math.min(t + dt, duration);
  const h = end - t;
  s.pitchRate = (s.pitchRate || 0) * Math.exp(-8 * h);
  s.rollRate = (s.rollRate || 0) * Math.exp(-8 * h);
  s.rate = (s.rate || 0) * Math.exp(-6 * h);
  s.pitch *= Math.exp(-5.5 * h);
  s.roll *= Math.exp(-5.5 * h);
  s.quat = quatFromYXZ(s.pitch, s.yaw || 0, s.roll);

  const airVx = s.vx - wind;
  const drag = 2.6 + LINEAR_DRAG * Math.hypot(airVx, s.vz);
  s.vx += (-drag * airVx) * h;
  s.vz += (-drag * s.vz) * h;
  s.climb += (-4.2 * s.climb) * h;
  s.x += s.vx * h;
  s.z += s.vz * h;
  s.alt += s.climb * h;

  if (s.alt <= 0.15) throw Error(`Ground contact during recovery (alt ${s.alt.toFixed(2)} m)`);
  if (outsideAirspace(s.x, s.z, s.alt)) throw Error("Left airspace during recovery");
  if (blocks.some(([x, z, w, d, height]) => Math.abs(s.x - x) < w + 0.7 && Math.abs(s.z - z) < d + 0.7 && s.alt < height + 0.7)) {
    throw Error("Obstacle collision during recovery");
  }

  goal.time = end;
  s.throttle = Math.min(100, Math.max(0, 45.9 * (1 - 0.35 * s.climb)));
  s.speed = Math.hypot(s.vx, s.vz);
  s.elapsed = (s.elapsed || 0) + dt;
  if (end >= duration - 1e-9) {
    s.pitch = s.roll = s.pitchRate = s.rollRate = s.rate = s.vx = s.vz = s.climb = s.speed = 0;
    s.quat = null;
    return true;
  }
  return false;
}
