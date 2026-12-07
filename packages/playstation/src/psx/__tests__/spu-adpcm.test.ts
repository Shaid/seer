import { describe, it, expect } from 'vitest';
import {
  decodePsxSpuAdpcm,
  decodePsxSpuAdpcmBlocks,
  findPsxAdpcmSampleEnd,
  isPsxAdpcmBlockShaped,
  PSX_ADPCM_FILTER_COEFFS,
  readPsxAdpcmBlockHeader,
} from '../spu-adpcm.js';

const decodePsAdpcmBlocks = (d: Uint8Array) => decodePsxSpuAdpcmBlocks(d, { stopAtLoopEnd: true });

/** Builds one 16-byte SPU-ADPCM block: header byte (filter<<4|shift), flags, 14 payload bytes. */
function buildBlock(filter: number, shift: number, flags: number, nibbles: number[]): Buffer {
  if (nibbles.length !== 28) throw new Error('need exactly 28 nibbles (14 bytes)');
  const buf = Buffer.alloc(16);
  buf[0] = (filter << 4) | shift;
  buf[1] = flags;
  for (let i = 0; i < 14; i++) {
    const lo = nibbles[i * 2]! & 0x0f;
    const hi = nibbles[i * 2 + 1]! & 0x0f;
    buf[2 + i] = lo | (hi << 4);
  }
  return buf;
}

describe('decodePsxSpuAdpcmBlocks (stopAtLoopEnd)', () => {
  it('decodes a single silent block (filter 0, shift 0, all-zero nibbles) to all-zero PCM', () => {
    const block = buildBlock(0, 0, 0, new Array(28).fill(0));
    const { pcm, blocksConsumed, stoppedOnEndFlag } = decodePsAdpcmBlocks(block);
    expect(pcm.length).toBe(28);
    expect(Array.from(pcm)).toEqual(new Array(28).fill(0));
    expect(blocksConsumed).toBe(1);
    expect(stoppedOnEndFlag).toBe(false);
  });

  it('applies the shift as a left-shift on the raw signed nibble when filter coefficients are zero', () => {
    // filter 0 => k0=k1=0, so sample = nibble << (12 - shift), no history feedback.
    const nibbles = new Array(28).fill(0);
    nibbles[0] = 3; // +3
    nibbles[1] = 0x9; // -7 (9 - 16 = -7)
    const block = buildBlock(0, 4, 0, nibbles);
    const { pcm } = decodePsAdpcmBlocks(block);
    expect(pcm[0]).toBe(3 << (12 - 4));
    expect(pcm[1]).toBe(-7 << (12 - 4));
  });

  it('clamps shift values above 12 to 9 (matching the real SPU convention for corrupt/unused blocks)', () => {
    const nibbles = new Array(28).fill(0);
    nibbles[0] = 1;
    const highShiftBlock = buildBlock(0, 15, 0, nibbles); // low nibble of header = 15 (>12)
    const clampedBlock = buildBlock(0, 9, 0, nibbles);
    expect(decodePsAdpcmBlocks(highShiftBlock).pcm[0]).toBe(
      decodePsAdpcmBlocks(clampedBlock).pcm[0],
    );
  });

  it('treats a filter index above 4 as filter 0 (out-of-range guard)', () => {
    const nibbles = new Array(28).fill(0);
    nibbles[0] = 2;
    const outOfRange = buildBlock(7, 3, 0, nibbles); // top nibble of header byte only has 4 bits but header byte itself is (filt<<4)|shift; filt=7 overflows into the shift bits at the byte level, so build the byte directly.
    outOfRange[0] = (7 << 4) | 3; // filt=7 (masked value read back as 7 via >>4, since it's a full byte)
    const filter0 = buildBlock(0, 3, 0, nibbles);
    expect(decodePsAdpcmBlocks(outOfRange).pcm[0]).toBe(decodePsAdpcmBlocks(filter0).pcm[0]);
  });

  it('stops decoding after a block whose flags byte has bit0 set (loop-end)', () => {
    const block0 = buildBlock(0, 0, 0, new Array(28).fill(0));
    const block1 = buildBlock(0, 0, 1, new Array(28).fill(0)); // loop-end
    const block2 = buildBlock(0, 0, 0, new Array(28).fill(0));
    const stream = Buffer.concat([block0, block1, block2]);
    const { pcm, blocksConsumed, stoppedOnEndFlag } = decodePsAdpcmBlocks(stream);
    expect(blocksConsumed).toBe(2);
    expect(stoppedOnEndFlag).toBe(true);
    expect(pcm.length).toBe(56); // 2 blocks x 28 samples, not 3
  });

  it('applies predictor feedback using the real 5-entry coefficient table (filter 1)', () => {
    // Filter 1: k0=60, k1=0 => sample[n] = delta[n] + (s1*60 + 32) >> 6.
    const [k0, k1] = PSX_ADPCM_FILTER_COEFFS[1]!;
    expect([k0, k1]).toEqual([60, 0]);
    const nibbles = new Array(28).fill(0);
    nibbles[0] = 4; // s1 after sample0 = 4 << 12 = 16384
    nibbles[1] = 1;
    const block = buildBlock(1, 0, 0, nibbles);
    const { pcm } = decodePsAdpcmBlocks(block);
    const expectedSample0 = 4 << 12;
    expect(pcm[0]).toBe(expectedSample0);
    const expectedSample1 = (1 << 12) + ((expectedSample0 * 60 + 32) >> 6);
    expect(pcm[1]).toBe(expectedSample1);
  });

  it('ignores a trailing partial block (fewer than 16 bytes left)', () => {
    const block = buildBlock(0, 0, 0, new Array(28).fill(0));
    const stream = Buffer.concat([block, Buffer.from([1, 2, 3])]);
    const { pcm, blocksConsumed } = decodePsAdpcmBlocks(stream);
    expect(blocksConsumed).toBe(1);
    expect(pcm.length).toBe(28);
  });
});

describe('decodePsxSpuAdpcm (range form)', () => {
  const zero = () => buildBlock(0, 0, 0, new Array(28).fill(0));

  it('decodes through loop-end flags by default and stops on them when asked', () => {
    const stream = Buffer.concat([zero(), buildBlock(0, 0, 1, new Array(28).fill(0)), zero()]);
    expect(decodePsxSpuAdpcm(stream).length).toBe(84);
    expect(decodePsxSpuAdpcm(stream, 0, stream.length, { stopAtLoopEnd: true }).length).toBe(56);
  });

  it('honours start/end offsets and carries prediction history across blocks', () => {
    const nibbles = new Array(28).fill(0);
    nibbles[27] = 4;
    const stream = Buffer.concat([
      Buffer.alloc(5),
      buildBlock(1, 0, 0, nibbles),
      buildBlock(1, 0, 0, new Array(28).fill(0)),
    ]);
    const pcm = decodePsxSpuAdpcm(stream, 5, 5 + 32);
    expect(pcm.length).toBe(56);
    expect(pcm[27]).toBe(4 << 12);
    expect(pcm[28]).toBe(((4 << 12) * 60 + 32) >> 6);
  });

  it('clamps an end past the buffer instead of reading undefined bytes', () => {
    expect(decodePsxSpuAdpcm(zero(), 0, 64).length).toBe(28);
  });
});

describe('block helpers', () => {
  it('reads the header with the shift clamp and raw filter/flags', () => {
    const b = buildBlock(3, 14, 6, new Array(28).fill(0));
    expect(readPsxAdpcmBlockHeader(b, 0)).toEqual({ shift: 9, filter: 3, flags: 6 });
  });

  it('classifies block shape', () => {
    expect(isPsxAdpcmBlockShaped(buildBlock(4, 12, 7, new Array(28).fill(0)), 0)).toBe(true);
    expect(isPsxAdpcmBlockShaped(buildBlock(5, 0, 0, new Array(28).fill(0)), 0)).toBe(false);
    expect(isPsxAdpcmBlockShaped(buildBlock(0, 0, 8, new Array(28).fill(0)), 0)).toBe(false);
    expect(isPsxAdpcmBlockShaped(new Uint8Array(15), 0)).toBe(false);
  });

  it('finds the first loop-end block and its repeat bit', () => {
    const z = new Array(28).fill(0);
    const stream = Buffer.concat([
      buildBlock(0, 0, 0, z),
      buildBlock(0, 0, 3, z),
      buildBlock(0, 0, 1, z),
    ]);
    expect(findPsxAdpcmSampleEnd(stream, 0, stream.length)).toEqual({ end: 32, loops: true });
    expect(findPsxAdpcmSampleEnd(stream, 32, stream.length)).toEqual({ end: 48, loops: false });
    expect(findPsxAdpcmSampleEnd(stream, 0, 16)).toEqual({ end: 16, loops: false });
  });
});
