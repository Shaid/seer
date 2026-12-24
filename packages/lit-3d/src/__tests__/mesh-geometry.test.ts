import { describe, expect, it } from 'vitest';
import { bruteOccluded, buildTree, occluded } from '../bvh.js';
import { KIND_FLAT, KIND_SOFT, PART_TEXELS } from '../parts.js';
import { MESH_FLOATS, buildLitMesh, framing, turnCards, type LitMesh, type MeshInput } from '../mesh-geometry.js';

type P = [number, number, number];
interface Tri { at: [P, P, P]; colour?: P; layer?: number; oneSided?: boolean; normals?: [P, P, P]; card?: number }

function input(tris: Tri[], more: Partial<MeshInput> = {}): MeshInput {
  const colours = tris.flatMap((t) => [0, 1, 2].flatMap(() => t.colour ?? [0.5, 0.5, 0.5]));
  return {
    positions: Float32Array.from(tris.flatMap((t) => t.at.flat())),
    normals: tris.some((t) => t.normals) ? Float32Array.from(tris.flatMap((t) => (t.normals ?? [[0, 0, 0], [0, 0, 0], [0, 0, 0]]).flat())) : null,
    colours: Float32Array.from(colours), emissive: new Float32Array(tris.length), layers: Float32Array.from(tris.map((t) => t.layer ?? 0)),
    oneSided: Uint8Array.from(tris.map((t) => (t.oneSided ? 1 : 0))), onCard: Uint16Array.from(tris.map((t) => t.card ?? 0)),
    lines: new Float32Array(0), lineColours: new Float32Array(0), points: new Float32Array(0), pointColours: new Float32Array(0), ...more,
  };
}
/** A square of half size `r` at height `y`, facing up. */
const square = (r: number, y: number, more: Partial<Tri> = {}): Tri[] => [
  { at: [[-r, y, -r], [-r, y, r], [r, y, r]], ...more },
  { at: [[-r, y, -r], [r, y, r], [r, y, -r]], ...more },
];
const red: P = [1, 0, 0], blue: P = [0, 0, 1];
const partOf = (m: LitMesh, triangle: number) => Math.abs(m.vertices[(triangle * 3) * MESH_FLOATS + 3]!);
const row = (m: LitMesh, part: number) => [...m.table.subarray(part * PART_TEXELS * 4, (part + 1) * PART_TEXELS * 4)];
const colourOf = (m: LitMesh, triangle: number) => row(m, partOf(m, triangle)).slice(8, 11);

describe('buildLitMesh', () => {
  it('scales to a radius of 1 about the middle, whatever the units', () => {
    for (const k of [1e-3, 1, 5e4]) {
      const m = buildLitMesh(input([...square(k, 0), ...square(k, 2 * k, { colour: red })]));
      expect(m.scale * k).toBeCloseTo(1 / Math.sqrt(3), 5);
      expect(m.centre[1]).toBeCloseTo(k, 5);
      expect(m.lowest).toBeCloseTo(-1 / Math.sqrt(3), 5);
    }
  });

  it('casts with faces it does not draw', () => {
    const tris = [...square(10, 0), ...square(3, 5, { colour: blue })];
    const m = buildLitMesh(input(tris, { unseen: Uint8Array.from([1, 0, 0, 1]) }));
    expect(m.counts.triangles).toBe(2);
    expect(m.vertices.length).toBe(2 * 3 * MESH_FLOATS);
    expect(m.casters.length).toBe(4 * 9);
  });

  it('tells the caster tree which part each triangle is', () => {
    const m = buildLitMesh(input([...square(10, 0), ...square(1, 0, { colour: red }), ...square(3, 5, { colour: blue })]));
    const tree = buildTree(m.casters, m.faces, m.casterParts);
    for (let k = 0; k < tree.triCount; k++) expect(tree.tris[k * 12 + 7]).toBe(partOf(m, tree.order[k]!));
  });

  it('keeps a scale it is given when something has moved away', () => {
    const at = (x: number) => input([...square(10, 0), ...square(1, 5, { colour: red }).map((t) => ({ ...t, at: t.at.map(([a, b, c]) => [a + x, b, c]) as [P, P, P] }))]);
    const first = buildLitMesh(at(0)), moved = buildLitMesh({ ...at(50), frame: first });
    expect(buildLitMesh(at(50)).scale).not.toBeCloseTo(first.scale, 3);
    expect(moved.scale).toBe(first.scale);
    expect(moved.centre).toEqual(first.centre);
    expect(moved.lowest).toBeCloseTo(first.lowest, 6);
  });

  it('makes one part of one colour in one plane, and gives a plane one equation to the bit', () => {
    const m = buildLitMesh(input([...square(10, 0), ...square(1, 0, { colour: red }), ...square(10, 3)]));
    expect(m.parts).toBe(1 + 3 + 1); // backdrop, three, floor
    const [wall, sign] = [row(m, partOf(m, 0)), row(m, partOf(m, 5))];
    const rows = [0, 1, 2, 3, 4, 5].map((t) => row(m, partOf(m, t)));
    const lower = rows.filter((r) => r[16] === rows.find((q) => q[8] === 1)![16]);
    expect(lower.length).toBe(4);
    for (const r of lower) expect([r[0], r[1], r[2], r[7]]).toEqual([lower[0]![0], lower[0]![1], lower[0]![2], lower[0]![7]]);
    expect(wall[3]! % 8).toBe(KIND_FLAT);
    expect(sign[3]! % 8).toBe(KIND_FLAT);
  });

  it('draws the smaller of two coplanar faces last, in whatever order the file has them', () => {
    const big = square(10, 0, { colour: blue }), small = square(1, 0, { colour: red });
    for (const order of [[...big, ...small], [...small, ...big]]) expect(colourOf(buildLitMesh(input(order)), 3)).toEqual(red);
    expect(colourOf(buildLitMesh(input([...small, ...big]), { unordered: true }), 3)).toEqual(blue);
  });

  it('lets a layer overrule size, between one-sided and two-sided faces too', () => {
    const big = square(10, 0, { colour: blue, layer: 1 }), small = square(1, 0, { colour: red, oneSided: true });
    const m = buildLitMesh(input([...big, ...small]));
    expect(colourOf(m, 3)).toEqual(blue);
    expect(m.vertices[3]).toBeLessThan(0);
    expect(m.vertices[3 * 3 * MESH_FLOATS + 3]).toBeGreaterThan(0);
  });

  it('believes normals that bend a little and not ones that point elsewhere', () => {
    const [t] = square(1, 0);
    const bent = (a: number): [P, P, P] => [[a, 1, 0], [0, 1, a], [-a, 1, 0]];
    const kind = (normals: [P, P, P]) => row(buildLitMesh(input([{ ...t!, normals }])), 1)[3]! % 8;
    expect(kind(bent(0))).toBe(KIND_FLAT);
    expect(kind(bent(0.3))).toBe(KIND_SOFT);
    expect(kind(bent(3))).toBe(KIND_FLAT);
  });

  it('drops triangles without area and takes an empty model', () => {
    expect(buildLitMesh(input([{ at: [[0, 0, 0], [1, 1, 1], [2, 2, 2]] }, ...square(1, 0)])).report).toMatchObject({ triangles: 2, dropped: 1 });
    expect(buildLitMesh(input([])).counts.triangles).toBe(0);
  });

  it('puts what lies in the sea in the plane of the sea', () => {
    const m = buildLitMesh(input([...square(10, 5), ...square(1, 0, { colour: red })], { sea: 0 }));
    const sea = row(m, m.parts - 1), deck = [0, 1, 2, 3].map((t) => row(m, partOf(m, t))).find((r) => r[8] === 1)!;
    expect(deck[7]).toBe(sea[7]);
    expect(deck[16]).toBe(sea[16]);
  });

  it('turns cards about their own axis, plane and corners alike', () => {
    const card: Tri[] = [{ at: [[4, 0, 7], [6, 0, 7], [5, 3, 7]], card: 1 }];
    const m = buildLitMesh(input([...square(10, 0), ...card], { cards: Float32Array.from([5, 0, 7]) }));
    const vertices = m.vertices.slice(), table = m.table.slice();
    turnCards(m, [0.6, 0.8], vertices, table, null);
    const { at } = m.cards!.triangles[0]!, { part } = m.cards!.parts[0]!, o = part * PART_TEXELS * 4;
    let moved = 0;
    for (let k = 0; k < 3; k++) {
      const v = (at * 3 + k) * MESH_FLOATS;
      expect(vertices[v]! * table[o]! + vertices[v + 1]! * table[o + 1]! + vertices[v + 2]! * table[o + 2]!).toBeCloseTo(table[o + 7]!, 5);
      moved = Math.max(moved, Math.abs(vertices[v + 2]! - m.vertices[v + 2]!));
    }
    expect(moved).toBeGreaterThan(0.01);
    expect([...vertices.subarray(0, at * 3 * MESH_FLOATS)]).toEqual([...m.vertices.subarray(0, at * 3 * MESH_FLOATS)]);
  });

  it('casts the shadows brute force finds', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
    const tris: Tri[] = Array.from({ length: 300 }, () => {
      const c: P = [rnd() * 9, rnd() * 9, rnd() * 9], p = (): P => [c[0] + rnd(), c[1] + rnd(), c[2] + rnd()];
      return { at: [p(), p(), p()] };
    });
    const m = buildLitMesh(input(tris)), tree = buildTree(m.casters, m.faces);
    let hits = 0;
    for (let i = 0; i < 500; i++) {
      const o: P = [rnd(), rnd(), rnd()], d: P = [rnd(), rnd(), rnd()], own = m.faces[i % m.faces.length]!;
      const brute = bruteOccluded(tree, o, d, Infinity, own);
      expect(occluded(tree, o, d, Infinity, own)).toBe(brute);
      if (brute) hits++;
    }
    expect(hits).toBeGreaterThan(20);
  });
});

it('frames a model so that it fills the picture and none of it is outside', () => {
  const m = buildLitMesh(input([...square(10, 0), ...square(4, 9)])), half = [0.6, 0.4] as const;
  const d = framing(m, [1, 0, 0], [0, 1, 0], [0, 0, -1], half) * m.scale;
  let most = 0;
  for (let i = 0; i < m.vertices.length; i += MESH_FLOATS) {
    const z = d - m.vertices[i + 2]!;
    most = Math.max(most, Math.abs(m.vertices[i]! / z / half[0]), Math.abs(m.vertices[i + 1]! / z / half[1]));
  }
  expect(most).toBeGreaterThan(0.75);
  expect(most).toBeLessThan(0.95);
});
