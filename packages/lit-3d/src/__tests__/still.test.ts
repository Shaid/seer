import { describe, expect, it } from 'vitest';
import { NODE_FLOATS, TRI_FLOATS, bruteOccluded, buildTree, occluded, type CasterTree } from '../bvh.js';
import { MESH_FLOATS, buildLitMesh, type MeshInput } from '../mesh-geometry.js';
import { PARTS_PER_ROW, PART_TEXELS } from '../parts.js';
import { NODES_PER_ROW, TRIS_PER_ROW } from '../shaders.js';
import { buildStill, joinStill, treeAfter } from '../still.js';

let state = 7;
const random = (): number => (state = (Math.imul(state, 1103515245) + 12345) >>> 0) / 2 ** 32;
const FRAME = { centre: [0, 0, 0] as const, scale: 1 };

/** Loose triangles about a place, a few colours, and a line and a point. */
function some(n: number, x: number, z: number, sea: number | null = null): MeshInput {
  const positions = new Float32Array(9 * n), colours = new Float32Array(9 * n);
  for (let t = 0; t < n; t++) {
    const at = [x + random(), random(), z + random()], c = [random(), 0.5, Math.round(random())];
    for (let k = 0; k < 9; k++) {
      positions[9 * t + k] = at[k % 3]! + (random() - 0.5) * 0.3;
      colours[9 * t + k] = t % 5 ? c[k % 3]! : random(); // every fifth varies over its face
    }
  }
  return {
    positions, colours, normals: null, emissive: new Float32Array(n), layers: new Float32Array(n), oneSided: Uint8Array.from({ length: n }, (_, i) => i % 2),
    lines: Float32Array.of(x, 0, z, x, 1, z), lineColours: Float32Array.of(1, x / 9, 0), points: Float32Array.of(x, 1, z), pointColours: Float32Array.of(0, 1, z / 9), sea, frame: FRAME,
  };
}

describe('joinStill', () => {
  for (const sea of [null, 0.1]) it(`shades the same as everything built at once (sea ${sea})`, () => {
    const inputs = [some(300, 0, 0, sea), some(70, 2, 0, sea), some(1, 0, 2, sea), some(500, 2, 2, sea)], moving = some(40, 1, 1, sea);
    const whole = joinStill(inputs.map(buildStill)), mesh = buildLitMesh(moving, { base: whole.base, lowest: whole.lowest });
    const tree = buildTree(mesh.casters, mesh.faces, mesh.casterParts), after = treeAfter(tree, whole);
    for (const [data, row] of [[whole.table, PARTS_PER_ROW * PART_TEXELS * 4], [whole.nodes, NODES_PER_ROW * NODE_FLOATS], [whole.tris, TRIS_PER_ROW * TRI_FLOATS]] as const) expect(data.length % row).toBe(0);
    const nodes = Float32Array.from([...whole.nodes, ...after.nodes]), tris = Float32Array.from([...whole.tris, ...tree.tris]);
    const all: CasterTree = { nodes, nodeCount: after.nodeCount, tris, triCount: tris.length / TRI_FLOATS, order: new Uint32Array(0), cost: 0 };
    expect(whole.triCount + tree.triCount).toBe(911);

    let dark = 0;
    for (let i = 0; i < 1200; i++) {
      const o = [random() * 3, random(), random() * 3] as const, d = [random() - 0.5, random() - 0.5, random() - 0.5] as const, most = random() * 2;
      const own = i % 3 ? 0 : all.tris[Math.floor(random() * 300) * TRI_FLOATS + 3]!;
      const hit = occluded(all, o, d, most, own);
      expect(hit).toBe(bruteOccluded(all, o, d, most, own));
      dark += hit ? 1 : 0;
    }
    expect(dark).toBeGreaterThan(120);
    expect(dark).toBeLessThan(1080);

    // Every triangle still has its own colour and plane, and no two that had different faces share one
    const table = Float32Array.from([...whole.table, ...mesh.table]), W = PART_TEXELS * 4;
    const faces = new Map<number, string>();
    const drawn: [Float32Array, number][] = [[whole.vertices, whole.counts.triangles], [mesh.vertices, mesh.counts.triangles]];
    let seen = 0;
    for (const [v, n] of drawn) for (let t = 0; t < n; t++) {
      const part = Math.abs(v[t * 3 * MESH_FLOATS + 3]!), o = part * W;
      if (table[o + 3]! % 8 === 0) throw new Error('a triangle with a line’s part');
      for (let k = 0; k < 3; k++) {
        const p = t * 3 * MESH_FLOATS + k * MESH_FLOATS;
        expect(Math.abs(v[p]! * table[o]! + v[p + 1]! * table[o + 1]! + v[p + 2]! * table[o + 2]! - table[o + 7]!)).toBeLessThan(2e-3);
      }
      const plane = [0, 1, 2, 7].map((k) => table[o + k]!.toFixed(3)).join(), face = table[o + 16]!;
      if (!faces.has(face)) faces.set(face, plane);
      expect(faces.get(face)).toBe(plane);
      seen++;
    }
    expect(seen).toBe(911);
    const group = (o: number): number => Math.floor(table[o * W + 3]! / 8);
    const first = new Set<number>(), last = new Set<number>();
    for (let p = 1; p < whole.table.length / W; p++) if (group(p)) first.add(group(p));
    for (let p = 0; p < mesh.table.length / W; p++) if (mesh.table[p * W + 3]! >= 8) last.add(Math.floor(mesh.table[p * W + 3]! / 8));
    expect([...last].some((g) => first.has(g))).toBe(false);
  });

  it('is numbered from nothing when nothing stands still', () => {
    const mesh = buildLitMesh(some(20, 0, 0)), whole = joinStill([]);
    expect(whole.vertices.length + whole.nodes.length + whole.tris.length).toBe(0);
    expect(mesh.base).toEqual({ parts: 0, faces: 0, groups: 0, soft: 0 });
  });
});
