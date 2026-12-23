import { modeName } from "./drift.mjs";
import { interpret, parseFlight, planText } from "./conversation.mjs";
import { continuous, inspection } from "./vision.mjs";
import { labels } from "./pilot.mjs";
import { onPad, predict } from "./dynamics.mjs";

const MAX_HEARTBEAT_AGE_SECONDS = 3;
const MAX_REQUEST_CHARS = 1200;
const FORBIDDEN_LIVE_TERMS =
  /\b(?:arm|disarm|motor|motors|override|propeller|failsafe|firmware|run plan|execute|read controller|take a photo)\b/i;
const BODY_RELATIVE_STEPS = new Set(["w", "a", "s", "d"]);

/** Check whether controller status reflects a live, non-stale heartbeat. */
function hasFreshHeartbeat(status, elapsed) {
  const age = status.heartbeat_age;
  return (
    Boolean(status.flight_controller) &&
    Number.isFinite(age) &&
    age >= 0 &&
    age + elapsed <= MAX_HEARTBEAT_AGE_SECONDS
  );
}

/** Format a spoken/textual summary of flight state, Loiter watch, telemetry, and GPS distance. */
export function report(status, point, elapsed) {
  if (!hasFreshHeartbeat(status, elapsed)) {
    return "No fresh controller heartbeat. Flight state unknown.";
  }

  const armState =
    status.armed === true
      ? "Armed"
      : status.armed === false
        ? "Disarmed"
        : "Arm state unknown";
  const parts = [armState];

  if (status.mode != null) parts.push("Mode " + modeName(status.mode));

  if (point?.drift?.reference) {
    parts.push(point.drift.meters.toFixed(1) + " meters from observed Loiter reference");
  } else if (point?.drift?.label) {
    parts.push("Position watch: " + point.drift.label);
  }

  if (point?.drift?.view) parts.push("Camera comparison. " + point.drift.view);

  const metrics = status.telemetry || {};
  const formatters = [
    ["Relative altitude", metrics.relative_alt_m, "meters", 1],
    ["Ground speed", metrics.speed_mps, "meters per second", 1],
    ["Heading", metrics.heading, "degrees", 1],
    ["Battery", metrics.voltage_v ?? metrics.battery2_v, "volts", 1],
    ["Charge", metrics.battery_pct, "percent", 0],
    ["Current", metrics.current_a ?? metrics.battery2_a, "amps", 1],
    ["Board 5V", metrics.board_v, "volts", 2],
  ];

  for (const [name, value, unit, digits] of formatters) {
    if (Number.isFinite(value)) {
      parts.push(`${name} ${value.toFixed(digits)} ${unit}`);
    }
  }

  if (status.gps && Number.isFinite(point?.x) && Number.isFinite(point.z)) {
    parts.push(Math.hypot(point.x, point.z).toFixed(1) + " meters from first fix");
  } else {
    parts.push("GPS unavailable");
  }

  return parts.join(". ") + ".";
}

/** Parse or locally translate a Flight test route request without sending commands to the drone. */
export async function draft(text, context, signal) {
  const request = text.trim().replace(/^(?:preview|plan)[:,]? +/i, "");
  if (!request || request.length > MAX_REQUEST_CHARS || FORBIDDEN_LIVE_TERMS.test(request)) {
    throw Error(
      "No command sent. Flight test cannot arm, run motor tests or execute plans.",
    );
  }

  const mission = inspection(request);
  if (mission) {
    return {
      summary:
        "Building inspection needs surveyed dimensions and clearance. A single image cannot establish a route. Use Simulation to rehearse it.",
    };
  }

  const direction = continuous(request, context.last);
  if (direction) {
    return {
      summary: labels[direction] + " until stopped. No fixed endpoint to plot.",
      last: direction,
    };
  }

  const altitude = context.altitude;
  let steps;
  try {
    steps = parseFlight(request, altitude, context.last);
  } catch {
    const result = await interpret(request, { ...context, altitude, signal });
    if (result.question) return { ...result, summary: result.question };
    steps = result.steps;
  }

  const previous = structuredClone(steps);
  const summary = planText(previous);
  return {
    summary,
    previous,
    context: "Draft: " + summary,
    last: previous.at(-1)?.[0],
  };
}

/** Project a disarmed bench route preview onto the GPS map relative to the live fix. */
// Relative rehearsal only. Never infer heading, launch position or obstacle clearance.
export function overlay(steps, point, status, elapsed) {
  const hasGpsAnchor =
    Boolean(steps) &&
    Boolean(status.gps) &&
    Number.isFinite(point?.x) &&
    Number.isFinite(point.z) &&
    hasFreshHeartbeat(status, elapsed);
  if (!hasGpsAnchor) return { reason: "No fresh GPS anchor." };

  if (status.armed !== false) {
    return { reason: "Map rehearsal requires a disarmed aircraft." };
  }

  if (steps.some(([key]) => key === "home")) {
    return { reason: "Controller home coordinates unavailable." };
  }

  if (!Number.isFinite(point.yaw) && steps.some(([key]) => BODY_RELATIVE_STEPS.has(key))) {
    return { reason: "Heading unavailable for body-relative movement." };
  }

  const start = onPad();
  start.yaw = Number.isFinite(point.yaw) ? point.yaw : 0;

  try {
    const result = predict(start, steps, []);
    return {
      path: result.path.map((waypoint) => ({
        x: point.x + waypoint.x - start.x,
        z: point.z + waypoint.z - start.z,
      })),
      reason: "Map rehearsal from current fix. Terrain and obstacles unchecked.",
    };
  } catch (error) {
    return { reason: error.message };
  }
}
