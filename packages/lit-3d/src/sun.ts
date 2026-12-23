import type { Vec3 } from './types.js';

/** How far the sun is moved from its place, in degrees. */
export interface SunMove {
  /** Round the up axis (y). */
  sunTurn: number;
  /** Up from the horizon. */
  sunLift: number;
}

/**
 * `towards` turned round the y axis and raised by those angles. `up` is −1 where the camera sees the
 * scene upside down, so that raising always goes up the picture.
 */
export function moveSun(towards: Vec3, { sunTurn, sunLift }: SunMove, up: 1 | -1 = 1): Vec3 {
  if (!sunTurn && !sunLift) return towards;
  const [x, y, z] = towards, l = Math.hypot(x, y, z) || 1;
  const height = (Math.asin(Math.max(-1, Math.min(1, y / l))) * 180) / Math.PI + up * sunLift;
  const e = (Math.max(-90, Math.min(90, height)) * Math.PI) / 180, a = Math.atan2(x, z) + (up * sunTurn * Math.PI) / 180;
  return [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
}
