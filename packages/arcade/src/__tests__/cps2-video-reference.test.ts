import { describe, it, expect } from 'vitest';
import {
  CPS2_BACKDROP_PEN,
  CPS2_SCREEN_HEIGHT as H,
  CPS2_SCREEN_WIDTH as W,
  CPS_A,
  CPS_B,
  Cps2Renderer,
  cps2BaseWord,
  cps2LayerPlan,
  cps2TilemapIndex,
  decodeCps2LayerControl,
  type Cps2BoardState,
  type Cps2Gfx,
} from '../capcom/cps2-video.js';
import { cps2ScrollBankMap, cps2SpriteCode } from '../capcom/gfx.js';

/**
 * The renderer draws tilemaps in tile runs and clips sprites up front. This
 * compares it with a reference that decides every pixel on its own, over
 * random boards. Each `Fault` breaks one rule of the reference: the
 * comparison has to notice, or the boards do not exercise that rule.
 */
type Fault = 'none' | 'flipX' | 'flipY' | 'rowScroll' | 'wrap' | 'transparent' | 'coverage' | 'parity' | 'spriteEdge' | 'spriteFlip';
const FAULTS: Fault[] = ['flipX', 'flipY', 'rowScroll', 'wrap', 'transparent', 'coverage', 'parity', 'spriteEdge', 'spriteFlip'];

function random(seed: number): (n: number) => number {
  let s = seed >>> 0;
  return (n) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return Math.floor((s / 0x100000000) * n);
  };
}

/** Tiles by code: missing, fully transparent, fully opaque, mixed, and one pixel away from fully opaque / transparent. */
function makeGfx(): Cps2Gfx {
  const cache = new Map<number, Uint8Array | null>();
  const tile = (size: number, key: number): Uint8Array | null => {
    const k = key * 64 + size;
    let t = cache.get(k);
    if (t === undefined) {
      const rnd = random(k + 1);
      const kind = rnd(8);
      t = kind === 0 ? null : new Uint8Array(size * size).map(() => (kind === 1 || kind === 4 ? 15 : kind === 2 || kind === 3 ? rnd(15) : rnd(3) ? rnd(15) : 15));
      if (t && kind === 3) t[rnd(t.length)] = 15;
      if (t && kind === 4) t[rnd(t.length)] = 7;
      cache.set(k, t);
    }
    return t;
  };
  return { tile8: (c, set) => tile(8, c * 2 + set), tile16: (c) => tile(16, c), tile32: (c) => tile(32, c) };
}

const ORDERS = [
  [0, 1, 2, 3],
  [1, 2, 3, 0],
  [3, 2, 0, 1],
  [2, 0, 3, 1],
  [3, 0, 1, 2],
];

function makeBoard(seed: number): Cps2BoardState {
  const rnd = random(seed);
  const gfxRam = new Uint16Array(0x20000);
  const cpsA = new Uint16Array(0x20);
  const cpsB = new Uint16Array(0x20);
  cpsA.set([0, 0x9100, 0x9140, 0x9180, 0x9200, 0x91c0]);
  for (let i = 0; i < 0x6000; i += 2) {
    gfxRam[cps2BaseWord(0x9100, 0x4000) + i] = rnd(64);
    gfxRam[cps2BaseWord(0x9100, 0x4000) + i + 1] = rnd(0x80);
  }
  for (let i = 0; i < 0x400; i++) gfxRam[cps2BaseWord(0x9200, 0x800) + i] = rnd(0x10000);
  for (let r = CPS_A.SCROLL1_X; r <= CPS_A.SCROLL3_Y; r++) cpsA[r] = rnd(0x10000);
  cpsA[CPS_A.ROWSCROLL_OFFS] = rnd(0x400);
  cpsA[CPS_A.VIDEOCONTROL] = 0x0e | (seed & 1);
  const o = ORDERS[seed % ORDERS.length];
  cpsB[CPS_B.LAYER_CONTROL] = (o[0] << 6) | (o[1] << 8) | (o[2] << 10) | (o[3] << 12) | (rnd(4) ? 0x0e : 2 << rnd(3));
  const objList = new Uint16Array(0x1000);
  for (let i = 0; i < 160; i++) {
    // every other sprite straddles a screen edge
    const edge = i % 2 ? rnd(4) : -1;
    const x = edge === 0 ? 64 - rnd(16) : edge === 1 ? 64 + W - rnd(16) : rnd(0x400);
    const y = edge === 2 ? 16 - rnd(16) : edge === 3 ? 16 + H - rnd(16) : rnd(0x400);
    const block = rnd(3) ? 0 : (rnd(3) << 8) | (rnd(3) << 12);
    objList.set([(rnd(8) << 13) | (x & 0x3ff), y & 0x3ff, rnd(64), block | rnd(0x100)], i * 4);
  }
  objList[160 * 4 + 1] = 0x8000;
  return { gfxRam, cpsA, cpsB, objList, objOutput: Uint16Array.of(0, 0, 0, 0, 0x40, 0x10), priCtrl: rnd(0x10000), palette: new Uint16Array(0xc00) };
}

/** Same rules as the renderer, one pixel at a time (see the module comment of `cps2-video.ts` for the sources). */
function reference(s: Cps2BoardState, gfx: Cps2Gfx, fault: Fault): Uint16Array {
  const px = new Uint16Array(W * H).fill(CPS2_BACKDROP_PEN);
  const pri = new Uint8Array(W * H);
  const lc = s.cpsB[CPS_B.LAYER_CONTROL];
  const en = decodeCps2LayerControl(lc);
  const { layers, primasks } = cps2LayerPlan(lc, s.priCtrl);
  layers.forEach((n, slot) => {
    if (n === 0 || ![en.scroll1, en.scroll2, en.scroll3][n - 1]) return;
    const layer = n as 1 | 2 | 3;
    const size = 4 << layer;
    const map = 64 * size;
    const base = cps2BaseWord(s.cpsA[layer], 0x4000);
    const other = cps2BaseWord(s.cpsA[CPS_A.OTHER_BASE], 0x800);
    for (let y = 0; y < H; y++) {
      let sx = s.cpsA[CPS_A.SCROLL1_X + 2 * (layer - 1)];
      if (layer === 2 && s.cpsA[CPS_A.VIDEOCONTROL] & 1) sx += s.gfxRam[other + ((y + 16 + s.cpsA[CPS_A.ROWSCROLL_OFFS] + (fault === 'rowScroll' ? 1 : 0)) & 0x3ff)];
      const ty = (y + 16 + s.cpsA[CPS_A.SCROLL1_Y + 2 * (layer - 1)]) % map;
      for (let x = 0; x < W; x++) {
        const tx = (x + 64 + sx) % (fault === 'wrap' ? map - size : map);
        const col = Math.floor(tx / size);
        const wi = base + 2 * cps2TilemapIndex(layer, col, Math.floor(ty / size));
        const attr = s.gfxRam[wi + 1];
        const code = cps2ScrollBankMap(s.gfxRam[wi], `scroll${layer}`);
        const pens = layer === 1 ? gfx.tile8(code, fault === 'parity' ? 0 : col & 1) : layer === 2 ? gfx.tile16(code) : gfx.tile32(code);
        const ix = attr & 0x20 && fault !== 'flipX' ? size - 1 - (tx % size) : tx % size;
        const iy = attr & 0x40 && fault !== 'flipY' ? size - 1 - (ty % size) : ty % size;
        const pen = pens ? pens[iy * size + ix] : 15;
        if (!pens || (pen === 15 && fault !== 'transparent')) continue;
        px[y * W + x] = (0x20 * layer + (attr & 0x1f)) * 16 + pen;
        if (fault !== 'coverage') pri[y * W + x] |= 1 << slot;
      }
    }
  });
  for (let i = Cps2Renderer.lastObjectWord(s.objList); i >= 0; i -= 4) {
    const [ox, oy, oc, attr] = s.objList.subarray(i, i + 4);
    const code = cps2SpriteCode(oc, oy);
    const fx = (attr & 0x20) !== 0;
    const fy = (attr & 0x40) !== 0;
    const nx = ((attr >> 8) & 15) + 1;
    const ny = ((attr >> 12) & 15) + 1;
    const rel = attr & 0x80 ? 1 : 0;
    for (let by = 0; by < ny; by++) {
      for (let bx = 0; bx < nx; bx++) {
        const down = 16 * (fy ? ny - 1 - by : by);
        const c = fx ? code + nx - 1 - bx + down : fy || !(attr & 0xff00) ? code + bx + down : (code & ~15) + ((code + bx) & 15) + down;
        const pens = gfx.tile16(c);
        if (!pens) continue;
        const left = ((ox + 16 * bx + 64 + (rel - 1) * s.objOutput[4]) & 0x3ff) - 64;
        const top = ((oy + 16 * by + 16 + (rel - 1) * s.objOutput[5]) & 0x3ff) - 16;
        for (let r = 0; r < 16; r++) {
          for (let q = 0; q < 16; q++) {
            const x = left + q;
            const y = top + r;
            if (x < (fault === 'spriteEdge' ? 1 : 0) || x >= W || y < 0 || y >= H) continue;
            const pen = pens[(fy ? 15 - r : r) * 16 + (fx && fault !== 'spriteFlip' ? 15 - q : q)];
            if (pen === 15) continue;
            const o = y * W + x;
            if (pri[o] !== 31 && !((primasks[(ox >> 13) & 7] >>> pri[o]) & 1)) px[o] = (attr & 0x1f) * 16 + pen;
            pri[o] = 31;
          }
        }
      }
    }
  }
  return px;
}

const differing = (a: Uint16Array, b: Uint16Array): number => a.reduce((n, v, i) => n + (v === b[i] ? 0 : 1), 0);

describe('Cps2Renderer against a per-pixel reference', () => {
  const gfx = makeGfx();
  const seeds = Array.from({ length: 20 }, (_, i) => i + 1);

  it('draws random boards identically: scroll, wrap, row scroll, flips, layer orders, sprite edges and priorities', () => {
    const renderer = new Cps2Renderer(gfx); // one instance: nothing may leak from frame to frame
    for (const seed of seeds) {
      const s = makeBoard(seed);
      const got = renderer.render(s).pixels;
      expect(new Set(got).size, `board ${seed} is not trivial`).toBeGreaterThan(100);
      expect(differing(got, reference(s, gfx, 'none')), `board ${seed}`).toBe(0);
    }
  });

  it.each(FAULTS)('null control: a reference with a fault in "%s" does not match', (fault) => {
    const renderer = new Cps2Renderer(gfx);
    expect(seeds.slice(0, 10).some((seed) => differing(renderer.render(makeBoard(seed)).pixels, reference(makeBoard(seed), gfx, fault)) > 0)).toBe(true);
  });
});
