// Bench measurement only. A single front-facing, solid magenta square of
// unchanged size is the reference. No range is inferred from relative depth.
export function squareWidth(rgba, w, h) {
  if (rgba.length !== 4 * w * h) return null;
  let left = w,
    right = -1,
    top = h,
    bottom = -1,
    count = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i],
      g = rgba[i + 1],
      b = rgba[i + 2];
    if (r < 100 || b < 100 || Math.min(r, b) - g < 70 || Math.abs(r - b) > 85)
      continue;
    const x = (i / 4) % w,
      y = Math.floor(i / 4 / w);
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
    count++;
  }
  const width = right - left + 1,
    height = bottom - top + 1;
  if (
    width < 24 ||
    left < 2 ||
    top < 2 ||
    right >= w - 2 ||
    bottom >= h - 2 ||
    Math.abs(width / height - 1) > 0.1 ||
    count < 0.88 * width * height ||
    Math.abs((left + right) / 2 - w / 2) > 0.12 * w ||
    Math.abs((top + bottom) / 2 - h / 2) > 0.16 * h
  )
    return null;
  return width;
}

export function stableWidth(values) {
  if (
    values.length !== 5 ||
    !values.every((n) => Number.isFinite(n) && n >= 24)
  )
    return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[4] - sorted[0] <= Math.max(2, sorted[2] * 0.04)
    ? sorted[2]
    : null;
}

// For an unchanged target and optics, pixel width times distance is constant.
// Reserve a distinct intermediate position for an independent check.
export function calibrate(near, far, check) {
  for (const p of [near, far, check]) {
    if (
      !Number.isFinite(p.meters) ||
      p.meters <= 0 ||
      !Number.isFinite(p.px) ||
      p.px < 24
    )
      throw Error("Invalid measurement");
  }
  if (
    far.meters < near.meters * 1.5 ||
    check.meters <= near.meters ||
    check.meters >= far.meters ||
    !(far.px < check.px && check.px < near.px)
  )
    throw Error(
      "Use near, far (at least 1.5× near), then intermediate distances.",
    );
  const a = near.meters * near.px,
    b = far.meters * far.px,
    k = (a + b) / 2;
  const error = Math.abs(k / check.px - check.meters) / check.meters;
  if (!Number.isFinite(k) || Math.abs(a - b) / k > 0.1 || error > 0.1)
    throw Error("Calibration differs by over 10%. Reset and repeat.");
  return { k, error, min: far.px, max: near.px };
}
export function rangeMeters(profile, px) {
  if (!profile || !Number.isFinite(px) || px < profile.min || px > profile.max)
    return null;
  return profile.k / px;
}
export function stats(samples) {
  const sorted = samples.map((s) => s.ms).sort((a, b) => a - b);
  const q = (p) => sorted[Math.ceil(sorted.length * p) - 1];
  const count = (label, result) =>
    samples.filter((s) => s.label === label && s.detected === result).length;
  const tp = count(true, true),
    fp = count(false, true),
    tn = count(false, false),
    fn = count(true, false);
  return {
    tp,
    fp,
    tn,
    fn,
    accuracy: tp + tn + fp + fn ? (tp + tn) / (tp + tn + fp + fn) : null,
    median: q(0.5),
    p95: q(0.95),
  };
}
