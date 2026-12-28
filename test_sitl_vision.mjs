import test from "node:test";
import assert from "node:assert/strict";
import { foreground, cameraGate } from "./static/sitl-vision.mjs";

test("foreground uses row-relative depth and ignores floor gradients", () => {
  const w = 100,
    h = 80;
  const scene = (fn) =>
    Float32Array.from({ length: w * h }, (_, i) =>
      fn(i % w, Math.floor(i / w)),
    );
  for (const scale of [0.1, 1, 10]) {
    const clear = scene((x, y) => scale * y);
    assert.equal(foreground(clear, w, h).detected, false);
    const center = scene((x, y) => scale * (y + (x >= 35 && x < 65 ? 150 : 0)));
    assert.equal(foreground(center, w, h).detected, true);
    const side = scene((x, y) => scale * (y + (x < 20 ? 150 : 0)));
    assert.equal(foreground(side, w, h).detected, false);
  }
});
test("invalid and flat depth cannot clear an obstacle", () => {
  assert.throws(() => foreground([], 100, 80), /shape/);
  assert.throws(() => foreground(new Float32Array(8000), 100, 80), /contrast/);
  assert.throws(
    () => foreground(new Float32Array(8000).fill(NaN), 100, 80),
    /Invalid/,
  );
});
test("only consecutive detections trigger, one event until three clear frames", () => {
  const g = cameraGate();
  for (const [i, value] of [true, false, true].entries())
    g.push(value, i * 500);
  assert.equal(g.consume(), false);
  g.push(true, 1500);
  assert.equal(g.consume(), true);
  g.push(true, 2000);
  assert.equal(g.consume(), false);
  g.push(false, 2500);
  g.push(false, 3000);
  assert.equal(g.clear(3000), false);
  g.push(false, 3500);
  assert.ok(g.clear(3550));
  assert.equal(g.fresh(6100), false);
  g.push(true, 6500);
  g.push(true, 7000);
  assert.equal(g.consume(), true);
});
test("a long frame gap resets evidence", () => {
  const g = cameraGate();
  g.push(true, 0);
  g.push(true, 3000);
  assert.equal(g.consume(), false);
  g.push(false, 3100);
  g.push(false, 3200);
  g.push(false, 6500);
  assert.equal(g.clear(6600), false);
});
