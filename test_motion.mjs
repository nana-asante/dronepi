import test from "node:test";
import assert from "node:assert/strict";
import { imageShift, cameraCheck } from "./static/fpv/frame-motion.mjs";

const FRAME_PIXELS = 160 * 90;
const BASE_FRAME = Uint8Array.from(
  { length: FRAME_PIXELS },
  (_, index) => 128 + 110 * Math.sin(index * index * 0.2),
);
const POSE = { yaw: 359.9, pitch: 0, roll: 0 };

test("patch displacement and low-information rejection", () => {
  const shifted = BASE_FRAME.map((_, index) => BASE_FRAME[index - 4 + 160 * 2] ?? 0);
  const shift = imageShift(BASE_FRAME, shifted);
  assert.deepEqual([shift.dx, shift.dy], [4, -2]);
  assert.equal(imageShift(BASE_FRAME, new Uint8Array(BASE_FRAME.length)), null);

  const inverted = BASE_FRAME.map((_, index) => BASE_FRAME[BASE_FRAME.length - index - 1]);
  assert.equal(imageShift(BASE_FRAME, inverted), null);
});

test("GPS disagreement does not imply a physical movement command", () => {
  const watcher = cameraCheck();
  const ref = {};

  watcher.update(ref, BASE_FRAME, POSE, 0);
  assert.equal(watcher.update(ref, BASE_FRAME, POSE, 4), "Unchanged frame");
  assert.equal(
    watcher.update(
      ref,
      BASE_FRAME.map((val) => val + 2),
      { ...POSE, yaw: 0.1 },
      4,
    ),
    "GPS shift · view steady",
  );
  assert.equal(
    watcher.update(ref, BASE_FRAME, { ...POSE, pitch: 8 }, 4),
    "Attitude changed",
  );
  assert.equal(watcher.update(ref, null, POSE, 4), "No reference frame");
  assert.equal(watcher.update(ref, BASE_FRAME, POSE, 4), "No reference frame");
  watcher.update({}, BASE_FRAME, {}, 0);
});
