/** Motion: velocity and acceleration are 8.8 fixed point per frame, positions 16.16. */
export interface Axis<K extends string> {
  /** Field names: the 16.16 position and the two words. */
  readonly position: K;
  readonly velocity: K;
  readonly acceleration: K;
}

/** Accelerate, then move by the new velocity. Returns the distance moved (16.16). */
export function moveAxis<K extends string>(
  o: Record<K, number>,
  axis: Axis<K>,
  velocity: number = o[axis.velocity],
): number {
  const v = ((velocity + o[axis.acceleration]) << 16) >> 16;
  o[axis.velocity] = v;
  const distance = v << 8;
  o[axis.position] += distance;
  return distance;
}
