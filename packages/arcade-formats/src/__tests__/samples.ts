/** Small valid files, built fresh on each call so that a test may break them. */
import type { ArcadeSheet, ArcadeStage, ArcadeTileset } from '../index.js';

const header = () => ({
  version: 1 as const,
  game: 'sample',
  platform: 'board',
  slug: 'hero',
  name: 'Hero',
  confidence: 'confirmed' as const,
  provenance: { tool: 'tools/make.ts', sources: ['data/hero.json'] },
});
const tick = () => ({ hz: 60, unit: 'one screen refresh' });
const BLACK = [0, 0, 0] as const;
const RED = [255, 0, 0] as const;

export const sheet = (): ArcadeSheet => ({
  schema: 'arcade.sheet',
  ...header(),
  tick: tick(),
  pixel: { aspect: 7 / 9 },
  facing: 'left',
  atlas: {
    image: 'atlas.png',
    imagePalette: 'p1',
    indexed: 'atlas.indexed.png',
    encoding: { base: 1, pens: 2, transparent: null },
    width: 64,
    height: 32,
  },
  palettes: [
    { id: 'p1', pens: 2, lines: [[BLACK, RED], null], fallbackLine: 0 },
    {
      id: 'p2',
      name: 'second player',
      pens: 2,
      lines: [
        [RED, BLACK],
        [RED, RED],
      ],
    },
  ],
  cels: [
    { x: 0, y: 0, w: 32, h: 32, originX: 16, originY: 31 },
    {
      x: 32,
      y: 0,
      w: 16,
      h: 32,
      originX: -2,
      originY: 31,
      lines: [1],
      tiles: [{ code: 7, dx: 2, dy: -31, rows: 2, line: 1 }],
    },
  ],
  boxes: [
    { kind: 'hurt', x: -8, y: -30, w: 16, h: 30 },
    { kind: 'attack', x: 8, y: -20, w: 20, h: 8, z: -4, d: 8 },
  ],
  clips: [
    {
      id: 'c0',
      name: 'stand',
      nameConfidence: 'probable',
      frames: [
        { cel: 0, ticks: 4, boxes: [0] },
        { cel: 1, ticks: 6 },
      ],
      end: { kind: 'loop', to: 0 },
    },
    {
      id: 'c1',
      group: 'attacks',
      frames: [
        { cel: 1, ticks: 2, boxes: [0, 1], dx: 1.5, events: [{ kind: 'sound', cue: 'swing' }] },
        { cel: null, ticks: 0, hold: true },
      ],
      end: { kind: 'next', clip: 'c0', frame: 1 },
    },
    { id: 'c2', frames: [], end: { kind: 'unknown' } },
  ],
});

export const tileset = (): ArcadeTileset => ({
  schema: 'arcade.tileset',
  ...header(),
  indexed: 'tiles.png',
  encoding: { base: 0, pens: 2, transparent: 1 },
  width: 32,
  height: 16,
  tile: 16,
  columns: 2,
  count: 2,
  codes: [5, 900],
});

export const stage = (): ArcadeStage => ({
  schema: 'arcade.stage',
  ...header(),
  tick: tick(),
  pixel: { aspect: 1 },
  screen: { width: 32, height: 32 },
  tilesets: [{ id: 'main', src: 'main.tileset.json' }],
  palettes: [
    {
      id: 'day',
      pens: 2,
      lines: [
        [BLACK, RED],
        [RED, BLACK],
      ],
    },
  ],
  layers: [
    {
      id: 'sky',
      kind: 'image',
      image: 'sky.png',
      width: 64,
      height: 32,
      wrapX: true,
      scroll: { start: { x: 0, y: 0 }, ratioX: 0.5, ratioY: 0 },
    },
    {
      id: 'ground',
      kind: 'grid',
      tileset: 'main',
      cols: 2,
      rows: 2,
      codes: [5, -1, 900, 5],
      attrs: [0, 0, 0x1001, 0x2000],
      scroll: { start: { x: 0, y: 0 }, ratioX: 1, ratioY: 1 },
    },
  ],
  planes: {
    collision: {
      layer: 'ground',
      cell: 16,
      cols: 2,
      rows: 2,
      values: [0, 0, 1, 1],
      names: { 1: 'solid' },
    },
  },
  camera: {
    layer: 'ground',
    start: { x: 0, y: 0 },
    clamp: { minX: 0, maxX: 0, minY: 0, maxY: 0 },
    points: [{ id: 'restart', x: 0, y: 0 }],
  },
  floor: { near: 30, far: 20 },
  patches: [
    {
      id: 'door',
      layer: 'ground',
      when: 'always',
      repeat: true,
      steps: [{ ticks: 10, cells: [{ col: 0, row: 0, code: 5, attr: 1 }] }],
    },
  ],
  music: [{ cue: '33', when: 'entry' }],
});
