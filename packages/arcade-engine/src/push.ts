/** Keeping two solid objects apart along x. */
import { centreX } from './boxes.js';
import type { EngineBox, Placed } from './boxes.js';

const word = (v: number): number => (v << 16) >> 16;

/**
 * How far `a` is inside `b` along x, for boxes that overlap: moving `a` by minus this value makes them just touch.
 * Negative when `a` is on the left. Two equal centres count as `a` on the right.
 */
export function penetrationX(a: Placed, boxA: EngineBox, b: Placed, boxB: EngineBox): number {
  const d = word(centreX(a, boxA) - centreX(b, boxB));
  const reach = boxA.halfX + boxB.halfX;
  return word(d + (d < 0 ? reach : -reach));
}

/**
 * Shares a penetration between two objects: half each, and an odd pixel goes to the one that moved more in this frame.
 * `movedA`, `movedB` are distances without sign. At equal distances the odd pixel goes to `b`, or with `dropOdd` to
 * nobody: then the two stay one pixel inside each other. Returns the x change of both.
 */
export function pushApart(
  penetration: number,
  movedA: number,
  movedB: number,
  dropOdd: boolean,
): [number, number] {
  const sign = penetration < 0 ? -1 : 1;
  const size = Math.abs(penetration);
  const half = sign * (size >> 1);
  const odd = sign * (size & 1);
  // `0 -` keeps -0 out of the result
  if (movedB < movedA) return [0 - half - odd, 0 + half];
  return [0 - half, 0 + half + (dropOdd && movedA === movedB ? 0 : odd)];
}
