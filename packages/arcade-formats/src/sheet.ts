/**
 * `arcade.sheet`: one actor's pictures, timing and boxes.
 *
 * Coordinates are source pixels relative to the actor's origin (its ground point): x to the right, y DOWN, as the art
 * stands in the atlas. Mirroring an actor negates x of everything: pictures, offsets, steps and boxes.
 */
import type { Checker } from './check.js';
import { checkHeader, checkPixel, checkTick, CONFIDENCES, headerKeys } from './common.js';
import type { Confidence, Header, TickRate, TitleOnly } from './common.js';
import { checkEncoding, checkPalettes } from './palette.js';
import type { Palette, PixelEncoding } from './palette.js';

export const SHEET_SCHEMA = 'arcade.sheet';

export interface Atlas {
  /** Coloured image, relative to the sheet file. */
  image: string;
  /** Id of the palette `image` is coloured with. */
  imagePalette: string;
  /** One byte per pixel (red channel), same layout as `image`. Without it only `imagePalette` can be shown. */
  indexed?: string;
  /** Required with `indexed`. */
  encoding?: PixelEncoding;
  width: number;
  height: number;
}

/** One hardware sprite of a cel, for exact board drawing. Later tiles are in the source's list order. */
export interface CelTile {
  code: number;
  /** Top-left corner relative to the actor's origin. */
  dx: number;
  dy: number;
  /** Size in hardware tiles, default 1. */
  cols?: number;
  rows?: number;
  flipX?: boolean;
  flipY?: boolean;
  /** Palette line. */
  line: number;
}

/** One picture. A frame names it by its index in `cels`. */
export interface Cel extends TitleOnly {
  x: number;
  y: number;
  w: number;
  h: number;
  /** The actor's origin inside the rectangle (may lie outside it). */
  originX: number;
  originY: number;
  /** Palette line of each line slot of the indexed image. Default: slot n = line n. */
  lines?: number[];
  tiles?: CelTile[];
  /** Address in the source image. */
  source?: string;
}

export const BOX_KINDS = [
  'hurt',
  'attack',
  'push',
  'throw',
  'throwable',
  'guard',
  'clash',
] as const;
export type BoxKind = (typeof BOX_KINDS)[number];

/** `x, y` = top-left corner. `z, d` = start and size on the depth axis, for games that have one; larger z is further away. */
export interface Box extends TitleOnly {
  kind: BoxKind;
  x: number;
  y: number;
  w: number;
  h: number;
  z?: number;
  d?: number;
}

/** Closed list. Anything else a source frame triggers stays in `ext`. */
export type FrameEvent =
  | { kind: 'sound'; cue: string }
  | { kind: 'spawn'; sheet: string; clip: string; dx: number; dy: number }
  | { kind: 'setVel' | 'addVel'; x: number; y: number }
  | { kind: 'flag'; name: string };

export interface Frame extends TitleOnly {
  /** Index in `cels`; `null` = nothing is drawn. */
  cel: number | null;
  /** The source's own count, always. 0 only together with `hold`. */
  ticks: number;
  /** The one spelling of "stays until the game code moves on". `ticks` then still has the source's stand-in number. */
  hold?: true;
  flipX?: true;
  flipY?: true;
  /** Shift of the picture on this frame, after flipping. The actor itself does not move. */
  offsetX?: number;
  offsetY?: number;
  /** Movement of the actor on this frame. */
  dx?: number;
  dy?: number;
  /** Indices in the sheet's `boxes`. */
  boxes?: number[];
  events?: FrameEvent[];
  /** Address of the frame record in the source image. */
  source?: string;
}

export type ClipEnd =
  /** Go on at frame `to`. */
  | { kind: 'loop'; to: number }
  /** Finished; the last picture stays until the game code starts another clip. */
  | { kind: 'hold' }
  /** Go on in another clip, at `frame` (default 0). */
  | { kind: 'next'; clip: string; frame?: number }
  /** The actor disappears. */
  | { kind: 'remove' }
  /** The source's ending is not decoded. Show it like `hold`. */
  | { kind: 'unknown' };

export interface Clip extends TitleOnly {
  id: string;
  /** What the clip shows ("walk"); absent while only its number is known. */
  name?: string;
  nameConfidence?: Confidence;
  /** Table or family the clip is listed under in the source, for filtering. */
  group?: string;
  /** Other numbers the source game starts this clip by. */
  aliases?: string[];
  source?: string;
  /** Empty when the source script draws nothing itself. */
  frames: Frame[];
  end: ClipEnd;
}

export interface ArcadeSheet extends Header<typeof SHEET_SCHEMA> {
  tick: TickRate;
  /** Width / height of one source pixel on the original screen. */
  pixel: { aspect: number };
  /** Way the art looks in the atlas. */
  facing?: 'left' | 'right';
  atlas: Atlas;
  /** Alternatives for the whole sheet; the first one is the default. */
  palettes: Palette[];
  cels: Cel[];
  /** Absent = not decoded yet (an empty list = known to have none). */
  boxes?: Box[];
  clips: Clip[];
}

const TEXT_ID = (c: Checker, o: Record<string, unknown>, ...keys: string[]): void => {
  for (const k of keys) if (o[k] !== undefined) c.text(o, k);
};

function checkFlips(c: Checker, o: Record<string, unknown>): void {
  if (o.flipX !== undefined) c.flag(o, 'flipX');
  if (o.flipY !== undefined) c.flag(o, 'flipY');
}

function checkEvent(c: Checker, v: unknown): void {
  const e = c.object(v);
  switch (c.oneOf(e, 'kind', ['sound', 'spawn', 'setVel', 'addVel', 'flag'])) {
    case 'sound':
      c.keys(e, ['kind', 'cue']);
      c.text(e, 'cue');
      break;
    case 'spawn':
      c.keys(e, ['kind', 'sheet', 'clip', 'dx', 'dy']);
      c.text(e, 'sheet');
      c.text(e, 'clip');
      c.number(e, 'dx');
      c.number(e, 'dy');
      break;
    case 'flag':
      c.keys(e, ['kind', 'name']);
      c.text(e, 'name');
      break;
    default:
      c.keys(e, ['kind', 'x', 'y']);
      c.number(e, 'x');
      c.number(e, 'y');
  }
}

/** Checks a parsed `arcade.sheet` file and returns it typed. Throws an `Error` that names the bad field. */
export function validateSheet(v: unknown): ArcadeSheet {
  const c = checkHeader(v, SHEET_SCHEMA);
  const o = v as Record<string, unknown>;
  c.keys(o, headerKeys(['tick', 'pixel', 'facing', 'atlas', 'palettes', 'cels', 'boxes', 'clips']));
  checkTick(c, o);
  checkPixel(c, o);
  if (o.facing !== undefined) c.oneOf(o, 'facing', ['left', 'right']);

  const atlas = c.object(o.atlas);
  let pens: number | undefined;
  let width = 0;
  let height = 0;
  c.at('atlas', () => {
    c.keys(atlas, ['image', 'imagePalette', 'indexed', 'encoding', 'width', 'height']);
    c.path(atlas, 'image');
    c.text(atlas, 'imagePalette');
    width = c.integer(atlas, 'width', 1);
    height = c.integer(atlas, 'height', 1);
    if ((atlas.indexed === undefined) !== (atlas.encoding === undefined))
      c.fail('"indexed" and "encoding" go together');
    if (atlas.indexed !== undefined) {
      c.path(atlas, 'indexed');
      c.at('encoding', () => checkEncoding(c, atlas.encoding));
      pens = (atlas.encoding as PixelEncoding).pens;
    }
  });
  const lines = checkPalettes(c, o, pens);
  if (!(o.palettes as Palette[]).some((p) => p.id === atlas.imagePalette))
    c.fail(`"atlas.imagePalette" names no palette: ${JSON.stringify(atlas.imagePalette)}`);

  c.each(o, 'cels', (v) => {
    const cel = c.object(v);
    c.keys(cel, ['x', 'y', 'w', 'h', 'originX', 'originY', 'lines', 'tiles', 'source']);
    const x = c.integer(cel, 'x', 0);
    const y = c.integer(cel, 'y', 0);
    const w = c.integer(cel, 'w', 1);
    const h = c.integer(cel, 'h', 1);
    if (x + w > width || y + h > height)
      c.fail(`rectangle ${x},${y} ${w}x${h} leaves the ${width}x${height} atlas`);
    c.integer(cel, 'originX');
    c.integer(cel, 'originY');
    if (cel.lines !== undefined)
      c.integers(cel, 'lines', c.list(cel, 'lines').length, 0, lines - 1);
    if (cel.tiles !== undefined)
      c.each(cel, 'tiles', (v) => {
        const t = c.object(v);
        c.keys(t, ['code', 'dx', 'dy', 'cols', 'rows', 'flipX', 'flipY', 'line']);
        c.integer(t, 'code', 0);
        c.integer(t, 'dx');
        c.integer(t, 'dy');
        if (t.cols !== undefined) c.integer(t, 'cols', 1);
        if (t.rows !== undefined) c.integer(t, 'rows', 1);
        checkFlips(c, t);
        c.integer(t, 'line', 0, lines - 1);
      });
    TEXT_ID(c, cel, 'source');
  });
  const cels = (o.cels as unknown[]).length;

  if (o.boxes !== undefined)
    c.each(o, 'boxes', (v) => {
      const b = c.object(v);
      c.keys(b, ['kind', 'x', 'y', 'w', 'h', 'z', 'd']);
      c.oneOf(b, 'kind', BOX_KINDS);
      c.integer(b, 'x');
      c.integer(b, 'y');
      c.integer(b, 'w', 0);
      c.integer(b, 'h', 0);
      if ((b.z === undefined) !== (b.d === undefined)) c.fail('"z" and "d" go together');
      if (b.z !== undefined) {
        c.integer(b, 'z');
        c.integer(b, 'd', 0);
      }
    });
  const boxes = o.boxes === undefined ? 0 : (o.boxes as unknown[]).length;

  const frameCounts = new Map<string, number>();
  const ids = new Set<string>();
  c.each(o, 'clips', (v) => {
    const clip = c.object(v);
    c.keys(clip, ['id', 'name', 'nameConfidence', 'group', 'aliases', 'source', 'frames', 'end']);
    c.unique(ids, c.text(clip, 'id'));
    TEXT_ID(c, clip, 'name', 'group', 'source');
    if (clip.nameConfidence !== undefined) c.oneOf(clip, 'nameConfidence', CONFIDENCES);
    if (clip.name !== undefined && clip.nameConfidence === undefined)
      c.fail('"name" needs "nameConfidence"');
    if (clip.aliases !== undefined)
      c.each(
        clip,
        'aliases',
        (a) => (typeof a === 'string' && a !== '') || c.fail('must be non-empty text'),
      );
    c.each(clip, 'frames', (v) => {
      const f = c.object(v);
      c.keys(f, [
        'cel',
        'ticks',
        'hold',
        'flipX',
        'flipY',
        'offsetX',
        'offsetY',
        'dx',
        'dy',
        'boxes',
        'events',
        'source',
      ]);
      if (f.cel !== null) c.integer(f, 'cel', 0, cels - 1);
      if (c.integer(f, 'ticks', 0) === 0 && f.hold !== true)
        c.fail('"ticks" is 0 on a frame without "hold"');
      if (f.hold !== undefined && f.hold !== true) c.fail('"hold" must be true or absent');
      checkFlips(c, f);
      for (const k of ['offsetX', 'offsetY']) if (f[k] !== undefined) c.integer(f, k);
      for (const k of ['dx', 'dy']) if (f[k] !== undefined) c.number(f, k);
      if (f.boxes !== undefined) c.integers(f, 'boxes', c.list(f, 'boxes').length, 0, boxes - 1);
      if (f.events !== undefined) c.each(f, 'events', (e) => checkEvent(c, e));
      TEXT_ID(c, f, 'source');
    });
    frameCounts.set(clip.id as string, (clip.frames as unknown[]).length);
  });
  c.each(o, 'clips', (v) => {
    const clip = v as unknown as Clip;
    c.at('end', () => {
      const e = c.object(clip.end);
      const kind = c.oneOf(e, 'kind', ['loop', 'hold', 'next', 'remove', 'unknown']);
      c.keys(
        e,
        kind === 'loop' ? ['kind', 'to'] : kind === 'next' ? ['kind', 'clip', 'frame'] : ['kind'],
      );
      if (kind === 'loop') c.integer(e, 'to', 0, clip.frames.length - 1);
      if (kind === 'next') {
        const count = frameCounts.get(c.text(e, 'clip'));
        if (count === undefined) c.fail(`"clip" names no clip: "${String(e.clip)}"`);
        if (e.frame !== undefined) c.integer(e, 'frame', 0, Math.max(0, count! - 1));
      }
    });
  });
  return v as ArcadeSheet;
}
