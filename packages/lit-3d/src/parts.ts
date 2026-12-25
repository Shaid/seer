/**
 * The surface table: what the visible-parts image refers to.
 *
 * The geometry buffer holds one number per sample: which part of the scene is visible there. This
 * table, a float texture, says what each part is: its shape, what it reflects, and the colour it is
 * shown in when unlit. Position and normal then follow exactly from the pixel's ray, with no
 * interpolated or half-float positions.
 *
 * Six RGBA texels a part:
 *   0  shape numbers a.xyz (plane normal, sphere centre, cylinder end a; unlit in a mesh: x is 1 for a star), kind + 8·group
 *   1  shape numbers b.xyz (cylinder end b; sphere: |c|² − r²), d (plane) or radius (sphere, end a)
 *   2  reflectance, linear RGB, and emissive 0-1
 *   3  the colour shown when unlit, linear RGB, and the radius at end b (a soft part: its triangle)
 *   4  the number of the face among the shadow casters (bvh.ts), 0 if it casts none; and how far its
 *      true outline rises out of its plane
 *   5  a planet's night side, as sRGB
 *
 * Parts in one plane share a group, so a window takes its shadow from the wall around it.
 */
export const KIND_UNLIT = 0;
export const KIND_PLANE = 1;
export const KIND_SPHERE = 2;
export const KIND_CYLINDER = 3;
/** A sphere that is a planet's body: the same shape, but shaded in hard bands if asked. */
export const KIND_PLANET = 4;
/**
 * Mesh front end only. Its planes stand in the model's space and are turned to the camera by the
 * shader; a soft part is one triangle with its own normals or colours, whose number is in texel 3's w.
 */
export const KIND_FLAT = 5;
export const KIND_SOFT = 6;
export const KIND_FLOOR = 7;

/** Texels a part, and parts a texture row. */
export const PART_TEXELS = 6;
export const PARTS_PER_ROW = 256;

/** sRGB 0-1 to linear light. */
export const toLinear = (v: number): number => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
