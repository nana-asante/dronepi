import { parse, clauses, describe, numbers, compass } from "./pilot.mjs";

const MAX_PLAN_STEPS = 12;
const MAX_HOLD_SECONDS = 60;
const MAX_ALTITUDE_METERS = 20;
const MAX_HORIZONTAL_METERS = 50;
const MAX_TURN_DEGREES = 360;
const DEFAULT_TAKEOFF_METERS = 3;
const HALF_TURN_DEGREES = 180;
const DEFAULT_NUDGE_METERS = 0.5;
const SMALL_NUDGE_METERS = 0.25;
const DEFAULT_NUDGE_TURN_DEGREES = 45;
const SMALL_NUDGE_TURN_DEGREES = 15;
const MIN_DESCENT_CLEARANCE_M = 0.2;
const MAX_CONTEXT_SENT_CHARS = 2400;
const MAX_CONTEXT_SAVED_CHARS = 2200;

// The interpreter can only suggest phrases accepted by the simulator's existing grammar.
const ACTION_PHRASES = {
  takeoff: "take off to",
  forward: "forward",
  back: "back",
  strafe_left: "move left",
  strafe_right: "move right",
  climb_by: "climb",
  descend_by: "descend",
  altitude: "set altitude to",
  yaw_left: "turn left",
  yaw_right: "turn right",
  face: "face",
  hold: "hover for",
  return_home: "return home",
  land: "land",
  square: "fly a",
  ...Object.fromEntries(
    Object.keys(compass).map((direction) => [direction, direction]),
  ),
};

const QUANTITY_PATTERN = /\d+(?:\.\d+)?|\.\d+/g;
const FOLLOW_UP_PATTERN =
  /^(?:actually|instead|make (?:it|that)|change|replace|same|again|repeat|do that|do it|but|no,|i meant|add |another |just |this time|and then|then )|\b(?:as before|that again|same thing|the last|that distance|that far)\b/;
const ANSWER_PATTERN =
  /^(?:about |just )?(\d+(?:\.\d+)?|\.\d+)\s*(meters?|metres?|m|degrees?|°|seconds?|secs?|s)?[.!]?$/;
const VAGUE_AMOUNT_PATTERN =
  /\b(?:a (?:little bit|little|bit|few|short distance|while|moment)|some distance|a ways)\b(?: (?:meters|seconds|degrees))?/;
const ANGLE_STEPS = new Set(["e", "q", "heading"]);

/** Convert one LLM schema `{action, value}` step into canonical grammar text. */
function stepToPhrase({ action, value }) {
  if (!Object.hasOwn(ACTION_PHRASES, action) || !Number.isFinite(value) || value < 0) {
    throw Error("Unrecognized action. Try a shorter command.");
  }

  const verb = ACTION_PHRASES[action];
  if (["return_home", "land"].includes(action)) {
    if (value !== 0) {
      throw Error(
        "Please separate the distance from the landing or return instruction.",
      );
    }
    return verb;
  }

  if (action === "hold") {
    return value === 0 ? "hover" : `${verb} ${value} seconds`;
  }
  if (action === "square") return `${verb} ${value} meter square`;

  const isDegrees = ["face", "yaw_left", "yaw_right"].includes(action);
  return `${verb} ${value}${isDegrees ? " degrees" : " meters"}`;
}

/** Normalize natural-language phrasing, punctuation, apostrophes, and fractional turns. */
export function normalizeSpeech(text) {
  return numbers(
    text.trim().toLowerCase().replaceAll("’", "'").replace(/\s+/g, " "),
  )
    .replace(/\ba couple (?:of )?/g, "2 ")
    .replace(/\b(?:a )?half (?:a )?turn\b/g, "180 degree turn")
    .replace(/\b(?:a )?quarter (?:of a )?turn\b/g, "90 degree turn")
    .replace(/\b(?:a )?full (?:turn|rotation)\b/g, "360 degree turn");
}

/** Extract ordered numeric quantities from text after speech normalization. */
function extractQuantities(text) {
  return (normalizeSpeech(text).match(QUANTITY_PATTERN) || []).map(Number);
}

/** Verify the model preserved requested number order and never invented numeric parameters. */
function checkValues(steps, original, context, reviewed = false) {
  const source = normalizeSpeech(original);
  const explicit = extractQuantities(source);
  const allowed = [...explicit, ...extractQuantities(context)];
  const requested = steps.map((step) => step.value);

  let cursor = -1;
  for (const qty of explicit) {
    const index = requested.indexOf(qty, cursor + 1);
    if (index < 0) {
      throw Error(
        "The proposed values didn't match the order of your request. Please separate the steps.",
      );
    }
    cursor = index;
  }

  for (const { action, value } of steps) {
    const isFixedDefault =
      (reviewed && !explicit.length && !allowed.length &&
        ((["yaw_left","yaw_right"].includes(action) && value === 45) || (action === "takeoff" && value === 1) || (action === "climb_by" && value === 0.5))) ||
      ["return_home", "land"].includes(action) ||
      (action === "hold" && value === 0) ||
      (action === "takeoff" && value === DEFAULT_TAKEOFF_METERS) ||
      (action === "yaw_right" && value === HALF_TURN_DEGREES && /around|opposite/.test(source)) ||
      (action === "face" &&
        Object.entries(compass).some(([key, deg]) => deg === value && source.includes(key)));

    if (!isFixedDefault && !allowed.includes(value)) {
      throw Error(
        `I couldn't verify the proposed ${action.replaceAll("_", " ")} value. Specify the distance, angle or duration.`,
      );
    }
  }
}

/** Verify that no requested maneuver clause was dropped or altered by model inference. */
function checkActions(steps, original, context) {
  const text = normalizeSpeech(original);
  const actions = steps.map((step) => step.action);
  const hasAction = (pattern) => actions.some((action) => pattern.test(action));

  if (/\b(back up|backwards?|reverse)\b/.test(text) && !actions.includes("back")) {
    throw Error("Please confirm how far to back up.");
  }
  if (/\b(slide|strafe|sidestep)\b/.test(text) && !actions.some((a) => a.startsWith("strafe_"))) {
    throw Error("Please give the direction and distance to slide.");
  }
  if (/\b(square)\b/.test(text) && !actions.includes("square")) {
    throw Error("Try “fly a 3 meter square”.");
  }

  for (const side of ["left", "right"]) {
    if (new RegExp(`\\b${side}\\b`).test(text) && !actions.some((a) => a.endsWith(`_${side}`))) {
      throw Error(`I couldn't verify the ${side} instruction. Say turn or move, then give a value.`);
    }
  }

  const combined = `${text} ${context.toLowerCase()}`;
  const landingPattern =
    /\b(land|landing|touch ?down|set (?:it |us |yourself )?down|put (?:it |us |yourself )?down|on the ground)\b/;
  const launchPattern =
    /\b(take ?off|liftoff|lift off|launch|airborne|in the air|up|rise|climb|ascend|off the ground|take us to)\b/;

  if (actions.includes("land") && !landingPattern.test(combined)) {
    throw Error("Did you mean to land? Please specify.");
  }
  if (landingPattern.test(text) && !actions.includes("land")) {
    throw Error("The landing step was unclear. Please add “then land”.");
  }
  if (actions.includes("takeoff") && !launchPattern.test(combined)) {
    throw Error("Grounded · Start with “take off to 3 m”.");
  }
  if (/\bhome\b/.test(text) && !actions.includes("return_home")) {
    throw Error("The return step was unclear. Please say “return home”.");
  }
  if (/\b(forward|ahead|forwards)\b/.test(text) && !actions.includes("forward")) {
    throw Error("I couldn't verify the forward movement.");
  }
  if (/\b(rotate|turn|spin|yaw)\b/.test(text) && !hasAction(/^(yaw_|face)/)) {
    throw Error("Please specify the turn angle and direction.");
  }
  if (/\b(wait|hover|hang out|hang there)\b/.test(text) && !actions.includes("hold")) {
    throw Error("Please clarify where to hover and for how long.");
  }
}

/** Compile reviewed actions without matching the user's words against command grammar. */
export function compileGoal(steps, original, prior) {
  if (!steps.length || steps.length > MAX_PLAN_STEPS) throw Error("Please shorten the plan.");
  checkValues(steps, original, prior, true);
  return parse(steps.map(stepToPhrase).join(", "));
}

/** Validate an AI-proposed plan against strict schema, numeric grounding, and clause parity. */
export function checkedPlan(proposal, original, context = "") {
  const steps = proposal.steps;
  if (!Array.isArray(steps) || !steps.length || steps.length > MAX_PLAN_STEPS || proposal.question) {
    throw Error("Please describe the plan in smaller steps.");
  }

  const command = steps.map(stepToPhrase).join(", ");
  checkValues(steps, original, context);
  checkActions(steps, original, context);
  return parse(command);
}

/** Reject negated, conditional, unsupported, or motor/arming commands cleanly before AI runs. */
function unsupportedReason(text) {
  if (/\b(orbit|circle around|in a circle|follow me|track me|find the|nearest|building|tree|person|car|hangar|obstacle|window|door)\b/.test(text)) {
    return "Try “inspect the building on the left” or “circle the hangar then land”. I can currently plan inspections around visible simulated buildings.";
  }
  if (/\b(don't|dont|do not|not|never|unless|if|or|except|without|avoid|instead of)\b/.test(text)) {
    return "Step 1 · Please give one positive, unconditional plan. I won't guess which actions to exclude.";
  }
  if (/\b(disarm|arm|motors?|propellers?|override|firmware|failsafe)\b/.test(text)) {
    return "I can only plan simulator movements. Try “take off to 3 m”.";
  }
  if (/\b(slowly|quickly|fast|slow|speed|mph|kph|simultaneously|while)\b|m\/s/.test(text)) {
    return "This simulator uses preset speeds and one step at a time. Please give distances and separate steps.";
  }
  if (/\b(minutes?|kilometers?)\b/.test(text)) {
    return "Please use meters or imperial distances, degrees and seconds.";
  }
  if (/[-−+]\s*\d|\d\s*[-–]\s*\d/.test(text)) {
    return "Give one positive number and a direction, such as “back 2 m”.";
  }
  return null;
}

/** Ask for an exact quantity when the user supplies a vague phrase like "a bit" or "a moment". */
function askForMissingValue(text) {
  const match = text.match(VAGUE_AMOUNT_PATTERN);
  if (!match) return null;

  const clause = text.slice(0, match.index).split(/,|\bthen\b|\band\b/).at(-1);
  const unit = /wait|hang|hold|hover|pause/.test(clause)
    ? "seconds"
    : /turn|spin|rotate|yaw/.test(clause)
      ? "degrees"
      : "meters";

  return {
    question: `How many ${unit} do you mean by “${match[0]}”?`,
    context: text,
    unit,
  };
}

/** Normalize an optional response unit suffix into meters, degrees, seconds, or empty string. */
function unitType(unit) {
  if (!unit) return "";
  if (/^(degrees?|°)$/.test(unit)) return "degrees";
  return unit.startsWith("s") ? "seconds" : "meters";
}

/** Determine the unit and upper safety limit associated with a step opcode. */
function stepConstraints(key) {
  if (ANGLE_STEPS.has(key)) return { unit: "degrees", max: MAX_TURN_DEGREES };
  if (key === "hold") return { unit: "seconds", max: MAX_HOLD_SECONDS };
  if (["takeoff", "above", "below", "altitude"].includes(key)) {
    return { unit: "meters", max: MAX_ALTITUDE_METERS };
  }
  return { unit: "meters", max: MAX_HORIZONTAL_METERS };
}

/** Handle follow-up "repeat" or "make it X" revisions on an unambiguous prior step. */
function revisePreviousPlan(text, previous) {
  if (!previous.length) return null;

  if (/^(?:do (?:it|that) again|repeat(?: that| the last plan)?|same again|again)[.!]?$/.test(text)) {
    return structuredClone(previous);
  }

  const correction = text.match(
    /^(?:actually,? )?(?:make (?:it|that)|change (?:it|that) to|i meant) (.+)$/,
  );
  const quantity = correction?.[1].match(ANSWER_PATTERN);
  if (!quantity) return null;

  const unit = unitType(quantity[2]);
  const candidates = previous.filter(([key, value]) => {
    if (!value && key !== "heading") return false;
    return !unit || unit === stepConstraints(key).unit;
  });

  if (candidates.length !== 1) {
    throw Error(
      "Which step should change? Please edit the original request using ↑ or retype the plan.",
    );
  }

  return previous.map((step) => {
    if (step !== candidates[0]) return step.slice();

    const [key] = step;
    const value = +quantity[1];
    if (value > stepConstraints(key).max || (!value && key !== "heading")) {
      throw Error("That value is out of range for this step.");
    }
    return [key, value];
  });
}

/** Handle bare direction requests ("fly up") and relative "more"/"less" adjustments. */
function parseShortAdjustment(text, altitude, previous, context) {
  const phrase = text
    .replace(/[.!?]+$/, "")
    .replace(/^(?:please |can you |could you )/, "")
    .replace(/ please$/, "");

  const movement = phrase.match(
    /^(?:(?:fly|go|move|head) )?(up|down|forward|forwards|back|backward|backwards|left|right|straight ahead|higher|lower|climb|descend)$/,
  );
  if (movement) {
    const direction = movement[1];
    const up = /^(up|higher|climb)$/.test(direction);
    if (!altitude && !up) {
      throw Error(
        "I'm on the ground. Say fly up first, then tell me where to go.",
      );
    }

    const action = up
      ? altitude
        ? "climb"
        : "take off to"
      : /^(down|lower|descend)$/.test(direction)
        ? "descend"
        : direction === "straight ahead"
          ? "forward"
          : direction;

    return {
      question:
        up && !altitude
          ? "How high should I take off, in meters?"
          : `How many meters should I move ${direction}?`,
      context: `${action} a bit`,
      unit: "meters",
    };
  }

  const adjustment = phrase.match(
    /^(?:(?:a little|a bit|a little bit) )?(more|less)(?: (.+))?$/,
  );
  if (!adjustment) return null;

  const [key, value] = previous.at(-1) || [];
  if (!value || !["takeoff", "w", "s", "a", "d", "r", "f", "q", "e", "hold"].includes(key)) {
    throw Error("What should I change? Try saying fly up or go forward.");
  }

  const isDraft = context.startsWith("Draft:");
  const sign = adjustment[1] === "more" ? 1 : -1;
  if (!isDraft && sign < 0) {
    throw Error("That move has finished. Tell me which direction to go next.");
  }

  const unit = stepConstraints(key).unit;
  const amount = adjustment[2]?.match(ANSWER_PATTERN);
  if (!amount) {
    if (adjustment[2]) throw Error(`Please give a number in ${unit}.`);
    return {
      question: `How many ${unit} ${adjustment[1]} for ${describe([key, value])}?`,
      context: `${isDraft ? "Draft: " : "Last: "}${adjustment[1]} a bit`,
      unit,
    };
  }

  if (amount[2] && unitType(amount[2]) !== unit) {
    throw Error(`Please answer in ${unit}.`);
  }

  const next = isDraft
    ? Number((value + sign * Number(amount[1])).toFixed(6))
    : Number(amount[1]);
  if (!(Number(amount[1]) > 0 && next > 0)) {
    throw Error("The amount and resulting step must be positive.");
  }

  const step = revisePreviousPlan(`make it ${next} ${unit}`, [
    [!isDraft && key === "takeoff" ? "r" : key, value],
  ])[0];
  return { steps: isDraft ? [...previous.slice(0, -1), step] : [step] };
}

/** Expand informal everyday English idioms into local grammar phrasing before fallback AI. */
function rewriteCasualSynonyms(normalized) {
  return normalized
    .replace(/\b(?:lift off|pop up|get (?:us |me )?(?:airborne|off the ground))\b/g, "take off")
    .replace(/\b(?:scoot|slide|shift|drift) (?:over )?/g, "move ")
    .replace(/\b(?:hang (?:out|there)|stay there)\b/g, "hover")
    .replace(/\b(?:bring (?:it|us) home|come (?:back )?home|come back to (?:where you started|the start))\b/g, "return home")
    .replace(/\b(?:put|set) (?:it|us) down\b/g, "land")
    .replace(/\b(?:go |move |fly )?(\d+(?:\.\d+)? meters) higher\b/g, "climb $1")
    .replace(/\b(?:go |move |fly )?(\d+(?:\.\d+)? meters) lower\b/g, "descend $1");
}

/** Call the cockpit's optional local Ollama translation endpoint and verify its proposed steps. */
async function requestLocalInterpretation(normalized, altitude, prior, signal) {
  const response = await fetch("/api/simulation/interpret", {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      "X-F450-Simulation": "preview",
    },
    body: JSON.stringify({
      text: normalized,
      altitude,
      context: prior.slice(0, MAX_CONTEXT_SENT_CHARS),
    }),
  });

  if (!response.headers.get("content-type")?.includes("application/json")) {
    throw Error(
      "Local AI (Ollama) is offline. Direct commands and goal navigation remain available.",
    );
  }

  const result = await response.json();
  if (!response.ok) {
    throw Error(
      result.error || "Local interpreter unavailable. Try a direct instruction.",
    );
  }

  if (result.question) {
    return {
      question: result.question,
      context: `${prior} ${normalized} → ${result.question}`.slice(-MAX_CONTEXT_SAVED_CHARS),
    };
  }

  return { steps: checkedPlan(result, normalized, prior), model: true };
}

/** Resolve clarifications, local revisions, casual synonyms, or fall back to local Gemma 4. */
export async function interpret(
  text,
  { altitude, context = "", question = "", previous = [], unit = "", signal },
) {
  let normalized = normalizeSpeech(text);
  const revision = revisePreviousPlan(normalized, previous);
  if (revision) return { steps: revision };

  if (question && unit) {
    const answer = normalized.match(ANSWER_PATTERN);
    if (answer) {
      if (answer[2] && unitType(answer[2]) !== unit) {
        throw Error(`Please answer in ${unit}.`);
      }
      normalized = context
        .replace(/^(Draft|Last): /, "")
        .replace(VAGUE_AMOUNT_PATTERN, `${answer[1]} ${unit}`);
    }
    if (answer && /^(Draft|Last): (more|less) a bit$/.test(context)) {
      return parseShortAdjustment(normalized, altitude, previous, context);
    }
    context = question = "";
  }

  const short = parseShortAdjustment(normalized, altitude, previous, context);
  if (short) return short;

  const refused = unsupportedReason(normalized);
  if (refused) throw Error(refused);

  const missing = askForMissingValue(normalized);
  if (missing) return missing;

  const prior = question || FOLLOW_UP_PATTERN.test(normalized) ? context : "";
  if (!prior) {
    try {
      return { steps: parse(rewriteCasualSynonyms(normalized)) };
    } catch {
      /* Free-form requests continue to local interpretation. */
    }
  }

  return requestLocalInterpretation(normalized, altitude, prior, signal);
}

/** Format a list of plan tuples into a single arrow-delimited summary string. */
export const planText = (steps) => steps.map(describe).join(" → ");

// Only complete, unambiguous phrases qualify for immediate simulator motion.
const NUDGES = [
  ["r", "Up", /^(up|higher|climb|rise|ascend)$/],
  ["f", "Down", /^(down|lower|descend)$/],
  ["w", "Forward", /^(forwards?|straight ahead|ahead)$/],
  ["s", "Back", /^(backwards?|back)$/],
  ["a", "Left", /^(left|to the left)$/],
  ["d", "Right", /^(right|to the right)$/],
];

/** Interpret short hands-free nudges ("forward", "up", "a bit more") safely for single-step execution. */
export function nudge(text, altitude, last) {
  const phrase = text
    .toLowerCase()
    .trim()
    .replace(/[.!?]+$/, "")
    .replace(/^(?:please |can you |could you )/, "")
    .replace(/ please$/, "");
  const direction = phrase
    .replace(/^(?:move|fly|go|head|slide) /, "")
    .replace(/^(?:a little |a bit )/, "")
    .replace(/ (?:a bit|a little|a little bit)$/, "");

  let move = NUDGES.find(([, , pattern]) => pattern.test(direction));
  let distance = DEFAULT_NUDGE_METERS;

  if (/^(?:a little |a bit |a little bit )?(?:more|less|again)$/.test(phrase)) {
    if (!last) return { message: "Which way? Try fly up or go forward." };

    if (last === "q" || last === "e") {
      const less = phrase.endsWith("less");
      const key = less ? (last === "q" ? "e" : "q") : last;
      return {
        step: [key, less ? SMALL_NUDGE_TURN_DEGREES : DEFAULT_NUDGE_TURN_DEGREES],
        direction: key,
      };
    }

    const reverse = { w: "s", s: "w", r: "f", f: "r", a: "d", d: "a" };
    const less = phrase.endsWith("less");
    move = NUDGES.find(([key]) => key === (less ? reverse[last] : last));
    if (less) distance = SMALL_NUDGE_METERS;
  }

  if (!move) return undefined;

  const [key, name] = move;
  if (!altitude) {
    return key === "r"
      ? {
          step: ["takeoff", 1],
          direction: key,
          message: "Taking off to one meter.",
        }
      : { message: "I'm on the ground. Say fly up to take off." };
  }

  if (key === "f" && altitude - distance < MIN_DESCENT_CLEARANCE_M) {
    return { message: "I'm close to the ground. Say land to touch down." };
  }

  const distanceWords =
    distance === DEFAULT_NUDGE_METERS ? " half a meter." : " a quarter meter.";
  return {
    step: [key, distance],
    direction: key,
    message: name + distanceWords,
  };
}

/** Parse multi-clause speech/text flight instructions while tracking cumulative altitude and direction. */
export function parseFlight(text, altitude, last) {
  const parts = clauses(text);
  const steps = [];

  for (const part of parts) {
    const move = nudge(part, altitude, last);
    // Let interpret() clarify vague distances before a compound plan uses a default nudge.
    if (move && parts.length > 1 && VAGUE_AMOUNT_PATTERN.test(part)) {
      throw Error("Specify the movement distance in the plan.");
    }
    if (move && !move.step) throw Error(move.message);
    if (!move && parts.length === 1) return parse(text);

    let batch;
    try {
      batch = move ? [move.step] : parse(part);
    } catch {
      return parse(text);
    }

    steps.push(...batch);
    for (const [key, value] of batch) {
      if (["takeoff", "altitude", "above", "below"].includes(key)) {
        altitude = value;
      }
      if (key === "land") altitude = 0;
      if (key === "r") altitude += value;
      if (key === "f") altitude -= value;
      last = key === "takeoff" ? "r" : /^[wasdrfqe]$/.test(key) ? key : undefined;
    }
  }

  if (steps.length > MAX_PLAN_STEPS) throw Error("Plan exceeds twelve steps.");
  return steps;
}
