/**
 * Depth of field: what is not at the distance the lens is focused on is spread over a disc.
 *
 * Two ways that agree. While the picture moves, LENS_FS spreads the finished picture by its depth, as two
 * layers: what is nearer than the focus lies over the rest, thinned out over its disc; the rest never spreads
 * over what is nearer or sharp. When it is still, `lensPoint` gives places on the lens to draw the scene from,
 * whose average is the exact picture, with what a blurred edge lets one see behind it.
 *
 * Sizes are of discs: the radius, in pixels, positive beyond the focus and negative before it. It is
 * `blur · (1 − focus / depth)`, so nearness (1/depth) is what is stored, and mixes linearly under smoke.
 */
import { HEAD, LIT_GLSL } from './shaders.js';
import { KIND_FLAT, KIND_FLOOR, KIND_SOFT } from './parts.js';

/** The shape of the lens's opening, and so of a bright point out of focus. */
export type Aperture = 'round' | 'blades' | 'oval';
export const APERTURES: readonly Aperture[] = ['round', 'blades', 'oval'];

/** `LitLook.blur` at a strength of 1. */
export const BLUR = 0.012;
/** Discs of things right before the lens have no end: the most, as a share of the picture's height, or of the disc of a point infinitely far away if that is more. */
export const MOST_BLUR = 0.06;
export const LEAST_CAP = 1.5;
/** Places on the lens that a still picture is the average of. */
export const LENS_POINTS = 96;

const HEX = Math.PI / 3;
/** How far the opening reaches in a direction, 1 at most, and its widths across and up. */
export function reachOf(shape: Aperture, angle: number): number {
  if (shape !== 'blades') return 1;
  const a = (((angle % HEX) + HEX) % HEX) - HEX / 2;
  return Math.cos(HEX / 2) / Math.cos(a);
}
export const widthsOf = (shape: Aperture): readonly [number, number] => (shape === 'oval' ? [0.62, 1] : [1, 1]);

/** One of `count` places spread evenly over the opening, which is 1 in radius. */
export function lensPoint(i: number, count: number, shape: Aperture): [number, number] {
  const a = i * 2.39996323, r = Math.sqrt((i + 0.5) / count) * reachOf(shape, a), [w, h] = widthsOf(shape);
  return [Math.cos(a) * r * w, Math.sin(a) * r * h];
}

/** How far off the scene is at a sample; nothing there: very far. */
export const DEPTH_AT = `
float depthAt(uint id, vec2 px) {
  if (id == 0u) return 1e30;
  Part s = partAt(id);
  if (s.kind == 0) return 1e30;
#ifdef MESH
  if (s.kind == ${KIND_FLAT} || s.kind == ${KIND_SOFT} || s.kind == ${KIND_FLOOR}) {
    float t = (s.b.w - dot(s.a.xyz, uEye)) / dot(s.a.xyz, rayOf(viewOf(px)));
    return t > 0.0 ? t : 1e30;
  }
#endif
  Hit h = hitOf(s, px);
#ifdef MESH
  return h.ok ? depthOf(h.p) : 1e30;
#else
  return h.ok ? h.p.z : 1e30;
#endif
}
`;

/** Nearness, of the nearest sample in a pixel: a smoothed edge belongs to what is in front. Stars are always in focus. */
export const NEARNESS_FS = `${HEAD}
uniform usampler2D uVis;
${LIT_GLSL.samples}${LIT_GLSL.parts}${DEPTH_AT}
uniform float uInFocus;   // the distance
out vec4 outNear;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  int count = uCentre ? 1 : 4;
  uint last = 0u;
  float depth = 1e30;
  for (int s = 0; s < count; s++) {
    uint id = texelFetch(uVis, p + sampleOrigin(s), 0).r;
    if (s == 0 || id != last) depth = min(depth, depthAt(id, gl_FragCoord.xy + sampleOffset(s)));
#ifdef MESH
    if (id != 0u && (s == 0 || id != last)) {
      Part star = partAt(id);
      if (star.kind == 0 && star.a.x > 0.5) depth = min(depth, uInFocus);
    }
#endif
    last = id;
  }
  outNear = vec4(min(1.0 / depth, 6e4), 0.0, 0.0, 1.0);
}`;

const DISCS = `
uniform sampler2D uNearness;
uniform vec3 uLens;       // radius of the disc of a point infinitely far away, the distance in focus, and the largest disc
float discAt(ivec2 p) { return max(uLens.x * (1.0 - uLens.y * texelFetch(uNearness, p, 0).r), -uLens.z); }
`;

/** The largest disc of what is before the focus, in squares of uTile pixels. */
export const TILES_FS = `${HEAD}
${DISCS}
uniform int uTile;
out vec4 outMost;
void main() {
  ivec2 from = ivec2(gl_FragCoord.xy) * uTile, to = min(from + uTile, textureSize(uNearness, 0));
  float most = 0.0;
  for (int y = from.y; y < to.y; y++) for (int x = from.x; x < to.x; x++) most = max(most, -discAt(ivec2(x, y)));
  outMost = vec4(most, 0.0, 0.0, 1.0);
}`;

export const LENS_FS = `${HEAD}
uniform sampler2D uImage;
uniform sampler2D uTiles;
${DISCS}
uniform int uTile;
uniform int uMost;        // samples of a layer
uniform int uAperture;
layout(location = 0) out vec4 outColour;
layout(location = 1) out vec4 outGap;   // how far apart the samples were
/** A sample's way from the middle, for a disc of radius 1 in the measure of the opening's shape. */
vec2 way(int i) {
  float a = float(i) * 2.39996323;
  vec2 d = vec2(cos(a), sin(a));
  if (uAperture == 1) d *= ${Math.cos(HEX / 2)} / cos(mod(a, ${HEX}) - ${HEX / 2});
  if (uAperture == 2) d.x *= ${widthsOf('oval')[0]};
  return d;
}
int samples(float radius) { return clamp(int(radius * radius) + 8, 8, uMost); }
/** How much a disc belongs to the layer before the focus. */
float before(float disc) { return smoothstep(0.5, 1.5, -disc); }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy), last = textureSize(uImage, 0) - 1, tiles = textureSize(uTiles, 0) - 1;
  vec4 here = texelFetch(uImage, p, 0);
  float own = discAt(p), most = 0.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) most = max(most, texelFetch(uTiles, clamp(p / uTile + ivec2(x, y), ivec2(0), tiles), 0).r);
  // What is before the focus: each point's light is thinned out over its disc, so the sum is also how much it hides.
  vec4 front = vec4(0.0);
  float hides = 0.0, gapFront = 0.0;
  if (most > 0.5) {
    int n = samples(most);
    gapFront = most / sqrt(float(n));
    for (int i = 0; i < n; i++) {
      float r = most * sqrt((float(i) + 0.5) / float(n));
      ivec2 q = clamp(ivec2(gl_FragCoord.xy + way(i) * r), ivec2(0), last);
      float disc = discAt(q), size = max(-disc, 0.5), w = before(disc) * clamp(size - r + 0.5, 0.0, 1.0) * gapFront * gapFront / (size * size);
      front += w * texelFetch(uImage, q, 0);
      hides += w;
    }
    if (hides > 0.0) front /= hides;
  }
  // The rest. Behind something blurred it is not known, and taken from round about.
  float behind = before(own), radius = mix(abs(own), most, behind), gap = 0.0;
  vec4 back = here;
  if (radius > 0.5) {
    int n = samples(radius);
    gap = radius / sqrt(float(n));
    float total = 0.0;
    vec4 sum = vec4(0.0);
    for (int i = 0; i < n; i++) {
      float r = radius * sqrt((float(i) + 0.5) / float(n));
      ivec2 q = clamp(ivec2(gl_FragCoord.xy + way(i) * r), ivec2(0), last);
      float disc = discAt(q), size = min(abs(disc), radius), w = (1.0 - before(disc)) * max(behind, clamp(size - r + 0.5, 0.0, 1.0));
      // The smaller a point's disc, the brighter. Not without end, or what is almost sharp would have a rim.
      w *= mix(min(radius * radius / max(size * size, 0.25), 6.0), 1.0, behind);
      sum += w * texelFetch(uImage, q, 0);
      total += w;
    }
    back = total > 0.0 ? sum / total : hides > 0.0 ? front : here;
  }
  hides = min(hides, 1.0);
  outColour = mix(back, front, hides);
  outGap = vec4(mix(gap, gapFront, hides), 0.0, 0.0, 1.0);
}`;

/** Smooths over the gaps between the samples, which show in the discs of bright points. */
export const LENS_FILL_FS = `${HEAD}
uniform sampler2D uImage;
uniform sampler2D uGaps;
out vec4 outColour;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy), last = textureSize(uImage, 0) - 1;
  vec4 sum = texelFetch(uImage, p, 0);
  float gap = texelFetch(uGaps, p, 0).r, total = 1.0;
  if (gap > 0.6) for (int i = 0; i < 12; i++) {
    float a = float(i) * 2.39996323;
    ivec2 q = clamp(ivec2(gl_FragCoord.xy + vec2(cos(a), sin(a)) * gap * sqrt((float(i) + 1.5) / 12.5)), ivec2(0), last);
    float w = clamp(2.0 * texelFetch(uGaps, q, 0).r / gap - 1.0, 0.0, 1.0);
    sum += w * texelFetch(uImage, q, 0);
    total += w;
  }
  outColour = sum / total;
}`;

export const COPY_FS = `${HEAD}
uniform sampler2D uImage;
out vec4 outColour;
void main() { outColour = texelFetch(uImage, ivec2(gl_FragCoord.xy), 0); }`;
