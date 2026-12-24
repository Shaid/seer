/** `arcade.tileset`: one indexed image of equal square tiles, shared by the stages that use it. */
import { checkHeader, headerKeys } from './common.js';
import type { Header } from './common.js';
import { checkEncoding } from './palette.js';
import type { PixelEncoding } from './palette.js';

export const TILESET_SCHEMA = 'arcade.tileset';

export interface ArcadeTileset extends Header<typeof TILESET_SCHEMA> {
  /** One byte per pixel (red channel), relative to the tileset file. */
  indexed: string;
  encoding: PixelEncoding;
  width: number;
  height: number;
  /** Edge of a tile in pixels. Tiles run left to right, top to bottom. */
  tile: number;
  columns: number;
  count: number;
  /** Hardware code of each tile. Default: tile n has code n. */
  codes?: number[];
}

/** Checks a parsed `arcade.tileset` file and returns it typed. */
export function validateTileset(v: unknown): ArcadeTileset {
  const c = checkHeader(v, TILESET_SCHEMA);
  const o = v as Record<string, unknown>;
  c.keys(
    o,
    headerKeys(['indexed', 'encoding', 'width', 'height', 'tile', 'columns', 'count', 'codes']),
  );
  c.path(o, 'indexed');
  c.at('encoding', () => checkEncoding(c, o.encoding));
  const width = c.integer(o, 'width', 1);
  const height = c.integer(o, 'height', 1);
  const tile = c.integer(o, 'tile', 1);
  const columns = c.integer(o, 'columns', 1);
  const count = c.integer(o, 'count', 1);
  if (columns * tile > width || Math.ceil(count / columns) * tile > height)
    c.fail(`${count} tiles of ${tile} px in ${columns} columns do not fit ${width}x${height}`);
  if (o.codes !== undefined) {
    c.integers(o, 'codes', count, 0, 0xffffffff);
    if (new Set(o.codes as number[]).size !== count) c.fail('"codes" has a duplicate');
  }
  return v as ArcadeTileset;
}

/** Hardware code -> index of the tile in the image. */
export function tileIndex(t: ArcadeTileset): (code: number) => number | undefined {
  if (!t.codes) return (code) => (code >= 0 && code < t.count ? code : undefined);
  const map = new Map(t.codes.map((code, i) => [code, i]));
  return (code) => map.get(code);
}
