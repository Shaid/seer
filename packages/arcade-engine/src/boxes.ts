/**
 * Boxes around objects. A box is symmetric around a centre given relative to its object, so turning the object only
 * mirrors the centre. A game without depth gives every box and object depth 0, see {@link flatBox}.
 */
export interface EngineBox {
  readonly x: number;
  /** Up from the object. */
  readonly height: number;
  readonly depth: number;
  readonly halfX: number;
  readonly halfHeight: number;
  readonly halfDepth: number;
}

export interface Placed {
  readonly x: number;
  readonly height: number;
  readonly depth: number;
  /** True, or not 0: turned away from the way the boxes are stored. */
  readonly mirrored: boolean | number;
}

/** Closer than the two half sizes together? Edges that touch count. Positions wrap at 16 bits, half sizes at 8. */
const near = (a: number, b: number, halfA: number, halfB: number): boolean => {
  const reach = (halfA + halfB) & 0xff;
  return ((a - b + reach) & 0xffff) <= 2 * reach;
};

export const centreX = (o: Placed, box: EngineBox): number => o.x + (o.mirrored ? -box.x : box.x);

/** Do two boxes in the stage overlap? */
export const boxesOverlap = (a: Placed, boxA: EngineBox, b: Placed, boxB: EngineBox): boolean =>
  near(a.depth + boxA.depth, b.depth + boxB.depth, boxA.halfDepth, boxB.halfDepth) &&
  near(centreX(a, boxA), centreX(b, boxB), boxA.halfX, boxB.halfX) &&
  near(a.height + boxA.height, b.height + boxB.height, boxA.halfHeight, boxB.halfHeight);

/**
 * A rectangle with y down and its top-left corner relative to the object, as sheet files have it, as a box without
 * depth. Width and height must be even: original half sizes are whole numbers.
 */
export function flatBox(r: { x: number; y: number; w: number; h: number }): EngineBox {
  if (r.w % 2 !== 0 || r.h % 2 !== 0) throw new Error(`box ${r.w}x${r.h} has no whole half size`);
  const halfX = r.w / 2;
  const halfHeight = r.h / 2;
  return { x: r.x + halfX, height: -(r.y + halfHeight), depth: 0, halfX, halfHeight, halfDepth: 0 };
}
