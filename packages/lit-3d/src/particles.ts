/**
 * Particles: smoke, flame and sparks over the lit picture, before its glow. Each is a soft ball, or with a tail a
 * streak, that faces the camera. They hide behind the model and fade where they meet it, at every sample of a pixel;
 * smoke takes the sun, with the model's shadow at its middle, and what glows spreads as the engines' light does.
 *
 * They cast no shadows and are not mirrored in water.
 */
import { HEAD, LIT_GLSL } from './shaders.js';
import { KIND_FLAT, KIND_FLOOR, KIND_SOFT } from './parts.js';

/**
 * Floats a particle: position and radius; colour (linear) and cover (0 to 1); tail, from the position, and glow (0:
 * lit by the scene; 1: a light of its own); a number of its own for its shape, 0 to 1, how
 * ragged it is, 0 to 1, and two unused.
 */
export const PARTICLE_FLOATS = 16;

export interface ParticleCloud {
  /** `PARTICLE_FLOATS` each. */
  data: Float32Array;
  count: number;
}
export const NO_PARTICLES: ParticleCloud = { data: new Float32Array(0), count: 0 };

/** Furthest first, as they have to be laid over one another. */
export function farthestFirst({ data, count }: ParticleCloud, forward: readonly [number, number, number]): Float32Array {
  const depth = (i: number): number => forward[0] * data[i]! + forward[1] * data[i + 1]! + forward[2] * data[i + 2]!;
  const order = Array.from({ length: count }, (_, k) => k * PARTICLE_FLOATS), key = new Map(order.map((i) => [i, depth(i)]));
  order.sort((a, b) => key.get(b)! - key.get(a)!);
  const out = new Float32Array(count * PARTICLE_FLOATS);
  order.forEach((from, k) => out.set(data.subarray(from, from + PARTICLE_FLOATS), k * PARTICLE_FLOATS));
  return out;
}

export const PARTICLE_VS = `${HEAD}
${LIT_GLSL.samples}${LIT_GLSL.parts}${LIT_GLSL.rays}${LIT_GLSL.lights}
layout(location = 0) in vec4 aPlace;
layout(location = 1) in vec4 aColour;
layout(location = 2) in vec4 aTail;
layout(location = 3) in vec4 aShape;
#ifdef MESH
uniform mat4 uClip;
#endif
uniform float uShadow;
uniform float uPixel;     // width of a pixel at depth 1
flat out vec4 vColour;
flat out vec3 vShape;     // seed, raggedness, glow
flat out vec3 vMiddle;    // relative to the eye: across, up, depth
flat out vec3 vTail;
flat out float vRadius;
flat out float vSun;
out vec2 vAt;             // across and up from the middle
void main() {
#ifdef MESH
  vec3 rel = aPlace.xyz - uEye;
  vMiddle = rel * uAxes;
  vTail = aTail.xyz * uAxes;
#else
  vMiddle = aPlace.xyz;
  vTail = aTail.xyz;
#endif
  // Never thinner than a pixel, or sparks would come and go; what is made wider is made fainter.
  float least = 0.75 * uPixel * max(vMiddle.z, 0.0);
  vRadius = max(aPlace.w, least);
  vColour = aColour;
  vColour.a *= min(1.0, aPlace.w / max(vRadius, 1e-12) * 1.5);
  vShape = vec3(aShape.xy, aTail.w);
  vec2 along = vTail.xy;
  float len = length(along);
  vec2 u = len > 1e-9 ? along / len : vec2(1.0, 0.0), v = vec2(-u.y, u.x);
  float a = (gl_VertexID & 1) == 0 ? -vRadius : len + vRadius, b = (gl_VertexID & 2) == 0 ? -vRadius : vRadius;
  vAt = u * a + v * b;
  vec3 p = vMiddle + vec3(vAt, vTail.z * clamp(a / max(len, 1e-9), 0.0, 1.0));
  vSun = 1.0;
#ifdef MESH
  if (aTail.w < 1.0 && uShadow > 0.0 && occluded(aPlace.xyz, uSun, 1e30)) vSun = 1.0 - uShadow;
  gl_Position = uClip * vec4(uEye + uAxes * p, 1.0);
#else
  if (aTail.w < 1.0 && uShadow > 0.0 && occluded(aPlace.xyz, uSun, 1e30)) vSun = 1.0 - uShadow;
  gl_Position = vec4(p.x * 1.6, p.y * (256.0 / 84.0), 0.0, p.z);
#endif
}`;

export const PARTICLE_FS = `${HEAD}
uniform usampler2D uVis;
${LIT_GLSL.samples}${LIT_GLSL.parts}${LIT_GLSL.rays}${LIT_GLSL.lights}
uniform vec3 uSunColour;
uniform bool uGlowOnly;   // the second time over: only how much of the light there is of what glows
uniform vec3 uSky;
uniform vec3 uBounce;
flat in vec4 vColour;
flat in vec3 vShape;
flat in vec3 vMiddle;
flat in vec3 vTail;
flat in float vRadius;
flat in float vSun;
in vec2 vAt;
out vec4 outColour;
/** How far off the scene is at a sample; nothing there: very far. */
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
float hash(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.x + p.y) * p.z);
}
float noise(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  vec4 x = mix(vec4(hash(i), hash(i + vec3(0, 1, 0)), hash(i + vec3(0, 0, 1)), hash(i + vec3(0, 1, 1))),
               vec4(hash(i + vec3(1, 0, 0)), hash(i + vec3(1, 1, 0)), hash(i + vec3(1, 0, 1)), hash(i + vec3(1, 1, 1))), f.x);
  return mix(mix(x.x, x.y, f.y), mix(x.z, x.w, f.y), f.z);
}
void main() {
  // From the nearest point of the tail.
  float len2 = dot(vTail.xy, vTail.xy), k = len2 > 0.0 ? clamp(dot(vAt, vTail.xy) / len2, 0.0, 1.0) : 0.0;
  // A streak narrows to its end.
  float radius = vRadius * (len2 > 0.0 ? 1.0 - 0.75 * k : 1.0);
  vec2 off = (vAt - vTail.xy * k) / radius;
  float r2 = dot(off, off), glow = vShape.z;
  if (r2 >= 1.0) discard;
  float thick = sqrt(1.0 - r2);
  vec3 n = vec3(off, -thick);
  if (vShape.y > 0.0) {
    vec3 q = n * 1.7 + vShape.x * 57.0;
    float rough = 0.62 * noise(q) + 0.38 * noise(q * 2.3 + 11.0);
    thick = max(thick - vShape.y * 1.25 * rough, 0.0);
    n = normalize(n + vShape.y * 1.1 * (vec3(noise(q + 7.0), noise(q + 19.0), noise(q + 31.0)) - 0.5));
  }
  float cover = vColour.a * (glow >= 1.0 ? thick * thick : smoothstep(0.0, 0.65, thick));
  cover *= len2 > 0.0 ? 1.0 - 0.85 * k : 1.0;
  if (cover < 0.002) discard;
  // Hidden by what is in front, gradually over the ball's own depth.
  float z = vMiddle.z + vTail.z * k, seen = 0.0;
  ivec2 p = ivec2(gl_FragCoord.xy);
  int count = uCentre ? 1 : 4;
  uint last = 0u;
  float depth = 1e30;
  for (int s = 0; s < count; s++) {
    uint id = texelFetch(uVis, p + sampleOrigin(s), 0).r;
    if (s == 0 || id != last) depth = depthAt(id, gl_FragCoord.xy + sampleOffset(s));
    last = id;
    seen += clamp((depth - z) / max(radius, 1e-9) + 0.5, 0.0, 1.0);
  }
  cover *= seen / float(count);
  // Going through one, it thins out before the eye is in it.
  cover *= smoothstep(0.0, 1.5 * vRadius, z);
  if (cover < 0.002) discard;
#ifdef MESH
  vec3 facing = uAxes * n;
#else
  vec3 facing = n;
#endif
  // Smoke lets light through: its dark side is not black, and it is brighter towards the sun all round.
  float lit = pow(clamp(0.5 + 0.5 * dot(facing, uSun), 0.0, 1.0), 1.4);
  float up = 0.5 + 0.5 * dot(facing, normalize(uSun + vec3(0.0, 0.7, 0.0)));
  vec3 light = vColour.rgb * (uSunColour * vSun * lit * 0.9 + mix(uBounce, uSky, up));
#ifdef MESH
  for (int i = 0; i < uLightCount; i++) {
    vec3 L = uLightPos[i].xyz - (uAxes * vec3(vMiddle.xy + vAt, z));
#else
  for (int i = 0; i < uLightCount; i++) {
    vec3 L = uLightPos[i].xyz - vec3(vMiddle.xy + vAt, z);
#endif
    float d2 = dot(L, L), e2 = uLightPos[i].w * uLightPos[i].w;
    light += vColour.rgb * uLightColour[i] * e2 / (d2 + e2) * (0.4 + 0.6 * max(dot(facing, L * inversesqrt(max(d2, 1e-12))), 0.0));
  }
  // Fire is hottest where it is thickest, and red at its edge. It hides more than it covers: light only added to a blue sky is mauve.
  vec3 fire = vColour.rgb * mix(vec3(1.0), mix(vec3(0.5, 0.16, 0.08), vec3(1.0), smoothstep(0.05, 0.8, thick)), min(1.0, 1.3 * vShape.y));
  outColour = vec4(mix(light, fire, glow) * cover, uGlowOnly ? cover * glow : mix(cover, 1.0 - pow(1.0 - cover, 2.5), glow));
}`;
