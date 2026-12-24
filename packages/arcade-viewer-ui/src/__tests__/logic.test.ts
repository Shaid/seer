import { describe, expect, it } from 'vitest';
import type {
  ArcadeSheet,
  ArcadeStage,
  ArcadeTileset,
  Clip,
  Frame,
} from '@seer-project/arcade-formats';
import * as samples from '../../../arcade-formats/src/__tests__/samples.js';
import {
  advance,
  cameraRange,
  clipBounds,
  colourCel,
  HOLD_PREVIEW_TICKS,
  layerPosition,
  placeBox,
  placeCel,
  renderStage,
  START,
  stepFrame,
} from '../index.js';

// The samples are typed by the package's source, this package sees its build: same shapes, different sealed symbols.
const sheet = samples.sheet as unknown as () => ArcadeSheet;
const stage = samples.stage as unknown as () => ArcadeStage;
const tileset = samples.tileset as unknown as () => ArcadeTileset;

const clip = (ticks: number[], end: Clip['end']): Clip => ({
  id: 'c',
  frames: ticks.map((t) => ({ cel: 0, ticks: t })),
  end,
});

describe('playback', () => {
  it('shows every frame for its own ticks and loops to the right frame', () => {
    const c = clip([3, 1, 2], { kind: 'loop', to: 1 });
    const seen: number[] = [];
    let head = START;
    for (let i = 0; i < 12; i++) {
      seen.push(head.frame);
      head = advance(c, head, 1);
    }
    expect(seen).toEqual([0, 0, 0, 1, 2, 2, 1, 2, 2, 1, 2, 2]);
  });
  it('is the same in small and large steps', () => {
    const c = clip([3, 1, 2], { kind: 'loop', to: 1 });
    let head = START;
    for (let i = 0; i < 40; i++) head = advance(c, head, 0.25);
    expect(head).toEqual(advance(c, START, 10));
  });
  it('rests at the end of a clip that does not loop, then restarts', () => {
    const c = clip([2, 2], { kind: 'hold' });
    expect(advance(c, START, 2 + HOLD_PREVIEW_TICKS - 1).frame).toBe(1);
    expect(advance(c, START, 2 + HOLD_PREVIEW_TICKS).frame).toBe(0);
  });
  it('shortens a hold unless asked not to, also with count 0', () => {
    const c = clip([250, 5], { kind: 'loop', to: 0 });
    c.frames[0]!.hold = true;
    expect(advance(c, START, HOLD_PREVIEW_TICKS).frame).toBe(1);
    expect(advance(c, START, HOLD_PREVIEW_TICKS, true).frame).toBe(0);
    c.frames[0]!.ticks = 0;
    expect(advance(c, START, HOLD_PREVIEW_TICKS, true).frame).toBe(1);
  });
  it('steps around both ends and survives an empty clip', () => {
    const c = clip([1, 1, 1], { kind: 'hold' });
    expect([stepFrame(c, 2, 1), stepFrame(c, 0, -1)]).toEqual([0, 2]);
    expect(advance(clip([], { kind: 'unknown' }), START, 5)).toEqual(START);
  });
});

describe('placing', () => {
  const cel = { x: 0, y: 0, w: 32, h: 40, originX: 10, originY: 38 };
  const f = (more: Partial<Frame>): Frame => ({ cel: 0, ticks: 1, ...more });
  it('keeps the origin fixed under every flip', () => {
    expect(placeCel(cel, f({}), false)).toMatchObject({ left: -10, top: -38, mirrorX: false });
    expect(placeCel(cel, f({}), true)).toMatchObject({ left: -22, top: -38, mirrorX: true });
    expect(placeCel(cel, f({ flipX: true }), true)).toMatchObject({ left: -10, mirrorX: false });
    expect(placeCel(cel, f({ flipY: true, offsetY: -84 }), false)).toMatchObject({
      top: 38 - 40 - 84,
      mirrorY: true,
    });
    expect(placeCel(cel, f({ offsetX: 5 }), true).left).toBe(-27);
  });
  it('turns boxes with the actor and includes them in the bounds', () => {
    const b = { kind: 'attack', x: 8, y: -20, w: 20, h: 8 } as const;
    expect(placeBox(b, false).left).toBe(8);
    expect(placeBox(b, true)).toEqual({ left: -28, top: -20, width: 20, height: 8 });
    const s = sheet();
    expect(clipBounds(s, s.clips[1]!).left).toBe(-28);
  });
  it('colours through the line list of the cel', () => {
    const s = sheet();
    const px = colourCel(
      new Uint8Array([0, 1, 2, 3]),
      4,
      s.atlas.encoding!,
      { ...s.cels[0]!, w: 4, h: 1, lines: [1, 0] },
      s.palettes[1]!,
    );
    expect([...px]).toEqual([0, 0, 0, 0, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255]);
  });
});

describe('stage', () => {
  const t = tileset();
  // Tile 0: pen 0 everywhere but one transparent corner. Tile 1: left half pen 0, right half transparent.
  const indices = new Uint8Array(32 * 16);
  indices[0] = 1;
  for (let y = 0; y < 16; y++) for (let x = 24; x < 32; x++) indices[y * 32 + x] = 1;
  const pixels = {
    tilesets: new Map([['main', { tileset: t, indices }]]),
    images: new Map([['sky', new Uint8Array(64 * 32 * 4).fill(200)]]),
  };
  const view = { camera: { x: 0, y: 0 }, palette: 0, hidden: new Set<string>() };
  const at = (px: Uint8ClampedArray, x: number, y: number): number[] => [
    ...px.subarray((y * 32 + x) * 4, (y * 32 + x) * 4 + 3),
  ];

  it('draws back to front with flips, lines and transparent pens', () => {
    const px = renderStage(stage(), pixels, view);
    expect(at(px, 0, 0)).toEqual([200, 200, 200]);
    expect(at(px, 1, 0)).toEqual([0, 0, 0]);
    expect(at(px, 20, 5)).toEqual([200, 200, 200]);
    expect(at(px, 15, 20)).toEqual([255, 0, 0]);
    expect(at(px, 0, 20)).toEqual([200, 200, 200]);
    expect(at(px, 16, 31)).toEqual([200, 200, 200]);
    expect(at(renderStage(stage(), pixels, { ...view, hidden: new Set(['sky']) }), 0, 0)).toEqual([
      0, 0, 0,
    ]);
  });
  it('moves layers by their ratio, rounded down', () => {
    const s = stage();
    expect(layerPosition(s, s.layers[0]!, { x: 5, y: 9 })).toEqual({ x: 2, y: 0 });
    expect(layerPosition(s, s.layers[0]!, { x: -1, y: 0 })).toEqual({ x: -1, y: 0 });
  });
  it('limits the camera to the clamp and to the layer', () => {
    const s = stage();
    s.camera.clamp = { minX: 0, maxX: 32752, minY: 0, maxY: 0 };
    expect(cameraRange(s, () => 16)).toEqual({ minX: 0, maxX: 0, minY: 0, maxY: 0 });
    delete s.camera.clamp;
    (s.layers[1] as { wrapX?: true }).wrapX = true;
    expect(cameraRange(s, () => 16).maxX).toBe(31);
  });
  it('shows a tile that is missing from the tileset instead of hiding it', () => {
    const s = stage();
    (s.layers[1] as { codes: number[] }).codes[0] = 77;
    expect(at(renderStage(s, pixels, view), 3, 3)).toEqual([255, 0, 255]);
  });
});
