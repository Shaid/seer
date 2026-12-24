/**
 * What stands still in a moving scene: the ground, and all that is on it for good.
 *
 * Reading, sorting and building a tree over every triangle for every picture is what a moving scene costs. A
 * block that stands still is built once (`buildStill`). When the blocks in view change they are joined into one set of
 * tables (`joinStill`), and what moves is numbered on from where these end, so a picture costs only what moves.
 *
 * The trees need no common root: a missed box leads to the next node in line, and the last of the blocks'
 * leads to the first of what moves.
 */
import { NODE_FLOATS, TRI_FLOATS, buildTree, type CasterTree } from './bvh.js';
import { MESH_FLOATS, NO_BASE, buildLitMesh, type LitMesh, type MeshInput, type NumberBase } from './mesh-geometry.js';
import { PARTS_PER_ROW, PART_TEXELS } from './parts.js';
import { NODES_PER_ROW, SOFT_PER_ROW, SOFT_TEXELS, TRIS_PER_ROW } from './shaders.js';

export interface StillBlock {
  mesh: LitMesh;
  tree: CasterTree;
}

/** The blocks as one. The tables end with a full row. */
export interface StillWhole {
  /** Triangles, then lines, then points, as in LitMesh. */
  vertices: Float32Array;
  counts: LitMesh['counts'];
  table: Float32Array;
  soft: Float32Array;
  nodes: Float32Array;
  tris: Float32Array;
  /** Real triangles among `tris`. */
  triCount: number;
  lowest: number;
  /** Where what moves is numbered on from. */
  base: NumberBase;
}

/** `input.frame` has to be the scene's own. */
export function buildStill(input: MeshInput): StillBlock {
  const mesh = buildLitMesh(input);
  return { mesh, tree: buildTree(mesh.casters, mesh.faces, mesh.casterParts) };
}

const fill = (n: number, row: number): number => Math.ceil(n / row) * row;

export function joinStill(blocks: readonly StillBlock[]): StillWhole {
  const PART = PART_TEXELS * 4, SOFT = SOFT_TEXELS * 4;
  const sum = (f: (b: StillBlock) => number): number => blocks.reduce((n, b) => n + f(b), 0);
  // A block's own backdrop (part 0) and floor (the last) are left out.
  const parts = (b: StillBlock): number => b.mesh.parts - 2;
  const counts = { triangles: sum((b) => b.mesh.counts.triangles), lines: sum((b) => b.mesh.counts.lines), points: sum((b) => b.mesh.counts.points) };
  const partRoom = fill(1 + sum(parts), PARTS_PER_ROW), softRoom = fill(sum((b) => b.mesh.report.soft), SOFT_PER_ROW);
  const planted = blocks.filter((b) => b.tree.nodeCount > 0);
  const nodeTotal = sum((b) => b.tree.nodeCount) + Math.max(0, planted.length - 1), nodeRoom = fill(nodeTotal, NODES_PER_ROW);
  const triCount = sum((b) => b.tree.triCount), triRoom = fill(triCount, TRIS_PER_ROW);
  const whole: StillWhole = {
    vertices: new Float32Array((counts.triangles * 3 + counts.lines * 2 + counts.points) * MESH_FLOATS), counts,
    table: new Float32Array(partRoom * PART), soft: new Float32Array(softRoom * SOFT),
    nodes: new Float32Array(nodeRoom * NODE_FLOATS), tris: new Float32Array(triRoom * TRI_FLOATS), triCount,
    lowest: Math.min(Infinity, ...blocks.map((b) => b.mesh.lowest)), base: NO_BASE,
  };
  const { vertices, table, soft, nodes, tris } = whole;

  const base = { parts: 0, faces: 0, groups: 0, soft: 0 };
  const at = [0, counts.triangles * 3, counts.triangles * 3 + counts.lines * 2];
  const starts = new Map<StillBlock, NumberBase>();
  for (const b of blocks) {
    const { mesh } = b, n = parts(b), from = { ...base };
    starts.set(b, from);
    table.set(mesh.table.subarray(PART, (1 + n) * PART), (1 + from.parts) * PART);
    for (let p = 1 + from.parts, o = p * PART; p <= from.parts + n; p++, o += PART) {
      if (table[o + 3]! >= 8) table[o + 3]! += 8 * from.groups;
      table[o + 15]! += from.soft;
      table[o + 16] = faceFrom(table[o + 16]!, from.faces, mesh.sea);
    }
    soft.set(mesh.soft.subarray(0, mesh.report.soft * SOFT), from.soft * SOFT);
    const { triangles, lines, points } = mesh.counts;
    let first = 0;
    [triangles * 3, lines * 2, points].forEach((many, kind) => {
      const to = at[kind]! * MESH_FLOATS;
      vertices.set(mesh.vertices.subarray(first * MESH_FLOATS, (first + many) * MESH_FLOATS), to);
      for (let i = to + 3; i < to + many * MESH_FLOATS; i += MESH_FLOATS) vertices[i]! += vertices[i]! < 0 ? -from.parts : from.parts;
      first += many;
      at[kind]! += many;
    });
    base.parts += n;
    base.faces += mesh.numbers.faces;
    base.groups += mesh.numbers.groups;
    base.soft += mesh.report.soft;
  }

  // A tree over the blocks' own trees, halved by their middles.
  let node = 0, tri = 0;
  const middle = (b: StillBlock, axis: number): number => b.tree.nodes[axis]! + b.tree.nodes[4 + axis]!;
  const plant = (some: StillBlock[]): void => {
    if (some.length === 1) {
      const { tree, mesh } = some[0]!, { faces, parts: part } = starts.get(some[0]!)!, first = node * NODE_FLOATS;
      nodes.set(tree.nodes, first);
      for (let i = first; i < first + tree.nodeCount * NODE_FLOATS; i += NODE_FLOATS) {
        nodes[i + 3]! += node;
        if (nodes[i + 7]! >= 0) nodes[i + 7]! += tri * 8;
      }
      tris.set(tree.tris, tri * TRI_FLOATS);
      for (let i = tri * TRI_FLOATS; i < (tri + tree.triCount) * TRI_FLOATS; i += TRI_FLOATS) {
        tris[i + 3] = faceFrom(tris[i + 3]!, faces, mesh.sea);
        tris[i + 7]! += part;
      }
      node += tree.nodeCount;
      tri += tree.triCount;
      return;
    }
    const o = node++ * NODE_FLOATS;
    let axis = 0, widest = -1;
    for (let a = 0; a < 3; a++) {
      nodes[o + a] = Math.min(...some.map((b) => b.tree.nodes[a]!));
      nodes[o + 4 + a] = Math.max(...some.map((b) => b.tree.nodes[4 + a]!));
      const m = some.map((b) => middle(b, a)), wide = Math.max(...m) - Math.min(...m);
      if (wide > widest) [axis, widest] = [a, wide];
    }
    nodes[o + 7] = -1;
    const sorted = [...some].sort((a, b) => middle(a, axis) - middle(b, axis)), half = some.length >> 1;
    plant(sorted.slice(0, half));
    plant(sorted.slice(half));
    nodes[o + 3] = node;
  };
  if (planted.length) plant(planted);
  for (let i = 3; i < nodeTotal * NODE_FLOATS; i += NODE_FLOATS) if (nodes[i] === nodeTotal) nodes[i] = nodeRoom;

  whole.base = { parts: partRoom, faces: base.faces, groups: base.groups, soft: softRoom };
  return whole;
}

/** Face 1 is the sea in every block, if there is one; and 0 is none. */
const faceFrom = (face: number, base: number, sea: boolean): number => (face === 0 || (sea && face === 1) ? face : face + base);

/** What moves, as it follows the blocks in the textures. */
export function treeAfter(tree: CasterTree, still: StillWhole): { nodes: Float32Array; nodeCount: number } {
  const nodes = tree.nodes.slice(), from = still.nodes.length / NODE_FLOATS, first = (still.tris.length / TRI_FLOATS) * 8;
  for (let i = 0; i < nodes.length; i += NODE_FLOATS) {
    nodes[i + 3]! += from;
    if (nodes[i + 7]! >= 0) nodes[i + 7]! += first;
  }
  return { nodes, nodeCount: from + tree.nodeCount };
}
