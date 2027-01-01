const MAX_VISION_WIDTH_PX = 640;
const VISION_JPEG_QUALITY = 0.85;
const BUILDING_CLEARANCE_METERS = 4;
const SIM_BOUNDARY_METERS = 50;
const INSPECTION_MIN_ALTITUDE_M = 12;
const HAZARD_SUBSTEPS = 5;
const HAZARD_XZ_LIMIT = 49.8;
const HAZARD_CEILING_M = 19.9;
const HAZARD_FLOOR_M = 0.22;
const BUILDING_ALT_PADDING_M = 0.7;
const BUILDING_XZ_PADDING_M = 0.25;

const CONTINUOUS_DIRECTION_KEYS = {
  forward: "w",
  forwards: "w",
  "straight ahead": "w",
  back: "s",
  backward: "s",
  backwards: "s",
  left: "a",
  right: "d",
  up: "r",
  down: "f",
};

export const observation =
  /^(?:what (?:can |do )?you see|what do you see in front of you|describe (?:the |your )?(?:view|surroundings|scene)|look around|what's (?:ahead|in front of you))[?.!]*$/i;

/** Parse structured building-orbit inspection commands (side, direction, return/land). */
export function inspection(text) {
  const command = text
    .trim()
    .toLowerCase()
    .replace(/^(please |can you |could you )/, "");
  const body = command.replace(
    /^(?:take ?off|lift off|fly up)(?:,? (?:and then|and|then) |, )/,
    "",
  );
  const match = body
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/, "")
    .match(
      /^(?:please |can you |could you )?(?:circle[d]?|orbit|inspect|go around|fly around|fly|trace|survey) (?:around )?(?:(?:the )?(?:perimeter|outside) of )?(?:the |that |this |a )?(?:(nearest|left|right|closest) )?(?:building|hangar|warehouse)(?: (?:(?:on|to) (?:the |your )?)?(left|right))?(?: (clockwise|counterclockwise))?(?:,? (?:and|then|and then) (return home and land|return home|come back|land))?$/,
    );

  if (!match) return null;

  return {
    launch: body !== command,
    side: match[2] || match[1],
    reverse: match[3] === "counterclockwise",
    finish: match[4],
  };
}

/** Match continuous motion phrases ("keep going forward", "turn right until stop"). */
export function continuous(text, last) {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/, "")
    .replace(/^(please |can you )/, "");

  if (/^(keep going|continue|keep moving)$/.test(normalized)) return last;

  const match = normalized.match(
    /^(?:(?:keep (?:on )?|continue )(?:going |moving |flying |turning |heading )?|(?:go|move|fly) )?(forward[s]?|straight ahead|backwards?|back|left|right|up|down)(?: until (?:i say )?stop)?$/,
  );
  if (!match || !/^(keep|continue) | until /.test(normalized)) return undefined;

  if (normalized.includes("turning")) {
    return { left: "q", right: "e" }[match[1]];
  }

  return CONTINUOUS_DIRECTION_KEYS[match[1]];
}

/** Snapshot one resized JPEG frame and ask the local vision endpoint what it sees. */
export async function observe(source, signal) {
  const width = source?.naturalWidth || source?.width;
  const height = source?.naturalHeight || source?.height;
  if (!width || !height) throw Error("No camera frame yet.");

  const canvas = document.createElement("canvas");
  canvas.width = Math.min(MAX_VISION_WIDTH_PX, width);
  canvas.height = Math.round((height * canvas.width) / width);
  canvas.getContext("2d").drawImage(source, 0, 0, canvas.width, canvas.height);

  const body = await new Promise((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", VISION_JPEG_QUALITY),
  );
  const response = await fetch("/api/vision", {
    method: "POST",
    body,
    headers: { "X-F450-Vision": "observe" },
    signal,
  });

  if (!response.ok) {
    throw Error("Local vision unavailable. Check Ollama and the Mac cockpit.");
  }

  return response.json();
}

/** Select the target visible building candidate matching user side preference or vision hint. */
function selectBuildingCandidate(point, visible, request, detected) {
  const distanceFromCraft = (candidate) =>
    Math.hypot(point.x - candidate.block[0], point.z - candidate.block[1]);

  if (["left", "right"].includes(request.side)) {
    return visible.filter((candidate) => candidate.side === request.side);
  }

  if (request.side) {
    return [...visible].sort((a, b) => distanceFromCraft(a) - distanceFromCraft(b));
  }

  if (detected && detected !== "none" && visible.some((candidate) => candidate.side === detected)) {
    return visible.filter((candidate) => candidate.side === detected);
  }

  return visible;
}

/** Plan a 4-corner perimeter orbit at safe clearance around a visible simulated building. */
export function perimeter(point, visible, request, detected) {
  if (!point.alt && !request.launch) {
    throw Error("Take off first so I can inspect the building.");
  }

  const choices = selectBuildingCandidate(point, visible, request, detected);
  if (!choices.length) {
    throw Error(
      "No matching building in the camera. Turn toward a hangar and try again.",
    );
  }

  const [centerX, centerZ, halfWidth, halfDepth] = choices[0].block;
  const offsetX = halfWidth + BUILDING_CLEARANCE_METERS;
  const offsetZ = halfDepth + BUILDING_CLEARANCE_METERS;
  const corners = [
    [-offsetX, -offsetZ],
    [offsetX, -offsetZ],
    [offsetX, offsetZ],
    [-offsetX, offsetZ],
  ].map(([dx, dz]) => [centerX + dx, centerZ + dz]);

  const crossesBoundary = corners.some(
    ([x, z]) => Math.max(Math.abs(x), Math.abs(z)) > SIM_BOUNDARY_METERS,
  );
  if (crossesBoundary) {
    throw Error(
      "That perimeter crosses the simulation boundary. Choose another hangar.",
    );
  }

  if (request.reverse) corners.reverse();

  const dist = ([x, z]) => Math.hypot(point.x - x, point.z - z);
  const nearestIndex = corners.reduce(
    (best, corner, index) => (dist(corner) < dist(corners[best]) ? index : best),
    0,
  );
  const loop = [
    ...corners.slice(nearestIndex),
    ...corners.slice(0, nearestIndex),
    corners[nearestIndex],
  ];

  const steps = !point.alt
    ? [["takeoff", INSPECTION_MIN_ALTITUDE_M]]
    : point.alt < INSPECTION_MIN_ALTITUDE_M
      ? [["altitude", INSPECTION_MIN_ALTITUDE_M]]
      : [];

  loop.forEach(([x, z], idx) =>
    steps.push(["inspect", idx, x, z, centerX, centerZ]),
  );
  if (request.finish) steps.push(["home", 0]);
  if (request.finish?.endsWith("land")) steps.push(["land", 0]);

  return steps;
}

/** Check the next second of projected simulator motion against boundaries and obstacles. */
// Check the next second of travel against the simulation's collision volumes.
export function cruiseHazard(point, blocks) {
  for (let step = 1; step <= HAZARD_SUBSTEPS; step++) {
    const timeFraction = step / HAZARD_SUBSTEPS;
    const x = point.x + point.vx * timeFraction;
    const z = point.z + point.vz * timeFraction;
    const alt = point.alt + point.climb * timeFraction;

    const outOfBounds =
      Math.abs(x) >= HAZARD_XZ_LIMIT ||
      Math.abs(z) >= HAZARD_XZ_LIMIT ||
      alt >= HAZARD_CEILING_M ||
      alt < HAZARD_FLOOR_M;
    if (outOfBounds) return true;

    const hitsBlock = blocks.some(
      ([cx, cz, halfW, halfD, boxHeight]) =>
        alt < boxHeight + BUILDING_ALT_PADDING_M &&
        Math.abs(x - cx) < halfW + BUILDING_XZ_PADDING_M &&
        Math.abs(z - cz) < halfD + BUILDING_XZ_PADDING_M,
    );
    if (hitsBlock) return true;
  }

  return false;
}
