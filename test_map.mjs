import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import {
  relativePosition,
  validPosition,
  gridStart,
} from "./static/fpv/map-math.mjs";
import { roadCells } from "./static/fpv/offline.mjs";
import { cells } from "./static/fpv/tn-cells.mjs";

const GZIP_MAGIC_BYTE = 31;

test("fixed map uses signed east and south meters", () => {
  const point = relativePosition([36, -86], [36.00001, -86.00005]);
  assert.ok(point.x < -4.49 && point.x > -4.51);
  assert.ok(point.z < -1.1 && point.z > -1.12);
  assert.equal(gridStart(-5, 10), 5);
});

test("invalid fixes never become a launch point", () => {
  for (const candidate of [[0, 0], [null, 1], [1, NaN], [86, 0], null]) {
    assert.equal(validPosition(candidate), false);
  }
  assert.ok(validPosition([36, -86]));
});

test("offline Tennessee coverage has a resolvable file at every indexed cell", () => {
  for (const key of cells) {
    const data = readFileSync(new URL(`./static/fpv/tn/${key}.gz`, import.meta.url));
    assert.equal(data[0], GZIP_MAGIC_BYTE);
  }

  for (const pair of [
    [36.16, -86.78],
    [35.15, -90.04],
    [35.96, -83.92],
    [36.54, -82.55],
  ]) {
    const keys = roadCells(...pair, 180);
    assert.ok(keys.length);
    const rows = JSON.parse(
      gunzipSync(readFileSync(new URL(`./static/fpv/tn/${keys[0]}.gz`, import.meta.url))),
    );
    assert.ok(rows.some((row) => row[0] && row.length >= 6));
  }
});
