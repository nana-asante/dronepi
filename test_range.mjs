import {
  squareWidth,
  calibrate,
  rangeMeters,
  stableWidth,
  stats,
} from "./static/sitl-range.mjs";
import test from "node:test";
import assert from "node:assert/strict";
test("range requires two measured anchors and a separate check", () => {
  const near = { px: 160, meters: 1 },
    far = { px: 64, meters: 2.5 },
    mid = { px: 100, meters: 1.6 };
  const fit = calibrate(near, far, mid);
  assert.equal(rangeMeters(fit, 80), 2);
  assert.equal(rangeMeters(fit, 63), null);
  assert.equal(rangeMeters(fit, 161), null);
  assert.equal(rangeMeters(fit, NaN), null);
  assert.equal(rangeMeters(null, 80), null);
  assert.throws(() => calibrate(near, far, { ...mid, meters: 2 }));
  assert.throws(() => calibrate(near, { ...far, meters: 4 }, mid));
  assert.throws(() => calibrate(near, far, near));
  assert.throws(() => calibrate(near, far, { ...mid, meters: NaN }));
});
test("reject jitter, lost marker, wrong shape and clipping", () => {
  assert.equal(stableWidth([60, 61, 60, 60, 59]), 60);
  assert.equal(stableWidth([60, 61, 60, 61, 76]), null);
  assert.equal(stableWidth([60, 60, null, 60, 60]), null);
  const square = (x, y, w, h) => {
    const rgba = new Uint8Array(100 * 100 * 4);
    for (let i = y; i < y + h; i++)
      for (let j = x; j < x + w; j++)
        rgba.set([250, 20, 239, 255], (100 * i + j) * 4);
    return squareWidth(rgba, 100, 100);
  };
  assert.equal(square(30, 30, 40, 40), 40);
  assert.equal(square(0, 0, 100, 100), null);
  assert.equal(square(30, 30, 40, 26), null);
  assert.equal(square(45, 45, 10, 10), null);
});
test("accuracy excludes unlabeled frames, latency includes them", () => {
  assert.deepEqual(
    stats([
      { ms: 20, label: true, detected: true },
      { ms: 30, label: null, detected: true },
      { ms: 10, label: false, detected: true },
    ]),
    { tp: 1, tn: 0, fp: 1, fn: 0, accuracy: 0.5, median: 20, p95: 30 },
  );
});
test("vertical foreground band survives a small overall footprint", async () => {
  const { foreground } = await import("./static/sitl-vision.mjs");
  const data = Float32Array.from(
    { length: 200 * 120 },
    (_, i) => Math.floor(i / 200) + (Math.abs((i % 200) - 100) < 6 ? 250 : 0),
  );
  const result = foreground(data, 200, 120);
  assert.ok(result.score < 0.38 && result.detected);
});
