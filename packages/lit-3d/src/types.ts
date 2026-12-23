/** x, y, z. */
export type Vec3 = readonly [number, number, number];

/** A light in the scene besides the sun: an engine, an explosion, a lamp. */
export interface PointLight {
  position: Vec3;
  /** 12-bit colour, 0xRGB. */
  colour: number;
  /** Radius of the glowing object, in the scene's units: sets its strength and softness. */
  radius: number;
  /** What it comes from, for a host that blends frames. */
  source?: number;
}
