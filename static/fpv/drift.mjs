// Dashboard observations only. The aircraft's internal Loiter target is not in this stream.
const FLIGHT_MODE_NAMES = new Map([
  [0, "Stabilize"],
  [1, "Acro"],
  [2, "AltHold"],
  [3, "Auto"],
  [4, "Guided"],
  [5, "Loiter"],
  [6, "RTL"],
  [9, "Land"],
]);

const MAX_FRESH_AGE_SECONDS = 3;
const MAX_SETTLE_SPEED_MPS = 0.5;
const SETTLING_WINDOW_SECONDS = 7;
const MIN_SETTLE_SAMPLES = 4;
const MIN_SETTLE_DURATION_SECONDS = 3;
const MAX_SETTLE_SPREAD_METERS = 1.5;
const CLEAR_ALARM_RADIUS_METERS = 2;
const ALARM_PERSIST_SECONDS = 3;
const LOITER_MODE_ID = 5;
const EXPECTED_MODE_SLOTS = 6;

export const warningRadius = 3;

/** Return true if a telemetry age measurement is non-negative and within MAX_FRESH_AGE_SECONDS. */
const isFresh = (age) =>
  Number.isFinite(age) && age >= 0 && age <= MAX_FRESH_AGE_SECONDS;

/** Translate an ArduCopter numeric custom_mode code into its dashboard display label. */
export const modeName = (mode) => FLIGHT_MODE_NAMES.get(mode) ?? mode ?? "—";

/** Return the precondition failure label if telemetry is unsuitable for Loiter drift tracking. */
function preconditionFailure(status, point) {
  if (!status.flight_controller || !isFresh(status.heartbeat_age)) {
    return "Link unavailable";
  }

  if (status.armed !== true) {
    return status.armed === false ? "Disarmed" : "Arm state unknown";
  }

  if (status.mode == null) return "Mode unknown";
  if (modeName(status.mode) !== "Loiter") return "Outside Loiter";
  if (!status.gps || !Number.isFinite(point.x) || !Number.isFinite(point.z)) {
    return "GPS unavailable";
  }

  const invalidSampleAge =
    status.sample_age &&
    (!isFresh(status.sample_age.position) || !isFresh(status.sample_age.gps));
  if (invalidSampleAge) return "GPS stale";

  return "";
}

/** Create a stateful Loiter hold observer with settling filter, hysteresis, and offset alarm. */
export function driftWatch() {
  let reference = null;
  let samples = [];
  let excessSince = null;
  let alarm = false;
  let lastStamp = null;
  let lastPoll = null;

  /** Reset all settled Loiter reference samples and alarm flags. */
  function clear() {
    reference = null;
    samples = [];
    excessSince = null;
    alarm = false;
    lastStamp = null;
    lastPoll = null;
  }

  /** Collect settled low-speed samples to establish a stable observed Loiter center. */
  function trySettleReference(status, point, now, distinct) {
    const tooFastOrStale =
      !Number.isFinite(point.speed) ||
      point.speed < 0 ||
      point.speed > MAX_SETTLE_SPEED_MPS ||
      (status.sample_age && !isFresh(status.sample_age.speed));

    if (tooFastOrStale) {
      clear();
      return { error: "Awaiting low speed" };
    }

    if (distinct) samples.push({ x: point.x, z: point.z, time: now });
    samples = samples.filter((sample) => now - sample.time <= SETTLING_WINDOW_SECONDS);

    if (samples.length < MIN_SETTLE_SAMPLES || now - samples[0].time < MIN_SETTLE_DURATION_SECONDS) {
      return { label: "Settling" };
    }

    const mean = (key) =>
      samples.reduce((sum, sample) => sum + sample[key], 0) / samples.length;
    const center = { x: mean("x"), z: mean("z") };
    const unstable = samples.some(
      (sample) => Math.hypot(sample.x - center.x, sample.z - center.z) > MAX_SETTLE_SPREAD_METERS,
    );

    if (unstable) return { label: "Fix varying" };

    reference = center;
    return null;
  }

  /** Ingest one telemetry update and report current offset meters and hysteresis alarm state. */
  function update(status, point, now) {
    const failure = preconditionFailure(status, point);
    if (failure) {
      clear();
      return { label: failure };
    }

    if (lastPoll != null && now - lastPoll > MAX_FRESH_AGE_SECONDS) clear();
    lastPoll = now;

    const stamp = status.position_stamp ?? now;
    const distinct = lastStamp !== stamp;
    lastStamp = stamp;

    if (!reference) {
      const pending = trySettleReference(status, point, now, distinct);
      if (pending?.error) return { label: pending.error };
      if (pending) return pending;
    }

    const meters = Math.hypot(point.x - reference.x, point.z - reference.z);
    if (meters < warningRadius) {
      excessSince = null;
    } else if (distinct) {
      excessSince ??= now;
    }

    const priorAlarm = alarm;
    if (distinct && excessSince != null && now - excessSince >= ALARM_PERSIST_SECONDS) {
      alarm = true;
    }
    if (meters < CLEAR_ALARM_RADIUS_METERS) alarm = false;

    return {
      reference,
      meters,
      alarm,
      alert: alarm && !priorAlarm,
      label: alarm ? "Offset alert" : "Watching",
    };
  }

  clear();
  return { clear, update };
}

/** Summarize which RC channel switch positions (`FLTMODE1..6`) map to Loiter (`5`). */
export function loiterAssignments(rows) {
  const slots = rows.filter((row) => /^FLTMODE[1-6]$/.test(row.name));
  const assigned = slots
    .filter((row) => row.value === LOITER_MODE_ID)
    .map((row) => row.name.slice(-1))
    .sort();

  if (assigned.length) return "Loiter slots " + assigned.join(", ");

  return slots.length === EXPECTED_MODE_SLOTS
    ? "No Loiter slot assigned"
    : "Loiter slots unknown";
}

/** Audit ArduPilot failsafe, battery monitor, and arming-check parameters from controller readback. */
export function auditParameters(rows) {
  if (!Array.isArray(rows) || !rows.length) {
    return { ok: false, warnings: ["No parameters read"], remediations: [], summary: "Audit unavailable" };
  }
  const map = new Map(rows.map((r) => [r.name, r.value]));
  const warnings = [];
  const remediations = [];
  if (map.get("BATT_MONITOR") === 0) {
    warnings.push("BATT_MONITOR=0 (pack telemetry off)");
    remediations.push("Set BATT_MONITOR=4 for voltage + current pack sensing");
  }
  if (map.get("FS_THR_ENABLE") === 0) {
    warnings.push("FS_THR_ENABLE=0 (radio failsafe off)");
    remediations.push("Set FS_THR_ENABLE=1 (RTL on RC loss)");
  }
  if (map.get("FS_GCS_ENABLE") === 0) {
    warnings.push("FS_GCS_ENABLE=0 (GCS failsafe off)");
    remediations.push("Set FS_GCS_ENABLE=1 (RTL on link loss)");
  }
  if (map.get("FS_GPS_ENABLE") === 0) {
    warnings.push("FS_GPS_ENABLE=0 (GPS failsafe off)");
    remediations.push("Set FS_GPS_ENABLE=1 (Land/AltHold on GPS loss)");
  }
  if (map.get("ARMING_CHECK") === 0) {
    warnings.push("ARMING_CHECK=0 (pre-arm checks disabled)");
    remediations.push("Set ARMING_CHECK=1 to re-enable all pre-arm safety checks");
  }
  if (!map.has("FLTMODE1")) {
    warnings.push("Missing flight mode slots");
  } else if (![1, 2, 3, 4, 5, 6].some((i) => map.get(`FLTMODE${i}`) === LOITER_MODE_ID)) {
    warnings.push("No Loiter mode slot");
    remediations.push("Assign FLTMODE5=5 (or another switch slot) to Loiter");
  }
  return {
    ok: warnings.length === 0,
    warnings,
    remediations,
    summary: warnings.length ? `Audit warnings: ${warnings.join(", ")}` : "Failsafe audit: OK",
  };
}
