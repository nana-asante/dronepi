import {flightGoal, flightRequest} from "./goal-dialogue.mjs";
import {
  createSupervisor,
  resolveGoalCommand,
  solvePlanPrerequisites,
} from "./agent.mjs";
import { modeName as modeNameLabel } from "./drift.mjs";
import { interpret, parseFlight, planText } from "./conversation.mjs";
import { brake, onPad, physics, physicsHz, predict } from "./dynamics.mjs";
import { launch, altitudeLimit, horizontalLimit } from "./navigation.mjs";
import { resolveVisualTarget } from "./live-tracks.mjs";
import { labels } from "./pilot.mjs";
import { continuous, inspection } from "./vision.mjs";

const MAX_HEARTBEAT_AGE_SECONDS = 3;
const MAX_REQUEST_CHARS = 1200;
const SHADOW_PATH_LIMIT = 400;
const SHADOW_SAMPLE_STEP = 6;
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

/** Rebase absolute map-frame goto steps relative to the local dynamics onPad origin. */
function rebaseSteps(steps, anchor = { x: 0, z: 0 }, localOrigin = launch) {
  const ax = anchor?.x ?? 0;
  const az = anchor?.z ?? 0;
  return steps.map((step) => {
    const copy = step.slice();
    const index = step[0] === "goto" || step[0] === "track" ? 1 : step[0] === "inspect" ? 2 : 0;
    if (index) for (const i of [index, ...(step[0] === "track" ? [] : [4])]) {
      if (!Number.isFinite(step[i]) || !Number.isFinite(step[i+1])) continue;
      copy[i] = Number((localOrigin.x + step[i] - ax).toFixed(3));
      copy[i+1] = Number((localOrigin.z + step[i+1] - az).toFixed(3));
    }
    return copy;
  });
}

/** Check hardware telemetry battery/geofence limits and return safety advisory notes. */
export function evaluateSafetyGates(status, prediction, anchor = { x: 0, z: 0 }) {
  const warnings = [];
  const tel = status?.telemetry || {};
  const pct = tel.battery_pct;
  const volts = tel.voltage_v ?? tel.battery2_v;
  if (Number.isFinite(pct) && pct < 25) warnings.push(`Low battery (${Math.round(pct)}%)`);
  if (Number.isFinite(volts) && volts > 0 && volts < 10.8) warnings.push(`Low voltage (${volts.toFixed(1)} V)`);
  if (prediction?.end) {
    const alt = prediction.end.alt;
    const dist = Math.hypot((prediction.end.x ?? 0) - launch.x, (prediction.end.z ?? 0) - launch.z);
    if (alt > altitudeLimit) warnings.push(`Exceeds ${altitudeLimit} m ceiling`);
    if (dist > horizontalLimit) warnings.push(`Exceeds ${horizontalLimit} m radius`);
  }
  return warnings;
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

  if (status.mode != null) parts.push("Mode " + modeNameLabel(status.mode));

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

/** Parse, goal-solve, or locally translate a Flight test route request without sending commands to the drone. */
export async function draft(text, context, signal) {
  const request = flightRequest(text).text;
  if (!request || request.length > MAX_REQUEST_CHARS || FORBIDDEN_LIVE_TERMS.test(request)) {
    throw Error(
      "No command sent. Flight test cannot arm, run motor tests or execute plans.",
    );
  }

  if (!(context.modelGoal && context.goalAgent !== false) && /\b(?:home|rtl|come back)\b/i.test(request)) {
    throw Error("Controller home coordinates unavailable. No command sent.");
  }
  const goalAgent = context.goalAgent !== false;
  const anchor = {
    x: Number.isFinite(context.x) ? context.x : 0,
    z: Number.isFinite(context.z) ? context.z : 0,
  };
  const yaw = Number.isFinite(context.yaw) ? context.yaw : 0;
  const altitude = Number.isFinite(context.altitude) ? Math.max(0, context.altitude) : 0;

  const rawBlocks = Array.isArray(context.blocks) ? context.blocks : [];
  const padOrigin = onPad();
  const blocks = rawBlocks.map(([cx, cz, hw, hd, h]) => [
    cx - anchor.x + padOrigin.x,
    cz - anchor.z + padOrigin.z,
    hw,
    hd,
    h,
  ]);
  if (goalAgent && Array.isArray(context.liveTargets) && context.liveTargets.length &&
      /\b(?:track|follow|face|approach|fly to|go to|head to)\b/i.test(request)) {
    const targetObj = resolveVisualTarget(context.liveTargets, request);
    if (targetObj?.block) {
      const [cx, cz] = targetObj.block;
      const altTarget = Math.max(3, altitude || 3);
      const steps = [];
      if (!altitude) steps.push(["takeoff", altTarget]);
      steps.push(["track", cx, cz, altTarget, 5]);
      const localCheck = predict({ ...onPad(), alt: altitude, yaw }, rebaseSteps(steps, anchor, onPad()), blocks);
      const gateNotes = evaluateSafetyGates(context.status, localCheck, anchor);
      return {
        previous: steps,
        anchor,
        notes: [`Track ${targetObj.label}`, ...gateNotes],
        trackLabel: targetObj.label,
        summary: `Track ${targetObj.label} (${Math.round(targetObj.meters)} m)`,
        last: "track",
        seconds: localCheck.seconds,
      };
    }
  }

  if (goalAgent && context.modelGoal) {
    const state = { ...onPad(), alt: altitude, yaw, angle:yaw };
    const result = await flightGoal(text, {
      state,
      blocks,
      live: true,
      memory: context.memory || context.dialogue,
      signal,
      anchor,
      last: context.last,
      journal: context.journal,
      observation: context.observation,
      snapshot: context.snapshot,
      skills: context.skills,
    });
    if (result.reply || result.question) return {...result, summary:result.reply || result.question};
    const previous = rebaseSteps(result.steps, state, anchor);
    const pred = predict(state, rebaseSteps(previous, anchor, state), blocks);
    const gateNotes = evaluateSafetyGates(context.status, pred, anchor);
    return {previous, anchor, memory:result.memory, dialogue:result.dialogue, notes:[...(result.notes || []), ...gateNotes],
      reasoning:result.reasoning, summary:result.summary, last:result.last, seconds:result.forecast.seconds};
  }

  // Defer real building perimeter inspections to Simulation since live camera frames lack building bounds.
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

  let steps;
  let notes = [];
  let target = null;

  if (goalAgent) {
    try {
      const resolved = resolveGoalCommand(
        request,
        { ...onPad(), alt: altitude, yaw },
        blocks,
        [],
        (cmd) => parseFlight(cmd, altitude, context.last),
        { relativeAnchor: anchor },
      );
      if (resolved?.steps?.length) {
        steps = resolved.steps;
        notes = resolved.notes || [];
        target = resolved.target || null;
      }
    } catch (error) {
      if (/outside ±|more than 0|already landed/i.test(error.message)) throw error;
      /* Fall through cleanly to direct/Ollama handling below. */
    }
  }

  if (!steps) {
    try {
      steps = parseFlight(request, altitude, context.last);
    } catch {
      const result = await interpret(request, { ...context, altitude, signal });
      if (result.question) return { ...result, summary: result.question };
      if (goalAgent) {
        const solved = solvePlanPrerequisites(
          result.steps,
          { ...onPad(), alt: altitude, yaw },
          blocks,
        );
        steps = solved.steps;
        notes = solved.notes;
      } else {
        steps = result.steps;
      }
    }
  }

  if (steps.some(([key]) => key === "home")) throw Error("Controller home coordinates unavailable.");
  let strictCheck;
  {
    // Validate goal and strict plans in the same frame used for rehearsal.
    const strictStart = { ...onPad(), alt: altitude, yaw };
    strictCheck = predict(strictStart, rebaseSteps(steps, anchor, strictStart), blocks);
  }
  const gateNotes = evaluateSafetyGates(context.status, strictCheck, anchor);

  const previous = structuredClone(steps);
  const summary = planText(previous);
  return {
    summary,
    notes: [...notes, ...gateNotes],
    target,
    anchor,
    previous,
    context: "Draft: " + summary,
    last: previous.at(-1)?.[0],
  };
}

/** A live map anchor requires both independent sensor samples and a heartbeat. */
export function freshAnchor(point, status, elapsed) {
  return (
    status.gps === true &&
    Number.isFinite(elapsed) && elapsed >= 0 &&
    [status.sample_age?.gps, status.sample_age?.position].every(
      age => Number.isFinite(age) && age >= 0 && age + elapsed <= MAX_HEARTBEAT_AGE_SECONDS
    ) &&
    Number.isFinite(point?.x) && Number.isFinite(point.z) &&
    hasFreshHeartbeat(status, elapsed)
  );
}

/** Project a disarmed bench route preview onto the GPS map relative to the live fix. */
// Relative rehearsal only. Never infer heading, launch position or obstacle clearance.
export function overlay(steps, point, status, elapsed, anchor) {
  const hasGpsAnchor = Boolean(steps) && freshAnchor(point, status, elapsed);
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
  const rebased = rebaseSteps(steps, point, start);

  try {
    const result = predict(start, rebased, []);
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

/** Build a relative dashed preview path at local origin when live GPS fix is absent indoors. */
export function localPreviewPath(steps, anchor = { x: 0, z: 0 }, yaw = 0) {
  if (!steps?.length || steps.some(([key]) => key === "home")) return null;
  const start = { ...onPad(), yaw: Number.isFinite(yaw) ? yaw : 0 };
  const rebased = rebaseSteps(steps, anchor, start);
  try {
    const result = predict(start, rebased, []);
    return result.path.map((waypoint) => ({
      x: anchor.x + waypoint.x - start.x,
      z: anchor.z + waypoint.z - start.z,
    }));
  } catch {
    return null;
  }
}

/** Create an isolated closed-loop shadow simulation session for preview-only Flight test rehearsal. */
export function createShadowSession({ steps, startPoint, target = null, anchor = { x: 0, z: 0 }, wind = 0, blocks = [] }) {
  if (steps.some(([key]) => key === "home")) throw Error("Controller home coordinates unavailable.");
  const anchorX = Number.isFinite(startPoint?.x) ? startPoint.x : anchor.x ?? 0;
  const anchorZ = Number.isFinite(startPoint?.z) ? startPoint.z : anchor.z ?? 0;
  const simState = {
    ...onPad(),
    yaw: Number.isFinite(startPoint?.yaw) ? startPoint.yaw : 0,
    angle: Number.isFinite(startPoint?.yaw) ? startPoint.yaw : 0,
  };
  const startLocal = { x: simState.x, z: simState.z };
  const queue = rebaseSteps(steps, {x:anchorX, z:anchorZ}, startLocal);
  const localBlocks = (Array.isArray(blocks) ? blocks : []).map(([cx, cz, hw, hd, h]) => [
    cx - anchorX + startLocal.x,
    cz - anchorZ + startLocal.z,
    hw,
    hd,
    h,
  ]);
  const localTarget = target
    ? {
        x: startLocal.x + (target.x - anchorX),
        z: startLocal.z + (target.z - anchorZ),
        alt: target.alt,
      }
    : null;

  const supervisor = createSupervisor();
  supervisor.begin(localTarget);
  const trail = [{ x: anchorX, z: anchorZ }];
  let tickCount = 0;
  let running = queue.length > 0;
  let noteText = running ? `Shadow loop · Step 1/${queue.length}` : "Shadow ready";

  const toWorldPoint = () => ({
    x: anchorX + (simState.x - startLocal.x),
    z: anchorZ + (simState.z - startLocal.z),
  });

  return {
    /** Return current shadow aircraft pose, trail, and status text in GPS-map meters. */
    snapshot() {
      const world = toWorldPoint();
      return {
        x: world.x,
        z: world.z,
        alt: simState.alt,
        yaw: simState.yaw,
        pitch: simState.pitch,
        roll: simState.roll,
        armed: simState.armed,
        speed: simState.speed,
        running,
        remaining: queue.length,
        note: noteText,
        trail,
      };
    },

    /** Advance closed-loop shadow physics and Goal Agent feedback checks over elapsed seconds. */
    tick(dt) {
      if (!running) return this.snapshot();

      let remaining = Math.max(0, dt);
      try {
        const loopNote = supervisor.tick(simState, queue, localBlocks, remaining);
        if (loopNote) noteText = loopNote;

        while (remaining > 1e-9 && queue.length) {
          const stepDt = Math.min(remaining, 1 / physicsHz);
          const finishedStep = physics(simState, stepDt, new Set(), queue, localBlocks, { wind });
          tickCount++;

          if (tickCount % SHADOW_SAMPLE_STEP === 0 || finishedStep) {
            trail.push(toWorldPoint());
            if (trail.length > SHADOW_PATH_LIMIT) trail.shift();
          }

          if (finishedStep) {
            if (!queue.length) {
              const trimNote = supervisor.verifyCompletion(simState, queue);
              if (trimNote) {
                noteText = trimNote;
                remaining -= stepDt;
                continue;
              }
            }
            noteText = queue.length
              ? `Shadow loop · ${labels[queue[0][0]]}`
              : simState.alt
                ? `Shadow complete · Holding at ${simState.alt.toFixed(1)} m (Not sent)`
                : "Shadow complete · Landed (Not sent)";
          }
          remaining -= stepDt;
        }

        if (!queue.length) running = false;
      } catch (error) {
        brake(simState);
        running = false;
        noteText = `Shadow stopped · ${error.message}`;
      }

      return this.snapshot();
    },

    /** Dynamically update an active visual-tracking target's world coordinates mid-flight. */
    updateTrackTarget(cx, cz) {
      if (!running || !queue.length || queue[0][0] !== "track") return false;
      if (!Number.isFinite(cx) || !Number.isFinite(cz)) return false;
      queue[0][1] = Number((startLocal.x + cx - anchorX).toFixed(3));
      queue[0][2] = Number((startLocal.z + cz - anchorZ).toFixed(3));
      if (simState.goal?.step === queue[0]) simState.goal = null;
      return true;
    },

    /** Halt shadow rehearsal immediately without touching the real drone. */
    stop() {
      brake(simState);
      running = false;
      supervisor.reset();
      noteText = "Shadow stopped (Not sent)";
    },
  };
}
