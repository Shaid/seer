/**
 * What the client needs to know about a program file before the core runs it: hunk sizes and
 * `HUNK_SYMBOL` names for a HUNK executable (overlay nodes included), nothing for a flat image.
 */
import { readFileSync } from 'node:fs';
import { parseHunkFile, type Hunk } from '@seer-project/amiga';

export interface ImageSymbol {
  name: string;
  /** Hunk index (0 = the first CODE hunk of a SAS/C program). */
  hunk: number;
  /** Byte offset inside that hunk. */
  offset: number;
}

export interface ProgramImage {
  /** Every hunk, root and overlay, in hunk-number order. Empty for a flat image. */
  hunks: Hunk[];
  /** Loaded size of each hunk in bytes (`hunks[i].memSize`). */
  sizes: number[];
  symbols: ImageSymbol[];
  /** Initialised bytes of hunk 1 before relocation (the SAS/C jump table lives here), or empty. */
  data: Uint8Array;
}

const EMPTY: ProgramImage = { hunks: [], sizes: [], symbols: [], data: new Uint8Array(0) };

/** Reads a HUNK executable's layout and symbols; a flat image (`flat: true`) has none. */
export function readProgramImage(path: string, flat = false): ProgramImage {
  if (flat) return EMPTY;
  const bytes = new Uint8Array(readFileSync(path));
  const hunks = parseHunkFile(bytes);
  const symbols = hunks.flatMap((h) =>
    h.symbols.map((s) => ({ name: s.name, hunk: h.index, offset: s.value })),
  );
  const h1 = hunks[1];
  const data =
    h1 && h1.type === 'DATA' && h1.fileOffset !== null
      ? bytes.subarray(h1.fileOffset, h1.fileOffset + h1.size)
      : new Uint8Array(0);
  return { hunks, sizes: hunks.map((h) => h.memSize), symbols, data };
}
