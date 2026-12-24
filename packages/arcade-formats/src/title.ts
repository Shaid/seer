/**
 * Reading and writing of title-only data (`ext`, `raw`). For converters and for a title's own code. Shared packages
 * must not import this module: their tests check it.
 */
import type { RawBytes, TitleExt, TitleOnly } from './common.js';

/** `{ '<title or family>': data }` as an `ext` value. */
export const sealExt = (data: Record<string, unknown>): TitleExt => data as unknown as TitleExt;

/** The part of `record.ext` that belongs to `owner`, unchecked: the caller knows its own data. */
export const openExt = <T>(record: TitleOnly, owner: string): T | undefined =>
  (record.ext as unknown as Record<string, T> | undefined)?.[owner];

export function sealRaw(hex: string): RawBytes {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex))
    throw new Error(`raw must be lower-case hex bytes, got "${hex}"`);
  return hex as unknown as RawBytes;
}

export const openRaw = (record: TitleOnly): string | undefined =>
  record.raw as unknown as string | undefined;
