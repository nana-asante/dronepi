const DEG_TO_RAD = Math.PI / 180;
const EARTH_RADIUS_METERS = 6378137;
const MAX_MERCATOR_LATITUDE = 85;

export const circumference = 2 * Math.PI * EARTH_RADIUS_METERS;

/** Validate a [lat, lon] coordinate pair within Web Mercator bounds and exclude Null Island. */
export function validPosition(pair) {
  return (
    Array.isArray(pair) &&
    pair.length === 2 &&
    pair.every(Number.isFinite) &&
    Math.abs(pair[0]) <= MAX_MERCATOR_LATITUDE &&
    Math.abs(pair[1]) <= 180 &&
    (pair[0] !== 0 || pair[1] !== 0)
  );
}

/** Project WGS84 latitude/longitude degrees into normalized [0, 1] Web Mercator coordinates. */
export function mercator(lat, lon) {
  return {
    x: (lon + 180) / 360,
    y: (1 - Math.asinh(Math.tan(lat * DEG_TO_RAD)) / Math.PI) / 2,
  };
}

/** Project a [lat, lon] position into signed East (+x) and South (+z) meters relative to origin. */
export function relativePosition(origin, position) {
  const originMercator = mercator(...origin);
  const pointMercator = mercator(...position);
  const metersPerUnit = circumference * Math.cos(origin[0] * DEG_TO_RAD);
  const deltaLon = pointMercator.x - originMercator.x;

  return {
    x: (deltaLon - Math.round(deltaLon)) * metersPerUnit,
    z: (pointMercator.y - originMercator.y) * metersPerUnit,
  };
}

/** Compute the first positive canvas pixel coordinate for a periodic grid line around center. */
export function gridStart(center, step) {
  return ((center % step) + step) % step;
}
