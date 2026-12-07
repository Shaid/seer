/**
 * PlayStation SPU ADPCM ("VAG" sample data) -- the 4-bit ADPCM format the
 * PSX SPU plays directly from sound RAM, kept unchanged on PS2 and PSP.
 *
 * Each 16-byte block:
 *
 * ```
 * +0x00  u8   lo nibble = shift (0-12; 13-15 behave as 9 on real hardware)
 *             hi nibble = prediction filter index (0-4; anything else
 *             predicts nothing, i.e. filter 0)
 * +0x01  u8   flags: bit0 loop end, bit1 loop repeat, bit2 loop start
 * +0x02  14 B 28 signed 4-bit deltas, low nibble of each byte first
 * ```
 *
 * `sample = clamp16((delta << 12 >> shift) + ((s1*k0 + s2*k1 + 32) >> 6))`
 * with `[k0, k1]` from `PSX_ADPCM_FILTER_COEFFS`. Prediction history starts at
 * zero (matching SPU voice key-on) and carries across blocks.
 *
 * This is not the CD-XA ADPCM used by STR/XA streams (different block layout
 * and sound-group interleave); see `str-xa.ts` for that container.
 *
 * Sources: psx-spx "SPU ADPCM Samples". Merged from four independently
 * written, behaviourally identical copies in the `siren` (FF8/FF9 AKAO
 * sample banks, FF8 movie audio) and `parasite` (Parasite Eve II `.spk`,
 * The 3rd Birthday PSP voice banks) projects, each verified against its
 * own game's real data.
 */

export const PSX_ADPCM_BLOCK_SIZE = 16;
export const PSX_ADPCM_SAMPLES_PER_BLOCK = 28;

/** `[k0, k1]` fixed-point (/64) prediction coefficients, indexed by filter nibble 0-4. */
export const PSX_ADPCM_FILTER_COEFFS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [60, 0],
  [115, -52],
  [98, -55],
  [122, -60],
];

export interface PsxAdpcmBlockHeader {
  /** Effective shift, already clamped (13-15 -> 9). */
  shift: number;
  /** Raw filter nibble (0-15); values above 4 decode as filter 0. */
  filter: number;
  /** Bit 0: loop end. Bit 1: loop repeat. Bit 2: loop start. */
  flags: number;
}

/** Read one block's header without decoding its samples. */
export function readPsxAdpcmBlockHeader(data: Uint8Array, offset: number): PsxAdpcmBlockHeader {
  const raw = data[offset]!;
  let shift = raw & 0x0f;
  if (shift > 12) shift = 9;
  return { shift, filter: (raw >> 4) & 0x0f, flags: data[offset + 1]! };
}

/** True if the block at `offset` has a plausible header (shift <= 12, filter <= 4, flags <= 7). */
export function isPsxAdpcmBlockShaped(data: Uint8Array, offset: number): boolean {
  if (offset + PSX_ADPCM_BLOCK_SIZE > data.length) return false;
  const shift = data[offset]! & 0x0f;
  const filter = (data[offset]! >> 4) & 0x0f;
  const flags = data[offset + 1]!;
  return shift <= 12 && filter <= 4 && flags <= 7;
}

/**
 * Walk blocks from `start` to the first one with the loop-end bit set and
 * return its exclusive end offset and whether its repeat bit is set. Returns
 * `{ end: limit, loops: false }` if no end flag occurs before `limit`.
 */
export function findPsxAdpcmSampleEnd(
  data: Uint8Array,
  start: number,
  limit: number,
): { end: number; loops: boolean } {
  for (let off = start; off + PSX_ADPCM_BLOCK_SIZE <= limit; off += PSX_ADPCM_BLOCK_SIZE) {
    const flags = data[off + 1]!;
    if (flags & 1) return { end: off + PSX_ADPCM_BLOCK_SIZE, loops: (flags & 2) !== 0 };
  }
  return { end: limit, loops: false };
}

export interface PsxAdpcmDecodeOptions {
  /** First byte to decode (default 0). */
  start?: number;
  /** Exclusive end (default `data.length`); a trailing partial block is ignored. */
  end?: number;
  /** Stop after the first block whose flags have bit 0 (loop end) set. Default false. */
  stopAtLoopEnd?: boolean;
}

export interface PsxAdpcmDecodeResult {
  pcm: Int16Array;
  /** Complete blocks decoded. */
  blocksConsumed: number;
  /** True if decoding stopped on a loop-end flag rather than at `end`. */
  stoppedOnEndFlag: boolean;
}

/** Decode a contiguous run of SPU ADPCM blocks to signed 16-bit PCM, with block accounting. */
export function decodePsxSpuAdpcmBlocks(
  data: Uint8Array,
  opts: PsxAdpcmDecodeOptions = {},
): PsxAdpcmDecodeResult {
  const start = opts.start ?? 0;
  const end = Math.min(opts.end ?? data.length, data.length);
  const blockCount = Math.max(0, Math.floor((end - start) / PSX_ADPCM_BLOCK_SIZE));
  const out = new Int16Array(blockCount * PSX_ADPCM_SAMPLES_PER_BLOCK);
  let n = 0;
  let s1 = 0;
  let s2 = 0;
  for (let block = 0; block < blockCount; block++) {
    const offset = start + block * PSX_ADPCM_BLOCK_SIZE;
    const { shift, filter, flags } = readPsxAdpcmBlockHeader(data, offset);
    const [k0, k1] = PSX_ADPCM_FILTER_COEFFS[filter] ?? PSX_ADPCM_FILTER_COEFFS[0]!;
    for (let i = 2; i < PSX_ADPCM_BLOCK_SIZE; i++) {
      const byte = data[offset + i]!;
      for (let half = 0; half < 2; half++) {
        const nibble = half === 0 ? byte & 0x0f : byte >> 4;
        const delta = (((nibble << 28) >> 28) << 12) >> shift;
        let sample = delta + ((s1 * k0 + s2 * k1 + 32) >> 6);
        if (sample > 0x7fff) sample = 0x7fff;
        else if (sample < -0x8000) sample = -0x8000;
        out[n++] = sample;
        s2 = s1;
        s1 = sample;
      }
    }
    if (opts.stopAtLoopEnd && (flags & 1) !== 0) {
      return { pcm: out.slice(0, n), blocksConsumed: block + 1, stoppedOnEndFlag: true };
    }
  }
  return { pcm: out, blocksConsumed: blockCount, stoppedOnEndFlag: false };
}

/** Decode SPU ADPCM blocks in `[start, end)` to signed 16-bit PCM. */
export function decodePsxSpuAdpcm(
  data: Uint8Array,
  start = 0,
  end = data.length,
  opts: { stopAtLoopEnd?: boolean } = {},
): Int16Array {
  return decodePsxSpuAdpcmBlocks(data, { start, end, stopAtLoopEnd: opts.stopAtLoopEnd }).pcm;
}
