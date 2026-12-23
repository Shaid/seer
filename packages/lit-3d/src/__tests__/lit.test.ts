import { describe, expect, it } from 'vitest';
import { NODE_FLOATS, bruteOccluded, buildTree, occluded, refitTree, sphereOccluded } from '../bvh.js';
import { LIT_LEVELS, LitGovernor } from '../quality.js';

type V = [number, number, number];

function random(seed: number): () => number {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}

/** Triangles of very different sizes in a cube of side `size` round (0, 0, 2·size). */
function soup(n: number, size: number, seed: number): Float32Array {
  const r = random(seed);
  const out = new Float32Array(n * 9);
  for (let i = 0; i < n; i++) {
    const s = size * 10 ** (-0.4 - 2 * r());
    const c = [r() - 0.5, r() - 0.5, r() + 1.5].map((v) => v * size);
    for (let k = 0; k < 9; k++) out[i * 9 + k] = Math.fround(c[k % 3]! + (r() - 0.5) * s);
  }
  return out;
}

function rays(n: number, size: number, seed: number): { o: V; d: V; t: number }[] {
  const r = random(seed);
  return Array.from({ length: n }, () => {
    const d: V = [r() - 0.5, r() - 0.5, r() - 0.5];
    const l = Math.hypot(...d);
    const o: V = [(r() - 0.5) * 1.5 * size, (r() - 0.5) * 1.5 * size, (r() + 1.25) * size];
    return { o, d: [d[0] / l, d[1] / l, d[2] / l], t: r() < 0.5 ? Infinity : r() * size };
  });
}

function disagreements(casters: Float32Array, tree = buildTree(casters), size = 1000): { wrong: number; hits: number } {
  let wrong = 0, hits = 0;
  for (const { o, d, t } of rays(4000, size, 99)) {
    const b = bruteOccluded(tree, o, d, t);
    if (b) hits++;
    if (occluded(tree, o, d, t) !== b) wrong++;
  }
  return { wrong, hits };
}

describe('caster tree', () => {
  it.each([[1, 1], [7, 1000], [800, 1000], [3000, 1e6]])('agrees with testing every triangle (%i triangles, size %d)', (n, size) => {
    const c = soup(n, size, n);
    const { wrong, hits } = disagreements(c, buildTree(c), size);
    expect(wrong).toBe(0);
    if (n > 100) expect(hits).toBeGreaterThan(400);
  });

  it('holds every triangle once, and skips lead forwards', () => {
    const tree = buildTree(soup(500, 1000, 3));
    expect([...tree.order].sort((a, b) => a - b)).toEqual(Array.from({ length: 500 }, (_, i) => i));
    for (let i = 0; i < tree.nodeCount; i++) expect(tree.nodes[i * NODE_FLOATS + 3]).toBeGreaterThan(i);
  });

  it('is caught when one node is bad (null control)', () => {
    const c = soup(800, 1000, 800);
    const tree = buildTree(c);
    // An inner node a few levels down, its box shrunk to its low corner.
    let at = 0;
    for (let k = 0; k < 3; k++) at += NODE_FLOATS;
    for (let a = 0; a < 3; a++) tree.nodes[at + 4 + a] = tree.nodes[at + a]!;
    expect(disagreements(c, tree).wrong).toBeGreaterThan(0);
  });

  it('moves with its triangles', () => {
    const a = soup(600, 1000, 5), tree = buildTree(a);
    const b = a.map((v, i) => Math.fround(v + 40 * Math.sin(Math.floor(i / 9) + (i % 3))));
    refitTree(tree, b);
    expect(disagreements(b, tree).wrong).toBe(0);
  });

  it('lets a ray ignore the face it leaves', () => {
    const c = soup(300, 1000, 9), faces = Float32Array.from({ length: 300 }, (_, i) => 1 + (i % 7));
    const tree = buildTree(c, faces);
    let ignored = 0;
    for (const { o, d, t } of rays(2000, 1000, 5)) {
      expect(occluded(tree, o, d, t, 3)).toBe(bruteOccluded(tree, o, d, t, 3));
      if (occluded(tree, o, d, t) !== occluded(tree, o, d, t, 3)) ignored++;
    }
    expect(ignored).toBeGreaterThan(0);
  });

  it('copes with nothing, points and broken numbers', () => {
    expect(occluded(buildTree(new Float32Array(0)), [0, 0, 0], [0, 0, 1])).toBe(false);
    const same = new Float32Array(9 * 20).fill(3);
    expect(buildTree(same).triCount).toBe(0);
    const c = soup(20, 10, 1);
    c[4] = NaN;
    expect(buildTree(c).triCount).toBe(19);
    // Twenty copies of one triangle cannot be split by position.
    const copies = new Float32Array(180);
    for (let i = 0; i < 20; i++) copies.set([-1, -1, 5, 1, -1, 5, 0, 1, 5], i * 9);
    expect(occluded(buildTree(copies), [0, 0, 0], [0, 0, 1])).toBe(true);
  });
});

describe('shadow balls', () => {
  const ball = new Float32Array([0, 0, 10, 2]);
  it('block rays towards them only', () => {
    expect(sphereOccluded(ball, [0, 0, 0], [0, 0, 1])).toBe(true);
    expect(sphereOccluded(ball, [0, 0, 0], [0, 0, -1])).toBe(false);
    expect(sphereOccluded(ball, [0, 0, 0], [0, 0, 1], 7.9)).toBe(false);
    expect(sphereOccluded(ball, [0, 2.1, 0], [0, 0, 1])).toBe(false);
  });
  it('do not shadow their own surface or what is inside them', () => {
    expect(sphereOccluded(ball, [0, 0, 8], [0, 0, -1])).toBe(false);
    expect(sphereOccluded(ball, [0, 0, 11], [0, 0, -1])).toBe(false);
  });
});

describe('quality governor', () => {
  const run = (g: LitGovernor, cost: (level: number) => number, frames: number) => {
    for (let i = 0; i < frames; i++) g.gpuTime(cost(g.level));
    return g.level;
  };
  it('goes down when slow, up with time to spare, and settles', () => {
    expect(run(new LitGovernor(0), () => 200, 200)).toBe(LIT_LEVELS.length - 1);
    expect(run(new LitGovernor(4), () => 1, 1000)).toBe(0);
    // Level 2 is too dear and level 3 has time to spare: the changes must die away.
    const g = new LitGovernor(3);
    let changes = 0, last = 3;
    for (let i = 0; i < 20000; i++) {
      g.gpuTime(g.level >= 3 ? 3 : 14);
      if (g.level !== last) changes++;
      last = g.level;
    }
    expect(changes).toBeLessThan(16);
  });
});
