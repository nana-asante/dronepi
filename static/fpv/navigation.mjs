export const compass = Object.freeze({
  north: 0,
  northeast: 45,
  east: 90,
  southeast: 135,
  south: 180,
  southwest: 225,
  west: 270,
  northwest: 315,
});

export const launch = Object.freeze({ x: 0, z: 4 });
export const horizontalLimit = 50;
export const altitudeLimit = 20;

const BOUNDARY_EPSILON = 1e-6;

/** Return true if a world-frame position exceeds horizontal or altitude airspace boundaries. */
export function outsideAirspace(x, z, altitude) {
  return (
    ![x, z, altitude].every(Number.isFinite) ||
    Math.max(Math.abs(x), Math.abs(z)) > horizontalLimit ||
    altitude > altitudeLimit + BOUNDARY_EPSILON ||
    altitude < -BOUNDARY_EPSILON
  );
}
