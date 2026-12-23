import { cells } from "./tn-cells.mjs";
import { mercator } from "./map-math.mjs";

const OVERVIEW_RADIUS_M = 5200;
const CELL_PADDING_M = 800;
const METERS_PER_DEGREE_CELL = 85000;
const CELLS_PER_DEGREE = 5;
const GZIP_MAGIC_BYTE = 31;
const MAX_CACHED_CELLS = 12;
const MIN_LABEL_SEGMENT_PX = 10;
const MIN_LABEL_SPACING_PX = 92;
const ZOOMED_OUT_SCALE_THRESHOLD = 0.002;
const ROAD_CLASS_WIDTHS = [3, 6, 8, 10];
const ROAD_CLASS_COLORS = ["#526571", "#7a8d95", "#ccad77", "#efc16a"];

const cache = new Map();

/** Return offline Tennessee road cell tile keys covering the viewport radius (or ["major"] when zoomed out). */
export function roadCells(lat, lon, radius) {
  if (radius > OVERVIEW_RADIUS_M) return ["major"];

  const keys = [];
  const delta = (radius + CELL_PADDING_M) / METERS_PER_DEGREE_CELL;

  for (let gx = Math.floor((lon - delta) * CELLS_PER_DEGREE); gx <= Math.floor((lon + delta) * CELLS_PER_DEGREE); gx++) {
    for (let gy = Math.floor((lat - delta) * CELLS_PER_DEGREE); gy <= Math.floor((lat + delta) * CELLS_PER_DEGREE); gy++) {
      const id = `${gx}_${gy}`;
      if (cells.has(id)) keys.push(id);
    }
  }

  return keys;
}

/** Fetch, optionally gunzip, and project Census TIGER polylines into Web Mercator boxes. */
async function loadRoadCell(key) {
  const response = await fetch(new URL(`./tn/${key}.gz`, import.meta.url));
  if (!response.ok) throw Error("Road tile unavailable");

  const data = await response.arrayBuffer();
  const bytes = new Uint8Array(data);
  const rows =
    bytes[0] === GZIP_MAGIC_BYTE
      ? await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"))).json()
      : JSON.parse(new TextDecoder().decode(data));

  return rows.map((row) => {
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;

    for (let i = 2; i < row.length; i += 2) {
      const { x, y } = mercator(row[i + 1] / 1e6, row[i] / 1e6);
      row[i] = x;
      row[i + 1] = y;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }

    return { row, left, top, right, bottom };
  });
}

/** Retrieve or asynchronously load a cached Tennessee offline road cell, redrawing dependents on finish. */
function getRoadCell(key, state) {
  if (!cache.has(key)) {
    const entry = { waiting: new Set() };
    cache.set(key, entry);
    if (cache.size > MAX_CACHED_CELLS) {
      cache.delete(cache.keys().next().value);
    }
    loadRoadCell(key)
      .then((rows) => (entry.rows = rows))
      .catch(() => (entry.failed = true))
      .finally(() => {
        for (const view of entry.waiting) view.redraw();
        entry.waiting.clear();
      });
  }

  const entry = cache.get(key);
  if (!entry.rows && !entry.failed) entry.waiting.add(state);
  return entry;
}

/** Rasterize visible Tennessee offline road cells and street labels onto an offscreen HiDPI canvas. */
function renderRoadsCanvas(parts, width, height, scale, center, circ) {
  const canvas = document.createElement("canvas");
  canvas.width = width * 2;
  canvas.height = height * 2;

  const ctx = canvas.getContext("2d");
  ctx.scale(2, 2);

  const density = circ * scale;
  const x0 = center.x - width / 2 / density;
  const y0 = center.y - height / 2 / density;
  const x1 = center.x + width / 2 / density;
  const y1 = center.y + height / 2 / density;

  const paths = Array.from({ length: ROAD_CLASS_WIDTHS.length }, () => new Path2D());
  const labels = [];
  let visibleSegments = 0;

  for (const part of parts) {
    for (const { row, left, top, right, bottom } of part.rows) {
      if (left > x1 || right < x0 || top > y1 || bottom < y0) continue;

      const [name, kind] = row;
      const path = paths[kind];

      for (let i = 2; i < row.length; i += 2) {
        const px = (row[i] - x0) * density;
        const py = (row[i + 1] - y0) * density;
        if (i === 2) {
          path.moveTo(px, py);
          continue;
        }
        path.lineTo(px, py);

        const segDx = (row[i] - row[i - 2]) * density;
        const segDy = (row[i + 1] - row[i - 1]) * density;
        const segLength = Math.hypot(segDx, segDy);
        const projection = Math.max(
          0,
          Math.min(1, ((px - width / 2) * segDx + (py - height / 2) * segDy) / (segLength * segLength)),
        );
        const labelX = px - segDx * projection;
        const labelY = py - segDy * projection;

        if (labelX < 0 || labelX > width || labelY < 0 || labelY > height) continue;

        visibleSegments++;
        if (name && segLength > MIN_LABEL_SEGMENT_PX) {
          labels.push({
            name,
            kind,
            x: labelX,
            y: labelY,
            angle: Math.atan(segDy / segDx),
            length: segLength,
          });
        }
      }
    }
  }

  strokeRoadPaths(ctx, paths, scale);
  drawRoadLabels(ctx, labels, width, height);
  return { canvas, count: visibleSegments };
}

/** Stroke highway casing and inner colored roadways by road classification. */
function strokeRoadPaths(ctx, paths, scale) {
  const widthFactor = scale < ZOOMED_OUT_SCALE_THRESHOLD ? 0.12 : 1;
  ctx.lineJoin = ctx.lineCap = "round";

  paths.forEach((path, kind) => {
    ctx.lineWidth = ROAD_CLASS_WIDTHS[kind] * widthFactor;
    ctx.strokeStyle = "#11191e";
    ctx.stroke(path);
    ctx.lineWidth -= 2 * widthFactor;
    ctx.strokeStyle = ROAD_CLASS_COLORS[kind];
    ctx.stroke(path);
  });
}

/** Place non-overlapping rotated road name labels prioritized by road importance and length. */
function drawRoadLabels(ctx, labels, width, height) {
  ctx.font = "600 11px system-ui";
  ctx.textAlign = "center";
  ctx.lineWidth = 3;
  ctx.strokeStyle = "#17232b";
  ctx.fillStyle = "#f3f5f6";

  const placed = [];
  const ordered = labels.sort((a, b) => b.kind - a.kind || b.length - a.length);

  for (const item of ordered) {
    const { x, y, angle, name } = item;
    const outOfMargin = x < 35 || y < 32 || x > width - 35 || y > height - 40;
    const overlapsExisting = placed.some(
      (prior) => prior.name === name || Math.hypot(prior.x - x, prior.y - y) < MIN_LABEL_SPACING_PX,
    );
    if (outOfMargin || overlapsExisting) continue;

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    ctx.strokeText(name, 0, -6);
    ctx.fillText(name, 0, -6);
    ctx.restore();
    placed.push(item);
  }
}

/** Draw cached offline Census 2024 Tennessee roads onto the map canvas and return a status attribution. */
export function offline(ctx, width, height, scale, center, circ, state) {
  const lon = center.x * 360 - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * center.y))) * 180) / Math.PI;
  const keys = roadCells(lat, lon, Math.hypot(width, height) / (2 * scale));
  const parts = keys.map((key) => getRoadCell(key, state));

  if (!keys.length) return "Outside Tennessee · Local grid";
  if (parts.some((part) => part.failed)) return "Road file unavailable · Local grid";
  if (parts.some((part) => !part.rows)) return "Loading offline roads";

  const density = circ * scale;
  const cacheKey = [
    width,
    height,
    density.toFixed(1),
    Math.round(center.x * density),
    Math.round(center.y * density),
    ...keys,
  ].join("/");

  if (state.roads?.key !== cacheKey) {
    const rendered = renderRoadsCanvas(parts, width, height, scale, center, circ);
    state.roads = { key: cacheKey, ...rendered };
  }

  ctx.drawImage(state.roads.canvas, 0, 0, width, height);
  return (
    "TN roads · Census 2024" +
    (state.roads.count ? "" : " · Zoom out for roads")
  );
}
