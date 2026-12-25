/**
 * Lit mode for triangle meshes: from loose triangles to what the lit passes read.
 *
 * A **part** is what the picture's part numbers name: all triangles of one colour in one plane, or one
 * triangle alone if it has smooth normals or colours that vary across it. Everything is moved to the
 * model's own scale first (its middle at 0, its radius 1), so nothing after this depends on how
 * large a game's numbers are.
 *
 * Coplanar details (a window on a wall) are the hard part: with a depth test, two faces in one plane flicker.
 * So all triangles of a plane share one plane equation, from which the shader computes their depth: the depths
 * are then equal to the bit, and the one drawn last wins. Triangles are ordered by `layer` (the
 * exporters' _LAYER attribute, higher on top), then by the area of the connected piece they
 * belong to, larger first: a detail is smaller than what it lies on.
 */
import { KIND_FLAT, KIND_FLOOR, KIND_SOFT, KIND_UNLIT, PARTS_PER_ROW, PART_TEXELS } from './parts.js';
import { SOFT_PER_ROW, SOFT_TEXELS } from './shaders.js';

export interface MeshInput {
  /** Nine numbers a triangle, wound anticlockwise seen from its front. */
  positions: Float32Array;
  /** Nine a triangle, or none: the file's normals. */
  normals?: Float32Array | null;
  /** Nine a triangle: linear reflectance at each corner. */
  colours: Float32Array;
  /** One a triangle: 0 lit, 1 gives off its own colour. */
  emissive: Float32Array;
  /** One a triangle: higher is drawn over lower in the same plane. */
  layers: Float32Array;
  /** One a triangle: 1 if only its front is to be seen. */
  oneSided: Uint8Array;
  /** One a triangle: the radius of the object it is in, which its corners are accurate to a small part of. Default: the whole model's. */
  sizes?: Float32Array | null;
  /** One a triangle: 0, or 1 + the number of the card (`cards`) it is on. */
  onCard?: Uint16Array | null;
  /** Three numbers a card: a point of the upright axis it turns about, to face the camera. */
  cards?: Float32Array | null;
  /** Height of a sea that everything in the model lies over, even in one plane with it. */
  sea?: number | null;
  /** Six numbers a segment, and its linear colour. */
  lines: Float32Array;
  lineColours: Float32Array;
  /** Three numbers a point, and its linear colour. */
  points: Float32Array;
  pointColours: Float32Array;
  /** One a point: 1 if it is a star, which depth of field leaves sharp. */
  stars?: Uint8Array | null;
  /** One a triangle: 1 if it is not drawn, but casts its shadow (a face the game leaves out from here). */
  unseen?: Uint8Array | null;
  /** The middle and scale to use, for a scene whose parts move about: its own would change with them, and the light's reach too. */
  frame?: { centre: readonly [number, number, number]; scale: number } | null;
}

/** What the numbers of parts, faces, groups and soft triangles start after, where others come first (still.ts). */
export interface NumberBase {
  parts: number;
  faces: number;
  groups: number;
  soft: number;
}
export const NO_BASE: NumberBase = { parts: 0, faces: 0, groups: 0, soft: 0 };

export interface LitMesh {
  /** Of the file's coordinates: a point p is (p − centre) · scale here. */
  centre: readonly [number, number, number];
  scale: number;
  /** The lowest height, in the model's scale. */
  lowest: number;
  /** Rows of the surface table (parts.ts). */
  table: Float32Array;
  parts: number;
  soft: Float32Array;
  /** MESH_FLOATS a vertex: position, part number (negative: seen from the front only). Triangles in drawing order, lines, points. */
  vertices: Float32Array;
  counts: { triangles: number; lines: number; points: number };
  casters: Float32Array;
  /** Per caster, the number of the face it belongs to (the table's texel 4). */
  faces: Float32Array;
  /** Per caster, its part. */
  casterParts: Float32Array;
  /** Whether the floor is the model's own sea. */
  sea: boolean;
  /** Triangles and parts of the cards, for `turnCards`; they are at rest here, with their x axis to the right. */
  cards: { triangles: { at: number; pivot: Vec3 }[]; parts: { part: number; pivot: Vec3 }[] } | null;
  report: { triangles: number; planes: number; soft: number; dropped: number };
  /** How many faces and groups it has numbered, and what its numbers start after (`table` has its own rows only). */
  numbers: { faces: number; groups: number };
  base: NumberBase;
}

type Vec3 = readonly [number, number, number];

export const MESH_FLOATS = 4;
/** How far a corner may be off a plane it shares, in model radii; and if a layer says it belongs there. */
const FLAT = 1e-4;
const FLAT_LAYERED = 6e-3;
/** Cosines: planes to share; normals that differ enough to be smooth, and too much to be believed; a crease. */
const SAME_WAY = Math.cos((1.5 * Math.PI) / 180);
const SMOOTH_FROM = Math.cos((2 * Math.PI) / 180);
const SMOOTH_TO = Math.cos((50 * Math.PI) / 180);
const CREASE = Math.cos((28 * Math.PI) / 180);

/** Options for looking into the coplanar rule (checks). */
export interface MeshOptions {
  /** Draw triangles in the file's order: no layers, no areas. */
  unordered?: boolean;
  base?: NumberBase;
  /** The lowest height of what is there besides. */
  lowest?: number;
}

/** Numbers for points on a fine grid, in the order they are first met. */
class Corners {
  size = 0;
  private readonly slots: Int32Array;
  private readonly at: Int32Array;
  private readonly mask: number;
  constructor(most: number) {
    const n = 2 ** Math.ceil(Math.log2(most * 2 + 16));
    this.slots = new Int32Array(n).fill(-1);
    this.at = new Int32Array(most * 3);
    this.mask = n - 1;
  }
  id(x: number, y: number, z: number): number {
    let h = Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791);
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
    for (let i = (h ^ (h >>> 13)) & this.mask; ; i = (i + 1) & this.mask) {
      const k = this.slots[i]!;
      if (k < 0) {
        this.slots[i] = this.size;
        this.at.set([x, y, z], this.size * 3);
        return this.size++;
      }
      if (this.at[k * 3] === x && this.at[k * 3 + 1] === y && this.at[k * 3 + 2] === z) return k;
    }
  }
}

class Union {
  private readonly up: Int32Array;
  constructor(n: number) {
    this.up = Int32Array.from({ length: n }, (_, i) => i);
  }
  find(i: number): number {
    while (this.up[i] !== i) i = this.up[i] = this.up[this.up[i]!]!;
    return i;
  }
  join(a: number, b: number): void {
    this.up[this.find(a)] = this.find(b);
  }
}

export function buildLitMesh(m: MeshInput, options: MeshOptions = {}): LitMesh {
  const { centre, scale, lowest: own } = frameOf([m]), under = Math.min(own, options.lowest ?? Infinity), bottom = Number.isFinite(under) ? under : 0;
  const base = options.base ?? NO_BASE;
  const sea = m.sea ?? null, lowest = sea === null ? bottom : (sea - centre[1]) * scale;
  const card = (t: number) => m.onCard?.[t] ?? 0;
  const total = m.positions.length / 9;
  const P = new Float32Array(m.positions.length);
  for (let i = 0; i < P.length; i++) P[i] = (m.positions[i]! - centre[i % 3]!) * scale;

  // Normals and areas; triangles of no area draw nothing.
  const N = new Float32Array(total * 3), area = new Float32Array(total);
  const live: number[] = [];
  for (let t = 0; t < total; t++) {
    const o = t * 9;
    const ax = P[o + 3]! - P[o]!, ay = P[o + 4]! - P[o + 1]!, az = P[o + 5]! - P[o + 2]!;
    const bx = P[o + 6]! - P[o]!, by = P[o + 7]! - P[o + 1]!, bz = P[o + 8]! - P[o + 2]!;
    const x = ay * bz - az * by, y = az * bx - ax * bz, z = ax * by - ay * bx, l = Math.hypot(x, y, z);
    const longest = Math.max(ax * ax + ay * ay + az * az, bx * bx + by * by + bz * bz);
    if (!(l > 1e-6 * longest) || !(l > 1e-13)) continue;
    N[t * 3] = x / l;
    N[t * 3 + 1] = y / l;
    N[t * 3 + 2] = z / l;
    area[t] = l / 2;
    live.push(t);
  }

  const isSoft = new Uint8Array(total);
  let softCount = 0;
  for (const t of live) if (varies(m.colours, t) || curved(m.normals, N, t)) {
    isSoft[t] = 1;
    softCount++;
  }

  // Planes, from the largest triangle down, so that each is set by the one that knows it best.
  const flat = live.filter((t) => !isSoft[t]).sort((a, b) => area[b]! - area[a]! || a - b);
  const planeOf = new Int32Array(total).fill(-1);
  const planes: number[] = []; // n, d
  // By a number made of the cell's four: two cells that share one only cost a few more comparisons.
  /** Which card a plane is on: a card turns, so it shares its plane with nothing else. */
  const planeCard: number[] = [];
  const cells = new Map<number, number[]>();
  const cellKey = (a: number, b: number, c: number, d: number) => (Math.imul(a, 73856093) ^ Math.imul(b, 19349663) ^ Math.imul(c, 83492791) ^ Math.imul(d, 49979687)) >>> 0;
  const quick = new Map<number, number>();
  const offPlane = (t: number, q: number) => {
    let most = 0;
    for (let k = 0; k < 3; k++) {
      const o = t * 9 + k * 3;
      most = Math.max(most, Math.abs(P[o]! * planes[q * 4]! + P[o + 1]! * planes[q * 4 + 1]! + P[o + 2]! * planes[q * 4 + 2]! - planes[q * 4 + 3]!));
    }
    return most;
  };
  const NCELL = 16, DCELL = 40;
  if (sea !== null) {
    planes.push(0, 1, 0, lowest);
    planeCard.push(0);
    cells.set(cellKey(0, NCELL, 0, Math.floor(lowest * DCELL)), [0]);
  }
  for (const t of flat) {
    let nx = N[t * 3]!, ny = N[t * 3 + 1]!, nz = N[t * 3 + 2]!;
    // One way round for both sides of a sheet.
    if (nx < -1e-3 || (Math.abs(nx) <= 1e-3 && (ny < -1e-3 || (Math.abs(ny) <= 1e-3 && nz < 0)))) [nx, ny, nz] = [-nx, -ny, -nz];
    const o = t * 9;
    const d = nx * P[o]! + ny * P[o + 1]! + nz * P[o + 2]!;
    const a0 = nx * NCELL, a1 = ny * NCELL, a2 = nz * NCELL, a3 = d * DCELL;
    const b0 = Math.floor(a0 - 0.5), b1 = Math.floor(a1 - 0.5), b2 = Math.floor(a2 - 0.5), b3 = Math.floor(a3 - 0.5);
    // Most triangles lie in a plane that one of nearly the same numbers has found already.
    const fine = cellKey(Math.round(nx * 2000), Math.round(ny * 2000), Math.round(nz * 2000), Math.round(d * 20000));
    const size = m.sizes ? m.sizes[t]! * scale : 1, own = card(t);
    const known = m.layers[t] === 0 && !own ? quick.get(fine) : undefined;
    let found = known !== undefined && Math.abs(nx * planes[known * 4]! + ny * planes[known * 4 + 1]! + nz * planes[known * 4 + 2]!) > SAME_WAY && offPlane(t, known) < (FLAT / 2) * size ? known : -1;
    let best = Infinity;
    for (let c = 0; c < 16 && found !== known; c++) {
      const list = cells.get(cellKey(b0 + (c & 1), b1 + ((c >> 1) & 1), b2 + ((c >> 2) & 1), b3 + (c >> 3)));
      if (list) for (const q of list) {
        if (planeCard[q] !== own) continue;
        if (Math.abs(nx * planes[q * 4]! + ny * planes[q * 4 + 1]! + nz * planes[q * 4 + 2]!) < SAME_WAY) continue;
        const off = offPlane(t, q);
        if (off < (m.layers[t] !== 0 ? FLAT_LAYERED : FLAT) * size && off < best) {
          best = off;
          found = q;
        }
      }
    }
    if (found < 0) {
      found = planes.length / 4;
      planes.push(nx, ny, nz, d);
      planeCard.push(own);
      const key = cellKey(Math.floor(a0), Math.floor(a1), Math.floor(a2), Math.floor(a3));
      const list = cells.get(key);
      if (list) list.push(found);
      else cells.set(key, [found]);
    }
    planeOf[t] = found;
    if (known === undefined && !own) quick.set(fine, found);
  }
  const planeCount = planes.length / 4;
  const faceNumber = (n: number) => (sea !== null && n === 1 ? 1 : n + base.faces);

  // Corners that coincide, for telling what is joined to what.
  const corner = new Int32Array(total * 3);
  const seen = new Corners(live.length * 3);
  for (const t of live) for (let k = 0; k < 3; k++) {
    const o = t * 9 + k * 3;
    corner[t * 3 + k] = seen.id(Math.round(P[o]! * 1e5), Math.round(P[o + 1]! * 1e5), Math.round(P[o + 2]! * 1e5));
  }

  // Parts, connected pieces, and groups of surfaces that share their shadows' noise filter.
  const partKey = new Map<number, number>();
  const kinds = new Map<string, number>();
  let lastKind = '', kind = 0;
  const partOf = new Int32Array(total);
  const partFirst: number[] = [-1]; // a triangle of each part; part 0 is the backdrop
  const pieces = new Union(total);
  const pieceAt = new Map<number, number>();
  const groups = new Union(planeCount + total);
  const groupOf = (t: number) => (isSoft[t] ? planeCount + t : planeOf[t]!);
  const edges = new Map<number, number>();
  const corners = seen.size;
  for (const t of live) {
    const c = t * 9;
    const look = `${m.colours[c]},${m.colours[c + 1]},${m.colours[c + 2]},${m.emissive[t]},${m.layers[t]},${m.oneSided[t]}`;
    if (look !== lastKind) {
      lastKind = look;
      if (!kinds.has(look)) kinds.set(look, kinds.size);
      kind = kinds.get(look)!;
    }
    const key = isSoft[t] ? -1 - t : kind * (planeCount + 1) + planeOf[t]!;
    let part = partKey.get(key);
    if (part === undefined) {
      partKey.set(key, (part = partFirst.length));
      partFirst.push(t);
    }
    partOf[t] = part;
    for (let k = 0; k < 3; k++) {
      const a = corner[t * 3 + k]!, b = corner[t * 3 + ((k + 1) % 3)]!;
      const spot = part * corners + a, there = pieceAt.get(spot);
      if (there === undefined) pieceAt.set(spot, t);
      else pieces.join(t, there);
      const e = Math.min(a, b) * corners + Math.max(a, b), other = edges.get(e);
      if (other === undefined) edges.set(e, t);
      else if (Math.abs(N[t * 3]! * N[other * 3]! + N[t * 3 + 1]! * N[other * 3 + 1]! + N[t * 3 + 2]! * N[other * 3 + 2]!) > CREASE) groups.join(groupOf(t), groupOf(other));
    }
  }
  const pieceArea = new Float64Array(total);
  for (const t of live) pieceArea[pieces.find(t)]! += area[t]!;

  const order = live.slice();
  if (!options.unordered) order.sort((a, b) => m.layers[a]! - m.layers[b]! || pieceArea[pieces.find(b)]! - pieceArea[pieces.find(a)]! || a - b);

  // Unseen faces go last: they are among the casters and not among what is drawn.
  const unseen = (t: number) => m.unseen?.[t] ?? 0;
  if (m.unseen) order.sort((a, b) => unseen(a) - unseen(b));
  const shown = m.unseen ? order.filter((t) => !unseen(t)).length : order.length;

  // The table: the backdrop, the triangles' parts, the lines' and points' colours, and the floor last.
  const flatColours = new Map<string, number>();
  const unlit: number[] = [];
  const starParts = new Set<number>();
  const unlitPart = (c: Float32Array, i: number, star = 0) => {
    const key = `${star},${c[i * 3]},${c[i * 3 + 1]},${c[i * 3 + 2]}`;
    let part = flatColours.get(key);
    if (part === undefined) {
      flatColours.set(key, (part = partFirst.length + flatColours.size));
      unlit.push(c[i * 3]!, c[i * 3 + 1]!, c[i * 3 + 2]!);
      if (star) starParts.add(part);
    }
    return part;
  };
  const lineCount = m.lines.length / 6, pointCount = m.points.length / 3;
  const linePart = Array.from({ length: lineCount }, (_, i) => unlitPart(m.lineColours, i));
  const pointPart = Array.from({ length: pointCount }, (_, i) => unlitPart(m.pointColours, i, m.stars?.[i]));
  const parts = partFirst.length + flatColours.size + 1;
  const table = new Float32Array(Math.ceil(parts / PARTS_PER_ROW) * PARTS_PER_ROW * PART_TEXELS * 4);
  const soft = new Float32Array(Math.max(1, Math.ceil(softCount / SOFT_PER_ROW)) * SOFT_PER_ROW * SOFT_TEXELS * 4);
  const groupNumber = new Map<number, number>();
  const numberOf = (g: number) => {
    let n = groupNumber.get(g);
    if (n === undefined) groupNumber.set(g, (n = groupNumber.size + 1));
    return n;
  };
  let softAt = 0;
  for (let part = 1; part < partFirst.length; part++) {
    const t = partFirst[part]!, o = part * PART_TEXELS * 4;
    const group = base.groups + numberOf(groups.find(groupOf(t)));
    const e = m.emissive[t]!;
    if (isSoft[t]) {
      const n = [N[t * 3]!, N[t * 3 + 1]!, N[t * 3 + 2]!] as const;
      table.set(n, o);
      table[o + 3] = KIND_SOFT + 8 * group;
      table[o + 7] = n[0] * P[t * 9]! + n[1] * P[t * 9 + 1]! + n[2] * P[t * 9 + 2]!;
      table.fill(1, o + 8, o + 11);
      table[o + 15] = base.soft + softAt;
      const rise = writeSoft(soft, softAt++, m, P, N, t);
      table[o + 17] = rise;
      for (let k = 0; k < 3; k++) table[o + 12 + k] = (m.colours[t * 9 + k]! + m.colours[t * 9 + 3 + k]! + m.colours[t * 9 + 6 + k]!) / 3;
    } else {
      const q = planeOf[t]! * 4;
      table.set([planes[q]!, planes[q + 1]!, planes[q + 2]!, KIND_FLAT + 8 * group], o);
      table[o + 7] = planes[q + 3]!;
      for (let k = 0; k < 3; k++) table[o + 8 + k] = table[o + 12 + k] = m.colours[t * 9 + k]!;
    }
    table[o + 11] = e;
    table[o + 16] = faceNumber(isSoft[t] ? planeCount + t + 1 : planeOf[t]! + 1);
  }
  for (let i = 0; i < flatColours.size; i++) {
    const o = (partFirst.length + i) * PART_TEXELS * 4;
    table[o] = starParts.has(partFirst.length + i) ? 1 : 0;
    table[o + 3] = KIND_UNLIT;
    table.set(unlit.slice(i * 3, i * 3 + 3), o + 8);
    table.set(unlit.slice(i * 3, i * 3 + 3), o + 12);
  }
  // The floor, level and just under the lowest point. Its colour is set when it is drawn.
  const o = (parts - 1) * PART_TEXELS * 4;
  table.set([0, 1, 0, KIND_FLOOR + 8 * (base.groups + groupNumber.size + 1)], o);
  table[o + 7] = lowest;
  table[o + 16] = faceNumber(sea === null ? planeCount + total + 1 : 1);

  const vertices = new Float32Array((shown * 3 + lineCount * 2 + pointCount) * MESH_FLOATS);
  let v = 0;
  const put = (from: Float32Array, at: number, part: number, moved: boolean) => {
    for (let k = 0; k < 3; k++) vertices[v++] = moved ? from[at + k]! : (from[at + k]! - centre[k]!) * scale;
    vertices[v++] = part < 0 ? part - base.parts : part + base.parts;
  };
  const casters = new Float32Array(order.length * 9), faces = new Float32Array(order.length), casterParts = new Float32Array(order.length);
  order.forEach((t, i) => {
    if (i < shown) for (let k = 0; k < 3; k++) put(P, t * 9 + k * 3, m.oneSided[t] ? -partOf[t]! : partOf[t]!, true);
    casters.set(P.subarray(t * 9, t * 9 + 9), i * 9);
    faces[i] = faceNumber(isSoft[t] ? planeCount + t + 1 : planeOf[t]! + 1);
    casterParts[i] = base.parts + partOf[t]!;
  });
  for (let i = 0; i < lineCount; i++) for (let k = 0; k < 2; k++) put(m.lines, i * 6 + k * 3, linePart[i]!, false);
  for (let i = 0; i < pointCount; i++) put(m.points, i * 3, pointPart[i]!, false);

  let cards: LitMesh['cards'] = null;
  if (m.cards?.length) {
    const pivot = (n: number) => [0, 1, 2].map((k) => (m.cards![(n - 1) * 3 + k]! - centre[k]!) * scale) as unknown as Vec3;
    cards = { triangles: [], parts: [] };
    order.forEach((t, at) => {
      if (card(t)) cards!.triangles.push({ at, pivot: pivot(card(t)) });
    });
    for (let part = 1; part < partFirst.length; part++) if (card(partFirst[part]!)) cards.parts.push({ part, pivot: pivot(card(partFirst[part]!)) });
  }

  return {
    sea: sea !== null, cards,
    centre, scale, lowest, table, parts, soft, vertices, casters, faces, casterParts,
    base, numbers: { faces: planeCount + total + 1, groups: groupNumber.size + 1 },
    counts: { triangles: shown, lines: lineCount, points: pointCount },
    report: { triangles: order.length, planes: planeCount, soft: softCount, dropped: total - order.length },
  };
}

/** The middle and size of everything drawn. */
export function frameOf(all: readonly MeshInput[]): { centre: [number, number, number]; scale: number; lowest: number } {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const list of all.flatMap((m) => [m.positions, m.lines, m.points])) for (let i = 0; i < list.length; i++) {
    const v = list[i]!;
    if (v < lo[i % 3]!) lo[i % 3] = v;
    if (v > hi[i % 3]!) hi[i % 3] = v;
  }
  const held = all[0]?.frame;
  if (!(hi[0]! >= lo[0]!)) return { centre: held ? [...held.centre] : [0, 0, 0], scale: held?.scale ?? 1, lowest: held ? Infinity : 0 };
  const centre = [0, 1, 2].map((k) => (lo[k]! + hi[k]!) / 2) as [number, number, number];
  const radius = Math.hypot(hi[0]! - lo[0]!, hi[1]! - lo[1]!, hi[2]! - lo[2]!) / 2;
  const scale = radius > 0 ? 1 / radius : 1;
  if (held) return { centre: [...held.centre], scale: held.scale, lowest: (lo[1]! - held.centre[1]) * held.scale };
  return { centre, scale, lowest: (lo[1]! - centre[1]) * scale };
}

function varies(c: Float32Array, t: number): boolean {
  const o = t * 9;
  for (let k = 0; k < 3; k++) if (Math.abs(c[o + k]! - c[o + 3 + k]!) > 2e-3 || Math.abs(c[o + k]! - c[o + 6 + k]!) > 2e-3) return true;
  return false;
}

/** Whether the file's normals at a triangle's corners differ from its own, but not beyond belief. */
function curved(normals: Float32Array | null | undefined, N: Float32Array, t: number): boolean {
  if (!normals) return false;
  let least = 1;
  for (let k = 0; k < 3; k++) {
    const o = t * 9 + k * 3;
    const l = Math.hypot(normals[o]!, normals[o + 1]!, normals[o + 2]!);
    least = Math.min(least, l > 0 ? Math.abs(normals[o]! * N[t * 3]! + normals[o + 1]! * N[t * 3 + 1]! + normals[o + 2]! * N[t * 3 + 2]!) / l : 0);
  }
  return least < SMOOTH_FROM && least > SMOOTH_TO;
}

/** One soft triangle's texels; returns how far the surface its normals describe rises over it. */
function writeSoft(out: Float32Array, at: number, m: MeshInput, P: Float32Array, N: Float32Array, t: number): number {
  const o = at * SOFT_TEXELS * 4;
  const bent = curved(m.normals, N, t);
  let least = 1, longest = 0;
  for (let k = 0; k < 3; k++) {
    out.set(P.subarray(t * 9 + k * 3, t * 9 + k * 3 + 3), o + k * 4);
    let n = [N[t * 3]!, N[t * 3 + 1]!, N[t * 3 + 2]!];
    if (bent) {
      const given = [...m.normals!.subarray(t * 9 + k * 3, t * 9 + k * 3 + 3)], l = Math.hypot(...given);
      const cos = (given[0]! * n[0]! + given[1]! * n[1]! + given[2]! * n[2]!) / l;
      least = Math.min(least, Math.abs(cos));
      n = given.map((x) => (x / l) * (cos < 0 ? -1 : 1));
    }
    out.set(n, o + (3 + k) * 4);
    out.set(m.colours.subarray(t * 9 + k * 3, t * 9 + k * 3 + 3), o + (6 + k) * 4);
    const a = t * 9 + k * 3, b = t * 9 + ((k + 1) % 3) * 3;
    longest = Math.max(longest, Math.hypot(P[a]! - P[b]!, P[a + 1]! - P[b + 1]!, P[a + 2]! - P[b + 2]!));
  }
  // An arc over a chord of that length whose ends lean that far rises a quarter of it times the lean.
  return (longest * Math.sqrt(Math.max(0, 1 - least * least))) / 4;
}

/** How far from the model's middle a camera must stand for the whole of it to fill `fill` of the picture; in the file's units. */
export function framing(mesh: LitMesh, right: Vec3, up: Vec3, forward: Vec3, half: readonly [number, number], fill = 0.84): number {
  let most = 0;
  const { vertices: v } = mesh;
  for (let i = 0; i < v.length; i += MESH_FLOATS) {
    const x = v[i]! * right[0] + v[i + 1]! * right[1] + v[i + 2]! * right[2];
    const y = v[i]! * up[0] + v[i + 1]! * up[1] + v[i + 2]! * up[2];
    const z = v[i]! * forward[0] + v[i + 1]! * forward[1] + v[i + 2]! * forward[2];
    most = Math.max(most, Math.max(Math.abs(x) / half[0], Math.abs(y) / half[1]) / fill - z);
  }
  return Math.max(most, 0.05) / mesh.scale;
}

/** Turn the cards of a model from rest, so that their x axis points along `right` (level, of length 1). */
export function turnCards(mesh: LitMesh, right: readonly [number, number], vertices: Float32Array | null, table: Float32Array | null, casters: Float32Array | null): void {
  if (!mesh.cards) return;
  const [c, s] = right;
  const turn = (from: Float32Array, to: Float32Array, i: number, x: number, z: number) => {
    const u = from[i]! - x, w = from[i + 2]! - z;
    to[i] = x + u * c - w * s;
    to[i + 2] = z + u * s + w * c;
  };
  for (const { at, pivot } of mesh.cards.triangles) for (let k = 0; k < 3; k++) {
    if (vertices) turn(mesh.vertices, vertices, (at * 3 + k) * MESH_FLOATS, pivot[0], pivot[2]);
    if (casters) turn(mesh.casters, casters, at * 9 + k * 3, pivot[0], pivot[2]);
  }
  if (table) for (const { part, pivot } of mesh.cards.parts) {
    const o = part * PART_TEXELS * 4, from = mesh.table;
    const away = from[o + 7]! - from[o]! * pivot[0] - from[o + 2]! * pivot[2];
    turn(from, table, o, 0, 0);
    table[o + 7] = away + table[o]! * pivot[0] + table[o + 2]! * pivot[2];
  }
}
