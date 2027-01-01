import {advanceRotation, advanceMotors, advanceStabilize, tiltDegrees} from "./motion.mjs";
import {
  compass,
  launch,
  outsideAirspace,
  horizontalLimit,
  altitudeLimit,
} from "./navigation.mjs";

export const physicsHz = 120;

const MAX_PREVIEW_SECONDS = 20 * 60;
const PATH_RECORD_INTERVAL_STEPS = 18;
const SPOOL_DURATION_SECONDS = 1;
const SPOOL_THROTTLE_PCT = 13;
const DEG_TO_RAD = Math.PI / 180;
const GRAVITY_MPS2 = 9.81;
const MANUAL_CRUISE_SPEED_MPS = 1.4;
const MANUAL_CRUISE_CLIMB_MPS = 0.65;
const MAX_YAW_RATE_DPS = 90;
const YAW_GAIN = 3;
const VELOCITY_GAIN = 3;
const SPEED_BRAKE_FACTOR = 1.38;
const QUADRATIC_DRAG_COEFF = 0.065;
const WIND_GUST_AMPLITUDE = 0.18;
const WIND_GUST_FREQ = 1.7;
const MANUAL_TILT_COMP = 1.05;
const OBSTACLE_ALT_MARGIN_M = 0.5;
const ARRIVAL_DIST_M = 0.035;
const ARRIVAL_ALT_M = 0.015;
const ARRIVAL_YAW_DEG = 0.35;
const ARRIVAL_RATE_DPS = 1;
const ARRIVAL_SPEED_MPS = 0.085;
const ARRIVAL_CLIMB_MPS = 0.04;

// Scale the owner's 2026-12-16 controller export into SI units.
// This approximates closed-loop response. It does not execute the firmware.
export const apm = {
  ANGLE_MAX: 4500,
  WPNAV_SPEED: 500,
  WPNAV_ACCEL: 100,
  WPNAV_SPEED_UP: 250,
  WPNAV_SPEED_DN: 150,
  WPNAV_ACCEL_Z: 100,
  PILOT_VELZ_MAX: 250,
  PILOT_ACCEL_Z: 250,
  LAND_SPEED: 50,
  STB_RLL_P: 4.5,
  STB_PIT_P: 4.5,
  STB_YAW_P: 4.5,
  POSCON_THR_HOVER: 459,
};

/** Clamp a symmetric scalar value into [-limit, limit]. */
const clamp = (value, limit) => Math.max(-limit, Math.min(value, limit));

/** Wrap an arbitrary unwrapped yaw angle into [0, 360) degrees. */
const wrapHeading = (degrees) => ((degrees % 360) + 360) % 360;

/** Read a paired +1 / -1 keyboard or virtual-stick axis from active keys. */
const readAxis = (keys, positiveKey, negativeKey) =>
  Number(keys.has(positiveKey)) - Number(keys.has(negativeKey));

/** Return a freshly initialized stationary disarmed state on the launch pad. */
export function onPad() {
  return {
    ...launch,
    alt: 0,
    yaw: 0,
    speed: 0,
    roll: 0,
    pitch: 0,
    climb: 0,
    armed: false,
    throttle: 0,
  };
}

/** Resolve one queued instruction tuple into a validated 3D world-frame target. */
function buildStepGoal(state, [key, value, inspectX, inspectZ, focusX, focusZ]) {
  if (!state.alt && !["takeoff", "hold"].includes(key)) {
    throw Error("Grounded · Start with “take off to 3 m”");
  }
  if (state.alt && key === "takeoff") {
    throw Error("Already airborne · Use climb or descend");
  }

  const bearingRad = (compass[key] ?? state.yaw) * DEG_TO_RAD;
  const forwardDist = key === "w" || Object.hasOwn(compass, key) ? value : key === "s" ? -value : 0;
  const rightDist = key === "d" ? value : key === "a" ? -value : 0;

  let x = state.x + forwardDist * Math.sin(bearingRad) + rightDist * Math.cos(bearingRad);
  let z = state.z - forwardDist * Math.cos(bearingRad) + rightDist * Math.sin(bearingRad);
  if (key === "goto") {
    x = value;
    z = inspectX;
  } else if (key === "inspect") {
    x = inspectX;
    z = inspectZ;
  } else if (key === "home") {
    x = launch.x;
    z = launch.z;
  } else if (key === "track") {
    const standoff = Number.isFinite(focusX) ? Math.max(2, focusX) : 5;
    const dx = value - state.x;
    const dz = inspectX - state.z;
    const dist = Math.hypot(dx, dz) || 1;
    const travel = Math.max(0, dist - standoff);
    x = state.x + (dx / dist) * travel;
    z = state.z + (dz / dist) * travel;
  }

  if (key === "motors" || key === "stabilize") {
    return { x: state.x, z: state.z, alt: state.alt, yaw: state.angle, wait: 0, spool: 0 };
  }

  const alt =
    key === "land"
      ? 0
      : key === "goto" || key === "track"
        ? inspectZ
        : ["takeoff", "above", "below", "altitude"].includes(key)
          ? value
          : state.alt + (key === "r" ? value : key === "f" ? -value : 0);

  if (key === "above" && value < state.alt) {
    throw Error("Already above this height. Use descend to instead.");
  }
  if (key === "below" && value > state.alt) {
    throw Error("Already below this height. Use climb to instead.");
  }
  if (outsideAirspace(x, z, alt)) {
    throw Error(`Target outside ±${horizontalLimit} m or 0–${altitudeLimit} m altitude`);
  }

  let yaw =
    key === "heading"
      ? state.angle + (((value - state.yaw + 540) % 360) - 180)
      : state.angle + (key === "q" ? -value : key === "e" ? value : 0);

  if (key === "rotate") yaw += value[2];
  // Face optional landmark focus or forward flight track during 3D waypoint transit.
  if (key === "goto") {
    if (Number.isFinite(focusX) && Number.isFinite(focusZ)) {
      const aimBearing = Math.atan2(focusX - x, z - focusZ) / DEG_TO_RAD;
      yaw = state.angle + (((aimBearing - state.yaw + 540) % 360) - 180);
    } else if (Math.hypot(x - state.x, z - state.z) > 0.4) {
      const travelBearing = Math.atan2(x - state.x, state.z - z) / DEG_TO_RAD;
      yaw = state.angle + (((travelBearing - state.yaw + 540) % 360) - 180);
    }
  } else if (key === "track") {
    const aimBearing = Math.atan2(value - x, z - inspectX) / DEG_TO_RAD;
    yaw = state.angle + (((aimBearing - state.yaw + 540) % 360) - 180);
  }

  return {
    x,
    z,
    alt,
    yaw,
    wait: key === "hold" ? value : 0,
    spool: key === "takeoff" ? SPOOL_DURATION_SECONDS : 0,
  };
}

/** Zero horizontal/vertical velocities, attitude tilt, and active step goal. */
export function brake(state) {
  state.vx = state.vz = state.climb = state.rate = state.speed = 0;
  state.goal = null;
  state.quat = null;
  state.pitchRate = state.rollRate = 0;
  if (!state.alt) {
    state.armed = false;
    state.throttle = 0;
  }
  state.roll = state.pitch = 0;
}

/** Advance takeoff motor spooling while keeping the aircraft on the ground. */
function advanceSpooling(state, dt) {
  state.armed = true;
  state.goal.spool = Math.max(0, state.goal.spool - dt);
  state.throttle = SPOOL_THROTTLE_PCT * (1 - state.goal.spool / SPOOL_DURATION_SECONDS);
  state.elapsed = (state.elapsed || 0) + dt;
  return false;
}

/** Integrate horizontal tilt attitude, drag, wind gusts, and XZ velocity for one physics tick. */
function integrateHorizontalMotion(state, dt, keys, { wind, manual, cruise }) {
  const goal = state.goal;
  const headingRad = state.yaw * DEG_TO_RAD;
  const cosYaw = Math.cos(headingRad);
  const sinYaw = Math.sin(headingRad);

  const forwardInput = readAxis(keys, "w", "s");
  const rightInput = readAxis(keys, "d", "a");
  const inputNorm = Math.max(1, Math.hypot(forwardInput, rightInput));

  const dx = goal ? goal.x - state.x : 0;
  const dz = goal ? goal.z - state.z : 0;
  const dist = Math.hypot(dx, dz);
  const maxAccel = apm.WPNAV_ACCEL / 100;
  const speedLimit = cruise ? MANUAL_CRUISE_SPEED_MPS : apm.WPNAV_SPEED / 100;
  const speedTarget = Math.min(speedLimit, Math.sqrt(SPEED_BRAKE_FACTOR * maxAccel * dist), 2 * dist);

  const targetVx = goal
    ? (dx * speedTarget) / (dist || 1)
    : (speedLimit * (forwardInput * sinYaw + rightInput * cosYaw)) / inputNorm;
  const targetVz = goal
    ? (dz * speedTarget) / (dist || 1)
    : (speedLimit * (-forwardInput * cosYaw + rightInput * sinYaw)) / inputNorm;

  let accelX = VELOCITY_GAIN * (targetVx - state.vx);
  let accelZ = VELOCITY_GAIN * (targetVz - state.vz);
  const accelRatio = Math.max(1, Math.hypot(accelX, accelZ) / maxAccel);
  accelX /= accelRatio;
  accelZ /= accelRatio;

  // Quadratic air drag and a gusting east wind. Assisted modes compensate mean drag.
  state.elapsed = (state.elapsed || 0) + dt;
  const airVx = state.vx - wind * (1 + WIND_GUST_AMPLITUDE * Math.sin(state.elapsed * WIND_GUST_FREQ));
  const dragCoeff = QUADRATIC_DRAG_COEFF * Math.hypot(airVx, state.vz);
  const netForceX = manual ? targetVx * MANUAL_TILT_COMP : accelX + airVx * dragCoeff;
  const netForceZ = manual ? targetVz * MANUAL_TILT_COMP : accelZ + state.vz * dragCoeff;

  const maxTiltDeg = apm.ANGLE_MAX / 100;
  const rollCmd = clamp(Math.atan2(netForceX * cosYaw + netForceZ * sinYaw, GRAVITY_MPS2) / DEG_TO_RAD, maxTiltDeg);
  const pitchCmd = clamp(Math.atan2(netForceZ * cosYaw - netForceX * sinYaw, GRAVITY_MPS2) / DEG_TO_RAD, maxTiltDeg);

  state.roll += ((state.alt ? rollCmd : 0) - state.roll) * apm.STB_RLL_P * dt;
  state.pitch += ((state.alt ? pitchCmd : 0) - state.pitch) * apm.STB_PIT_P * dt;

  const lateralAccel = GRAVITY_MPS2 * Math.tan(state.roll * DEG_TO_RAD);
  const rearAccel = GRAVITY_MPS2 * Math.tan(state.pitch * DEG_TO_RAD);
  state.vx += dt * (lateralAccel * cosYaw - rearAccel * sinYaw - airVx * dragCoeff);
  state.vz += dt * (lateralAccel * sinYaw + rearAccel * cosYaw - state.vz * dragCoeff);

  return dist;
}

/** Update heading rate and integrated unwrapped angle (plus camera-inward bearing for inspect legs). */
function integrateYawMotion(state, dt, keys, step) {
  const goal = state.goal;
  if (step?.[0] === "inspect") {
    const bearing = Math.atan2(step[4] - state.x, state.z - step[5]) / DEG_TO_RAD;
    goal.yaw = state.angle + (((bearing - state.yaw + 540) % 360) - 180);
  } else if (step?.[0] === "track") {
    const bearing = Math.atan2(step[1] - state.x, state.z - step[2]) / DEG_TO_RAD;
    goal.yaw = state.angle + (((bearing - state.yaw + 540) % 360) - 180);
  }

  const desiredYawRate = goal
    ? clamp(YAW_GAIN * (goal.yaw - state.angle), MAX_YAW_RATE_DPS)
    : MAX_YAW_RATE_DPS * readAxis(keys, "e", "q");
  state.rate += (desiredYawRate - state.rate) * apm.STB_YAW_P * dt;
  if (state.alt) state.angle += dt * state.rate;
  state.yaw = wrapHeading(state.angle);
}

/** Update climb rate, altitude, world XZ integration, collisions, and arrival settling. */
function integrateVerticalAndCheckCollisions(state, dt, keys, step, blocks, cruise) {
  const goal = state.goal;
  const dh = goal ? goal.alt - state.alt : 0;
  const climbTarget = goal
    ? Math.sign(dh) *
      Math.min(
        Math.abs(dh) * 2,
        Math.sqrt(1.7 * Math.abs(dh)),
        (step[0] === "land" ? apm.LAND_SPEED : dh > 0 ? apm.WPNAV_SPEED_UP : apm.WPNAV_SPEED_DN) / 100,
      )
    : readAxis(keys, "r", "f") * (cruise ? MANUAL_CRUISE_CLIMB_MPS : apm.PILOT_VELZ_MAX / 100);

  const verticalAccel = clamp(
    (climbTarget - state.climb) / dt,
    (goal ? apm.WPNAV_ACCEL_Z : apm.PILOT_ACCEL_Z) / 100,
  );
  state.climb += verticalAccel * dt;

  const alt = Math.max(0, state.alt + state.climb * dt);
  if (!alt) state.climb = state.vx = state.vz = state.rate = 0;

  const x = state.x + state.vx * dt;
  const z = state.z + state.vz * dt;
  if (outsideAirspace(x, z, alt)) throw Error("Simulation boundary reached");

  const collided = blocks.some(
    ([cx, cz, halfW, halfD, boxHeight]) =>
      alt < boxHeight + OBSTACLE_ALT_MARGIN_M && Math.abs(x - cx) < halfW && Math.abs(z - cz) < halfD,
  );
  if (collided) throw Error("Obstacle · Motion stopped");

  const groundCushion = alt > 0 && alt < 0.7 ? 1 - 0.14 * (1 - alt / 0.7) : 1;
  const propwashTilt = state.climb < -1.2 && Math.hypot(state.vx, state.vz) < 1.0 && step?.[0] !== "land"
    ? Math.sin((state.elapsed || 0) * 15) * 0.35
    : 0;
  if (propwashTilt) {
    state.roll += propwashTilt * dt * 4;
    state.pitch -= propwashTilt * dt * 4;
  }

  const throttlePct = alt
    ? Math.min(
        100,
        (((apm.POSCON_THR_HOVER / 10) * (1 + verticalAccel / GRAVITY_MPS2)) /
          (Math.cos(state.roll * DEG_TO_RAD) * Math.cos(state.pitch * DEG_TO_RAD))) *
          groundCushion,
      )
    : 0;

  Object.assign(state, {
    armed: alt > 0,
    alt,
    x,
    z,
    speed: Math.hypot(state.vx, state.vz),
    throttle: throttlePct,
  });

  return dh;
}

/** Advance one physical step of closed-loop simulated copter dynamics and step queue completion. */
export function physics(
  state,
  dt,
  keys,
  queue,
  blocks,
  { wind = 0, bank = false, cruise = false } = {},
) {
  state.vx ??= 0;
  state.vz ??= 0;
  state.angle ??= state.yaw;
  state.rate ??= 0;

  const step = queue[0];
  const manual = bank && !step;
  if (!step) state.goal = null;
  else if (state.goal?.step !== step) state.goal = { ...buildStepGoal(state, step), step };

  if (!state.alt && !step) {
    brake(state);
    return false;
  }
  if (step?.[0] === "rotate" && !state.goal.recovering) {
    advanceRotation(state,dt,blocks,wind);
    return false;
  }
  if (step?.[0] === "motors") {
    if (advanceMotors(state, dt, blocks, wind)) {
      state.goal = null;
      queue.shift();
      return true;
    }
    return false;
  }
  if (step?.[0] === "stabilize") {
    if (advanceStabilize(state, dt, blocks, wind)) {
      state.goal = null;
      queue.shift();
      return true;
    }
    return false;
  }
  if (state.goal?.spool > 0) return advanceSpooling(state, dt);

  const dist = integrateHorizontalMotion(state, dt, keys, { wind, manual, cruise });
  integrateYawMotion(state, dt, keys, step);
  const dh = integrateVerticalAndCheckCollisions(state, dt, keys, step, blocks, cruise);

  const goal = state.goal;
  const settled =
    goal &&
    dist < ARRIVAL_DIST_M &&
    Math.abs(dh) < ARRIVAL_ALT_M &&
    Math.abs(goal.yaw - state.angle) < ARRIVAL_YAW_DEG &&
    Math.abs(state.rate) < ARRIVAL_RATE_DPS &&
    state.speed < ARRIVAL_SPEED_MPS &&
    Math.abs(state.climb) < ARRIVAL_CLIMB_MPS;

  if (!settled) return false;

  goal.wait -= dt;
  if (goal.wait > 0) return false;

  Object.assign(state, {
    x: goal.x,
    z: goal.z,
    alt: goal.alt,
    angle: goal.yaw,
    yaw: wrapHeading(goal.yaw),
    vx: 0,
    vz: 0,
    speed: 0,
    climb: 0,
    rate: 0,
    goal: null,
  });
  if (!state.alt) brake(state);
  queue.shift();
  return true;
}

/** Rehearse steps on a cloned snapshot to validate obstacles, boundary limits, and final pose. */
// Rehearse on a detached state so a failed step cannot move the active aircraft.
export function predict(state, steps, blocks, settings = {}) {
  const simState = { ...state, goal: null };
  const queue = steps.slice();
  const path = [];
  const emptyKeys = new Set();

  for (let tick = 0; tick < physicsHz * MAX_PREVIEW_SECONDS; tick++) {
    if (tick % PATH_RECORD_INTERVAL_STEPS === 0) {
      path.push({ x: simState.x, z: simState.z, alt: simState.alt });
    }
    try {
      physics(simState, 1 / physicsHz, emptyKeys, queue, blocks, settings);
    } catch (error) {
      throw Error(`Step ${steps.length - queue.length + 1} · ${error.message}`);
    }
    if (!queue.length) {
      if (!settings.allowUnlevelEnd) {
        const tilt = tiltDegrees(simState);
        if (tilt > 25) {
          throw Error(
            `Ended un-upright (${Math.round(tilt)}° tilt, ${Math.round(simState.pitch || 0)}° pitch, ${Math.round(simState.roll || 0)}° roll). Add counter-torque or stabilize.`,
          );
        }
      }
      path.push({ x: simState.x, z: simState.z, alt: simState.alt });
      return { path, seconds: (tick + 1) / physicsHz, end: simState };
    }
  }

  throw Error("Plan exceeds 20 minutes or cannot settle");
}

/** Estimate horizontal wind vector and speed online from tilt-vs-acceleration drag residual. */
export function createWindEstimator() {
  let wx = 0;
  let wz = 0;
  let prev = null;

  return {
    update(sample, dt) {
      if (!sample || !Number.isFinite(dt) || dt <= 1e-4 || dt > 0.25) return this.read();
      const vx = sample.vx || 0;
      const vz = sample.vz || 0;
      const alt = sample.alt || 0;
      if (alt < 0.25 || Math.hypot(sample.roll || 0, sample.pitch || 0) > 35) {
        prev = { vx, vz };
        return this.read();
      }
      const yawRad = (sample.yaw || 0) * DEG_TO_RAD;
      const cosYaw = Math.cos(yawRad);
      const sinYaw = Math.sin(yawRad);
      const latAccel = GRAVITY_MPS2 * Math.tan((sample.roll || 0) * DEG_TO_RAD);
      const rearAccel = GRAVITY_MPS2 * Math.tan((sample.pitch || 0) * DEG_TO_RAD);
      const aTiltX = latAccel * cosYaw - rearAccel * sinYaw;
      const aTiltZ = latAccel * sinYaw + rearAccel * cosYaw;
      const obsAx = prev ? (vx - prev.vx) / dt : 0;
      const obsAz = prev ? (vz - prev.vz) / dt : 0;
      prev = { vx, vz };

      const dragX = aTiltX - obsAx;
      const dragZ = aTiltZ - obsAz;
      const dragMag = Math.hypot(dragX, dragZ);
      let instWx = 0;
      let instWz = 0;
      if (dragMag > 1e-4) {
        const airSpeed = Math.sqrt(dragMag / QUADRATIC_DRAG_COEFF);
        const denom = QUADRATIC_DRAG_COEFF * airSpeed;
        instWx = vx - dragX / denom;
        instWz = vz - dragZ / denom;
      }
      const alpha = 1 - Math.exp(-dt / 1.5);
      wx += alpha * (instWx - wx);
      wz += alpha * (instWz - wz);
      return this.read();
    },
    read() {
      const speed = Math.hypot(wx, wz);
      const heading = speed > 0.1
        ? ((((Math.atan2(wx, -wz) / DEG_TO_RAD) % 360) + 360) % 360)
        : 0;
      return { wx, wz, speed, heading };
    },
    get speed() { return Math.hypot(wx, wz); },
    reset() { wx = 0; wz = 0; prev = null; },
  };
}
