import { mercator } from "./map-math.mjs";

const AERIAL_BASE_URL = new URL("./tennessee-aerial/", import.meta.url);
const REFRESH_INTERVAL_MS = 15000;
const DETAIL_STEP_E3 = 50;
const DETAIL_VIEW_SPAN_LIMIT_M = 13000;
const MAX_CACHED_IMAGES = 16;

let index = [];
let progress = "Checking imagery";
let nextRefreshAt = 0;
const images = new Map();

/** Refresh progress.json from the local Tennessee NAIP tile directory and index available JPEGs. */
async function refreshIndex() {
  nextRefreshAt = Date.now() + REFRESH_INTERVAL_MS;
  try {
    const res = await fetch(new URL("progress.json", AERIAL_BASE_URL), {
      cache: "no-store",
    });
    const { files, status, total } = await res.json();
    index = files
      .map((id) => {
        const [step, eastE3, northE3] = id.split("_").map(Number);
        return {
          id,
          step,
          topLeft: mercator((northE3 + step) / 1000, eastE3 / 1000),
          bottomRight: mercator(northE3 / 1000, (eastE3 + step) / 1000),
        };
      })
      .sort((a, b) => b.step - a.step);
    progress = `${files.length}/${total} · ${status}`;
  } catch {
    progress = "Imagery unavailable";
  }
}

/** Retrieve or start loading one cached NAIP JPEG tile, bounded to MAX_CACHED_IMAGES entries. */
function getCachedTile(id, state) {
  let img = images.get(id);
  if (!img) {
    img = new Image();
    images.set(id, img);
    img.onload = () => state.redraw();
    img.src = new URL(`${id}.jpg`, AERIAL_BASE_URL);
    if (images.size > MAX_CACHED_IMAGES) {
      images.delete(images.keys().next().value);
    }
  }
  return img;
}

/** Draw locally cached Tennessee USDA NAIP overview and detail aerial tiles onto the canvas map. */
export function aerial(ctx, width, height, scale, center, circ, state) {
  if (Date.now() >= nextRefreshAt) {
    refreshIndex().then(() => state.redraw());
  }

  const density = scale * circ;
  let detailStep = 0;

  for (const { topLeft, bottomRight, id, step } of index) {
    const left = (topLeft.x - center.x) * density + width / 2;
    const top = (topLeft.y - center.y) * density + height / 2;
    const right = (bottomRight.x - center.x) * density + width / 2;
    const bottom = (bottomRight.y - center.y) * density + height / 2;

    const skip =
      left >= width ||
      right <= 0 ||
      top >= height ||
      bottom <= 0 ||
      (step === DETAIL_STEP_E3 && Math.hypot(width, height) / scale > DETAIL_VIEW_SPAN_LIMIT_M);
    if (skip) continue;

    const img = getCachedTile(id, state);
    if (!img.naturalWidth) continue;

    ctx.drawImage(img, left, top, right - left + 0.5, bottom - top + 0.5);
    if (left <= width / 2 && right > width / 2 && top <= height / 2 && bottom > height / 2) {
      detailStep = step;
    }
  }

  const coverageLabel =
    detailStep === DETAIL_STEP_E3
      ? "NAIP · Detail"
      : detailStep
        ? "NAIP · Overview"
        : "No imagery here yet";

  return {
    loaded: Boolean(detailStep),
    detailed: detailStep === DETAIL_STEP_E3,
    label: `${coverageLabel} · ${progress}`,
  };
}
