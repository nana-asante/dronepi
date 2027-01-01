import { compass, launch, outsideAirspace, horizontalLimit, altitudeLimit } from "./navigation.mjs";
import { brake } from "./dynamics.mjs";
import { numbers } from "./pilot.mjs";
import { inspection, perimeter } from "./vision.mjs";

const DEG_TO_RAD = Math.PI / 180;
const HANGAR_MIN_HALF_SPAN_M = 5;
const DEFAULT_TRANSIT_ALT_M = 3;
const PATROL_ALT_M = 8;
const INSPECTION_ALT_M = 12;
const BUILDING_STANDOFF_M = 4;
const OVERFLIGHT_MARGIN_M = 0.9;
const HORIZ_CLEARANCE_STEPS_M = [1.25, 0.7];
const AIRSPACE_PADDING_M = 1;
const GRID_STEP_M = 2;
const GRID_MIN_COORD = -48;
const GRID_MAX_COORD = 48;
const GRID_COLS = (GRID_MAX_COORD - GRID_MIN_COORD) / GRID_STEP_M + 1;
const LOOKAHEAD_HORIZON_S = 1.1;
const LOOKAHEAD_SUBSTEPS = 5;
const RUNTIME_CLEARANCE_M = 0.65;
const GOAL_POS_TOLERANCE_M = 0.28;
const GOAL_ALT_TOLERANCE_M = 0.18;
const MAX_REPLANS_PER_RUN = 3;
const CARDINAL_ANGLES = compass;

const ORDINAL_WORDS = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  "1": 1,
  "2": 2,
  "3": 3,
  "4": 4,
};

/** Compute compass bearing in degrees [0, 360) from (x0, z0) toward (x1, z1). */
export function bearingDegrees(x0, z0, x1, z1) {
  const deg = Math.atan2(x1 - x0, z0 - z1) / DEG_TO_RAD;
  return ((deg % 360) + 360) % 360;
}

/** Return true if a collision block represents a building/hangar rather than foliage. */
const isBuildingBlock = (block) => block[2] >= HANGAR_MIN_HALF_SPAN_M;

/** Enumerate world hangars/buildings in deterministic scene order. */
export function discoverBuildings(blocks) {
  const result = [];
  for (const block of blocks) {
    if (!isBuildingBlock(block)) continue;
    const index = result.length + 1;
    const [cx, cz, halfW, halfD, height] = block;
    result.push({
      index,
      label: `Hangar ${index}`,
      block,
      cx,
      cz,
      halfW,
      halfD,
      height,
    });
  }
  return result;
}

/** Return true if a 3D point falls inside an obstacle inflated horizontally by padding. */
function pointBlocked(x, z, alt, block, padding) {
  const [cx, cz, halfW, halfD, boxHeight] = block;
  return (
    alt < boxHeight + OVERFLIGHT_MARGIN_M &&
    Math.abs(x - cx) < halfW + padding &&
    Math.abs(z - cz) < halfD + padding
  );
}

/** Return true when a 3D coordinate stays within airspace bounds and outside all obstacles. */
export function isPoseSafe(x, z, alt, blocks, padding = HORIZ_CLEARANCE_STEPS_M[0]) {
  if (outsideAirspace(x, z, alt)) return false;
  return !blocks.some((block) => pointBlocked(x, z, alt, block, padding));
}

/** Check whether a 2D line segment intersects an axis-aligned obstacle box inflated by padding. */
function segmentIntersectsBox(x0, z0, x1, z1, alt, block, padding) {
  const [cx, cz, halfW, halfD, boxHeight] = block;
  if (alt >= boxHeight + OVERFLIGHT_MARGIN_M) return false;

  const minX = cx - halfW - padding;
  const maxX = cx + halfW + padding;
  const minZ = cz - halfD - padding;
  const maxZ = cz + halfD + padding;
  const dx = x1 - x0;
  const dz = z1 - z0;
  let tMin = 0;
  let tMax = 1;

  for (const [start, delta, low, high] of [
    [x0, dx, minX, maxX],
    [z0, dz, minZ, maxZ],
  ]) {
    if (Math.abs(delta) < 1e-9) {
      if (start < low || start > high) return false;
      continue;
    }
    let t1 = (low - start) / delta;
    let t2 = (high - start) / delta;
    if (t1 > t2) [t1, t2] = [t2, t1];
    tMin = Math.max(tMin, t1);
    tMax = Math.min(tMax, t2);
    if (tMin > tMax) return false;
  }

  return true;
}

/** Return true if a straight segment at fixed altitude avoids all obstacles with margin. */
export function segmentIsClear(x0, z0, x1, z1, alt, blocks, padding) {
  if (outsideAirspace(x0, z0, alt) || outsideAirspace(x1, z1, alt)) return false;
  return !blocks.some((block) => segmentIntersectsBox(x0, z0, x1, z1, alt, block, padding));
}

/** Clamp a world X or Z coordinate inside safe planner airspace margins. */
const clampBound = (value) =>
  Math.max(-horizontalLimit + AIRSPACE_PADDING_M, Math.min(horizontalLimit - AIRSPACE_PADDING_M, value));

/** Pick the nearest collision-free perimeter standoff point beside a building. */
export function standoffPointForBuilding(fromPose, building, alt = DEFAULT_TRANSIT_ALT_M, blocks = []) {
  const { cx, cz, halfW, halfD } = building;
  const offsetW = halfW + BUILDING_STANDOFF_M;
  const offsetD = halfD + BUILDING_STANDOFF_M;
  const candidates = [
    [cx, clampBound(cz + offsetD)],
    [cx, clampBound(cz - offsetD)],
    [clampBound(cx - offsetW), cz],
    [clampBound(cx + offsetW), cz],
    [clampBound(cx - offsetW), clampBound(cz + offsetD)],
    [clampBound(cx + offsetW), clampBound(cz + offsetD)],
    [clampBound(cx - offsetW), clampBound(cz - offsetD)],
    [clampBound(cx + offsetW), clampBound(cz - offsetD)],
  ];

  const valid = candidates
    .filter(([x, z]) => isPoseSafe(x, z, alt, blocks, HORIZ_CLEARANCE_STEPS_M[1]))
    .sort((a, b) => Math.hypot(a[0] - fromPose.x, a[1] - fromPose.z) - Math.hypot(b[0] - fromPose.x, b[1] - fromPose.z));

  const chosen = valid[0] || candidates[0];
  return { x: chosen[0], z: chosen[1], alt };
}

/** Convert world coordinate to nearest discrete grid index within [0, GRID_COLS - 1]. */
const toGridIndex = (coord) =>
  Math.max(0, Math.min(GRID_COLS - 1, Math.round((coord - GRID_MIN_COORD) / GRID_STEP_M)));

/** Convert grid index back to metric world coordinate. */
const toWorldCoord = (index) => GRID_MIN_COORD + index * GRID_STEP_M;

/** Find the closest free grid cell reachable from an exact off-grid world coordinate. */
function findNearestFreeCell(worldX, worldZ, alt, blocks, padding) {
  const baseGx = toGridIndex(worldX);
  const baseGz = toGridIndex(worldZ);
  let best = null;
  let bestDist = Infinity;

  for (let radius = 0; radius <= 4; radius++) {
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        const gx = baseGx + dx;
        const gz = baseGz + dz;
        if (gx < 0 || gx >= GRID_COLS || gz < 0 || gz >= GRID_COLS) continue;
        const wx = toWorldCoord(gx);
        const wz = toWorldCoord(gz);
        if (!isPoseSafe(wx, wz, alt, blocks, padding)) continue;
        const dist = Math.hypot(wx - worldX, wz - worldZ);
        if (dist < bestDist) {
          bestDist = dist;
          best = { gx, gz, x: wx, z: wz };
        }
      }
    }
    if (best) return best;
  }

  return null;
}

/** Run 8-connected A* pathfinding across the discrete grid at fixed cruise altitude. */
function runAStar(startCell, goalCell, alt, blocks, padding) {
  const total = GRID_COLS * GRID_COLS;
  const gScore = new Float64Array(total).fill(Infinity);
  const parent = new Int32Array(total).fill(-1);
  const closed = new Uint8Array(total);
  const open = [];
  const encode = (gx, gz) => gz * GRID_COLS + gx;

  const startIdx = encode(startCell.gx, startCell.gz);
  const goalIdx = encode(goalCell.gx, goalCell.gz);
  gScore[startIdx] = 0;
  open.push({ idx: startIdx, gx: startCell.gx, gz: startCell.gz, f: Math.hypot(goalCell.gx - startCell.gx, goalCell.gz - startCell.gz) * GRID_STEP_M });

  const neighbors = [
    [1, 0, GRID_STEP_M],
    [-1, 0, GRID_STEP_M],
    [0, 1, GRID_STEP_M],
    [0, -1, GRID_STEP_M],
    [1, 1, GRID_STEP_M * Math.SQRT2],
    [1, -1, GRID_STEP_M * Math.SQRT2],
    [-1, 1, GRID_STEP_M * Math.SQRT2],
    [-1, -1, GRID_STEP_M * Math.SQRT2],
  ];

  while (open.length) {
    let bestPos = 0;
    for (let i = 1; i < open.length; i++) {
      if (open[i].f < open[bestPos].f) bestPos = i;
    }
    const current = open[bestPos];
    open[bestPos] = open[open.length - 1];
    open.pop();

    if (current.idx === goalIdx) {
      const cells = [];
      let trace = goalIdx;
      while (trace !== -1) {
        const gz = Math.floor(trace / GRID_COLS);
        const gx = trace % GRID_COLS;
        cells.push({ x: toWorldCoord(gx), z: toWorldCoord(gz) });
        trace = parent[trace];
      }
      return cells.reverse();
    }

    if (closed[current.idx]) continue;
    closed[current.idx] = 1;
    const cx = toWorldCoord(current.gx);
    const cz = toWorldCoord(current.gz);

    for (const [dx, dz, stepCost] of neighbors) {
      const nx = current.gx + dx;
      const nz = current.gz + dz;
      if (nx < 0 || nx >= GRID_COLS || nz < 0 || nz >= GRID_COLS) continue;

      const nIdx = encode(nx, nz);
      if (closed[nIdx]) continue;

      const wx = toWorldCoord(nx);
      const wz = toWorldCoord(nz);
      if (!segmentIsClear(cx, cz, wx, wz, alt, blocks, padding)) continue;

      const tentative = gScore[current.idx] + stepCost;
      if (tentative < gScore[nIdx]) {
        gScore[nIdx] = tentative;
        parent[nIdx] = current.idx;
        const h = Math.hypot(goalCell.gx - nx, goalCell.gz - nz) * GRID_STEP_M;
        open.push({ idx: nIdx, gx: nx, gz: nz, f: tentative + h });
      }
    }
  }

  return null;
}

/** Prune unnecessary intermediate waypoints using greedy line-of-sight string pulling. */
function smoothWaypoints(points, alt, blocks, padding) {
  if (points.length < 2) return points;
  const smoothed = [points[0]];
  let anchor = 0;

  while (anchor < points.length - 1) {
    let furthest = anchor;
    for (let probe = points.length - 1; probe > anchor; probe--) {
      if (segmentIsClear(points[anchor].x, points[anchor].z, points[probe].x, points[probe].z, alt, blocks, padding)) {
        furthest = probe;
        break;
      }
    }
    if (furthest === anchor) return null;
    smoothed.push(points[furthest]);
    anchor = furthest;
  }

  return smoothed;
}

/** Estimate total Euclidean path length across 2D waypoints. */
function pathLength(start, waypoints) {
  let total = 0;
  let prev = start;
  for (const pt of waypoints) {
    total += Math.hypot(pt.x - prev.x, pt.z - prev.z);
    prev = pt;
  }
  return total;
}

/** Compute an obstacle-free 3D leg (direct, lateral A* detour, or overflight climb) to targetPose. */
export function planLeg(startPose, targetPose, blocks = [], focus = null) {
  if (outsideAirspace(startPose.x, startPose.z, startPose.alt) || outsideAirspace(targetPose.x, targetPose.z, targetPose.alt)) {
    throw Error(`Target outside ±${horizontalLimit} m or 0–${altitudeLimit} m altitude`);
  }

  // Ensure the endpoint itself does not sit inside a solid building/tree box.
  const endpointBlocking = blocks.filter((block) => pointBlocked(targetPose.x, targetPose.z, targetPose.alt, block, RUNTIME_CLEARANCE_M));
  if (endpointBlocking.length) {
    const minClear = Math.max(...endpointBlocking.map((b) => b[4])) + OVERFLIGHT_MARGIN_M;
    throw Error(
      minClear <= altitudeLimit
        ? `Destination is obstructed up to ${Math.ceil(minClear)} m. Specify at least ${Math.ceil(minClear)} m altitude or a nearby spot.`
        : "Destination is blocked by a tall obstacle.",
    );
  }

  const transitAlt = Math.max(startPose.alt || DEFAULT_TRANSIT_ALT_M, targetPose.alt, DEFAULT_TRANSIT_ALT_M);
  const directDist = Math.hypot(targetPose.x - startPose.x, targetPose.z - startPose.z);
  const focusArgs = focus ? [focus.cx, focus.cz] : [];

  // Maintain transit clearance until directly over the checked destination.
  if (directDist >= 0.05 && transitAlt > targetPose.alt + 0.05) {
    const transit = planLeg(startPose, { ...targetPose, alt: transitAlt }, blocks, focus);
    return [...transit, ["below", Number(targetPose.alt.toFixed(3))]];
  }

  if (directDist < 0.05) {
    if (Math.abs(targetPose.alt - startPose.alt) < 0.05) return [];
    const opcode = targetPose.alt > startPose.alt ? "above" : "below";
    return [[opcode, Number(targetPose.alt.toFixed(3))]];
  }

  // Fast path: straight flight is unobstructed with comfortable clearance.
  if (segmentIsClear(startPose.x, startPose.z, targetPose.x, targetPose.z, transitAlt, blocks, HORIZ_CLEARANCE_STEPS_M[0])) {
    const steps = [];
    if (transitAlt > (startPose.alt || 0) + 0.05) {
      steps.push(["above", Number(transitAlt.toFixed(3))]);
    }
    steps.push(["goto", Number(targetPose.x.toFixed(3)), Number(targetPose.z.toFixed(3)), Number(targetPose.alt.toFixed(3)), ...focusArgs]);
    return steps;
  }

  let lateralRoute = null;
  for (const padding of HORIZ_CLEARANCE_STEPS_M) {
    const startCell = findNearestFreeCell(startPose.x, startPose.z, transitAlt, blocks, padding);
    const goalCell = findNearestFreeCell(targetPose.x, targetPose.z, transitAlt, blocks, padding);
    if (!startCell || !goalCell) continue;

    const rawCells = runAStar(startCell, goalCell, transitAlt, blocks, padding);
    if (!rawCells) continue;

    const combined = smoothWaypoints(
      [{ x: startPose.x, z: startPose.z }, ...rawCells, { x: targetPose.x, z: targetPose.z }],
      transitAlt,
      blocks,
      padding,
    )?.slice(1);
    if (!combined) continue;
    lateralRoute = { waypoints: combined, length: pathLength(startPose, combined) };
    break;
  }

  // Overflight option: climb over blocking trees/hangars when vertical clearance fits inside ceiling.
  let overflightRoute = null;
  const maxBlockedHeight = Math.max(
    0,
    ...blocks
      .filter((block) => segmentIntersectsBox(startPose.x, startPose.z, targetPose.x, targetPose.z, transitAlt, block, HORIZ_CLEARANCE_STEPS_M[1]))
      .map((block) => block[4]),
  );
  const overAlt = Math.ceil((maxBlockedHeight + OVERFLIGHT_MARGIN_M) * 100) / 100;
  if (maxBlockedHeight > 0 && overAlt <= altitudeLimit && overAlt > transitAlt) {
    overflightRoute = { alt: overAlt, length: directDist + 2 * (overAlt - transitAlt) };
  }

  if (!lateralRoute && !overflightRoute) {
    throw Error("No collision-free route found inside simulation bounds.");
  }

  const useOverflight = !lateralRoute || (overflightRoute && lateralRoute.length > directDist * 1.45 && overflightRoute.length < lateralRoute.length);
  const steps = [];
  if (useOverflight) {
    steps.push(["above", overflightRoute.alt]);
    steps.push(["goto", Number(targetPose.x.toFixed(3)), Number(targetPose.z.toFixed(3)), overflightRoute.alt, ...focusArgs]);
    if (Math.abs(targetPose.alt - overflightRoute.alt) > 0.05) {
      steps.push(["goto", Number(targetPose.x.toFixed(3)), Number(targetPose.z.toFixed(3)), Number(targetPose.alt.toFixed(3)), ...focusArgs]);
    }
    return steps;
  }

  if (transitAlt > (startPose.alt || 0) + 0.05) {
    steps.push(["above", Number(transitAlt.toFixed(3))]);
  }
  const lastIndex = lateralRoute.waypoints.length - 1;
  lateralRoute.waypoints.forEach((wp, idx) => {
    const alt = idx === lastIndex ? targetPose.alt : transitAlt;
    const args = idx === lastIndex ? focusArgs : [];
    steps.push(["goto", Number(wp.x.toFixed(3)), Number(wp.z.toFixed(3)), Number(alt.toFixed(3)), ...args]);
  });
  return steps;
}

/** Resolve a target building from natural qualifiers (index, camera side, compass, distance, recent). */
export function findBuilding(specifier, state, blocks, visible = [], recent = []) {
  const buildings = discoverBuildings(blocks);
  if (!buildings.length) return null;

  const clean = (specifier || "").toLowerCase().trim();
  const numMatch = clean.match(/\b(?:h\s*([1-4])|(1|2|3|4|first|second|third|fourth))\b/);
  if (numMatch) {
    const wanted = numMatch[1] ? Number(numMatch[1]) : ORDINAL_WORDS[numMatch[2]];
    return buildings.find((item) => item.index === wanted) || null;
  }

  if (/\b(behind|back|rear|previous|earlier|passed|last)\b/.test(clean)) {
    if (Array.isArray(recent) && recent.length) {
      const sortedRecent = [...recent].sort((a, b) => (b.at || 0) - (a.at || 0));
      const matched = /\b(behind|back|rear)\b/.test(clean)
        ? (sortedRecent.find((b) => b.relativeSide === "behind") || sortedRecent[0])
        : sortedRecent[0];
      if (matched) {
        const hit = buildings.find((b) => b.block === matched.block || b.index === matched.index);
        if (hit) return hit;
      }
    }
    const yawRad = (state.yaw || 0) * DEG_TO_RAD;
    const fwdX = Math.sin(yawRad);
    const fwdZ = -Math.cos(yawRad);
    const behindSorted = [...buildings].sort((a, b) => {
      const dotA = (a.cx - state.x) * fwdX + (a.cz - state.z) * fwdZ;
      const dotB = (b.cx - state.x) * fwdX + (b.cz - state.z) * fwdZ;
      return dotA - dotB;
    });
    return behindSorted[0];
  }

  if (/\b(far|farthest|furthest|distance|distant)\b/.test(clean)) {
    const pool = visible.length
      ? buildings.filter((b) => visible.some((v) => v.block === b.block))
      : buildings;
    return [...(pool.length ? pool : buildings)].sort(
      (a, b) => Math.hypot(b.cx - state.x, b.cz - state.z) - Math.hypot(a.cx - state.x, a.cz - state.z),
    )[0];
  }

  if (/\b(left|right|center)\b/.test(clean)) {
    const wantedSide = clean.match(/\b(left|right|center)\b/)[1];
    const fromCam = visible.find((item) => item.side === wantedSide);
    if (fromCam) {
      return buildings.find((b) => b.block === fromCam.block) || buildings[0];
    }
    // Fall back cleanly to drone body frame when camera isn't aimed straight at the building.
    const yawRad = (state.yaw || 0) * DEG_TO_RAD;
    const rightX = Math.cos(yawRad);
    const rightZ = Math.sin(yawRad);
    const scored = [...buildings].sort((a, b) => {
      const projA = (a.cx - state.x) * rightX + (a.cz - state.z) * rightZ;
      const projB = (b.cx - state.x) * rightX + (b.cz - state.z) * rightZ;
      return wantedSide === "left" ? projA - projB : projB - projA;
    });
    return scored[0];
  }

  for (const [dirName, angle] of Object.entries(CARDINAL_ANGLES)) {
    if (new RegExp(`\\b${dirName}\\b`).test(clean)) {
      const scored = [...buildings].sort((a, b) => {
        const diffA = Math.abs(((bearingDegrees(state.x, state.z, a.cx, a.cz) - angle + 540) % 360) - 180);
        const diffB = Math.abs(((bearingDegrees(state.x, state.z, b.cx, b.cz) - angle + 540) % 360) - 180);
        return diffA - diffB;
      });
      return scored[0];
    }
  }

  return [...buildings].sort(
    (a, b) => Math.hypot(a.cx - state.x, a.cz - state.z) - Math.hypot(b.cx - state.x, b.cz - state.z),
  )[0];
}

/** Plan obstacle-safe perimeter inspection around any building from anywhere on the field. */
export function planBuildingOrbit(building, state, blocks, reverse, finish) {
  const { cx, cz, halfW, halfD } = building;
  const offX = halfW + BUILDING_STANDOFF_M;
  const offZ = halfD + BUILDING_STANDOFF_M;
  const corners = [
    [-offX, -offZ],
    [offX, -offZ],
    [offX, offZ],
    [-offX, offZ],
  ].map(([dx, dz]) => [cx + dx, cz + dz]);

  if (corners.some(([x, z]) => Math.max(Math.abs(x), Math.abs(z)) > horizontalLimit)) {
    throw Error(`${building.label}'s perimeter crosses the simulation boundary. Try “visit ${building.label.toLowerCase()}” instead.`);
  }

  if (reverse) corners.reverse();
  const nearestIdx = corners.reduce(
    (best, corner, idx) =>
      Math.hypot(corner[0] - state.x, corner[1] - state.z) <
      Math.hypot(corners[best][0] - state.x, corners[best][1] - state.z)
        ? idx
        : best,
    0,
  );
  const ordered = [...corners.slice(nearestIdx), ...corners.slice(0, nearestIdx), corners[nearestIdx]];

  const notes = [];
  const steps = [];
  const sim = { x: state.x, z: state.z, alt: state.alt || 0, yaw: state.yaw || 0 };
  if (!sim.alt) {
    steps.push(["takeoff", INSPECTION_ALT_M]);
    sim.alt = INSPECTION_ALT_M;
    notes.push(`Auto-takeoff to ${INSPECTION_ALT_M} m`);
  } else if (sim.alt < INSPECTION_ALT_M) {
    steps.push(["above", INSPECTION_ALT_M]);
    sim.alt = INSPECTION_ALT_M;
    notes.push(`Climb to ${INSPECTION_ALT_M} m`);
  }

  const [entryX, entryZ] = ordered[0];
  const approach = planLeg(sim, { x: entryX, z: entryZ, alt: INSPECTION_ALT_M }, blocks, building);
  if (approach.length > 1) notes.push("Obstacle detour");
  steps.push(...approach);

  ordered.forEach(([x, z], idx) => {
    steps.push(["inspect", idx, x, z, cx, cz]);
  });

  let endPos = { x: entryX, z: entryZ, alt: INSPECTION_ALT_M };
  if (finish) {
    const homeSteps = planLeg({ x: entryX, z: entryZ, alt: INSPECTION_ALT_M }, { x: launch.x, z: launch.z, alt: INSPECTION_ALT_M }, blocks);
    steps.push(...homeSteps);
    endPos = { x: launch.x, z: launch.z, alt: INSPECTION_ALT_M };
    if (finish.endsWith("land")) {
      steps.push(["land", 0]);
      endPos.alt = 0;
    }
  }

  return { steps, notes, target: endPos, label: `Inspect ${building.label}` };
}

/** Extract trailing altitude, hover, return-home, and landing suffixes from a goal phrase. */
function parseGoalSuffixes(text) {
  let body = text.trim();
  const land = /(?:,?\s*(?:and then|then|and)\s+)?land(?:\s+there)?$/.test(body);
  if (land) body = body.replace(/(?:,?\s*(?:and then|then|and)\s+)?land(?:\s+there)?$/, "").trim();

  const returnHome = /(?:,?\s*(?:and then|then|and)\s+)?(?:return home|go back home|come back(?: home)?|rtl)$/.test(body);
  if (returnHome) {
    body = body.replace(/(?:,?\s*(?:and then|then|and)\s+)?(?:return home|go back home|come back(?: home)?|rtl)$/, "").trim();
  }

  let holdSeconds = 0;
  const holdMatch = body.match(/(?:,?\s*(?:and then|then|and)\s+)?(?:wait|hover|pause)(?: for)? (\d+(?:\.\d+)?)\s*(?:s|secs?|seconds?)$/);
  if (holdMatch) {
    holdSeconds = Math.min(60, Math.max(0.1, Number(holdMatch[1])));
    body = body.slice(0, holdMatch.index).trim();
  }

  let targetAlt = null;
  const altMatch = body.match(/\s+(?:at|to)\s+(\d+(?:\.\d+)?)\s*(?:meters?|metres?|m)(?:\s+(?:altitude|height|high))?$/);
  if (altMatch) {
    targetAlt = Number(altMatch[1]);
    body = body.slice(0, altMatch.index).trim();
  }

  return { body, targetAlt, holdSeconds, returnHome, land };
}

/** Finalize a single-target navigation goal into takeoff, A* route, optional hover/return/land, and notes. */
export function buildTargetGoalPlan(startState, destination, blocks, focus, label, suffixes) {
  const sim = { x: startState.x, z: startState.z, alt: startState.alt || 0, yaw: startState.yaw || 0 };
  const resolvedAlt = suffixes.targetAlt ?? (sim.alt || DEFAULT_TRANSIT_ALT_M);
  if (resolvedAlt <= 0 || resolvedAlt > altitudeLimit) {
    throw Error(`Use more than 0 and at most ${altitudeLimit} meters of altitude.`);
  }

  const steps = [];
  const notes = [];
  const target = { x: destination.x, z: destination.z, alt: resolvedAlt };

  if (!sim.alt) {
    const startTakeoffAlt = Math.max(DEFAULT_TRANSIT_ALT_M, resolvedAlt);
    steps.push(["takeoff", Number(startTakeoffAlt.toFixed(3))]);
    sim.alt = startTakeoffAlt;
    notes.push(`Auto-takeoff to ${Number(startTakeoffAlt.toFixed(1))} m`);
  }

  const legSteps = planLeg(sim, target, blocks, focus);
  if (legSteps.filter((s) => s[0] === "goto").length > 1 || legSteps.some((s) => s[0] === "above")) {
    notes.push("Obstacle-safe detour");
  }
  steps.push(...legSteps);

  let finalTarget = { ...target };
  if (suffixes.holdSeconds) steps.push(["hold", suffixes.holdSeconds]);

  if (suffixes.returnHome) {
    const returnSteps = planLeg(target, { x: launch.x, z: launch.z, alt: target.alt }, blocks);
    steps.push(...returnSteps);
    finalTarget = { x: launch.x, z: launch.z, alt: target.alt };
  }
  if (suffixes.land) {
    steps.push(["land", 0]);
    finalTarget.alt = 0;
  }

  return { steps, notes, target: finalTarget, label };
}

/** Parse natural high-level simulation goals (coordinates, hangars, inspections, patrols) without AI. */
export function parseGoalRequest(text, state, blocks = [], visible = [], options = {}) {
  const normalized = numbers(
    text
      .toLowerCase()
      .trim()
      .replace(/[,;.]?[ \t]*\r?\n+/g, " ")
      .replace(/\s+/g, " ")
      .replace(/[.!?]+$/, "")
      .replace(/^(?:please[, ]+|(?:can|could|would) you )/, ""),
  );

  // Preserve safety validation for negative, conditional, or actuator/hardware phrases.
  if (!normalized || /\b(don't|dont|do not|never|if|unless|except|without|arm|disarm|motors?)\b/.test(normalized)) {
    return null;
  }

  // 1. Multi-hangar patrol / exploration goal.
  const patrolSuffix = parseGoalSuffixes(normalized);
  if (/^(?:patrol|tour|survey|inspect all|visit all|explore)(?: (?:the |all )?(?:hangars?|buildings?|warehouses?|yard|field))?$/.test(patrolSuffix.body)) {
    const buildings = discoverBuildings(blocks).filter((b) =>
      isPoseSafe(standoffPointForBuilding(state, b, PATROL_ALT_M, blocks).x, standoffPointForBuilding(state, b, PATROL_ALT_M, blocks).z, PATROL_ALT_M, blocks, HORIZ_CLEARANCE_STEPS_M[1]),
    );
    if (!buildings.length) throw Error("No reachable buildings found to patrol.");

    const patrolAlt = patrolSuffix.targetAlt ?? Math.max(state.alt || 0, PATROL_ALT_M);
    const notes = [];
    const steps = [];
    const sim = { x: state.x, z: state.z, alt: state.alt || 0, yaw: state.yaw || 0 };
    if (!sim.alt) {
      steps.push(["takeoff", patrolAlt]);
      sim.alt = patrolAlt;
      notes.push(`Auto-takeoff to ${patrolAlt} m`);
    }

    const remaining = [...buildings];
    while (remaining.length) {
      remaining.sort((a, b) => Math.hypot(a.cx - sim.x, a.cz - sim.z) - Math.hypot(b.cx - sim.x, b.cz - sim.z));
      const nextBuilding = remaining.shift();
      const point = standoffPointForBuilding(sim, nextBuilding, patrolAlt, blocks);
      steps.push(...planLeg(sim, { ...point, alt: patrolAlt }, blocks, nextBuilding));
      sim.x = point.x;
      sim.z = point.z;
      sim.alt = patrolAlt;
    }

    let finalTarget = { x: sim.x, z: sim.z, alt: patrolAlt };
    if (patrolSuffix.returnHome || /patrol/.test(patrolSuffix.body)) {
      steps.push(...planLeg(sim, { x: launch.x, z: launch.z, alt: patrolAlt }, blocks));
      finalTarget = { x: launch.x, z: launch.z, alt: patrolAlt };
    }
    if (patrolSuffix.land) {
      steps.push(["land", 0]);
      finalTarget.alt = 0;
    }
    notes.push(`Patrol ${buildings.length} hangars`);
    return { steps, notes, target: finalTarget, label: "Patrol hangars" };
  }

  // 2. Building perimeter inspection/orbit anywhere on the field (even grounded or obstructed).
  const mission = inspection(text);
  if (mission) {
    const visibleChoice = ["left", "right"].includes(mission.side)
      ? visible.find((item) => item.side === mission.side)
      : null;
    const building = visibleChoice
      ? discoverBuildings(blocks).find((item) => item.block === visibleChoice.block)
      : findBuilding(text, state, blocks, visible, options.recent || []);
    if (building) {
      return planBuildingOrbit(building, state, blocks, mission.reverse, mission.finish);
    }
  }

  // Also handle explicit numbered/cardinal/HUD building orbit phrasing like "inspect hangar 2" or "circle h3".
  const directOrbit = normalized.match(
    /^(?:take off (?:and |then )?)?(?:circle|orbit|inspect|go around|fly around|survey) (?:around )?(?:the )?(.*?(?:\b(?:hangar|building|warehouse)\b(?: h?\s*[1-4]| first| second| third| fourth| in the distance| (?:on|to) (?:the |your )?(?:left|right)| behind (?:me|us)| (?:we )?passed(?: earlier)?| earlier| back there)?|\bh\s*[1-4]\b))(?: (clockwise|counterclockwise))?(?:,?\s*(?:and|then|and then)\s*(return home and land|return home|come back|land))?$/,
  );
  if (directOrbit) {
    const building = findBuilding(directOrbit[1], state, blocks, visible, options.recent || []);
    if (!building) throw Error("Specify hangar 1–4, nearest hangar, or left/right building.");
    return planBuildingOrbit(building, state, blocks, directOrbit[2] === "counterclockwise", directOrbit[3]);
  }

  const suffixes = parseGoalSuffixes(normalized);

  // 3. Explicit 2D coordinate destination ("go to (15, -20)", "fly to x -12 z 10").
  const coordMatch = suffixes.body.match(
    /^(?:go|fly|navigate|head|travel|move|route|take me) to (?:\(|coordinates? )?(?:x\s*[=:]?\s*)?(-?\d+(?:\.\d+)?)(?:\s*,\s*|\s+)(?:z\s*[=:]?\s*)?(-?\d+(?:\.\d+)?)\)?$/,
  );
  if (coordMatch) {
    const targetX = Number(coordMatch[1]);
    const targetZ = Number(coordMatch[2]);
    const anchor = options.relativeAnchor;
    if (anchor) {
      if (suffixes.returnHome) throw Error("Controller home coordinates unavailable.");
      const plan = buildTargetGoalPlan(
        { ...state, x: 0, z: 0 },
        { x: targetX - anchor.x, z: targetZ - anchor.z },
        blocks,
        null,
        `Fly to (${targetX}, ${targetZ})`,
        suffixes,
      );
      plan.steps = plan.steps.map((step) =>
        step[0] === "goto"
          ? ["goto", Number((step[1] + anchor.x).toFixed(3)), Number((step[2] + anchor.z).toFixed(3)), ...step.slice(3)]
          : step,
      );
      if (plan.target) {
        plan.target = { ...plan.target, x: targetX, z: targetZ };
      }
      return plan;
    }

    return buildTargetGoalPlan(
      state,
      { x: targetX, z: targetZ },
      blocks,
      null,
      `Fly to (${targetX}, ${targetZ})`,
      suffixes,
    );
  }

  // 4. Launch pad return goal.
  if (/^(?:go|fly|navigate|head|return) to (?:the )?(?:launch ?pad|pad|launch|home|start)$/.test(suffixes.body)) {
    if (!state.alt) throw Error("Already on the launch pad.");
    return buildTargetGoalPlan(state, launch, blocks, null, "Return to pad", suffixes);
  }

  // 5. Named or spatial building visit / approach goal.
  const buildingGoal = suffixes.body.match(
    /^(?:(?:go|fly|head) back to|(?:go|fly|navigate|head|travel|move|return) to|visit|approach|reach|check out|inspect) (?:the )?(.*?(?:\b(?:hangar|building|warehouse)\b(?:\s*(?:h?\s*(?:1|2|3|4)|in the distance|distant|(?:on|to) (?:the |your )?(?:left|right)|behind (?:me|us)|(?:we )?passed(?: earlier)?|earlier|back there))?|\bh\s*[1-4]\b))$/,
  );
  if (buildingGoal) {
    const building = findBuilding(buildingGoal[1], state, blocks, visible, options.recent || []);
    if (!building) throw Error("Specify hangar 1–4 or nearest/left/right building.");
    const standoff = standoffPointForBuilding(state, building, suffixes.targetAlt ?? (state.alt || DEFAULT_TRANSIT_ALT_M), blocks);
    return buildTargetGoalPlan(state, standoff, blocks, building, `Visit ${building.label}`, suffixes);
  }

  return null;
}

/** Resolve takeoff prerequisites and obstacle detours for standard parsed step sequences. */
export function solvePlanPrerequisites(steps, state, blocks = []) {
  if (!steps.length) return { steps: [], notes: [] };

  const notes = new Set();
  const solved = [];
  const sim = {
    x: state.x,
    z: state.z,
    alt: state.alt || 0,
    yaw: state.yaw || 0,
    angle: state.yaw || 0,
  };

  for (let idx = 0; idx < steps.length; idx++) {
    const step = steps[idx];
    const [key, value] = step;

    if (!sim.alt && !["takeoff", "hold", "land"].includes(key)) {
      solved.push(["takeoff", DEFAULT_TRANSIT_ALT_M]);
      sim.alt = DEFAULT_TRANSIT_ALT_M;
      notes.add(`Auto-takeoff to ${DEFAULT_TRANSIT_ALT_M} m`);
    }

    if (key === "land" && !sim.alt) {
      if (steps.length === 1) throw Error("Already landed on the pad.");
      continue;
    }

    if (key === "takeoff" && sim.alt) {
      if (Math.abs(value - sim.alt) < 0.05) continue;
      solved.push([value > sim.alt ? "above" : "below", value]);
      sim.alt = value;
      notes.add("Adjusted altitude");
      continue;
    }

    if (key === "takeoff") {
      solved.push(step.slice());
      sim.alt = value;
      continue;
    }

    if (["w", "s", "a", "d", "home", ...Object.keys(compass)].includes(key)) {
      let tx;
      let tz;
      if (key === "home") {
        tx = launch.x;
        tz = launch.z;
      } else {
        const bearingRad = (compass[key] ?? sim.yaw) * DEG_TO_RAD;
        const fwd = key === "w" || Object.hasOwn(compass, key) ? value : key === "s" ? -value : 0;
        const right = key === "d" ? value : key === "a" ? -value : 0;
        tx = sim.x + fwd * Math.sin(bearingRad) + right * Math.cos(bearingRad);
        tz = sim.z - fwd * Math.cos(bearingRad) + right * Math.sin(bearingRad);
      }

      if (outsideAirspace(tx, tz, sim.alt)) {
        throw Error(`Target outside ±${horizontalLimit} m or 0–${altitudeLimit} m altitude`);
      }

      if (segmentIsClear(sim.x, sim.z, tx, tz, sim.alt, blocks, HORIZ_CLEARANCE_STEPS_M[1])) {
        solved.push(step.slice());
      } else {
        const detour = planLeg(sim, { x: tx, z: tz, alt: sim.alt }, blocks);
        solved.push(...detour);
        const hasLaterRelativeMove = steps.slice(idx + 1).some(([nextKey]) => ["w", "a", "s", "d"].includes(nextKey));
        if (hasLaterRelativeMove) {
          solved.push(["heading", Number((((sim.yaw % 360) + 360) % 360).toFixed(2))]);
        }
        notes.add("Obstacle-safe detour");
      }

      sim.x = tx;
      sim.z = tz;
      sim.alt = solved.at(-1)?.[0] === "goto" ? solved.at(-1)[3] : sim.alt;
      continue;
    }

    if (key === "r") sim.alt += value;
    else if (key === "f") sim.alt -= value;
    else if (["above", "below", "altitude"].includes(key)) sim.alt = value;
    else if (key === "land") sim.alt = 0;
    else if (key === "q") sim.yaw = (((sim.yaw - value) % 360) + 360) % 360;
    else if (key === "e") sim.yaw = (((sim.yaw + value) % 360) + 360) % 360;
    else if (key === "heading") sim.yaw = value;

    solved.push(step.slice());
  }

  return { steps: solved, notes: [...notes] };
}

/** Resolve any incoming Simulation request cleanly via goal planner or prerequisite solver. */
export function resolveGoalCommand(text, state, blocks = [], visible = [], parseDirect, options = {}) {
  const directGoal = parseGoalRequest(text, state, blocks, visible, options);
  if (directGoal) return directGoal;

  if (!parseDirect) return null;
  const parsed = parseDirect(text);
  const { steps, notes } = solvePlanPrerequisites(parsed, state, blocks);
  return { steps, notes, target: null, label: null };
}

/** Compute the destination 3D coordinates represented by the head of a step queue. */
export function findTargetWaypoint(state, step) {
  if (!step) return null;
  if (state.goal?.step === step) {
    const { x, z, alt } = state.goal;
    return { x, z, alt };
  }
  const [key, v1, v2, v3] = step;
  if (key === "goto") return { x: v1, z: v2, alt: v3 };
  if (key === "track") return { x: v1, z: v2, alt: v3 };
  if (key === "inspect") return { x: v2, z: v3, alt: state.alt };
  if (key === "home") return { x: launch.x, z: launch.z, alt: state.alt };
  if (key === "land") return { x: state.x, z: state.z, alt: 0 };
  if (["above", "below", "altitude", "takeoff"].includes(key)) {
    return { x: state.x, z: state.z, alt: v1 };
  }
  if (key === "r" || key === "f") {
    return { x: state.x, z: state.z, alt: state.alt + (key === "r" ? v1 : -v1) };
  }
  if (["w", "s", "a", "d", ...Object.keys(compass)].includes(key)) {
    const bearingRad = (compass[key] ?? state.yaw) * DEG_TO_RAD;
    const fwd = key === "w" || Object.hasOwn(compass, key) ? v1 : key === "s" ? -v1 : 0;
    const right = key === "d" ? v1 : key === "a" ? -v1 : 0;
    return {
      x: state.x + fwd * Math.sin(bearingRad) + right * Math.cos(bearingRad),
      z: state.z - fwd * Math.cos(bearingRad) + right * Math.sin(bearingRad),
      alt: state.alt,
    };
  }
  return null;
}

/** Check if forward velocity projection intersects an inflated obstacle within lookahead horizon. */
function imminentObstacle(state, blocks) {
  if (!state.alt || Math.hypot(state.vx || 0, state.vz || 0) < 0.2) return false;
  for (let i = 1; i <= LOOKAHEAD_SUBSTEPS; i++) {
    const t = (LOOKAHEAD_HORIZON_S * i) / LOOKAHEAD_SUBSTEPS;
    const px = state.x + (state.vx || 0) * t;
    const pz = state.z + (state.vz || 0) * t;
    const pAlt = state.alt + (state.climb || 0) * t;
    if (outsideAirspace(px, pz, pAlt)) return true;
    if (blocks.some((b) => pointBlocked(px, pz, pAlt, b, RUNTIME_CLEARANCE_M))) return true;
  }
  return false;
}

/** Stateful closed-loop agent supervisor monitoring execution hazards, replanning, and drift trim. */
export function createSupervisor() {
  let goalTarget = null;
  let replans = 0;
  let checkTimer = 0;
  let cooldown = 0;

  return {
    /** Initialize supervisor state for a newly started autonomous goal or plan. */
    begin(target) {
      goalTarget = target ? { ...target } : null;
      replans = 0;
      checkTimer = 0;
      cooldown = 0.25;
    },

    /** Clear active supervision state when plans stop or finish. */
    reset() {
      goalTarget = null;
      replans = 0;
      checkTimer = 0;
      cooldown = 0;
    },

    /** Monitor runtime trajectory at 5 Hz, dynamically replanning detours or drift trim as needed. */
    tick(state, queue, blocks, dt) {
      if (!queue.length) return null;

      cooldown = Math.max(0, cooldown - dt);
      checkTimer += dt;
      if (checkTimer < 0.2) return null;
      checkTimer = 0;

      const head = queue[0];
      if (!head || ["takeoff", "hold", "land", "q", "e", "heading", "rotate", "motors", "stabilize"].includes(head[0])) {
        return null;
      }

      if (!imminentObstacle(state, blocks)) return null;
      const dest = findTargetWaypoint(state, head);
      if (!dest || segmentIsClear(state.x, state.z, dest.x, dest.z, Math.max(state.alt, dest.alt), blocks, RUNTIME_CLEARANCE_M)) return null;
      if (replans >= MAX_REPLANS_PER_RUN) throw Error("Stopped · Replan limit reached");
      if (cooldown > 0) return null;

      // Snapshot the original absolute goal before braking clears the active step.
      const yaw = state.goal?.yaw;
      brake(state);
      const detour = planLeg(state, dest, blocks);
      if (!detour.length) throw Error("Stopped · No clear detour");
      if (Number.isFinite(yaw)) detour.push(["heading", ((yaw % 360) + 360) % 360]);
      queue.splice(0, 1, ...detour);
      replans++;
      cooldown = 1.2;
      return "Loop · Re-routed around obstacle";
    },

    /** Trim final position/altitude if strong wind left residual drift at goal completion. */
    verifyCompletion(state, queue, blocks = []) {
      if (queue.length || !goalTarget) {
        return null;
      }

      const distErr = Math.hypot(state.x - goalTarget.x, state.z - goalTarget.z);
      const altErr = Math.abs(state.alt - goalTarget.alt);
      if (!Number.isFinite(distErr + altErr)) throw Error("Stopped · Invalid final pose");
      if (distErr > GOAL_POS_TOLERANCE_M || altErr > GOAL_ALT_TOLERANCE_M) {
        replans++;
        if (goalTarget.alt === 0 || !state.alt || replans > MAX_REPLANS_PER_RUN) {
          throw Error("Stopped · Goal not reached within tolerance");
        }
        queue.push(...planLeg(state, goalTarget, blocks));
        return `Loop · Trimming ${distErr.toFixed(1)} m drift`;
      }

      goalTarget = null;
      return null;
    },
  };
}
