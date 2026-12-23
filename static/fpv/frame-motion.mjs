// Compare a spatially distributed set of textured patches against a fixed view.
// Values are pixels in a downsampled image, never aircraft velocities or distances.
const FRAME_WIDTH = 160;
const FRAME_HEIGHT = 90;
const PATCH_RADIUS = 3;
const PATCH_AREA = 49;
const MIN_PATCH_TEXTURE = 100;
const SEARCH_RADIUS = 12;
const MAX_PATCH_ERROR = PATCH_AREA * 14 ** 2;
const DISTINCT_MATCH_RATIO = 0.75;
const MIN_AGREEING_VOTES = 10;
const MAX_VOTE_SPREAD_PX = 1.5;
const MIN_QUADRANTS = 3;
const ATTITUDE_CHANGE_DEG = 1;
const VIEW_SHIFT_THRESHOLD_PX = 1;
const GPS_SHIFT_ALERT_M = 3;

/** Compute mean-removed sum of squared luminance differences between two 7x7 image patches. */
function patchSsd(frameA, frameB, indexA, indexB) {
  let sum = 0;
  let squares = 0;

  for (let dy = -PATCH_RADIUS; dy <= PATCH_RADIUS; dy++) {
    const rowOffset = dy * FRAME_WIDTH;
    for (let dx = -PATCH_RADIUS; dx <= PATCH_RADIUS; dx++) {
      const diff = frameA[indexA + rowOffset + dx] - frameB[indexB + rowOffset + dx];
      sum += diff;
      squares += diff * diff;
    }
  }

  return squares - (sum * sum) / PATCH_AREA;
}

/** Return the statistical median of a numeric array (sorts in place). */
const median = (values) =>
  values.sort((a, b) => a - b)[Math.floor(values.length / 2)];

/** Compute local horizontal+vertical edge gradient energy around a pixel index. */
function patchTexture(frame, index) {
  let energy = 0;
  for (let offset = -PATCH_RADIUS; offset <= PATCH_RADIUS; offset++) {
    energy +=
      Math.abs(frame[index + offset] - frame[index + offset + FRAME_WIDTH]) +
      Math.abs(frame[index + FRAME_WIDTH * offset] - frame[index + FRAME_WIDTH * offset + 1]);
  }
  return energy;
}

/** Search the +-12px neighborhood around a textured anchor for its best unique match in frameB. */
function findBestPatchShift(frameA, frameB, centerIndex, x, y) {
  let best = Infinity;
  let secondBest = Infinity;
  let bestDx = 0;
  let bestDy = 0;

  for (let dy = -SEARCH_RADIUS; dy <= SEARCH_RADIUS; dy++) {
    for (let dx = -SEARCH_RADIUS; dx <= SEARCH_RADIUS; dx++) {
      const error = patchSsd(frameA, frameB, centerIndex, centerIndex + dy * FRAME_WIDTH + dx);
      if (error < best) {
        secondBest = best;
        best = error;
        bestDx = dx;
        bestDy = dy;
      } else if (error < secondBest) {
        secondBest = error;
      }
    }
  }

  if (best < MAX_PATCH_ERROR && best < secondBest * DISTINCT_MATCH_RATIO) {
    return { dx: bestDx, dy: bestDy, x, y };
  }
  return null;
}

/** Estimate global pixel shift between two 160x90 luma frames across textured grid anchors. */
export function imageShift(frameA, frameB) {
  const votes = [];
  for (let y = 17; y <= 73; y += 14) {
    for (let x = 17; x <= 143; x += 18) {
      const index = y * FRAME_WIDTH + x;
      if (patchTexture(frameA, index) < MIN_PATCH_TEXTURE) continue;

      const vote = findBestPatchShift(frameA, frameB, index, x, y);
      if (vote) votes.push(vote);
    }
  }

  if (votes.length < MIN_AGREEING_VOTES) return null;

  const dx = median(votes.map((vote) => vote.dx));
  const dy = median(votes.map((vote) => vote.dy));
  const matches = votes.filter((vote) => Math.hypot(vote.dx - dx, vote.dy - dy) <= MAX_VOTE_SPREAD_PX);
  const quadrants = new Set(
    matches.map((vote) => Number(vote.x >= FRAME_WIDTH / 2) + 2 * Number(vote.y >= FRAME_HEIGHT / 2)),
  );

  const inconsistent =
    matches.length < MIN_AGREEING_VOTES ||
    matches.length < votes.length * DISTINCT_MATCH_RATIO ||
    quadrants.size < MIN_QUADRANTS;
  if (inconsistent) return null;

  return { dx, dy, count: matches.length };
}

/** Extract finite attitude angles [roll, pitch, yaw] from a point sample, or null if absent. */
function finitePose(point) {
  return [point.roll, point.pitch, point.yaw].every(Number.isFinite)
    ? [point.roll, point.pitch, point.yaw]
    : null;
}

/** Downsample an active camera <img> element into an approximate luma buffer. */
function captureLumaFrame(img, canvas) {
  if (!img || img.hidden || !img.naturalWidth || document.hidden) return null;

  try {
    canvas.width = FRAME_WIDTH;
    canvas.height = FRAME_HEIGHT;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, FRAME_WIDTH, FRAME_HEIGHT);
    const pixels = ctx.getImageData(0, 0, FRAME_WIDTH, FRAME_HEIGHT).data;
    const frame = new Uint8Array(FRAME_WIDTH * FRAME_HEIGHT);

    for (let i = 0; i < frame.length; i++) {
      frame[i] = (pixels[4 * i] + 2 * pixels[4 * i + 1] + pixels[4 * i + 2]) / 4;
    }
    return frame;
  } catch {
    return null;
  }
}

/** Track optical texture shift relative to a settled Loiter anchor frame to spot GPS drift vs motion. */
export function cameraCheck() {
  let anchor = null;
  let baseFrame = null;
  let previousFrame = null;
  let basePose = null;
  let workCanvas = null;

  /** Clear cached anchor frame and orientation state. */
  function reset() {
    anchor = null;
    baseFrame = null;
    previousFrame = null;
    basePose = null;
  }

  /** Compare a candidate frame against the settled reference image and attitude. */
  function update(reference, frame, point, offsetMeters) {
    if (!reference) {
      reset();
      return undefined;
    }

    if (reference !== anchor) {
      reset();
      anchor = reference;
      if (frame) {
        baseFrame = previousFrame = frame;
        basePose = finitePose(point);
      }
      return baseFrame ? "Sampling" : "No reference frame";
    }

    if (!baseFrame || !frame) {
      baseFrame = null;
      return "No reference frame";
    }

    const frozen = frame.every((pixel, idx) => pixel === previousFrame[idx]);
    previousFrame = frame;
    if (frozen) return "Unchanged frame";

    const currentPose = finitePose(point);
    const rotated =
      currentPose &&
      basePose &&
      currentPose.some(
        (val, idx) => Math.abs(((val - basePose[idx] + 540) % 360) - 180) > ATTITUDE_CHANGE_DEG,
      );
    if (rotated) return "Attitude changed";

    const shift = imageShift(baseFrame, frame);
    if (!shift) return "Inconclusive";

    const shifted = Math.hypot(shift.dx, shift.dy) > VIEW_SHIFT_THRESHOLD_PX;
    if (!basePose || !currentPose) {
      return shifted ? "View shifted · pose unknown" : "View steady · pose unknown";
    }
    if (shifted) return "View shifted";

    return offsetMeters >= GPS_SHIFT_ALERT_M ? "GPS shift · view steady" : "View steady";
  }

  /** Sample the live DOM camera element when a Loiter reference is active. */
  function sample(reference, img, point, offsetMeters) {
    const frame = reference
      ? captureLumaFrame(img, (workCanvas ??= document.createElement("canvas")))
      : null;
    return update(reference, frame, point, offsetMeters);
  }

  return { reset, update, sample };
}
