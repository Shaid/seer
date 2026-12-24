/**
 * `arcade.palette`: not a file of its own, a part of sheets and stages. One palette is one complete choice of colours
 * for the whole file. Its `lines` are the hardware colour lines; a cel or a map cell names a line by index.
 */
import type { Checker } from './check.js';
import type { TitleOnly } from './common.js';

/** Red, green, blue, each 0-255. */
export type Rgb = readonly [number, number, number];

export interface Palette extends TitleOnly {
  id: string;
  name?: string;
  /** Colours per line. */
  pens: number;
  /** `null` = the source game defines no colours for this line. */
  lines: (readonly Rgb[] | null)[];
  /** Line to draw with where `lines` has `null`. Without it a consumer must show the gap (e.g. magenta), not hide it. */
  fallbackLine?: number;
  /** Address in the source image. */
  source?: string;
}

/**
 * How one byte of an indexed image becomes a colour: below `base` = transparent, else `line slot = (v - base) / pens`
 * and `pen = (v - base) % pens`; pen `transparent` (if any) is not drawn.
 */
export interface PixelEncoding {
  base: number;
  pens: number;
  transparent: number | null;
}

/** `slot * pens + pen`, or -1 for a transparent pixel. */
export function decodePixel(value: number, e: PixelEncoding): number {
  const v = value - e.base;
  return v < 0 || v % e.pens === e.transparent ? -1 : v;
}

/** Colour of a pen, with the fallback line applied; `null` when the source defines none. */
export function penColour(p: Palette, line: number, pen: number): Rgb | null {
  const l = p.lines[line] ?? (p.fallbackLine === undefined ? null : p.lines[p.fallbackLine]);
  return l?.[pen] ?? null;
}

export function checkEncoding(c: Checker, v: unknown): void {
  const e = c.object(v);
  c.keys(e, ['base', 'pens', 'transparent']);
  c.integer(e, 'base', 0, 255);
  const pens = c.integer(e, 'pens', 1, 256);
  if (e.transparent !== null) c.integer(e, 'transparent', 0, pens - 1);
}

/** Returns the smallest line count of the file's palettes. */
export function checkPalettes(c: Checker, o: Record<string, unknown>, pens?: number): number {
  const ids = new Set<string>();
  let lines = Infinity;
  if (c.list(o, 'palettes').length === 0) c.fail('"palettes" must have at least one entry');
  c.each(o, 'palettes', (v) => {
    const p = c.object(v);
    c.keys(p, ['id', 'name', 'pens', 'lines', 'fallbackLine', 'source']);
    c.unique(ids, c.text(p, 'id'));
    if (p.name !== undefined) c.text(p, 'name');
    if (p.source !== undefined) c.text(p, 'source');
    const own = c.integer(p, 'pens', 1, 256);
    if (pens !== undefined && own !== pens)
      c.fail(`"pens" is ${own} but the image encoding has ${pens}`);
    c.each(p, 'lines', (line) => {
      if (line === null) return;
      if (!Array.isArray(line) || line.length !== own)
        c.fail(`a colour line must be null or ${own} colours`);
      for (const rgb of line as unknown[])
        if (
          !Array.isArray(rgb) ||
          rgb.length !== 3 ||
          !rgb.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
        )
          c.fail(`a colour must be [r, g, b] with 0-255, got ${JSON.stringify(rgb)}`);
    });
    const count = (p.lines as unknown[]).length;
    lines = Math.min(lines, count);
    if (p.fallbackLine !== undefined) {
      const f = c.integer(p, 'fallbackLine', 0, count - 1);
      if ((p.lines as unknown[])[f] === null) c.fail('"fallbackLine" names a line without colours');
    }
  });
  return lines;
}
