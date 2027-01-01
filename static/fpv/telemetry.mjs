// Keep the existing export formats stable for downstream analysis.
const LIVE_COLUMNS =
  "time,x,z,alt,yaw,roll,pitch,speed,climb,latitude,longitude,voltage,battery".split(",");
const REPLAY_COLUMNS =
  "time,x,z,alt,speed,yaw,roll,pitch,climb,latitude,longitude,satellites,fix,hdop,battery,voltage,armed,mode".split(",");
const HOVER_SPEED_THRESHOLD_MPS = 0.1;

/** Escape a single CSV field using RFC 4180 doubling of quotes when required. */
function csvCell(value) {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

/** Serialize an array of telemetry row objects using a fixed header column list. */
function formatCsv(rows, columns) {
  const lines = rows.map((row) =>
    columns.map((key) => csvCell(row[key])).join(","),
  );
  return [columns.join(","), ...lines].join("\n");
}

/** Format simulated/live flight samples into the live recorder CSV column layout. */
export const liveCsv = (rows) => formatCsv(rows, LIVE_COLUMNS);

/** Format controller telemetry rows into the replay export CSV column layout. */
export const replayCsv = (rows) => formatCsv(rows, REPLAY_COLUMNS);

/** Determine the human-readable simulator phase label from craft goal and stick activity. */
export function simulationMode(aircraft, controls) {
  if (aircraft.goal?.step[0] === "takeoff") {
    return aircraft.alt ? "Taking off" : "Spooling up";
  }
  if (aircraft.goal?.step[0] === "land") return "Landing";
  if (controls.hasPlan) return "Plan";
  if (controls.manual) return "Manual";
  if (!aircraft.alt) return "Ground";
  if (controls.bank) return "Bank";
  return aircraft.speed > HOVER_SPEED_THRESHOLD_MPS ? "Braking" : "Hover";
}

/** Extract a normalized CSV-compatible telemetry sample from aircraft and link state. */
export function readSample(aircraft, status, elapsed) {
  const { x, z, alt, yaw, roll, pitch, speed, climb } = aircraft;
  const { voltage_v, battery_pct, satellites, fix, hdop, throttle } =
    status.telemetry ?? {};
  const [latitude, longitude] = status.position ?? [];

  return {
    time: Number(elapsed.toFixed(2)),
    x,
    z,
    alt,
    yaw,
    roll,
    pitch,
    speed,
    climb,
    latitude,
    longitude,
    voltage: voltage_v,
    battery: battery_pct,
    satellites,
    fix,
    hdop,
    throttle: aircraft.throttle ?? throttle,
  };
}

/** Compute mean nearest-point horizontal path deviation (m) between logged samples and a planned trajectory. */
export function meanTrackDeviation(samples = [], planned = []) {
  if (!Array.isArray(samples) || !Array.isArray(planned) || !samples.length || !planned.length) {
    return null;
  }
  let total = 0;
  let count = 0;
  for (const s of samples) {
    if (!Number.isFinite(s?.x) || !Number.isFinite(s?.z)) continue;
    let best = Infinity;
    for (const p of planned) {
      if (!Number.isFinite(p?.x) || !Number.isFinite(p?.z)) continue;
      const d = Math.hypot(s.x - p.x, s.z - p.z);
      if (d < best) best = d;
    }
    if (Number.isFinite(best)) {
      total += best;
      count++;
    }
  }
  return count ? total / count : null;
}
