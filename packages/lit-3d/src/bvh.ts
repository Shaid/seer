/**
 * a bounding-volume tree over a frame's shadow casters.
 *
 * The tree is built on the CPU and walked in the fragment shader (shaders.ts, `occluded`), so
 * its layout is what a shader without a stack or pointers wants: nodes in depth-first order, each
 * with the index to go to when its box is missed. A shadow ray only asks whether anything is hit,
 * so the walk is one loop: box hit, go to the next node; box missed or leaf done, follow the skip.
 *
 * Node (two RGBA texels): min.xyz, skip | max.xyz, leaf.  leaf = −1 for an inner node, otherwise
 * first·8 + count. Triangle (three texels): corner and the number of the face it is part of, edge 1,
 * edge 2, in leaf order. A ray leaving a face ignores that face's own triangles: many outlines in the
 * game's models are not quite flat, and stand out of the plane they are drawn as.
 *
 * `occluded` and `bruteOccluded` here are the CPU reference for the shader, with the same tests.
 */

export interface CasterTree {
  /** NODE_FLOATS per node. */
  nodes: Float32Array;
  nodeCount: number;
  /** TRI_FLOATS per triangle, in leaf order. */
  tris: Float32Array;
  triCount: number;
  /** Caster index of each triangle in leaf order. */
  order: Uint32Array;
  /** Surface-area cost: the expected box and triangle tests of a random ray that meets the root box. */
  cost: number;
}

export const NODE_FLOATS = 8;
export const TRI_FLOATS = 12;
const LEAF_MAX = 4;
const BINS = 12;
/** A ray this far outside a triangle, in barycentric units, still hits it, so shared edges do not leak. */
export const EDGE_SLACK = 1e-5;

type Vec3 = readonly [number, number, number];

const halfArea = (x: number, y: number, z: number): number => x * y + y * z + z * x;

/**
 * Build the tree with binned surface-area splits. Triangles with no area or non-finite corners are
 * left out. `faces`: per triangle, the number of its face, from 1. `parts`: per triangle, its part number, for
 * rays that ask what they hit.
 */
export function buildTree(casters: Float32Array, faces?: Float32Array, parts?: Float32Array): CasterTree {
  const total = Math.floor(casters.length / 9);
  const order = new Uint32Array(total);
  // Per caster: box min, box max, and twice the centre.
  const box = new Float32Array(total * 6);
  const mid = new Float32Array(total * 3);
  let n = 0;
  for (let i = 0; i < total; i++) {
    const o = i * 9;
    let finite = true;
    for (let a = 0; a < 3; a++) {
      const p = casters[o + a]!;
      const q = casters[o + 3 + a]!;
      const r = casters[o + 6 + a]!;
      finite &&= Number.isFinite(p + q + r);
      const lo = Math.min(p, q, r);
      const hi = Math.max(p, q, r);
      box[i * 6 + a] = lo;
      box[i * 6 + 3 + a] = hi;
      mid[i * 3 + a] = lo + hi;
    }
    if (!finite) continue;
    const ux = casters[o + 3]! - casters[o]!;
    const uy = casters[o + 4]! - casters[o + 1]!;
    const uz = casters[o + 5]! - casters[o + 2]!;
    const vx = casters[o + 6]! - casters[o]!;
    const vy = casters[o + 7]! - casters[o + 1]!;
    const vz = casters[o + 8]! - casters[o + 2]!;
    if (uy * vz - uz * vy === 0 && uz * vx - ux * vz === 0 && ux * vy - uy * vx === 0) continue;
    order[n++] = i;
  }
  const nodes = new Float32Array(Math.max(1, 2 * n) * NODE_FLOATS);
  let nodeCount = 0;

  const binBox = new Float32Array(BINS * 6);
  const binCount = new Uint32Array(BINS);
  const rightArea = new Float32Array(BINS);
  const build = (first: number, end: number): void => {
    const at = nodeCount++ * NODE_FLOATS;
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    let cx0 = Infinity, cy0 = Infinity, cz0 = Infinity, cx1 = -Infinity, cy1 = -Infinity, cz1 = -Infinity;
    for (let k = first; k < end; k++) {
      const b = order[k]! * 6;
      x0 = Math.min(x0, box[b]!); y0 = Math.min(y0, box[b + 1]!); z0 = Math.min(z0, box[b + 2]!);
      x1 = Math.max(x1, box[b + 3]!); y1 = Math.max(y1, box[b + 4]!); z1 = Math.max(z1, box[b + 5]!);
      const m = order[k]! * 3;
      cx0 = Math.min(cx0, mid[m]!); cy0 = Math.min(cy0, mid[m + 1]!); cz0 = Math.min(cz0, mid[m + 2]!);
      cx1 = Math.max(cx1, mid[m]!); cy1 = Math.max(cy1, mid[m + 1]!); cz1 = Math.max(cz1, mid[m + 2]!);
    }
    nodes[at] = x0; nodes[at + 1] = y0; nodes[at + 2] = z0;
    nodes[at + 4] = x1; nodes[at + 5] = y1; nodes[at + 6] = z1;
    const count = end - first;
    const bins = Math.min(BINS, count + 1);
    let split = -1;
    if (count > 1) {
      let best = Infinity, bestAxis = -1, bestBin = 0;
      const lo = [cx0, cy0, cz0];
      const ext = [cx1 - cx0, cy1 - cy0, cz1 - cz0];
      for (let axis = 0; axis < 3; axis++) {
        const e = ext[axis]!;
        if (!(e > 0)) continue;
        // Plain loops: the arrays are short, and `fill` costs more to call than it saves.
        for (let b = 0; b < bins; b++) {
          const t = b * 6;
          binCount[b] = 0;
          binBox[t] = binBox[t + 1] = binBox[t + 2] = Infinity;
          binBox[t + 3] = binBox[t + 4] = binBox[t + 5] = -Infinity;
        }
        const scale = (bins * 0.9999) / e;
        for (let k = first; k < end; k++) {
          const i = order[k]!;
          const bin = Math.min(bins - 1, ((mid[i * 3 + axis]! - lo[axis]!) * scale) | 0);
          binCount[bin]!++;
          const t = bin * 6, b = i * 6;
          for (let a = 0; a < 3; a++) {
            if (box[b + a]! < binBox[t + a]!) binBox[t + a] = box[b + a]!;
            if (box[b + 3 + a]! > binBox[t + 3 + a]!) binBox[t + 3 + a] = box[b + 3 + a]!;
          }
        }
        let ax0 = Infinity, ay0 = Infinity, az0 = Infinity, ax1 = -Infinity, ay1 = -Infinity, az1 = -Infinity;
        for (let b = bins - 1; b > 0; b--) {
          const t = b * 6;
          ax0 = Math.min(ax0, binBox[t]!); ay0 = Math.min(ay0, binBox[t + 1]!); az0 = Math.min(az0, binBox[t + 2]!);
          ax1 = Math.max(ax1, binBox[t + 3]!); ay1 = Math.max(ay1, binBox[t + 4]!); az1 = Math.max(az1, binBox[t + 5]!);
          rightArea[b] = ax1 >= ax0 ? halfArea(ax1 - ax0, ay1 - ay0, az1 - az0) : 0;
        }
        ax0 = ay0 = az0 = Infinity;
        ax1 = ay1 = az1 = -Infinity;
        let left = 0;
        for (let b = 0; b + 1 < bins; b++) {
          const t = b * 6;
          ax0 = Math.min(ax0, binBox[t]!); ay0 = Math.min(ay0, binBox[t + 1]!); az0 = Math.min(az0, binBox[t + 2]!);
          ax1 = Math.max(ax1, binBox[t + 3]!); ay1 = Math.max(ay1, binBox[t + 4]!); az1 = Math.max(az1, binBox[t + 5]!);
          left += binCount[b]!;
          if (left === 0 || left === count) continue;
          const cost = left * halfArea(ax1 - ax0, ay1 - ay0, az1 - az0) + (count - left) * rightArea[b + 1]!;
          if (cost < best) { best = cost; bestAxis = axis; bestBin = b; }
        }
      }
      const area = halfArea(x1 - x0, y1 - y0, z1 - z0);
      // One box test costs about as much as one triangle test in the shader.
      if (bestAxis >= 0 && (count > LEAF_MAX || best + 2 * area < count * area)) {
        const scale = (bins * 0.9999) / ext[bestAxis]!;
        let i = first, j = end - 1;
        while (i <= j) {
          const bin = Math.min(bins - 1, ((mid[order[i]! * 3 + bestAxis]! - lo[bestAxis]!) * scale) | 0);
          if (bin <= bestBin) i++;
          else {
            const t = order[i]!;
            order[i] = order[j]!;
            order[j--] = t;
          }
        }
        split = i;
      } else if (count > LEAF_MAX) split = (first + end) >> 1; // all centres equal
    }
    if (split < 0) nodes[at + 7] = first * 8 + count;
    else {
      nodes[at + 7] = -1;
      build(first, split);
      build(split, end);
    }
    nodes[at + 3] = nodeCount;
  };
  if (n) build(0, n);
  const tree: CasterTree = {
    nodes: nodes.subarray(0, nodeCount * NODE_FLOATS),
    nodeCount,
    tris: new Float32Array(n * TRI_FLOATS),
    triCount: n,
    order: order.subarray(0, n),
    cost: 0,
  };
  writeTris(tree, casters, faces, parts);
  tree.cost = costOf(tree);
  return tree;
}

function writeTris(tree: CasterTree, casters: Float32Array, faces?: Float32Array, parts?: Float32Array): void {
  const { tris, order } = tree;
  for (let k = 0; k < tree.triCount; k++) {
    const o = order[k]! * 9;
    const t = k * TRI_FLOATS;
    tris[t + 3] = faces?.[order[k]!] ?? 0;
    if (parts) tris[t + 7] = parts[order[k]!]!;
    for (let a = 0; a < 3; a++) {
      const p = casters[o + a]!;
      tris[t + a] = p;
      tris[t + 4 + a] = casters[o + 3 + a]! - p;
      tris[t + 8 + a] = casters[o + 6 + a]! - p;
    }
  }
}

function costOf(tree: CasterTree): number {
  const { nodes, nodeCount } = tree;
  if (!nodeCount) return 0;
  const area = (n: number) => halfArea(nodes[n + 4]! - nodes[n]!, nodes[n + 5]! - nodes[n + 1]!, nodes[n + 6]! - nodes[n + 2]!);
  let sum = 0;
  for (let i = 0; i < nodeCount; i++) {
    const at = i * NODE_FLOATS;
    const leaf = nodes[at + 7]!;
    sum += area(at) * (leaf < 0 ? 1 : 1 + (leaf & 7));
  }
  return sum / (area(0) || 1);
}

/**
 * Move the tree to new corner positions of the same casters (a blend between two frames), keeping
 * its shape: about a tenth of the work of building. The caller rebuilds when `cost` has grown.
 */
export function refitTree(tree: CasterTree, casters: Float32Array, faces?: Float32Array, parts?: Float32Array): void {
  writeTris(tree, casters, faces, parts);
  const { nodes, order } = tree;
  // Children follow their parent, so backwards is bottom-up.
  for (let i = tree.nodeCount - 1; i >= 0; i--) {
    const at = i * NODE_FLOATS;
    const leaf = nodes[at + 7]!;
    if (leaf < 0) {
      const l = at + NODE_FLOATS;
      const r = nodes[l + 3]! * NODE_FLOATS;
      for (let a = 0; a < 3; a++) {
        nodes[at + a] = Math.min(nodes[l + a]!, nodes[r + a]!);
        nodes[at + 4 + a] = Math.max(nodes[l + 4 + a]!, nodes[r + 4 + a]!);
      }
      continue;
    }
    const first = leaf >> 3;
    const count = leaf & 7;
    for (let a = 0; a < 3; a++) {
      let lo = Infinity, hi = -Infinity;
      for (let k = first; k < first + count; k++) {
        const o = order[k]! * 9 + a;
        lo = Math.min(lo, casters[o]!, casters[o + 3]!, casters[o + 6]!);
        hi = Math.max(hi, casters[o]!, casters[o + 3]!, casters[o + 6]!);
      }
      nodes[at + a] = lo;
      nodes[at + 4 + a] = hi;
    }
  }
  tree.cost = costOf(tree);
}

function hitsTriangle(tris: Float32Array, t: number, o: Vec3, d: Vec3, tMax: number): boolean {
  const e1x = tris[t + 4]!, e1y = tris[t + 5]!, e1z = tris[t + 6]!;
  const e2x = tris[t + 8]!, e2y = tris[t + 9]!, e2z = tris[t + 10]!;
  const px = d[1] * e2z - d[2] * e2y, py = d[2] * e2x - d[0] * e2z, pz = d[0] * e2y - d[1] * e2x;
  const det = e1x * px + e1y * py + e1z * pz;
  if (det === 0) return false;
  const sx = o[0] - tris[t]!, sy = o[1] - tris[t + 1]!, sz = o[2] - tris[t + 2]!;
  const u = (sx * px + sy * py + sz * pz) / det;
  if (u < -EDGE_SLACK || u > 1 + EDGE_SLACK) return false;
  const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
  const v = (d[0] * qx + d[1] * qy + d[2] * qz) / det;
  if (v < -EDGE_SLACK || u + v > 1 + EDGE_SLACK) return false;
  const h = (e2x * qx + e2y * qy + e2z * qz) / det;
  return h > 0 && h < tMax;
}

/** Whether any triangle lies on the ray before `tMax`, by the tree, ignoring those of face `own` (0: none). */
export function occluded(tree: CasterTree, o: Vec3, d: Vec3, tMax = Infinity, own = 0): boolean {
  const { nodes, tris, nodeCount } = tree;
  const inv = d.map((v) => 1 / (Math.abs(v) < 1e-12 ? 1e-12 : v));
  let i = 0;
  while (i < nodeCount) {
    const at = i * NODE_FLOATS;
    let near = 0, far = tMax;
    for (let a = 0; a < 3; a++) {
      const p = (nodes[at + a]! - o[a]!) * inv[a]!;
      const q = (nodes[at + 4 + a]! - o[a]!) * inv[a]!;
      near = Math.max(near, Math.min(p, q));
      far = Math.min(far, Math.max(p, q));
    }
    // The slack covers rounding in the box test and flat boxes.
    if (near > far * (1 + 1e-5) + 1e-9) {
      i = nodes[at + 3]!;
      continue;
    }
    const leaf = nodes[at + 7]!;
    if (leaf < 0) {
      i++;
      continue;
    }
    for (let k = leaf >> 3, end = k + (leaf & 7); k < end; k++) {
      if ((own === 0 || tris[k * TRI_FLOATS + 3] !== own) && hitsTriangle(tris, k * TRI_FLOATS, o, d, tMax)) return true;
    }
    i = nodes[at + 3]!;
  }
  return false;
}

/** The same answer by testing every triangle. */
export function bruteOccluded(tree: CasterTree, o: Vec3, d: Vec3, tMax = Infinity, own = 0): boolean {
  for (let k = 0; k < tree.triCount; k++) if ((own === 0 || tree.tris[k * TRI_FLOATS + 3] !== own) && hitsTriangle(tree.tris, k * TRI_FLOATS, o, d, tMax)) return true;
  return false;
}

/** Whether a ball blocks the ray: one the ray starts inside, or on and leaving, does not. */
export function sphereOccluded(spheres: Float32Array, o: Vec3, d: Vec3, tMax = Infinity): boolean {
  for (let k = 0; k + 3 < spheres.length; k += 4) {
    const x = o[0] - spheres[k]!, y = o[1] - spheres[k + 1]!, z = o[2] - spheres[k + 2]!;
    const r = spheres[k + 3]!;
    const b = x * d[0] + y * d[1] + z * d[2];
    if (b >= 0) continue;
    const len = Math.hypot(x, y, z);
    const c = (len - r) * (len + r);
    const disc = b * b - c;
    if (c <= 0 || disc <= 0) continue;
    if (c / (-b + Math.sqrt(disc)) < tMax) return true;
  }
  return false;
}
