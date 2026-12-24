/**
 * `arcade.stage`: a stage's layers, palettes, camera and tile changes.
 *
 * World coordinates are source pixels, x right, y down, 0,0 = top-left of each layer. `camera` positions the FIRST
 * reference layer (`camera.layer`); every layer has its own scroll rule.
 */
import type { Checker } from './check.js';
import { checkHeader, checkPixel, checkPoint, checkTick, headerKeys } from './common.js';
import type { Header, Point, TickRate, TitleOnly } from './common.js';
import { checkPalettes } from './palette.js';
import type { Palette } from './palette.js';

export const STAGE_SCHEMA = 'arcade.stage';

/** `codes` value of a cell with nothing in it. */
export const EMPTY_CELL = -1;

const LINE_MASK = 0xfff;
const FLIP_X = 0x1000;
const FLIP_Y = 0x2000;

/** One number per cell: palette line, flip x, flip y. Not the hardware's attribute word. */
export const packCell = (line: number, flipX: boolean, flipY: boolean): number =>
  line | (flipX ? FLIP_X : 0) | (flipY ? FLIP_Y : 0);

export const unpackCell = (attr: number): { line: number; flipX: boolean; flipY: boolean } => ({
  line: attr & LINE_MASK,
  flipX: (attr & FLIP_X) !== 0,
  flipY: (attr & FLIP_Y) !== 0,
});

/** Layer position = `start + floor((camera - camera.start) * ratio)`. */
export interface LayerScroll {
  start: Point;
  ratioX: number;
  ratioY: number;
  /** The game moves this layer by its own code; the ratios are a stand-in. */
  scripted?: true;
}

interface LayerBase extends TitleOnly {
  id: string;
  scroll: LayerScroll;
  /** Repeats endlessly in that direction. */
  wrapX?: true;
  wrapY?: true;
  /** Where this layer's data came from. */
  source?: string;
}

export interface GridLayer extends LayerBase {
  kind: 'grid';
  /** Id in the stage's `tilesets`. */
  tileset: string;
  cols: number;
  rows: number;
  /** Row by row: hardware tile code, or {@link EMPTY_CELL}. */
  codes: number[];
  /** Row by row: see {@link packCell}. */
  attrs: number[];
}

/** A picture that is already coloured. */
export interface ImageLayer extends LayerBase {
  kind: 'image';
  image: string;
  width: number;
  height: number;
}

export type StageLayer = GridLayer | ImageLayer;

/** A named extra grid: collision type, terrain, priority. */
export interface Plane extends TitleOnly {
  /** Layer it lies on and scrolls with. */
  layer: string;
  /** Edge of one cell in pixels. */
  cell: number;
  cols: number;
  rows: number;
  values: number[];
  /** Meaning of the values that are known. */
  names?: Record<string, string>;
}

export interface PatchCell extends TitleOnly {
  col: number;
  row: number;
  code: number;
  attr: number;
}

/** Tile changes over time or on an event. */
export interface StagePatch extends TitleOnly {
  id: string;
  layer: string;
  /** `always` = runs from the start; otherwise the name of the event or state that starts it. */
  when: string;
  /** Start again after the last step. */
  repeat: boolean;
  /** `ticks` = wait after the cells are written; 0 = none. */
  steps: { ticks: number; cells: PatchCell[] }[];
}

export interface StageCamera extends TitleOnly {
  layer: string;
  start: Point;
  /** Limits of the camera's top-left corner. */
  clamp?: { minX: number; maxX: number; minY: number; maxY: number };
  /** Named camera places: restart points, locks. */
  points?: ({ id: string } & Point)[];
}

export interface ArcadeStage extends Header<typeof STAGE_SCHEMA> {
  tick: TickRate;
  pixel: { aspect: number };
  /** Visible size of the original screen. */
  screen: { width: number; height: number };
  /** Tileset files, relative to the stage file. */
  tilesets: { id: string; src: string }[];
  /** Alternatives; the first one is the default. */
  palettes: Palette[];
  /** Shown where every layer is transparent. */
  backdrop?: readonly [number, number, number];
  /** Back to front. */
  layers: StageLayer[];
  planes?: Record<string, Plane>;
  camera: StageCamera;
  /** Walkable band in world y of the camera layer; a fighting stage has `near` = `far`. */
  floor?: { near: number; far: number };
  patches?: StagePatch[];
  music?: { cue: string; when: string }[];
}

function checkScroll(c: Checker, layer: Record<string, unknown>): void {
  c.at('scroll', () => {
    const s = c.object(layer.scroll);
    c.keys(s, ['start', 'ratioX', 'ratioY', 'scripted']);
    checkPoint(c, s, 'start');
    c.number(s, 'ratioX');
    c.number(s, 'ratioY');
    if (s.scripted !== undefined && s.scripted !== true)
      c.fail('"scripted" must be true or absent');
  });
}

/** Checks a parsed `arcade.stage` file and returns it typed. */
export function validateStage(v: unknown): ArcadeStage {
  const c = checkHeader(v, STAGE_SCHEMA);
  const o = v as Record<string, unknown>;
  c.keys(
    o,
    headerKeys([
      'tick',
      'pixel',
      'screen',
      'tilesets',
      'palettes',
      'backdrop',
      'layers',
      'planes',
      'camera',
      'floor',
      'patches',
      'music',
    ]),
  );
  checkTick(c, o);
  checkPixel(c, o);
  c.at('screen', () => {
    const s = c.object(o.screen);
    c.keys(s, ['width', 'height']);
    c.integer(s, 'width', 1);
    c.integer(s, 'height', 1);
  });
  const lines = checkPalettes(c, o);
  if (o.backdrop !== undefined) c.integers(o, 'backdrop', 3, 0, 255);
  const tilesets = new Set<string>();
  c.each(o, 'tilesets', (v) => {
    const t = c.object(v);
    c.keys(t, ['id', 'src']);
    c.unique(tilesets, c.text(t, 'id'));
    c.path(t, 'src');
  });

  const checkCell = (cell: Record<string, unknown>, code: string, attr: string): void => {
    c.integer(cell, code, EMPTY_CELL);
    if ((c.integer(cell, attr, 0, 0x3fff) & LINE_MASK) >= lines)
      c.fail(`"${attr}" names a palette line above ${lines - 1}`);
  };
  const layers = new Map<string, Record<string, unknown>>();
  if (c.list(o, 'layers').length === 0) c.fail('"layers" must have at least one entry');
  c.each(o, 'layers', (v) => {
    const l = c.object(v);
    const base = ['id', 'kind', 'scroll', 'wrapX', 'wrapY', 'source'];
    const id = c.text(l, 'id');
    if (layers.has(id)) c.fail(`duplicate id "${id}"`);
    layers.set(id, l);
    for (const k of ['wrapX', 'wrapY'])
      if (l[k] !== undefined && l[k] !== true) c.fail(`"${k}" must be true or absent`);
    if (l.source !== undefined) c.text(l, 'source');
    if (c.oneOf(l, 'kind', ['grid', 'image']) === 'image') {
      c.keys(l, [...base, 'image', 'width', 'height']);
      c.path(l, 'image');
      c.integer(l, 'width', 1);
      c.integer(l, 'height', 1);
    } else {
      c.keys(l, [...base, 'tileset', 'cols', 'rows', 'codes', 'attrs']);
      if (!tilesets.has(c.text(l, 'tileset')))
        c.fail(`"tileset" names no tileset: "${String(l.tileset)}"`);
      const cells = c.integer(l, 'cols', 1) * c.integer(l, 'rows', 1);
      c.integers(l, 'codes', cells, EMPTY_CELL, 0xffffffff);
      c.integers(l, 'attrs', cells, 0, 0x3fff);
      const bad = (l.attrs as number[]).findIndex((a) => (a & LINE_MASK) >= lines);
      if (bad >= 0) c.fail(`"attrs"[${bad}] names a palette line above ${lines - 1}`);
    }
    checkScroll(c, l);
  });
  const needLayer = (r: Record<string, unknown>): Record<string, unknown> => {
    const l = layers.get(c.text(r, 'layer'));
    if (!l) c.fail(`"layer" names no layer: "${String(r.layer)}"`);
    return l!;
  };

  if (o.planes !== undefined)
    c.at('planes', () => {
      for (const [id, v] of Object.entries(c.object(o.planes)))
        c.at(id, () => {
          const p = c.object(v);
          c.keys(p, ['layer', 'cell', 'cols', 'rows', 'values', 'names']);
          needLayer(p);
          c.integer(p, 'cell', 1);
          c.integers(
            p,
            'values',
            c.integer(p, 'cols', 1) * c.integer(p, 'rows', 1),
            -0x80000000,
            0xffffffff,
          );
          if (p.names !== undefined)
            c.at('names', () =>
              Object.keys(c.object(p.names)).forEach((k) =>
                c.text(p.names as Record<string, unknown>, k),
              ),
            );
        });
    });
  c.at('camera', () => {
    const cam = c.object(o.camera);
    c.keys(cam, ['layer', 'start', 'clamp', 'points']);
    needLayer(cam);
    checkPoint(c, cam, 'start');
    if (cam.clamp !== undefined)
      c.at('clamp', () => {
        const k = c.object(cam.clamp);
        c.keys(k, ['minX', 'maxX', 'minY', 'maxY']);
        if (
          c.integer(k, 'minX') > c.integer(k, 'maxX') ||
          c.integer(k, 'minY') > c.integer(k, 'maxY')
        )
          c.fail('a minimum is above its maximum');
      });
    if (cam.points !== undefined)
      c.each(cam, 'points', (v) => {
        const p = c.object(v);
        c.keys(p, ['id', 'x', 'y']);
        c.text(p, 'id');
        c.integer(p, 'x');
        c.integer(p, 'y');
      });
  });
  if (o.floor !== undefined)
    c.at('floor', () => {
      const f = c.object(o.floor);
      c.keys(f, ['near', 'far']);
      if (c.integer(f, 'near') < c.integer(f, 'far'))
        c.fail('"near" is above "far" (y points down)');
    });
  if (o.patches !== undefined) {
    const ids = new Set<string>();
    c.each(o, 'patches', (v) => {
      const p = c.object(v);
      c.keys(p, ['id', 'layer', 'when', 'repeat', 'steps']);
      c.unique(ids, c.text(p, 'id'));
      c.text(p, 'when');
      c.flag(p, 'repeat');
      const layer = needLayer(p);
      if (layer.kind !== 'grid') c.fail('"layer" must be a grid layer');
      c.each(p, 'steps', (v) => {
        const s = c.object(v);
        c.keys(s, ['ticks', 'cells']);
        c.integer(s, 'ticks', 0);
        c.each(s, 'cells', (v) => {
          const cell = c.object(v);
          c.keys(cell, ['col', 'row', 'code', 'attr']);
          c.integer(cell, 'col', 0, (layer.cols as number) - 1);
          c.integer(cell, 'row', 0, (layer.rows as number) - 1);
          checkCell(cell, 'code', 'attr');
        });
      });
    });
  }
  if (o.music !== undefined)
    c.each(o, 'music', (v) => {
      const m = c.object(v);
      c.keys(m, ['cue', 'when']);
      c.text(m, 'cue');
      c.text(m, 'when');
    });
  return v as ArcadeStage;
}
