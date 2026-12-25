/**
 * The shaders of the shared passes (passes.ts) and of the mesh front end.
 *
 * Two cameras. Without MESH it is a fixed one at the origin looking along z: `X` is a position in a
 * 320×168 view from the top left (Frontier: Elite II's, whose intro these passes were made for). Its ray is ((X.x − 160)/256, (84 − X.y)/256, 1), so the ray parameter is the view depth z.
 *
 * With MESH defined (mesh-renderer.ts) the camera is a uniform instead, X is in internal pixels,
 * and everything is in the model's space, so that a camera going round it moves no surface and no
 * caster: positions are relative to the eye, along the model's axes.
 */
import { EDGE_SLACK } from './bvh.js';
import { KIND_CYLINDER, KIND_FLAT, KIND_FLOOR, KIND_PLANE, KIND_PLANET, KIND_SOFT, KIND_SPHERE, PARTS_PER_ROW, PART_TEXELS } from './parts.js';

/** Nodes and triangles a texture row. */
export const NODES_PER_ROW = 512;
export const TRIS_PER_ROW = 256;
export const MAX_LIGHTS = 8;
/** Of those, the first few cast shadows. */
export const SHADOW_LIGHTS = 2;
export const MAX_SPHERES = 64;
/** Triangles with smooth normals or colours: corners, normals and colours. */
export const SOFT_TEXELS = 9;
export const SOFT_PER_ROW = 128;

/** The first lines of every shader. */
export const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
precision highp sampler2D;
`;

/** One triangle over the viewport. */
export const FULL_VS = `#version 300 es
void main() {
  gl_Position = vec4(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0, 0.0, 1.0);
}`;

/** Sample offsets from the pixel centre: the standard 4× pattern, as the GPU's own multisampling uses. */
export const SAMPLES = `
uniform bool uCentre;     // check mode: one sample at the pixel centre
uniform ivec2 uVisSize;   // one sample's image
vec2 sampleOffset(int s) {
  if (uCentre) return vec2(0.0);
  return s == 0 ? vec2(-0.125, 0.375) : s == 1 ? vec2(0.375, 0.125) : s == 2 ? vec2(-0.375, -0.125) : vec2(0.125, -0.375);
}
ivec2 sampleOrigin(int s) { return ivec2(s & 1, s >> 1) * uVisSize; }
`;

/** Parts, and the point and normal a ray sees on one. */
const PARTS = `
uniform sampler2D uParts;
uniform vec2 uScale;      // internal pixels per draw-list pixel
struct Part { int index; int kind; int group; vec4 a; vec4 b; vec4 albedo; vec4 shown; float face; float bend; };
Part partAt(uint id) {
  ivec2 at = ivec2(int(id) % ${PARTS_PER_ROW} * ${PART_TEXELS}, int(id) / ${PARTS_PER_ROW});
  Part p;
  p.index = int(id);
  p.a = texelFetch(uParts, at, 0);
  p.b = texelFetch(uParts, at + ivec2(1, 0), 0);
  p.albedo = texelFetch(uParts, at + ivec2(2, 0), 0);
  p.shown = texelFetch(uParts, at + ivec2(3, 0), 0);
  vec4 more = texelFetch(uParts, at + ivec2(4, 0), 0);
  p.face = more.x;
  p.bend = more.y;
  int k = int(p.a.w);
  p.kind = k & 7;
  p.group = k >> 3;
  return p;
}
struct Hit { vec3 p; vec3 n; bool ok; };
vec2 viewOf(vec2 px) { return vec2(px.x / uScale.x, (float(uVisSize.y) - px.y) / uScale.y); }
#ifdef MESH
uniform mat3 uAxes;       // the camera's right, up and forward
uniform vec3 uEye;
uniform vec4 uCamera;     // the middle of the picture, and the width and height of a pixel at depth 1
uniform sampler2D uSoft;  // SOFT_TEXELS a triangle with smooth normals or colours
vec3 gTint = vec3(1.0);   // hitOf's colour at the point, over the part's
vec3 rayOf(vec2 X) { return uAxes * vec3((X.x - uCamera.x) * uCamera.z, (uCamera.y - X.y) * uCamera.w, 1.0); }
float depthOf(vec3 p) { return dot(p, uAxes[2]); }
void soften(Part s, inout Hit h) {
  int k = int(s.shown.w);
  ivec2 at = ivec2(k % ${SOFT_PER_ROW} * ${SOFT_TEXELS}, k / ${SOFT_PER_ROW});
  vec4 a = texelFetch(uSoft, at, 0), b = texelFetch(uSoft, at + ivec2(1, 0), 0), c = texelFetch(uSoft, at + ivec2(2, 0), 0);
  vec3 e1 = b.xyz - a.xyz, e2 = c.xyz - a.xyz, q = h.p + uEye - a.xyz;
  float d11 = dot(e1, e1), d12 = dot(e1, e2), d22 = dot(e2, e2), q1 = dot(q, e1), q2 = dot(q, e2);
  vec2 v = vec2(d22 * q1 - d12 * q2, d11 * q2 - d12 * q1) / max(d11 * d22 - d12 * d12, 1e-30);
  v = clamp(v, 0.0, 1.0);
  if (v.x + v.y > 1.0) v /= v.x + v.y;
  vec3 w = vec3(1.0 - v.x - v.y, v);
  vec3 n = w.x * texelFetch(uSoft, at + ivec2(3, 0), 0).xyz + w.y * texelFetch(uSoft, at + ivec2(4, 0), 0).xyz + w.z * texelFetch(uSoft, at + ivec2(5, 0), 0).xyz;
  // The file's normals are for the side the plane's is; hitOf has turned that to face the camera.
  h.n = normalize(dot(h.n, s.a.xyz) < 0.0 ? -n : n);
  gTint = w.x * texelFetch(uSoft, at + ivec2(6, 0), 0).rgb + w.y * texelFetch(uSoft, at + ivec2(7, 0), 0).rgb + w.z * texelFetch(uSoft, at + ivec2(8, 0), 0).rgb;
}
#else
vec3 rayOf(vec2 X) { return vec3((X.x - 160.0) / 256.0, (84.0 - X.y) / 256.0, 1.0); }
#endif
Hit hitOf(Part s, vec2 px) {
  vec3 D = rayOf(viewOf(px));
  Hit h;
  h.ok = false;
  h.p = D;
  h.n = vec3(0.0, 0.0, -1.0);
  float t = 0.0;
#ifdef MESH
  gTint = vec3(1.0);
  if (s.kind == ${KIND_FLAT} || s.kind == ${KIND_SOFT} || s.kind == ${KIND_FLOOR}) {
    float across = dot(s.a.xyz, D);
    // Along the plane there is no hit; a very far one instead keeps what is measured from it finite.
    if (abs(across) < 1e-9) across = 1e-9;
    h.n = across > 0.0 ? -s.a.xyz : s.a.xyz;
    t = (s.b.w - dot(s.a.xyz, uEye)) / across;
    h.p = t * D;
    h.ok = t > 0.0 && t < 1e12;
    if (s.kind == ${KIND_SOFT} && h.ok) soften(s, h);
    return h;
  }
#endif
  if (s.kind == ${KIND_PLANE}) {
    h.n = s.a.xyz;
    t = s.b.w / dot(s.a.xyz, D);
  } else if (s.kind == ${KIND_SPHERE} || s.kind == ${KIND_PLANET}) {
    float A = dot(D, D), B = dot(s.a.xyz, D), C = s.b.x;
    float q = sqrt(max(B * B - A * C, 0.0));
    t = C >= 0.0 ? C / (B + q) : (B + q) / A;
    h.n = normalize(t * D - s.a.xyz);
  } else if (s.kind == ${KIND_CYLINDER}) {
    // Measured from the ray's nearest point to end a, which keeps the squares small.
    float DD = dot(D, D);
    float t0 = dot(s.a.xyz, D) / DD;
    vec3 w = t0 * D - s.a.xyz;
    vec3 ab = s.b.xyz - s.a.xyz;
    float len = max(length(ab), 1e-6);
    vec3 u = ab / len;
    float k = (s.shown.w - s.b.w) / len;
    float m = dot(D, u), n0 = dot(w, u), r0 = s.b.w + k * n0;
    float A = DD - m * m * (1.0 + k * k);
    float B = dot(w, D) - n0 * m - k * m * r0;
    float C = dot(w, w) - n0 * n0 - r0 * r0;
    float q = sqrt(max(B * B - A * C, 0.0));
    float dt = abs(A) > 1e-9 ? (-B - q) / A : 0.0;
    t = t0 + dt;
    vec3 rel = w + dt * D;
    vec3 radial = rel - u * dot(rel, u);
    h.n = normalize(radial / max(length(radial), 1e-9) - k * u);
  } else return h;
  h.p = t * D;
  h.ok = t > 0.0 && t < 1e12;
  return h;
}
`;

/**
 * The mesh front end's visibility pass: the model's triangles, lines and points in the model's space, drawn once
 * for each of the four sample images. Depth is nearness (1/depth, reversed), worked out from the
 * part's plane, not interpolated, so faces in one plane tie exactly and the later one shows.
 */
export const MESH_VS = `${HEAD}
layout(location = 0) in vec4 aVertex; // position, part (negative: seen from the front only)
uniform mat4 uClip;
uniform vec2 uShift;      // of the sample, in clip space
uniform float uPoint;
uniform sampler2D uParts;
uniform vec2 uStars;      // how far stars are put back, in clip space, when the view is from beside the middle of the lens
flat out uint vPart;
flat out uint vOneSided;
void main() {
  vPart = uint(abs(aVertex.w) + 0.5);
  vOneSided = aVertex.w < 0.0 ? 1u : 0u;
  gl_Position = uClip * vec4(aVertex.xyz, 1.0);
  gl_Position.xy += uShift * gl_Position.w;
  if (uStars != vec2(0.0) && texelFetch(uParts, ivec2(int(vPart) % ${PARTS_PER_ROW} * ${PART_TEXELS}, int(vPart) / ${PARTS_PER_ROW}), 0).x > 0.5) gl_Position.xy += uStars * gl_Position.w;
  gl_PointSize = uPoint;
}`;

export const MESH_FS = `${HEAD}
${SAMPLES}${PARTS}
flat in uint vPart;
flat in uint vOneSided;
uniform vec2 uFrom;       // from this image's pixels to the sample's place in the picture
uniform float uNear;
uniform float uLift;      // lines and points: nearer by this share, to lie on faces and not in them
uniform float uOver;      // nearer by this share: drawn over what stands still in the same plane
layout(location = 0) out uint outPart;
void main() {
  if (vOneSided == 1u && !gl_FrontFacing) discard;
  Part s = partAt(vPart);
  float near = gl_FragCoord.w;
  if (s.kind == 0) near *= 1.0 + uLift;
  else {
    float exact = dot(s.a.xyz, rayOf(viewOf(gl_FragCoord.xy + uFrom))) / (s.b.w - dot(s.a.xyz, uEye));
    // Edge on, a plane says little about its own depth.
    if (abs(exact - near) < 0.01 * near) near = exact;
  }
  gl_FragDepth = clamp(near * (1.0 + uOver) * uNear, 0.0, 1.0);
  outPart = vPart;
}`;

/** Shadow rays: the tree walk of bvh.ts, and the balls. */
const RAYS = `
uniform sampler2D uNodes;
uniform sampler2D uTris;
uniform sampler2D uSpheres;
uniform int uNodeCount;
uniform int uSphereCount;
int gVisits = 0;
/** The face the rays start from, whose own triangles they ignore; 0 for none. */
float gOwn = 0.0;
bool triHit(int k, vec3 o, vec3 d, float tMax) {
  ivec2 at = ivec2(k % ${TRIS_PER_ROW} * 3, k / ${TRIS_PER_ROW});
  vec4 v = texelFetch(uTris, at, 0);
  if (v.w != 0.0 && v.w == gOwn) return false;
  vec3 e1 = texelFetch(uTris, at + ivec2(1, 0), 0).xyz;
  vec3 e2 = texelFetch(uTris, at + ivec2(2, 0), 0).xyz;
  vec3 p = cross(d, e2);
  float det = dot(e1, p);
  if (det == 0.0) return false;
  float f = 1.0 / det;
  vec3 s = o - v.xyz;
  float u = dot(s, p) * f;
  if (u < -${EDGE_SLACK} || u > ${1 + EDGE_SLACK}) return false;
  vec3 q = cross(s, e1);
  float w = dot(d, q) * f;
  if (w < -${EDGE_SLACK} || u + w > ${1 + EDGE_SLACK}) return false;
  float t = dot(e2, q) * f;
  return t > 0.0 && t < tMax;
}
bool occluded(vec3 o, vec3 d, float tMax) {
  for (int i = 0; i < uSphereCount; i++) {
    vec4 s = texelFetch(uSpheres, ivec2(i, 0), 0);
    vec3 v = o - s.xyz;
    float b = dot(v, d);
    if (b >= 0.0) continue;
    float len = length(v);
    float c = (len - s.w) * (len + s.w);
    float disc = b * b - c;
    if (c <= 0.0 || disc <= 0.0) continue;
    if (c / (sqrt(disc) - b) < tMax) return true;
  }
  vec3 dd = mix(d, vec3(1e-12), lessThan(abs(d), vec3(1e-12)));
  vec3 inv = 1.0 / dd;
  int i = 0;
  // The bound is a guard against a damaged tree, not a budget: a node is visited at most once.
  for (int guard = 0; guard < 65536 && i < uNodeCount; guard++) {
    ivec2 at = ivec2(i % ${NODES_PER_ROW} * 2, i / ${NODES_PER_ROW});
    vec4 lo = texelFetch(uNodes, at, 0);
    vec4 hi = texelFetch(uNodes, at + ivec2(1, 0), 0);
    gVisits++;
    vec3 p = (lo.xyz - o) * inv, q = (hi.xyz - o) * inv;
    vec3 a = min(p, q), b = max(p, q);
    float near = max(max(a.x, a.y), max(a.z, 0.0));
    float far = min(min(b.x, b.y), min(b.z, tMax));
    if (near > far * 1.00001 + 1e-9) { i = max(int(lo.w), i + 1); continue; }
    if (hi.w < 0.0) { i++; continue; }
    int leaf = int(hi.w);
    int k = leaf >> 3, end = k + (leaf & 7);
    for (; k < end; k++) if (triHit(k, o, d, tMax)) return true;
    i = max(int(lo.w), i + 1);
  }
  return false;
}
#ifdef MESH
/** The nearest triangle on a ray, or -1; tMax becomes the distance to it. */
int nearestHit(vec3 o, vec3 d, inout float tMax) {
  vec3 dd = mix(d, vec3(1e-12), lessThan(abs(d), vec3(1e-12)));
  vec3 inv = 1.0 / dd;
  int i = 0, found = -1;
  for (int guard = 0; guard < 65536 && i < uNodeCount; guard++) {
    ivec2 at = ivec2(i % ${NODES_PER_ROW} * 2, i / ${NODES_PER_ROW});
    vec4 lo = texelFetch(uNodes, at, 0), hi = texelFetch(uNodes, at + ivec2(1, 0), 0);
    vec3 p = (lo.xyz - o) * inv, q = (hi.xyz - o) * inv, a = min(p, q), b = max(p, q);
    float near = max(max(a.x, a.y), max(a.z, 0.0)), far = min(min(b.x, b.y), min(b.z, tMax));
    if (near > far * 1.00001 + 1e-9) { i = max(int(lo.w), i + 1); continue; }
    if (hi.w < 0.0) { i++; continue; }
    int leaf = int(hi.w), k = leaf >> 3, end = k + (leaf & 7);
    for (; k < end; k++) if (triHit(k, o, d, tMax)) {
      ivec2 t = ivec2(k % ${TRIS_PER_ROW} * 3, k / ${TRIS_PER_ROW});
      vec3 v = texelFetch(uTris, t, 0).xyz, n = cross(texelFetch(uTris, t + ivec2(1, 0), 0).xyz, texelFetch(uTris, t + ivec2(2, 0), 0).xyz);
      tMax = dot(v - o, n) / dot(d, n);
      found = k;
    }
    i = max(int(lo.w), i + 1);
  }
  return found;
}
#endif
/**
 * Start a ray clear of its own surface: by a fraction of a pixel's width there, so by nothing visible.
 * A bent outline is drawn as a plane but casts as it is, and so do its neighbours: start above it all.
 */
uniform float uBias;
#ifdef MESH
vec3 startOf(Hit h, float bend) { return uEye + h.p + h.n * max(uBias * depthOf(h.p), 1.05 * bend); }
#else
vec3 startOf(Hit h, float bend) { return h.p + h.n * max(uBias * h.p.z, 1.05 * bend); }
#endif
void frameOf(vec3 n, out vec3 t, out vec3 b) {
  float s = n.z >= 0.0 ? 1.0 : -1.0;
  float a = -1.0 / (s + n.z), c = n.x * n.y * a;
  t = vec3(1.0 + s * n.x * n.x * a, s * c, -s * n.x);
  b = vec3(c, s + n.y * n.y * a, -n.y);
}
`;

const LIGHTS = `
uniform vec3 uSun;        // towards the sun
uniform float uSunSize;   // tangent of its angular radius
uniform int uLightCount;
uniform vec4 uLightPos[${MAX_LIGHTS}];     // position, radius
uniform vec3 uLightColour[${MAX_LIGHTS}];  // linear
/** Planet shading: 0 smooth, 1 one hard edge, 2 the game's three. */
uniform int uPlanet;
bool banded(Part s) { return s.kind == ${KIND_PLANET} && uPlanet > 0; }
`;

/**
 * A planet's light in steps. The game draws its terminators as circles on the sphere, 0, 1/8 and 1/4
 * of the radius towards the light, which is where n·sun has those values; it adds 0x111, 0x333 and
 * 0x444 to the night colour beyond them. Each edge is smoothed over one pixel by how fast n·sun
 * changes there, so it is as sharp at any size.
 *
 * The outline is two Béziers that bulge up to 1.7% of the radius outside the true circle. A ray there
 * misses the ball. So the outer tenth of the disc is squeezed until that furthest outline is the limb,
 * and every edge runs smoothly into the drawn outline; within the tenth it moves by 1.75% at most.
 */
const BANDS = `
float sunOnBall(Part s, vec2 px) {
  vec3 D = normalize(rayOf(viewOf(px)));
  // From the centre to the ray's nearest point, in radii.
  vec3 w = (dot(s.a.xyz, D) * D - s.a.xyz) / s.b.w;
  float b = length(w), u = clamp((b - 0.9) / 0.1175, 0.0, 1.0);
  float c = min(b - 0.0175 * u * u, 1.0);
  return dot(w * (c / max(b, 1e-9)) - sqrt(max(1.0 - c * c, 0.0)) * D, uSun);
}
float bandAt(Part s, vec2 px) {
  float x = sunOnBall(s, px);
  vec2 slope = vec2(sunOnBall(s, px + vec2(1.0, 0.0)), sunOnBall(s, px + vec2(0.0, 1.0))) - x;
  vec3 over = clamp((x - vec3(0.0, 0.125, 0.25)) / max(length(slope), 1e-7) + 0.5, 0.0, 1.0);
  return uPlanet == 1 ? over.x : dot(over, vec3(0.25, 0.5, 0.25));
}
`;

/**
 * The shadow pass: for each pixel's main part, how much of the sun, of the sky nearby and of the
 * two strongest lights it sees.
 *
 * Sampling is interleaved: the 16 pixels of each 4×4 block take 16 different sets of points from
 * one fixed pattern, and the filter pass sums exactly one of each. A flat area so gets 16 times
 * the rays with no noise left over, and nothing in it depends on time.
 */
/** What passes with a file of their own (particles.ts) share. */
export const LIT_GLSL = { samples: SAMPLES, parts: PARTS, rays: RAYS, lights: LIGHTS } as const;

export const TRACE_FS = `${HEAD}
uniform usampler2D uVis;
${SAMPLES}${PARTS}${RAYS}${LIGHTS}
uniform int uDiv;         // pixels a trace texel, each way
uniform ivec3 uRays;      // sun, ambient, each light
uniform int uPattern;      // checks: moves the sampling pattern; 0 in play
uniform float uReach;     // ambient occlusion distance as a share of the depth
layout(location = 0) out vec4 outVis;
layout(location = 1) out uint outGroup;
vec2 disc(float i, float n) {
  float r = sqrt((i + 0.5) / n), a = i * 2.39996323;
  return r * vec2(cos(a), sin(a));
}
void main() {
  ivec2 cell = ivec2(gl_FragCoord.xy);
  ivec2 base = cell * uDiv;
  uint ids[4];
  vec2 at[4];
  for (int s = 0; s < 4; s++) {
    ivec2 q = min(base + ivec2(s & 1, s >> 1) * (uDiv - 1), uVisSize - 1);
    int k = uCentre ? 0 : s;
    ids[s] = texelFetch(uVis, q + sampleOrigin(k), 0).r;
    at[s] = vec2(q) + 0.5 + sampleOffset(k);
  }
  int best = 0, bestN = 0;
  for (int i = 0; i < 4; i++) {
    int n = 0;
    for (int j = 0; j < 4; j++) if (ids[j] == ids[i]) n++;
    if (n > bestN) { bestN = n; best = i; }
  }
  vec2 px = vec2(0.0);
  for (int j = 0; j < 4; j++) if (ids[j] == ids[best]) px += at[j] / float(bestN);
  Part s = partAt(ids[best]);
  outGroup = uint(s.group);
  outVis = vec4(1.0);
  if (s.kind == 0) return;
  Hit h = hitOf(s, px);
  if (!h.ok) return;
  vec3 o = startOf(h, s.bend);
  gOwn = s.face;
  // 0-15, each once in every aligned 4×4 block and in every 4×4 window.
  ivec2 c = (cell + ivec2(uPattern, uPattern >> 1)) & 3;
  int bx = c.x ^ c.y;
  int slot = ((bx & 1) << 3) | ((c.y & 1) << 2) | (bx & 2) | (c.y >> 1);
  vec3 t, b;

  float nl = dot(h.n, uSun);
  // Bands make their own edge: near it nothing here may soften it.
  bool band = banded(s);
  if (uRays.x == 0 || (band && nl < 2.0 * uSunSize)) {
    outVis.x = 1.0;
  } else if (nl > 0.0) {
    frameOf(uSun, t, b);
    float open = 0.0, n = float(uRays.x);
    for (int k = 0; k < uRays.x; k++) {
      vec2 q = disc(float(slot + 16 * k), 16.0 * n) * uSunSize;
      vec3 d = normalize(uSun + q.x * t + q.y * b);
      // The part of the sun below the surface's own horizon lights nothing.
      if (dot(d, h.n) > 0.0 && !occluded(o, d, 1e30)) open += 1.0;
    }
    outVis.x = open / n;
  } else outVis.x = 0.0;

  if (uRays.y > 0) {
    frameOf(h.n, t, b);
    float open = 0.0, n = float(uRays.y);
    for (int k = 0; k < uRays.y; k++) {
      float m = float(slot + 16 * k);
      vec2 q = disc(m, 16.0 * n);
      vec3 d = q.x * t + q.y * b + sqrt(max(1.0 - dot(q, q), 0.0)) * h.n;
      // Lengths drawn so that a blocker's weight falls to nothing smoothly at the full reach.
#ifdef MESH
      float reach = uReach * (1.0 - sqrt(fract(m * 0.7548776662 + 0.5)));
#else
      float reach = uReach * h.p.z * (1.0 - sqrt(fract(m * 0.7548776662 + 0.5)));
#endif
      if (!occluded(o, d, reach)) open += 1.0;
    }
    outVis.y = open / n;
  }

  for (int i = 0; i < min(uLightCount, ${SHADOW_LIGHTS}); i++) {
    vec3 L = uLightPos[i].xyz - h.p;
    float dist = length(L), r = uLightPos[i].w;
    if (uRays.z == 0 || dot(L, h.n) <= 0.0 || dist < r * 1.5) continue;
    frameOf(L / dist, t, b);
    float open = 0.0, n = float(uRays.z);
    for (int k = 0; k < uRays.z; k++) {
      vec2 q = disc(float(slot + 16 * k), 16.0 * n) * r * 0.7;
      vec3 d = uLightPos[i].xyz + q.x * t + q.y * b - o;
#ifdef MESH
      d += uEye; // lights are given relative to it, as points are
#endif
      float len = length(d);
      // Stop short of the glowing object, which would shadow its own light.
      if (!occluded(o, d / len, len - r * 1.25)) open += 1.0;
    }
    if (i == 0) outVis.z = open / n; else outVis.w = open / n;
  }
}`;

/** Sums each 4×4 set of the pattern, over texels of the same surface only (a 5×5 box with half-weight ends). */
export const FILTER_FS = `${HEAD}
uniform sampler2D uTrace;
uniform usampler2D uGroups;
out vec4 outVis;
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy), size = textureSize(uGroups, 0);
  uint g = texelFetch(uGroups, c, 0).r;
  if (g == 0u) { outVis = vec4(1.0); return; }
  vec4 sum = vec4(0.0);
  float total = 0.0;
  for (int y = -2; y <= 2; y++) for (int x = -2; x <= 2; x++) {
    ivec2 q = c + ivec2(x, y);
    if (q.x < 0 || q.y < 0 || q.x >= size.x || q.y >= size.y || texelFetch(uGroups, q, 0).r != g) continue;
    float w = (abs(x) == 2 ? 0.5 : 1.0) * (abs(y) == 2 ? 0.5 : 1.0);
    sum += w * texelFetch(uTrace, q, 0);
    total += w;
  }
  outVis = sum / total;
}`;

/** The curve from scene light to display light, and back (see lit-renderer.ts, "Tone"). */
const TONE = `
const float KNEE = 0.62;
const float WHITEN = 0.05;
vec3 tone(vec3 c) {
  float p = max(c.r, max(c.g, c.b));
  if (p <= KNEE) return c;
  float r = 1.0 - KNEE;
  float q = 1.0 - r * r / (p - KNEE + r);
  c *= q / p;
  // Far over the top, colours whiten, as film and eyes do.
  float g = 1.0 / (WHITEN * (p - q) + 1.0);
  return mix(vec3(q), c, g);
}
/** The scene light that shows as display light c (peaks near 1 are held to a finite value). */
vec3 untone(vec3 c) {
  float q = max(c.r, max(c.g, c.b));
  if (q <= KNEE) return c;
  float r = 1.0 - KNEE;
  float p = KNEE - r + r * r / (1.0 - min(q, 0.97));
  return c * p / q;
}
/** The same, undoing the whitening too: tone() gives back exactly c (some channels may be negative here). */
vec3 untoneExact(vec3 c) {
  float q = max(c.r, max(c.g, c.b));
  if (q <= KNEE) return c;
  c = untone(c);
  float p = max(c.r, max(c.g, c.b));
  return vec3(p) + (c - p) * (WHITEN * (p - q) + 1.0);
}
`;

/**
 * The lighting pass: every distinct part among the pixel's four samples is lit once and weighted
 * by its samples, so edges are antialiased without averaging normals or positions.
 */
export const SHADE_FS = `${HEAD}
uniform usampler2D uVis;
uniform sampler2D uFiltered;
uniform usampler2D uGroups;
${SAMPLES}${PARTS}${RAYS}${LIGHTS}${BANDS}${TONE}
uniform int uDiv;
uniform vec3 uSunColour;
uniform vec3 uSky;
uniform vec3 uBounce;
uniform float uGlow;
uniform float uShadow;     // how much of a light a shadow takes
uniform float uOcclusion;  // strength of contact shading
uniform float uHighlight;
uniform vec4 uPlanetLight; // a planet's day side over the game's colours; its night side
out vec4 outColour;        // scene light, and the share of it that glows
#ifdef MESH
uniform sampler2D uPicture; // instead of the backdrop
uniform bool uHasPicture;
uniform vec3 uBackdrop[3]; // display light: overhead, at the horizon, underfoot
uniform vec3 uFloor;       // where the floor starts to fade into the backdrop, where it is gone, how much it mirrors as water does (1) or not at all (0)
uniform vec2 uFloorAt;     // its middle, x and z
uniform vec3 uWaves;       // the longest one's length, their height (1 as designed), the longest one's phase
vec3 backdrop(vec3 d) {
  float y = normalize(d).y;
  vec3 c = y > 0.0 ? mix(uBackdrop[1], uBackdrop[0], smoothstep(0.0, 0.8, y)) : mix(uBackdrop[1], uBackdrop[2], smoothstep(0.0, 0.5, -y));
  return c;
}

/**
 * The slope of the water at a point, and in z the variance of the slopes too fine to show there. Fourteen waves, each
 * shorter than the last and running its own way about the wind (evenly turned they weave a cloth), with sharp crests, each pushing the next along. A wave fades out as
 * the pixel, whose sides on the water are dx and dy, comes to span it, so the distance does not shimmer.
 */
vec3 waterSlope(vec2 at, vec2 dx, vec2 dy) {
  vec2 slope = vec2(0.0);
  float lost = 0.0, k = 6.2831853 / uWaves.x, steep = 0.084 * uWaves.y;
  float first = k;
  for (int i = 0; i < 14; i++) {
    float turn = fract(float(i) * 0.7548777 + 0.31) - 0.5, angle = 0.6 + turn * (1.7 + 0.12 * float(i));
    vec2 d = vec2(cos(angle), sin(angle));
    float x = k * dot(at, d) - uWaves.z * sqrt(k / first) + float(i * i) * 1.7;
    float ax = k * dot(dx, d), ay = k * dot(dy, d);
    float kept = exp(-0.35 * (ax * ax + ay * ay));
    float s = exp(sin(x) - 1.0) * cos(x) * steep * kept * 1.6;
    slope += d * s;
    at -= d * s * 0.9 / k;
    lost += steep * steep * 0.35 * (1.0 - kept * kept);
    k *= 1.29 + 0.11 * fract(float(i) * 0.569);
    steep *= 0.955;
  }
  return vec3(slope, lost);
}

/** What a ray off the water meets: the model, lit as it is but without its fine shading, or the sky. */
vec3 mirrored(vec3 o, vec3 r) {
  float far = 1e30;
  int k = nearestHit(o, r, far);
  if (k < 0) return untoneExact(backdrop(r));
  ivec2 t = ivec2(k % ${TRIS_PER_ROW} * 3, k / ${TRIS_PER_ROW});
  vec4 e1 = texelFetch(uTris, t + ivec2(1, 0), 0);
  vec3 n = normalize(cross(e1.xyz, texelFetch(uTris, t + ivec2(2, 0), 0).xyz));
  if (dot(n, r) > 0.0) n = -n;
  Part s = partAt(uint(e1.w + 0.5));
  float up = 0.5 + 0.5 * dot(n, normalize(uSun + vec3(0.0, 0.7, 0.0))), facing = dot(n, uSun), sun = 0.0;
  if (facing > 0.0) {
    gOwn = texelFetch(uTris, t, 0).w;
    sun = occluded(o + r * far + n * 1e-5, uSun, 1e30) ? 1.0 - uShadow : 1.0;
  }
  vec3 light = s.shown.rgb * (uSunColour * sun * max(facing, 0.0) + mix(uBounce, uSky, up));
  return mix(light, untone(s.shown.rgb) * (1.0 + uGlow), s.albedo.w);
}

/** Water: its own colour under the waves' light, what it mirrors, and the sun's glitter. */
vec3 water(Part s, Hit h, vec2 px, vec3 below, float open) {
  vec3 v = normalize(-h.p), n = h.n;
  float lost = 0.0;
  if (uWaves.y > 0.0) {
    vec3 w = waterSlope(h.p.xz + uEye.xz, hitOf(s, px + vec2(1.0, 0.0)).p.xz - h.p.xz, hitOf(s, px + vec2(0.0, 1.0)).p.xz - h.p.xz);
    lost = w.z;
    // Of slopes too fine to see, those that lean towards the eye fill more of the view.
    vec2 lean = v.xz * sqrt(lost) * 0.8;
    n = normalize(vec3(-w.x + lean.x, 1.0, -w.y + lean.y));
    below *= clamp(1.0 + 2.2 * (dot(n, uSun) - uSun.y), 0.4, 1.8);
  }
  float nv = max(dot(v, n), 0.02);
  // The mirror image breaks up less than the light does, or nothing in it could be made out.
  vec3 r = reflect(-v, normalize(mix(h.n, n, 0.36)));
  r.y = max(r.y, 0.004);
  r = normalize(r);
  float f = 0.2 + 0.8 * pow(1.0 - nv, 4.0) / (1.0 + 4.0 * sqrt(lost));
  gOwn = s.face;
  vec3 light = mix(below, mirrored(startOf(h, s.bend), r), min(f * uFloor.z, 1.0));
  if (uWaves.y > 0.0) {
    float nh = max(dot(n, normalize(v + uSun)), 0.0), a2 = 0.0015 + 1.1 * lost, d = nh * nh * (a2 - 1.0) + 1.0;
    float glint = uFloor.z * uHighlight * open * 0.02 * a2 / (d * d) / max(nv, 0.15);
    // White, whatever the sea's colour: the brightest of it is past what a screen shows.
    light += vec3(dot(uSunColour, vec3(0.333))) * vec3(1.0, 1.0, 1.02) * 1.6 * glint / (1.0 + glint);
  }
  return light;
}
#endif

vec4 visibility(Part s, Hit h, vec2 px) {
  // Bilinear between trace texels, over those on the same surface.
  ivec2 size = textureSize(uGroups, 0);
  uint g = uint(s.group);
  if (uDiv == 1) {
    ivec2 c = ivec2(px);
    if (texelFetch(uGroups, c, 0).r == g) return texelFetch(uFiltered, c, 0);
  }
  vec2 at = px / float(uDiv) - 0.5;
  ivec2 c = ivec2(floor(at));
  vec2 f = at - vec2(c);
  vec4 sum = vec4(0.0);
  float total = 0.0;
  for (int y = 0; y < 2; y++) for (int x = 0; x < 2; x++) {
    ivec2 q = clamp(c + ivec2(x, y), ivec2(0), size - 1);
    if (texelFetch(uGroups, q, 0).r != g) continue;
    float w = (x == 0 ? 1.0 - f.x : f.x) * (y == 0 ? 1.0 - f.y : f.y) + 1e-4;
    sum += w * texelFetch(uFiltered, q, 0);
    total += w;
  }
  if (total > 0.0) return sum / total;
  c = ivec2(px) / uDiv;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec2 q = clamp(c + ivec2(x, y), ivec2(0), size - 1);
    if (texelFetch(uGroups, q, 0).r != g) continue;
    sum += texelFetch(uFiltered, q, 0);
    total += 1.0;
  }
  if (total > 0.0) return sum / total;
  // Something thinner than the trace grid: one ray of its own.
  if (!h.ok) return vec4(1.0);
  gOwn = s.face;
  return vec4(dot(h.n, uSun) > 0.0 && !occluded(startOf(h, s.bend), uSun, 1e30) ? 1.0 : 0.0, 1.0, 1.0, 1.0);
}

/** Diffuse plus a broad, weak highlight: painted metal, not plastic. */
vec3 reflectLight(vec3 albedo, vec3 n, vec3 v, vec3 l) {
  float nl = dot(n, l);
  if (nl <= 0.0) return vec3(0.0);
  vec3 h = normalize(v + l);
  float nh = max(dot(n, h), 0.0), nv = max(dot(n, v), 0.05), vh = max(dot(v, h), 0.0);
  const float a2 = 0.09;  // roughness² squared: a wide lobe
  float d = nh * nh * (a2 - 1.0) + 1.0;
  float D = a2 / (d * d);
  float V = 0.25 / mix(nl * nv, 1.0, 0.55);
  float F = 0.035 + 0.965 * pow(1.0 - vh, 5.0) * 0.3;
  return (albedo + vec3(D * V * F) * uHighlight) * nl;
}

/**
 * As designed at 1, exactly; otherwise eased towards no shadow. Contact shading takes only sky light,
 * as it should; past 1 it takes the sun's and the lamps' too, or turning it up would hardly show.
 */
vec4 eased(Part s, vec4 vis) {
  if (uShadow != 1.0) vis.xzw = 1.0 - uShadow * (1.0 - vis.xzw);
  if (uOcclusion > 1.0 && !banded(s)) vis.xzw *= pow(max(vis.y, 1e-4), uOcclusion - 1.0);
  if (uOcclusion != 1.0) vis.y = uOcclusion == 0.0 ? 1.0 : pow(max(vis.y, 1e-4), uOcclusion);
  return vis;
}

vec3 linearOf(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
/** Sunlight and sky on a planet in bands: the game's own colour for the band, under this scene's light. */
vec3 bandLight(Part s, vec2 px, vec4 vis) {
  vec3 base = texelFetch(uParts, ivec2(s.index % ${PARTS_PER_ROW} * ${PART_TEXELS} + 5, s.index / ${PARTS_PER_ROW}), 0).rgb;
  vec3 full = mix(12.92 * s.albedo.rgb, 1.055 * pow(max(s.albedo.rgb, 1e-9), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, s.albedo.rgb));
  // The levels, in the game's units, blended as light across the pixel an edge falls in.
  float at = bandAt(s, px);
  float w0 = 0.0, w1 = uPlanet == 1 ? 1.0 : at < 0.25 ? 0.25 : at < 0.75 ? 0.75 : 1.0;
  float f = at;
  if (uPlanet != 1) {
    w0 = at < 0.25 ? 0.0 : at < 0.75 ? 0.25 : 0.75;
    f = (at - w0) / (w1 - w0);
  }
  vec3 night = linearOf(base);
  vec3 lit = mix(linearOf(mix(base, full, w0)), linearOf(mix(base, full, w1)), f) - night;
  return night * uPlanetLight.w + lit * uPlanetLight.rgb * vis.x;
}

vec4 shade(Part s, vec2 px) {
  float e = s.albedo.w;
#ifdef MESH
  if (s.index == 0 && uHasPicture) {
    // Its pixels are sharp but for the one screen pixel their edges cross.
    vec2 size = vec2(textureSize(uPicture, 0)), step = size / vec2(uVisSize);
    vec2 at = vec2(px.x, float(uVisSize.y) - px.y) * step, edge = floor(at + 0.5);
    vec3 c = texture(uPicture, (edge + clamp((at - edge) / step, -0.5, 0.5)) / size).rgb;
    return vec4(untoneExact(linearOf(c)), 0.0);
  }
  if (s.index == 0) return vec4(untoneExact(backdrop(rayOf(viewOf(px)))), 0.0);
#endif
  if (s.kind == 0 && e == 0.0) return vec4(untoneExact(s.shown.rgb), 0.0);
  vec3 shown = untone(s.shown.rgb);
  if (s.kind == 0) return vec4(shown * (1.0 + e * uGlow), e);
  vec3 light = vec3(0.0);
  float open = 1.0;
  if (e < 1.0) {
    Hit h = hitOf(s, px);
    vec4 vis = eased(s, visibility(s, h, px));
    vec3 v = normalize(-h.p), albedo = s.albedo.rgb;
    open = vis.x;
#ifdef MESH
    albedo *= gTint;
#endif
    if (banded(s) && h.ok) light = bandLight(s, px, vis);
    else {
    light = uSunColour * vis.x * reflectLight(albedo, h.n, v, uSun);
#ifdef MESH
    // No gloss: a violet patch of sun on a flat blue sea.
    if (s.kind == ${KIND_FLOOR}) light = uSunColour * vis.x * albedo * max(dot(h.n, uSun), 0.0);
#endif
    // The bright half of the sky is between the sun and the top of the view: the intro's cameras stay level.
    float up = 0.5 + 0.5 * dot(h.n, normalize(uSun + vec3(0.0, 0.7, 0.0)));
    light += albedo * mix(uBounce, uSky, up) * vis.y;
    }
    if (h.ok) for (int i = 0; i < uLightCount; i++) {
      vec3 L = uLightPos[i].xyz - h.p;
      float d2 = dot(L, L), r2 = uLightPos[i].w * uLightPos[i].w;
      vec3 E = uLightColour[i] * r2 / (d2 + r2);
      float open = i == 0 ? vis.z : i == 1 ? vis.w : 1.0;
      light += E * open * reflectLight(albedo, h.n, v, L * inversesqrt(max(d2, 1e-12)));
    }
  }
#ifdef MESH
  if (s.kind == ${KIND_FLOOR}) {
    vec3 D = rayOf(viewOf(px));
    Hit h = hitOf(s, px);
    vec3 back = untoneExact(backdrop(D));
    float away = length(h.p.xz + uEye.xz - uFloorAt);
    if (!h.ok || away >= uFloor.y) return vec4(back, 0.0);
    if (uFloor.z > 0.0 || uWaves.y > 0.0) light = water(s, h, px, light, open);
    return vec4(mix(light, back, smoothstep(uFloor.x, uFloor.y, away)), 0.0);
  }
#endif
  return vec4(mix(light, shown * (1.0 + uGlow), e), e);
}

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  uint ids[4];
  int count = uCentre ? 1 : 4;
  for (int s = 0; s < count; s++) ids[s] = texelFetch(uVis, p + sampleOrigin(s), 0).r;
  vec4 sum = vec4(0.0);
  float total = 0.0;
  for (int i = 0; i < count; i++) {
    bool seen = false;
    for (int j = 0; j < i; j++) if (ids[j] == ids[i]) seen = true;
    if (seen) continue;
    vec2 at = vec2(0.0);
    float n = 0.0;
    for (int j = i; j < count; j++) if (ids[j] == ids[i]) { at += sampleOffset(j); n += 1.0; }
    vec4 c = shade(partAt(ids[i]), gl_FragCoord.xy + at / n);
    // The glow would spread one bad pixel over the whole picture.
    if (any(isnan(c)) || any(isinf(c))) continue;
    // Averaged as they will look, not as light, or a bright part would eat its neighbour's edge.
    float w = n / (1.0 + max(c.r, max(c.g, c.b)));
    sum += c * w;
    total += w;
  }
  outColour = total > 0.0 ? sum / total : vec4(0.0);
}`;

/** Glow: the first step down keeps only the light of glowing parts. */
export const GLOW_FIRST_FS = `${HEAD}
uniform sampler2D uImage;
out vec4 outColour;
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy) * 2, m = textureSize(uImage, 0) - 1;
  vec3 sum = vec3(0.0);
  for (int y = -1; y <= 2; y++) for (int x = -1; x <= 2; x++) {
    vec4 t = texelFetch(uImage, clamp(c + ivec2(x, y), ivec2(0), m), 0);
    sum += t.rgb * t.a * (x == -1 || x == 2 ? 1.0 : 3.0) * (y == -1 || y == 2 ? 1.0 : 3.0);
  }
  outColour = vec4(sum / 64.0, 1.0);
}`;

export const GLOW_DOWN_FS = `${HEAD}
uniform sampler2D uImage;
uniform vec2 uSize;       // of the target
out vec4 outColour;
void main() {
  vec2 t = 1.0 / vec2(textureSize(uImage, 0)), at = gl_FragCoord.xy / uSize;
  vec3 c = vec3(0.0);
  for (int y = -1; y <= 1; y += 2) for (int x = -1; x <= 1; x += 2) c += texture(uImage, at + vec2(x, y) * t).rgb;
  outColour = vec4(c / 4.0, 1.0);
}`;

/** Blended over the next size up. */
export const GLOW_UP_FS = `${HEAD}
uniform sampler2D uImage;
uniform vec2 uSize;
uniform float uSpread;
out vec4 outColour;
void main() {
  vec2 t = 1.0 / vec2(textureSize(uImage, 0)), at = gl_FragCoord.xy / uSize;
  vec3 c = vec3(0.0);
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++)
    c += texture(uImage, at + vec2(x, y) * t).rgb * float((2 - abs(x)) * (2 - abs(y)));
  outColour = vec4(c / 16.0, uSpread);
}`;

/** Glow, tone curve, sRGB and dither, onto the canvas. */
export const FINISH_FS = `${HEAD}
uniform sampler2D uImage;
uniform sampler2D uGlowImage;
uniform vec4 uView;       // the view's rectangle on the canvas
uniform float uGlowAmount;
uniform float uExposure;
uniform bool uPixels;     // the image's pixels are shown as squares
${TONE}
out vec4 outColour;
void main() {
  vec2 at = (gl_FragCoord.xy - uView.xy) / uView.zw, around = at;
  ivec2 p = ivec2(gl_FragCoord.xy);
  if (uPixels) {
    // Sharp but for the one screen pixel that their edges cross, so that they all look the same size.
    vec2 size = vec2(textureSize(uImage, 0)), step = size / uView.zw, q = at * size, edge = floor(q + 0.5);
    at = (edge + clamp((q - edge) / step, -0.5, 0.5)) / size;
    p = ivec2(floor(q));
    around = (floor(q) + 0.5) / size;
  }
  vec3 c = texture(uImage, at).rgb + uGlowAmount * texture(uGlowImage, around).rgb;
  c = tone(c * uExposure);
  c = mix(12.92 * c, 1.055 * pow(max(c, 1e-9), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
  // A fixed ordered pattern under one display step: it hides bands, does not move, and leaves a
  // colour that is already a display value alone.
  int d = 0;
  for (int i = 0; i < 3; i++) {
    int x = (p.x >> i) & 1, y = (p.y >> i) & 1;
    d = d * 4 + ((x ^ y) * 2 + y);
  }
  float noise = (float(d) + 0.5) / 64.0 - 0.5;
  outColour = vec4(floor(c * 255.0 + 0.5 + noise * 0.96) / 255.0, 1.0);
}`;

/** Checks only: raw values at the pixel centre, one kind at a time. */
export const DEBUG_FS = `${HEAD}
uniform usampler2D uVis;
${SAMPLES}${PARTS}${RAYS}${LIGHTS}${BANDS}
uniform int uShow;        // 0 part, 1 colour drawn, 2 position, 3 normal, 4 hard sun shadow and nodes walked, 5 mean colour of the four samples, 6 a planet's band
out vec4 outColour;
vec3 srgb(vec3 c) { return mix(12.92 * c, 1.055 * pow(max(c, 1e-9), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }
void main() {
  if (uShow == 5) {
    outColour = vec4(0.0);
    for (int i = 0; i < 4; i++) outColour += vec4(srgb(partAt(texelFetch(uVis, ivec2(gl_FragCoord.xy) + sampleOrigin(i), 0).r).shown.rgb), 1.0) / 4.0;
    return;
  }
  uint id = texelFetch(uVis, ivec2(gl_FragCoord.xy), 0).r;
  Part s = partAt(id);
  Hit h = hitOf(s, gl_FragCoord.xy);
  if (uShow == 0) outColour = vec4(float(id), float(s.kind), float(s.group), 1.0);
  else if (uShow == 1) outColour = vec4(s.shown.rgb, 1.0);
  else if (uShow == 2) outColour = vec4(h.p, h.ok ? 1.0 : 0.0);
  else if (uShow == 3) outColour = vec4(h.n, h.ok ? 1.0 : 0.0);
  else if (uShow == 6) outColour = vec4(banded(s) && h.ok ? bandAt(s, gl_FragCoord.xy) : -1.0, dot(h.n, uSun), 0.0, 1.0);
  else {
    gOwn = s.face;
    float lit = !h.ok ? -1.0 : dot(h.n, uSun) <= 0.0 ? 0.0 : occluded(startOf(h, s.bend), uSun, 1e30) ? 1.0 : 2.0;
    outColour = vec4(lit, float(gVisits), 0.0, 1.0);
  }
}`;
