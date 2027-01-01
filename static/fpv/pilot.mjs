import { compass, altitudeLimit, horizontalLimit } from "./navigation.mjs";
export { compass };

const METERS_PER_FOOT = 0.3048;
const METERS_PER_INCH = 0.0254;
const METERS_PER_YARD = 0.9144;
const METERS_PER_MILE = 1609.344;
const MAX_PLAN_CHARS = 1200;
const MAX_PLAN_STEPS = 12;
const DEFAULT_TAKEOFF_METERS = 1;
const DEFAULT_HOLD_SECONDS = 3;
const MAX_HOLD_SECONDS = 60;
const SLIGHT_TURN_DEGREES = 15;
const DEFAULT_TURN_DEGREES = 45;
const HALF_TURN_DEGREES = 180;
const FULL_TURN_DEGREES = 360;
const SQUARE_SIDES = 4;
const SQUARE_TURN_DEGREES = 90;

// A closed grammar: each clause must match in full before the plan can run.
export const labels = {
  rotate: "Rotate and recover",
  motors: "Motor pulse",
  stabilize: "Stabilize",
  track: "Track target",
  inspect: "Inspect perimeter",
  goto: "Navigate to",
  w: "Forward",
  s: "Back",
  a: "Strafe left",
  d: "Strafe right",
  q: "Yaw left",
  e: "Yaw right",
  r: "Climb",
  f: "Descend",
  land: "Land",
  hold: "Hold",
  home: "Return to launch at current height",
  takeoff: "Take off to",
  above: "Climb to",
  below: "Descend to",
  altitude: "Set altitude to",
  heading: "Face heading",
};

/** Format one parsed maneuver tuple into a human-readable cockpit label. */
export function describe([key, amount, zCoord, altCoord]) {
  if (key === "rotate") {
    return amount.map((v,i)=>v ? [["Pitch forward","Pitch backward"],["Roll left","Roll right"],["Yaw left","Yaw right"]][i][+(v>0)]+" "+Math.abs(v)+"°" : "").filter(Boolean).join(" + ")+" and recover";
  }
  if (key === "motors") {
    const [m1, m2, m3, m4, dur] = amount;
    return `Motors [${Math.round(m1)}, ${Math.round(m2)}, ${Math.round(m3)}, ${Math.round(m4)}]% for ${Number(dur).toFixed(2)} s`;
  }
  if (key === "stabilize") {
    return `Stabilize ${Number(amount).toFixed(1)} s`;
  }
  if (key === "inspect") {
    return amount ? "Side " + amount + " of 4" : "Approach perimeter";
  }
  if (key === "track") {
    return `Track (${Number(amount).toFixed(1)}, ${Number(zCoord).toFixed(1)}) at ${Number(altCoord).toFixed(1)} m`;
  }
  if (key === "goto") {
    return `Navigate (${Number(amount).toFixed(1)}, ${Number(zCoord).toFixed(1)}) at ${Number(altCoord).toFixed(1)} m`;
  }
  if (key === "heading") return labels[key] + " " + amount + "°";

  const unit = ["e", "q"].includes(key) ? "°" : key === "hold" ? " s" : " m";
  return labels[key] + (amount ? " " + amount + unit : "");
}

const SMALL_NUMBER_WORDS =
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const TENS_NUMBER_WORDS = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const NUMBER_WORDS = Object.fromEntries([
  ...SMALL_NUMBER_WORDS.map((word, index) => [word, index]),
  ...TENS_NUMBER_WORDS.map((word, index) => [word, (index + 2) * 10]),
]);
const IMPERIAL_METERS = {
  foot: METERS_PER_FOOT,
  feet: METERS_PER_FOOT,
  ft: METERS_PER_FOOT,
  inch: METERS_PER_INCH,
  inches: METERS_PER_INCH,
  in: METERS_PER_INCH,
  yard: METERS_PER_YARD,
  yards: METERS_PER_YARD,
  yd: METERS_PER_YARD,
  yds: METERS_PER_YARD,
  mile: METERS_PER_MILE,
  miles: METERS_PER_MILE,
  mi: METERS_PER_MILE,
};

/** Round converted metric distances cleanly to avoid floating-point suffix noise. */
const toMeters = (value) => Number(value.toFixed(4));

/** Normalize spoken number words, fractions, and imperial units into plain metric numerals. */
export function numbers(text) {
  return text
    .replace(
      /\b(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[ -](one|two|three|four|five|six|seven|eight|nine)\b/g,
      (_, tenWord, unitWord) => String(NUMBER_WORDS[tenWord] + NUMBER_WORDS[unitWord]),
    )
    .replace(/\b[a-z]+\b/g, (word) =>
      Object.hasOwn(NUMBER_WORDS, word) ? NUMBER_WORDS[word] : word,
    )
    .replace(/\b([1-3]) hundred(?: (?:and )?(\d{1,2})\b)?/g, (_, hundreds, tail) =>
      String(+hundreds * 100 + Number(tail || 0)),
    )
    .replace(
      /\b(\d+) point (\d(?: \d)*)\b/g,
      (_, whole, decimals) => whole + "." + decimals.replaceAll(" ", ""),
    )
    .replace(/\b(\d+) and (?:a |one |1 )?half\b/g, "$1.5")
    .replace(
      /\b(?:a half|half an?|half) (?=met|second|foot|feet|ft|inch|yard|yd|mile)/g,
      "0.5 ",
    )
    .replace(
      /\b(?:a|an) (?=meter|metre|second|foot|feet|ft|inch|yard|yd|mile)/g,
      "1 ",
    )
    .replace(
      /(?<![\d.-])(\d+(?:\.\d+)?|\.\d+)(?:\s*|-)(?:feet|foot|ft)\s+(\d+(?:\.\d+)?|\.\d+)(?:\s*|-)(?:inches|inch|in)\b/g,
      (_, feet, inches) =>
        toMeters(+feet * METERS_PER_FOOT + +inches * METERS_PER_INCH) + " meters",
    )
    .replace(
      /(?<![\d.-])(\d+(?:\.\d+)?|\.\d+)(?:(?:\s*|-)(feet|foot|ft|inches|inch|yards?|yds?|miles?|mi)|(in))\b/g,
      (_, quantity, unitWord, compactIn) =>
        toMeters(+quantity * IMPERIAL_METERS[unitWord || compactIn]) + " meters",
    );
}

const DIRECTION_KEYS = {
  forward: "w",
  forwards: "w",
  ahead: "w",
  straight: "w",
  back: "s",
  backward: "s",
  backwards: "s",
  left: "a",
  right: "d",
  up: "r",
  down: "f",
  climb: "r",
  ascend: "r",
  rise: "r",
  descend: "f",
  lower: "f",
};
for (const direction of Object.keys(compass)) {
  labels[direction] = "Fly " + direction;
}

const DISTANCE_PATTERN = String.raw`(\d+(?:\.\d+)?|\.\d+)\s*(?:meters?|metres?|m)?`;
const DIRECTION_NAMES = Object.keys(DIRECTION_KEYS).join("|");
const MOVEMENT_PATTERN = new RegExp(
  `^(${DIRECTION_NAMES}) (?:by |for )?${DISTANCE_PATTERN}$`,
);
const REVERSE_MOVEMENT_PATTERN = new RegExp(
  `^${DISTANCE_PATTERN} (?:to the )?(${DIRECTION_NAMES})$`,
);
const ALTITUDE_CHANGE_PATTERN = new RegExp(
  `^(take off|climb|rise|ascend|descend|lower|go up|go down|fly up|fly down|go|fly|move|set altitude|altitude) (?:to |at )(?:an altitude of |a height of )?${DISTANCE_PATTERN}$`,
);
const COMPASS_NAMES = Object.keys(compass).join("|");
const BEARING_FIRST_PATTERN = new RegExp(
  `^(${COMPASS_NAMES}) (?:for )?${DISTANCE_PATTERN}$`,
);
const DISTANCE_FIRST_PATTERN = new RegExp(
  `^${DISTANCE_PATTERN} (?:to the )?(${COMPASS_NAMES})$`,
);
const TAKEOFF_DISTANCE_PATTERN = new RegExp(`^(take off) ${DISTANCE_PATTERN}$`);

/** Enforce strictly positive finite bounds up to max for a parsed step parameter. */
function limited(key, rawValue, max, unit) {
  const numericValue = +rawValue;
  if (!Number.isFinite(numericValue) || numericValue <= 0 || numericValue > max) {
    throw Error(`Use more than 0 and at most ${max} ${unit}.`);
  }
  return [key, numericValue];
}

/** Strip politeness markers and normalize phrasing variants within a single clause. */
function normalizeClause(text) {
  return text
    .replace(
      /^(?:(?:can|could|would) you |please |first |next |finally |then |now )+/,
      "",
    )
    .replace(/ please$/, "")
    .replace(/\btake[- ]?off\b/, "take off")
    .replace(/\bcounter[- ]clockwise\b/, "counterclockwise")
    .replace(/\banti[- ]?clockwise\b/, "counterclockwise")
    .replace(/\bdegs?\b/, "degrees")
    .replace(/\bstraight (forwards?|ahead|backwards?)\b/, "$1")
    .replace(/\b(?:towards? the|to the) (left|right)\b/, "$1")
    .replace(/\b(north|south)[ -](east|west)\b/, "$1$2");
}

/** Parse one wait/hover/hold clause with duration seconds. */
function parseHold(clause) {
  const duration = clause.match(
    /^(?:wait|hover|hold(?: position)?|pause|stay here)(?: for)? (\d+(?:\.\d+)?|\.\d+)\s*(?:s|secs?|seconds?)$/,
  );
  if (duration) return limited("hold", duration[1], MAX_HOLD_SECONDS, "seconds");

  if (/^(?:wait|hover|hold|pause)\b/.test(clause)) {
    throw Error("Include a duration such as “hover for 5 seconds”.");
  }
}

/** Parse incremental yaw turns ("turn left 90", "turn slightly right", "rotate clockwise"). */
function parseRotation(clause) {
  const normalized = clause.replace(
    /^(turn|yaw|rotate) (slightly|a little|a bit) (left|right)$/,
    "$1 $3 $2",
  );
  const defaultTurn = normalized.match(
    /^(?:turn|rotate|spin|yaw) (?:to (?:the )?)?(left|right|clockwise|counterclockwise)(?: (a little|a bit|slightly))?$/,
  );
  if (defaultTurn) {
    const key = ["left", "counterclockwise"].includes(defaultTurn[1]) ? "q" : "e";
    return [key, defaultTurn[2] ? SLIGHT_TURN_DEGREES : DEFAULT_TURN_DEGREES];
  }

  const arg = normalized
    .replace(/^(?:turn|rotate|spin|yaw)\s*/, "")
    .replace(/\bby /, "");
  const explicitTurn = arg.match(
    /^(?:(left|right|clockwise|counterclockwise) )?(\d+(?:\.\d+)?|\.\d+)\s*(?:degrees?|°)?(?: (?:to )?(left|right|clockwise|counterclockwise))?$/,
  );
  if (!explicitTurn || (explicitTurn[1] && explicitTurn[3])) {
    throw Error("Specify one direction and angle, e.g. “turn left 90°”.");
  }

  const direction = explicitTurn[1] || explicitTurn[3];
  const key = ["left", "counterclockwise"].includes(direction) ? "q" : "e";
  return limited(key, explicitTurn[2], FULL_TURN_DEGREES, "degrees");
}

/** Parse absolute compass headings ("face north", "heading 90") or delegate incremental turns. */
function parseHeading(clause) {
  const heading = clause.match(
    /^(?:face|turn to|set heading to|heading) (?:a heading of )?([a-z]+|\d+(?:\.\d+)?)\s*(?:degrees?|°)?$/,
  );
  if (heading) {
    const value = Object.hasOwn(compass, heading[1])
      ? compass[heading[1]]
      : +heading[1];
    if (!(value >= 0 && value <= FULL_TURN_DEGREES)) {
      throw Error("Use a compass direction or a heading from 0° to 360°.");
    }
    return ["heading", value % FULL_TURN_DEGREES];
  }

  if (/^(?:turn|rotate|spin|yaw)\b/.test(clause)) {
    return parseRotation(clause);
  }
}

/** Map an altitude verb phrase onto its internal target/delta maneuver opcode. */
function altitudeCommand(verb) {
  if (verb === "take off") return "takeoff";
  if (/climb|rise|ascend|up/.test(verb)) return "above";
  if (/descend|lower|down/.test(verb)) return "below";
  return "altitude";
}

/** Parse altitude targets and compass/relative horizontal/vertical translations. */
function parseMovement(clause) {
  if (/\b(?:ft|feet|foot|inch|inches|yards?|yds?|miles?|mi)\b/.test(clause)) {
    throw Error("Include a distance before the unit, such as “3 feet” or “2 meters”.");
  }

  const height = clause.match(ALTITUDE_CHANGE_PATTERN) ?? clause.match(TAKEOFF_DISTANCE_PATTERN);
  if (height) {
    return limited(
      altitudeCommand(height[1]),
      height[2],
      altitudeLimit,
      "meters of altitude",
    );
  }

  const trimmed = clause
    .replace(/^(?:fly|go|move|strafe|head|travel|drift) /, "")
    .replace(/^to (left|right) /, "$1 ");

  const cardinal = trimmed.match(BEARING_FIRST_PATTERN);
  const toward = trimmed.match(DISTANCE_FIRST_PATTERN);
  if (cardinal || toward) {
    const direction = cardinal ? cardinal[1] : toward[2];
    const value = cardinal ? cardinal[2] : toward[1];
    return limited(direction, value, horizontalLimit, "meters");
  }

  const forwardMatch = trimmed.match(MOVEMENT_PATTERN);
  if (forwardMatch) {
    return limited(DIRECTION_KEYS[forwardMatch[1]], forwardMatch[2], horizontalLimit, "meters");
  }

  const reverseMatch = trimmed.match(REVERSE_MOVEMENT_PATTERN);
  if (reverseMatch) {
    return limited(DIRECTION_KEYS[reverseMatch[2]], reverseMatch[1], horizontalLimit, "meters");
  }

  throw Error("Try “fly forward 3 m”, “climb to 5 m” or “turn right 90°”.");
}

/** Parse one single maneuver clause (no sequencing separators or macro expansions). */
function parseClause(clause) {
  if (!clause) throw Error("Add an instruction after the separator.");

  if (/^(?:return (?:to )?(?:home|launch|the launch point|the starting point|base)|go (?:back )?home|fly (?:back )?home|rtl)$/.test(clause)) {
    return ["home", 0];
  }
  if (/^(?:turn|spin|rotate) (?:around|a half turn)$/.test(clause)) {
    return ["e", HALF_TURN_DEGREES];
  }
  if (/^(?:spin|rotate|turn) (?:a |1 )?(?:full turn|full circle|full rotation)$/.test(clause)) {
    return ["e", FULL_TURN_DEGREES];
  }
  if (/^(?:hover|hold|hold position|stay put|stay here)$/.test(clause)) {
    return ["hold", DEFAULT_HOLD_SECONDS];
  }
  if (clause === "stop") return ["hold", 0];
  if (/^(?:land|land here|touch down)$/.test(clause)) return ["land", 0];
  if (/^(take off|lift off|launch)$/.test(clause)) return ["takeoff", DEFAULT_TAKEOFF_METERS];
  if (/^(wait|pause|wait a moment|hover for a moment)$/.test(clause)) {
    return ["hold", DEFAULT_HOLD_SECONDS];
  }
  if (clause === "spin") return ["e", FULL_TURN_DEGREES];

  return parseHold(clause) ?? parseHeading(clause) ?? parseMovement(clause);
}

/** Expand square shorthand macros into 8 steps or parse a normal clause. */
function expandClause(part) {
  const square =
    part.match(
      /^(?:fly |trace |do )?(?:in )?(?:a )?(\d+(?:\.\d+)?)[ -]?(?:m|metres?|meters?) square(?: (clockwise|counterclockwise))?$/,
    ) ||
    part.match(
      /^(?:fly |trace |do )?(?:in )?(?:a )?square (?:with |of )?(\d+(?:\.\d+)?)[ -]?(?:m|metres?|meters?)(?: sides| per side| on each side)?(?: (clockwise|counterclockwise))?$/,
    );

  if (square) {
    const side = limited("w", square[1], horizontalLimit, "meters");
    const turnKey = square[2] === "counterclockwise" ? "q" : "e";
    return Array.from({ length: SQUARE_SIDES }, () => [
      side.slice(),
      [turnKey, SQUARE_TURN_DEGREES],
    ]).flat();
  }

  return [parseClause(normalizeClause(part.trim()))];
}

/** Normalize full input text and split it into ordered sequential clauses. */
export function clauses(text) {
  if (!text.trim()) throw Error("Type a flight instruction first.");
  if (text.length > MAX_PLAN_CHARS) {
    throw Error("Plan exceeds 1,200 characters. Split it into shorter plans.");
  }

  const normalized = numbers(
    text
      .toLowerCase()
      .trim()
      .replace(/[,;.]?[ \t]*\r?\n+/g, "; ")
      .replace(/\s+/g, " ")
      .replace(/[.!?]+$/, "")
      .replace(/^(?:please[, ]+|(?:can|could|would) you )/, ""),
  );
  const parts = normalized.split(
    /\s*(?:[,;!?]|\.(?=\s)|\b(?:and then|then|and|after that|followed by)\b)\s*(?:and then |then |and |after that )?/,
  );

  if (parts.length > MAX_PLAN_STEPS) throw Error("Use at most twelve steps.");
  return parts;
}

/** Parse a multi-step English flight instruction into validated simulator step tuples. */
export function parse(text) {
  const parts = clauses(text);
  const steps = parts.flatMap((part, index) => {
    try {
      return expandClause(part);
    } catch (error) {
      const snippet = part ? ` “${part.slice(0, 64)}”` : "";
      throw Error(`Step ${index + 1}${snippet} · ${error.message}`);
    }
  });

  if (steps.length > MAX_PLAN_STEPS) {
    throw Error("Plan exceeds twelve steps. A square uses eight.");
  }
  return steps;
}
