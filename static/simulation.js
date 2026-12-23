"use strict";

const GRAVITY_MPS2 = 9.81;
const AIR_DRAG_COEFF = 0.12;
const SUBSTEP_MAX_DT = 1 / 120;
const DEG_TO_RAD = Math.PI / 180;
const MAX_SPEED_MPS = 5;
const ACCEL_MPS2 = 2.8;
const BRAKING_MPS2 = 3.6;
const MAX_TURN_DPS = 70;
const TURN_ACCEL_DPS2 = 210;
const CLIMB_ACCEL_MPS2 = 2.4;
const MANUAL_CLIMB_SPEED_MPS = 1.6;
const MANUAL_DESCENT_SPEED_MPS = 1.1;
const TAKEOFF_TARGET_ALT_M = 2;
const ARRIVE_DIST_M = 0.035;
const ARRIVE_SPEED_MPS = 0.08;

/** Ramp a current rate linearly toward target within +/- maxDelta. */
function rampRate(current, target, rateLimit, dt) {
  return current + Math.max(-rateLimit * dt, Math.min(rateLimit * dt, target - current));
}

// Browser-only practice model. Positions in meters east/south, height above a
// level surface, clockwise heading from north. Time is in seconds.
class PracticeFlight {
  /** Construct a stationary grounded practice quadcopter in setup phase. */
  constructor() {
    this.active = false;
    this.phase = "setup";
    this.home = null;
    this.x = this.y = this.yaw = 0;
    this.vx = this.vy = this.turn = 0;
    this.resetHeight(0);
  }

  /** Reset altitude target level, vertical speed, and tilt-dip compensation offsets. */
  resetHeight(height) {
    this.level = height;
    this.climbRate = 0;
    this.heightOffset = this.offsetRate = this.liftCorrection = 0;
  }

  /** Current height above ground incorporating transient tilt dip compensation. */
  get z() {
    return Math.max(0, this.level + this.heightOffset);
  }

  /** Current instantaneous vertical speed including dip-recovery oscillation. */
  get vz() {
    return this.climbRate + this.offsetRate;
  }

  /** Track the pilot's requested climb separately so a dip never moves the hold target. */
  advanceHeight(dt, targetRate, vx, vy) {
    // Estimate tilt from horizontal acceleration plus the thrust needed to oppose drag.
    const ax = (vx - this.vx) / dt + AIR_DRAG_COEFF * this.vx;
    const ay = (vy - this.vy) / dt + AIR_DRAG_COEFF * this.vy;
    const cosTilt = GRAVITY_MPS2 / Math.hypot(GRAVITY_MPS2, ax, ay);
    const liftLoss = GRAVITY_MPS2 * (1 - cosTilt);

    // Delayed lift compensation and damped height recovery. The correction lingers
    // briefly as the aircraft levels out, allowing a small rebound.
    const response = 1.8;
    const damping = 3;
    const lagSeconds = 1;
    const az =
      this.liftCorrection -
      liftLoss -
      response ** 2 * this.heightOffset -
      damping * this.offsetRate;

    this.liftCorrection += ((liftLoss - this.liftCorrection) * dt) / lagSeconds;
    this.heightOffset += (this.offsetRate + 0.5 * az * dt) * dt;
    this.offsetRate += az * dt;

    const settled =
      liftLoss < 1e-6 &&
      this.liftCorrection < 0.001 &&
      Math.abs(this.heightOffset) < 0.001 &&
      Math.abs(this.offsetRate) < 0.001;
    if (settled) {
      this.heightOffset = this.offsetRate = this.liftCorrection = 0;
    }

    this.level += ((this.climbRate + targetRate) * dt) / 2;
    this.climbRate = targetRate;
  }

  /** Current horizontal ground speed in m/s. */
  get speed() {
    return Math.hypot(this.vx, this.vy);
  }

  /** Current horizontal Euclidean distance from the recorded home launch point. */
  get distance() {
    return this.home ? Math.hypot(this.home[0] - this.x, this.home[1] - this.y) : 0;
  }

  /** Latch the initial home position once grounded telemetry settles. */
  setHome(point) {
    if (this.z || this.phase !== "setup") return;
    this.home = [...point];
    [this.x, this.y] = point;
    this.phase = "ground";
  }

  /** Transition flight phase on valid pilot button commands (`takeoff`, `land`, `return`, `hold`). */
  action(name) {
    const airborne = this.z > 0;
    if (name === "takeoff" && this.phase === "ground") this.phase = "takeoff";
    if (name === "land" && airborne) this.phase = "landing";
    if (name === "return" && airborne && this.distance > 0.1) this.phase = "returning";
    if (name === "hold" && airborne) {
      this.phase = this.phase === "hold" ? "manual" : "hold";
    }
  }

  /** Substep integration so braking and turning remain frame-rate independent. */
  advance(dt, controls = {}) {
    // Substeps keep braking and turning consistent at different refresh rates.
    while (dt > 0) {
      const h = Math.min(dt, SUBSTEP_MAX_DT);
      this.step(h, controls);
      dt -= h;
    }
  }

  /** Resolve desired world velocity and yaw rate for the active flight phase. */
  _desiredVelocities(dt, { forward, right, climb, yaw }) {
    const manual = this.phase === "manual";
    let targetTurn = manual ? yaw * MAX_TURN_DPS : 0;

    if (this.phase === "returning" && this.distance > 0.5) {
      const bearing =
        (Math.atan2(this.home[0] - this.x, this.y - this.home[1]) * 180) / Math.PI;
      const error = ((bearing - this.yaw + 540) % 360) - 180;
      targetTurn = Math.max(-MAX_TURN_DPS, Math.min(MAX_TURN_DPS, error * 2.5));
    }

    const nextTurn = rampRate(this.turn, targetTurn, TURN_ACCEL_DPS2, dt);
    this.yaw = (this.yaw + ((nextTurn + this.turn) * dt) / 2 + 360) % 360;
    this.turn = nextTurn;

    if (manual) {
      const angle = this.yaw * DEG_TO_RAD;
      const scale = MAX_SPEED_MPS / Math.max(1, Math.hypot(forward, right));
      return {
        tx: (Math.sin(angle) * forward + Math.cos(angle) * right) * scale,
        ty: (-Math.cos(angle) * forward + Math.sin(angle) * right) * scale,
        tz: climb * (climb > 0 ? MANUAL_CLIMB_SPEED_MPS : MANUAL_DESCENT_SPEED_MPS),
      };
    }

    if (this.phase === "returning") {
      // Brake out of the previous direction first and slow smoothly near home.
      const dist = this.distance;
      const desiredSpeed = Math.min(MAX_SPEED_MPS, Math.sqrt(2 * ACCEL_MPS2 * dist), 1.8 * dist);
      return {
        tx: dist > 0 ? ((this.home[0] - this.x) * desiredSpeed) / dist : 0,
        ty: dist > 0 ? ((this.home[1] - this.y) * desiredSpeed) / dist : 0,
        tz: Math.min(0.8, Math.max(0, (TAKEOFF_TARGET_ALT_M - this.level) * 2)),
      };
    }

    if (this.phase === "takeoff") {
      return { tx: 0, ty: 0, tz: Math.min(1.5, 2 * (TAKEOFF_TARGET_ALT_M - this.z)) };
    }
    if (this.phase === "landing") {
      return { tx: 0, ty: 0, tz: -Math.min(MANUAL_DESCENT_SPEED_MPS, Math.max(0.16, this.z)) };
    }
    return { tx: 0, ty: 0, tz: 0 };
  }

  /** Advance one physics substep (<= 1/120 s) and trigger landing/takeoff/return transitions. */
  step(dt, { forward = 0, right = 0, climb = 0, yaw = 0 }) {
    if (dt <= 0 || this.phase === "setup" || this.phase === "ground") return;

    const { tx, ty, tz } = this._desiredVelocities(dt, { forward, right, climb, yaw });
    const dv = Math.hypot(tx - this.vx, ty - this.vy);
    const rate = Math.hypot(tx, ty) < this.speed ? BRAKING_MPS2 : ACCEL_MPS2;
    const blend = dv ? Math.min(1, (rate * dt) / dv) : 0;

    const vx = this.vx + (tx - this.vx) * blend;
    const vy = this.vy + (ty - this.vy) * blend;
    this.advanceHeight(dt, rampRate(this.climbRate, tz, CLIMB_ACCEL_MPS2, dt), vx, vy);
    this.x += ((this.vx + vx) * dt) / 2;
    this.y += ((this.vy + vy) * dt) / 2;
    this.vx = vx;
    this.vy = vy;

    if (this.z === 0) {
      this.vx = this.vy = this.turn = 0;
      this.resetHeight(0);
      this.phase = "ground";
    } else if (
      this.phase === "takeoff" &&
      Math.abs(this.z - TAKEOFF_TARGET_ALT_M) < 0.015 &&
      Math.abs(this.vz) < 0.05
    ) {
      this.resetHeight(TAKEOFF_TARGET_ALT_M);
      this.phase = "manual";
    } else if (
      this.phase === "returning" &&
      this.distance < ARRIVE_DIST_M &&
      this.speed < ARRIVE_SPEED_MPS
    ) {
      [this.x, this.y] = this.home;
      this.vx = this.vy = 0;
      this.phase = "hold";
    }
  }
}

if (typeof module !== "undefined") module.exports = PracticeFlight;
