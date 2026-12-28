// Depth Anything returns relative inverse depth, with larger values nearer.
// Compare the middle corridor to the background at similar image heights.
export function foreground(depth, w, h) {
  if (depth.length !== w * h) throw Error("Unexpected depth shape");
  let columns = 0;
  const corridor = [],
    all = [];
  for (let y = Math.floor(0.22 * h); y < 0.69 * h; y += 2) {
    const sides = [],
      center = [];
    for (let x = 0; x < w; x += 2) {
      const d = depth[y * w + x];
      if (!Number.isFinite(d)) throw Error("Invalid depth");
      all.push(d);
      const u = x / w;
      if (u > 0.35 && u < 0.65) center.push(d);
      else if (u < 0.25 || u > 0.75) sides.push(d);
    }
    columns = center.length;
    sides.sort((a, b) => a - b);
    const background = sides[Math.floor(sides.length * 0.3)];
    for (const d of center) corridor.push(d - background);
  }
  all.sort((a, b) => a - b);
  const q = (a, p) => a[Math.floor(a.length * p)];
  const span = q(all, 0.95) - q(all, 0.05);
  if (!(span > 1e-6)) throw Error("No depth contrast");
  const threshold = 0.35 * span;
  const score = corridor.filter((v) => v > threshold).length / corridor.length;
  // A narrow upright object can occupy too little of the complete corridor.
  // Require a contiguous band of consistently nearer columns across many rows.
  let run = 0,
    longest = 0;
  const rows = corridor.length / columns;
  for (let x = 0; x < columns; x++) {
    let hits = 0;
    for (let y = 0; y < rows; y++)
      if (corridor[y * columns + x] > threshold) hits++;
    run = hits >= rows * 0.65 ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  return {
    score,
    detected: score >= 0.38 || longest >= Math.max(2, Math.ceil(columns * 0.1)),
  };
}

// Require consecutive independent frames. Latch one event until the view clears.
export function cameraGate() {
  let at = -Infinity,
    hits = 0,
    misses = 0,
    active = false,
    pending = false;
  return {
    push(detected, time) {
      if (time - at > 2500) {
        hits = misses = 0;
        active = pending = false;
      }
      at = time;
      hits = detected ? hits + 1 : 0;
      misses = detected ? 0 : misses + 1;
      if (hits >= 2 && !active) {
        active = pending = true;
      }
      if (misses >= 3) active = false;
    },
    fresh(now) {
      return now - at >= 0 && now - at <= 2500;
    },
    clear(now) {
      return this.fresh(now) && misses >= 3 && !active;
    },
    consume() {
      const hit = pending;
      pending = false;
      return hit;
    },
    get active() {
      return active;
    },
  };
}
