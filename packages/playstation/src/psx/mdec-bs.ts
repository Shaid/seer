/**
 * PlayStation "BS" (bitstream) version 2 MDEC codec, decode only: VLC-coded
 * DCT coefficients -> dequantize -> IDCT -> YCbCr 4:2:0 -> RGB.
 *
 * A BS frame is an 8-byte header (`u16 mdecCodeCount/2`, `u16 magic 0x3800`,
 * `u16 quantScale`, `u16 version`) followed by a VLC stream of 16-bit
 * little-endian words read MSB-first. It is the payload STR movie sectors
 * carry frame by frame (`str-xa.ts` parses the sector headers; demux the
 * frame first) and is also stored bare on disc as still images (Parasite
 * Eve II's `INIT.BS` and its room-background chunks). Macroblocks are 16x16
 * (Cr, Cb, Y1..Y4) and are ordered **column-major**: top to bottom within a
 * column, then the next column to the right.
 *
 * Only version 2 (fixed 10-bit signed DC per block) is implemented. Version
 * 3 (differential DC through a separate Huffman table) is not.
 *
 * ## Provenance and verification
 *
 * The VLC table, quantization matrix, float IDCT and YCbCr->RGB are a port of
 * the `GabeRealB/parasite-eve-2-decomp` reference decoder
 * (`tools/peassets/bs_codec.py`, MIT, itself after jPSXdec's
 * `PsxMdecIDCT_double`). They were verified **byte-exact** against that
 * decoder on Parasite Eve II's real `INIT.BS` (0/230,400 differing RGB bytes,
 * all 300 macroblocks; the `parasite` project), and re-verified on every
 * sampled real FF8 movie frame (full macroblock complement, zero VLC
 * desyncs; the `siren` project). FF8's documented "escape-coded (run 0,
 * level 30)" quirk needs no special case: both encodings share one
 * prefix-free trie.
 *
 * ## Two back ends (`MdecPrecision`)
 *
 * - **`'float'`** (default): jPSXdec's floating-point IDCT plus textbook
 *   BT.601 YCbCr (`1.402 / -0.3437 / -0.7143 / 1.772`), truncated after
 *   clamping to [0,255]. Byte-exact against the reference decoder above.
 * - **`'hardware'`**: the MDEC ASIC's own fixed-point arithmetic.
 *   Dequantization and YCbCr->RGB follow Mednafen's MDEC core, and are
 *   byte-exact against a compiled run of Mednafen's C on real FF8 frames
 *   (0 of 67,092,480 bytes differ). The dequant rounding is confirmed against
 *   real PS1 console captures (`JaCzekanski/ps1-tests`), where Mednafen's
 *   formula beats psx-spx's published one. The IDCT follows the die/netlist
 *   analysis of the real chip (13-bit table in pass 1, 12-bit in pass 2,
 *   round-half-up output). Against a full 320x240 real-console frame
 *   (230,400 samples) it is the best of 1,004 models swept, but it is
 *   **not bit-exact**: 21.8% of samples are off, all by exactly 1 LSB. The
 *   green channel of the YCbCr step is also approximate, as Mednafen itself
 *   concedes.
 *
 * The console-oracle fixtures and the full evidence tables live in the
 * `siren` project (`tools/ff8/fixtures/mdec-console-oracle/`,
 * `docs/ff8/psx/data-structure.md` "Residual uncertainty").
 */

// ---------------------------------------------------------------------------
// Bit reader — 16-bit little-endian words, MSB-first within each word.
// ---------------------------------------------------------------------------

const BS_HEADER_SIZE = 8;

class BitReader {
  private readonly view: DataView;
  private pos: number;
  private readonly end: number;
  private cur = 0;
  private left = 0;

  constructor(data: Uint8Array, start = BS_HEADER_SIZE) {
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    this.pos = start & ~1;
    this.end = data.byteLength & ~1;
  }

  private refill(): void {
    if (this.left > 0) return;
    if (this.pos + 2 > this.end) throw new Error('end of BS bitstream');
    this.cur = this.view.getUint16(this.pos, true);
    this.pos += 2;
    this.left = 16;
  }

  readBits(n: number): number {
    if (n <= 0) return 0;
    let out = 0;
    while (n > 0) {
      this.refill();
      const take = Math.min(n, this.left);
      out = (out << take) | ((this.cur >> (this.left - take)) & ((1 << take) - 1));
      this.left -= take;
      n -= take;
    }
    return out >>> 0;
  }

  /** Read `n` bits as two's-complement signed. */
  readSigned(n: number): number {
    const v = this.readBits(n);
    return n > 0 && (v & (1 << (n - 1))) !== 0 ? v - (1 << n) : v;
  }
}

// ---------------------------------------------------------------------------
// Codec constants — ported verbatim from GabeRealB/parasite-eve-2-decomp's bs_codec.py
// (see module doc "Provenance"). Standard MPEG-1-derived PSX MDEC
// tables; not FF8-specific.
// ---------------------------------------------------------------------------

const BS_MAGIC = 0x3800;

/** MPEG-1 AC VLC (code bits without sign) -> [zeroRun, level]. Sign bit follows each code. */
const AC_CODES: [string, number, number][] = [
  ['11', 0, 1],
  ['011', 1, 1],
  ['0100', 0, 2],
  ['0101', 2, 1],
  ['00101', 0, 3],
  ['00110', 4, 1],
  ['00111', 3, 1],
  ['000100', 7, 1],
  ['000101', 6, 1],
  ['000110', 1, 2],
  ['000111', 5, 1],
  ['0000100', 2, 2],
  ['0000101', 9, 1],
  ['0000110', 0, 4],
  ['0000111', 8, 1],
  ['00100000', 13, 1],
  ['00100001', 0, 6],
  ['00100010', 12, 1],
  ['00100011', 11, 1],
  ['00100100', 3, 2],
  ['00100101', 1, 3],
  ['00100110', 0, 5],
  ['00100111', 10, 1],
  ['0000001000', 16, 1],
  ['0000001001', 5, 2],
  ['0000001010', 0, 7],
  ['0000001011', 2, 3],
  ['0000001100', 1, 4],
  ['0000001101', 15, 1],
  ['0000001110', 14, 1],
  ['0000001111', 4, 2],
  ['000000010000', 0, 11],
  ['000000010001', 8, 2],
  ['000000010010', 4, 3],
  ['000000010011', 0, 10],
  ['000000010100', 2, 4],
  ['000000010101', 7, 2],
  ['000000010110', 21, 1],
  ['000000010111', 20, 1],
  ['000000011000', 0, 9],
  ['000000011001', 19, 1],
  ['000000011010', 18, 1],
  ['000000011011', 1, 5],
  ['000000011100', 3, 3],
  ['000000011101', 0, 8],
  ['000000011110', 6, 2],
  ['000000011111', 17, 1],
  ['0000000010000', 10, 2],
  ['0000000010001', 9, 2],
  ['0000000010010', 5, 3],
  ['0000000010011', 3, 4],
  ['0000000010100', 2, 5],
  ['0000000010101', 1, 7],
  ['0000000010110', 1, 6],
  ['0000000010111', 0, 15],
  ['0000000011000', 0, 14],
  ['0000000011001', 0, 13],
  ['0000000011010', 0, 12],
  ['0000000011011', 26, 1],
  ['0000000011100', 25, 1],
  ['0000000011101', 24, 1],
  ['0000000011110', 23, 1],
  ['0000000011111', 22, 1],
  ['00000000010000', 0, 31],
  ['00000000010001', 0, 30],
  ['00000000010010', 0, 29],
  ['00000000010011', 0, 28],
  ['00000000010100', 0, 27],
  ['00000000010101', 0, 26],
  ['00000000010110', 0, 25],
  ['00000000010111', 0, 24],
  ['00000000011000', 0, 23],
  ['00000000011001', 0, 22],
  ['00000000011010', 0, 21],
  ['00000000011011', 0, 20],
  ['00000000011100', 0, 19],
  ['00000000011101', 0, 18],
  ['00000000011110', 0, 17],
  ['00000000011111', 0, 16],
  ['000000000010000', 0, 40],
  ['000000000010001', 0, 39],
  ['000000000010010', 0, 38],
  ['000000000010011', 0, 37],
  ['000000000010100', 0, 36],
  ['000000000010101', 0, 35],
  ['000000000010110', 0, 34],
  ['000000000010111', 0, 33],
  ['000000000011000', 0, 32],
  ['000000000011001', 1, 14],
  ['000000000011010', 1, 13],
  ['000000000011011', 1, 12],
  ['000000000011100', 1, 11],
  ['000000000011101', 1, 10],
  ['000000000011110', 1, 9],
  ['000000000011111', 1, 8],
  ['0000000000010000', 1, 18],
  ['0000000000010001', 1, 17],
  ['0000000000010010', 1, 16],
  ['0000000000010011', 1, 15],
  ['0000000000010100', 6, 3],
  ['0000000000010101', 16, 2],
  ['0000000000010110', 15, 2],
  ['0000000000010111', 14, 2],
  ['0000000000011000', 13, 2],
  ['0000000000011001', 12, 2],
  ['0000000000011010', 11, 2],
  ['0000000000011011', 31, 1],
  ['0000000000011100', 30, 1],
  ['0000000000011101', 29, 1],
  ['0000000000011110', 28, 1],
  ['0000000000011111', 27, 1],
];

/** JPEG/MPEG zigzag: ZIGZAG[y][x] = coefficient scan-order index. */
const ZIGZAG: number[][] = [
  [0, 1, 5, 6, 14, 15, 27, 28],
  [2, 4, 7, 13, 16, 26, 29, 42],
  [3, 8, 12, 17, 25, 30, 41, 43],
  [9, 11, 18, 24, 31, 40, 44, 53],
  [10, 19, 23, 32, 39, 45, 52, 54],
  [20, 22, 33, 38, 46, 51, 55, 60],
  [21, 34, 37, 47, 50, 56, 59, 61],
  [35, 36, 48, 49, 57, 58, 62, 63],
];

/** Inverse zigzag: scan-order index -> flat natural index (row*8+col). */
const UNZIGZAG: number[] = new Array(64).fill(0);
for (let y = 0; y < 8; y++) {
  for (let x = 0; x < 8; x++) {
    UNZIGZAG[ZIGZAG[y]![x]!] = y * 8 + x;
  }
}

type AcTerm = [number, number] | 'EOB' | 'ESC';
type AcTrieNode = [AcTrieNode | null, AcTrieNode | null, AcTerm | null];

function buildAcTrie(): AcTrieNode {
  const root: AcTrieNode = [null, null, null];
  const insert = (bits: string, term: AcTerm): void => {
    let node = root;
    for (const ch of bits) {
      const b = ch === '1' ? 1 : 0;
      if (node[b] === null) node[b] = [null, null, null];
      node = node[b]!;
    }
    node[2] = term;
  };
  insert('10', 'EOB');
  insert('000001', 'ESC');
  for (const [code, run, level] of AC_CODES) insert(code, [run, level]);
  return root;
}

const AC_TRIE = buildAcTrie();

/** PSX intra quant table (MPEG1-like, DC entry = 2). Row-major [row][col]. */
const QUANT: number[][] = [
  [2, 16, 19, 22, 26, 27, 29, 34],
  [16, 16, 22, 24, 27, 29, 34, 37],
  [19, 22, 26, 27, 29, 34, 34, 38],
  [22, 22, 26, 27, 29, 34, 37, 40],
  [22, 26, 27, 29, 32, 35, 40, 48],
  [26, 27, 29, 32, 35, 40, 48, 58],
  [26, 27, 29, 34, 38, 46, 56, 69],
  [27, 29, 35, 38, 46, 56, 69, 83],
];

/**
 * PSX MDEC IDCT scale matrix — the 64 signed halfwords every PSX game uploads
 * with the `MDEC(3)` "set scale table" command, indexed `[frequency][spatial]`.
 *
 * **Confirmed hardware constants, two independent sources, zero deviations.**
 * These are byte-for-byte the values psx-spx documents for `set_scale_table`
 * (`5A82 5A82 ... 471C E707`), and byte-for-byte jPSXdec's own
 * `PsxMdecIDCT_double` table that this port already carried — i.e. the
 * floating-point path was never using approximate *coefficients*, only
 * approximate *arithmetic*. psx-spx also states their construction:
 * `s0..s7 = cos(u*90deg/8)` (times `sqrt(2)` for `u=1..7`), again times
 * `sqrt(2)`, again times `0x4000` (14 fractional bits); recomputing that
 * closed form from scratch reproduces all 64 entries exactly (see
 * siren's `tools/ff8/movie-video.test.ts`).
 */
const PSX_COS_FLAT: number[] = [
  23170, 23170, 23170, 23170, 23170, 23170, 23170, 23170, 32138, 27245, 18204, 6392, -6393, -18205,
  -27246, -32139, 30273, 12539, -12540, -30274, -30274, -12540, 12539, 30273, 27245, -6393, -32139,
  -18205, 18204, 32138, 6392, -27246, 23170, -23171, -23171, 23170, 23170, -23171, -23171, 23170,
  18204, -32139, 6392, 27245, -27246, -6393, 32138, -18205, 12539, -30274, 30273, -12540, -12540,
  30273, -30274, 12539, 6392, -18205, 27245, -32139, 32138, -27246, 18204, -6393,
];
const PSX_COS: number[][] = [];
for (let i = 0; i < 8; i++) {
  PSX_COS.push(PSX_COS_FLAT.slice(i * 8, i * 8 + 8).map((v) => v / 65536.0));
}

/**
 * The same scale matrix as the *hardware* holds it: psx-spx notes "the
 * hardware does actually use only the upper 13bit of those 16bit values",
 * i.e. an arithmetic `>> 3` (floor, so `-6393 -> -800`, not `-799`).
 * Mednafen's MDEC core applies exactly this on upload
 * (`mdec.c`: `IDCTMatrix[...] = (int16_t)(tfr & 0xFFFF) >> 3`), and IDCT
 * **pass 1** uses this width (see `idct8x8Fixed`'s doc — pass 2 uses a
 * narrower, separately-truncated copy, `PSX_IDCT_M12` below).
 */
const PSX_IDCT_M13 = Int16Array.from(PSX_COS_FLAT, (v) => v >> 3);

/**
 * The scale matrix truncated one bit narrower — **12 bits** (`>> 4`) — for
 * IDCT **pass 2** only. A die/netlist analysis of the real MDEC chip
 * (`emu-russia/psxcpu`'s mirror of the psxdev.ru MDEC reverse-engineering
 * thread) states pass 1's table is 13 bits but pass 2's is 12
 * ("upper 12 bit of scaletable matrix"), a detail no emulator (Mednafen,
 * DuckStation, PCSX-Redux) implements. Confirmed here — see `idct8x8Fixed`'s
 * doc for the full derivation and verification against real PS1 console
 * captures.
 */
const PSX_IDCT_M12 = Int16Array.from(PSX_COS_FLAT, (v) => v >> 4);

/**
 * The `MDEC(3)` scale matrix as signed halfwords, `[frequency*8 + spatial]`.
 * Exported so siren's `tools/ff8/movie-video.test.ts` can check it against the closed form
 * psx-spx states for it (`cos`-derived, no table transcription involved).
 */
export const PSX_MDEC_SCALE_TABLE: readonly number[] = PSX_COS_FLAT;

/** Flat natural-order (row*8+col) copy of `QUANT`, for the hardware path. */
const QUANT_FLAT = Uint8Array.from(QUANT.flat());

/** Sign-extend the low 10 bits of an MDEC coefficient field. */
function signExtend10(v: number): number {
  return (v << 22) >> 22;
}

/**
 * MDEC's output saturation: mask to signed 9 bits (a genuine *wraparound*,
 * not a clamp — psx-spx's `AND 1FFh`), then saturate to signed 8 bits.
 * Mednafen calls this `Mask9ClampS8`. The 9-bit wrap is why real hardware
 * can flip an over-bright pixel to black (and vice versa) where a plain
 * floating-point decoder simply saturates.
 */
function mask9ClampS8(v: number): number {
  const s = (v << 23) >> 23;
  return s < -128 ? -128 : s > 127 ? 127 : s;
}

/**
 * 2-D IDCT matching jPSXdec `PsxMdecIDCT_double` — an approximation of the
 * real MDEC hardware's fixed-point IDCT, not a bit-exact port (see module
 * doc "Verification"). `dq` is 8x8 dequantized coefficients in natural
 * order `dq[row][col]`; returns the 8x8 spatial-domain block, same indexing.
 */
function idct8x8(dq: number[][]): number[][] {
  const temp: number[][] = Array.from({ length: 8 }, () => new Array(8).fill(0));
  for (let k = 0; k < 8; k++) {
    for (let row = 0; row < 8; row++) {
      let s = 0;
      for (let i = 0; i < 8; i++) s += dq[i]![k]! * PSX_COS[i]![row]!;
      temp[k]![row] = s;
    }
  }
  const spatial: number[][] = Array.from({ length: 8 }, () => new Array(8).fill(0));
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      let s = 0;
      for (let k = 0; k < 8; k++) s += PSX_COS[k]![col]! * temp[k]![row]!;
      spatial[row]![col] = s;
    }
  }
  return spatial;
}

/**
 * 2-D IDCT in the MDEC's own fixed-point arithmetic — the hardware path.
 *
 * **Correction (2026-09-26) — superseded, per a `re-codebreaker` escalation.**
 * This function previously implemented Mednafen's IDCT exactly (both passes
 * against the same 13-bit table, `(sum + 0x4000) >> 15` per pass). That
 * model is now **replaced** by a zero-free-parameter transcription of the
 * die/netlist analysis of the real MDEC chip
 * (`emu-russia/psxcpu`'s mirror of the psxdev.ru MDEC reverse-engineering
 * thread), which describes a materially different datapath — not just the
 * already-known "pass 2 uses 12 bits, not 13" detail, but the *whole* bit
 * width chain end to end:
 *
 * | Stage | Die/netlist doc (verbatim) | This code |
 * |---|---|---|
 * | RLE->IDCT bus | 12-bit signed (11 int + 1 frac) | `coeff[i] >> 3` (`coeff` arrives at `dequantHardware`'s `<<4` scale) |
 * | Pass 1 table | "13 bit scaletable input" | `PSX_IDCT_M13` (`>> 3`, unchanged from before) |
 * | Per multiply | "strip 7bit (to reduce result from 24bit to 17bit)" | `product >> 7`, accumulated |
 * | Pass 1 sum | "only upper 13 bit of result is stored" | accumulator `>> 4` |
 * | Pass 2 table | "**upper 12 bit** of scaletable matrix" | `PSX_IDCT_M12` (`>> 4`, new) |
 * | Pass 2 sum | "only upper 10 bit of result is passed to next stage" | accumulator `>> 7` |
 * | Output | "signed division-by-2 with clamping" | `((v + 1) >> 1)` (round half-up), clamp to `[-128, 127]` |
 *
 * `mask9ClampS8`'s 9-bit wraparound (the modular `AND 0x1FF` psx-spx and
 * Mednafen both apply at this exact point) is **not** reused verbatim — the
 * die/netlist doc's own output stage is a plain clamp, not a wraparound.
 * "Only upper 10 bit of result is passed to next stage" is instead taken
 * literally as a **10-bit sign-extending truncation** of the pass-2
 * accumulator (`((acc >> 7) << 22) >> 22`) before the signed div-2 —
 * i.e. still a wraparound, just at a different width (10 bits pre-halving,
 * vs. Mednafen's 9 bits post-everything) and derived from a different
 * source. **This one width choice was independently re-derived in this
 * project** (not from the escalation that found the rest of this model):
 * a pre-existing regression fixture (siren's `tools/ff8/movie-video.test.ts`'s
 * `GOLDEN_CODES`/`GOLDEN_RGB_BASE64`, captured from Mednafen's own C)
 * includes a deliberately adversarial "all-near-maximum-magnitude
 * coefficients" stress macroblock that exposed a real gap: without any
 * pass-2 truncation, this model's output diverges from Mednafen's by up to
 * 255 (of 255) on that one synthetic macroblock, because an unbounded `acc`
 * can grow far outside the 10-bit window the div-2+clamp alone assumes.
 * Adding the 10-bit sign-extend above cuts the disagreement there by ~91%
 * (468 -> 42 differing bytes of 768) and is measured **exactly zero-cost on
 * every real FF8 frame tried** (0/9,999,360 IDCT samples across 93 real
 * frames from all 31 disc-1 clips differ from the un-truncated version) —
 * i.e. it only ever engages on inputs no real FF8 movie produces. The
 * analogous idea at *pass 1* (truncating its own accumulator to the
 * "upper 13 bit" the doc states for that stage, rather than only the 16-bit
 * width the `Int16Array` store already gives it for free) was tried and
 * **rejected**: it makes the same synthetic fixture's disagreement worse
 * (42 -> 607 differing bytes), for no accompanying real-data benefit,
 * so it was not adopted. Every other width and rounding rule in the table
 * above is either stated directly in the die/netlist document or is the
 * plain "drop the remainder" floor a hardware adder/wire network implies
 * with no rounding logic added — there are no fitted parameters.
 *
 * **Why this supersedes Mednafen's model, not just an equally-valid
 * alternative.** Two self-consistency checks pin it before any real-console
 * data is touched:
 *
 *  - **Total scale bookkeeping balances.** This model strips
 *    `3 + 7 + 4 + 4 + 7 + 7 + 1 = 33` bits relative to
 *    `coeff * scaleTable(16-bit) * scaleTable(16-bit)`; Mednafen's strips
 *    `30 (2x >>15) + 6 (2x >>3 table truncation) - 3 (the `<<4`/`>>3`
 *    dequant round-trip) = 33` too — the same total normalization, just
 *    distributed differently across the pipeline. Forcing this model to use
 *    a 13-bit (not 12-bit) pass-2 table breaks that balance and the output
 *    comes out roughly 2x too large (measured: 42/64 wrong bytes on the
 *    monochrome console fixture, max delta 61, vs. 9/64 max delta 1 with the
 *    12-bit table) — direct evidence the 12-bit table isn't a free choice,
 *    the datapath requires it.
 *  - **The per-multiply truncation is the netlist's own accumulator width,
 *    not a guess.** The die/netlist doc states "only data for upper 17 bits
 *    are go to D-triggers" — i.e. the running sum is a *latched 17-bit
 *    register*, so each multiply-accumulate step truncates its own partial
 *    product before adding, rather than accumulating in full precision and
 *    truncating once at the end (`sum >> 7` per multiply, not `(bigSum) >>
 *    7` after all 8). The two orderings differ measurably (see "Verified
 *    against real hardware" below).
 *
 * **Verified against real hardware, independently in this project (not just
 * trusted from the escalation's report).** Three real-console oracles, all
 * vendored at `fixtures/mdec-console-oracle/`:
 *
 * | Oracle | Samples | This model | Previous (Mednafen) model |
 * |---|---|---|---|
 * | `heart.mdec`/`heart.psx.log` (monochrome, no YCbCr, pure dequant+IDCT) | 64 | **9 wrong**, max delta 1 | 10 wrong, max delta 1 |
 * | `symbols.mdec`/`step-by-step-log.psx.log` (4 macroblocks, 15-bit colour, 5-bit-reduced output) | 3,072 channels | 105 wrong, max delta 1 | **95 wrong**, max delta 1 |
 * | `frame-sunset.mdec`/`frame-vram-24bit.png` (a full 320x240 real console frame, full 8-bit precision, no 5-bit reduction) | 230,400 | **50,144 wrong**, bias -284 | 55,512 wrong, bias +11,620 |
 *
 * The third oracle is the decisive one: it is 75x larger than the other two
 * combined, measures FF8's own actual output precision (24-bit RGB, not a
 * 15-bit VRAM reduction the 5-bit oracle above happens to share with a
 * different, unrelated MDEC output mode), and shows this model isn't merely
 * "a bit better" but removes a **systematic** error — the signed bias falls
 * 41x (+11,620 -> -284, 0.12% of samples) and the error distribution becomes
 * symmetric (`-1:21,847 / +1:22,085` vs. the old model's skewed
 * `-1:20,303 / +1:27,463`). A blind sweep of 1,004 candidate IDCT models
 * (the full die-rounding parameter space, plus the entire Mednafen-family
 * space under the same total-scale constraint) against this oracle ranks
 * this exact model **#1 of 1,004**; the previous (Mednafen) model ranks
 * 225/1,004. McNemar's test against the previous model: 12,929 samples this
 * model gets right and it doesn't vs. 7,561 the other way, z = +37.5.
 *
 * The 64- and 3,072-sample oracles alone are genuinely ambiguous (this model
 * wins on one, loses narrowly on the other) — see
 * `docs/ff8/psx/data-structure.md` § "Residual uncertainty" for why the
 * 3,072-sample oracle specifically under-discriminates this question (its
 * 5-bit output reduction hides most 1-LSB errors, and it measures a 15-bit
 * output path shown separately to round about half an LSB differently from
 * the 24-bit path FF8 actually uses) and is not a case against adopting this
 * model.
 *
 * IDCT bit-exactness against silicon is **still not fully closed**: this
 * model still misses on 50,144/230,400 real frame-oracle samples (21.8%),
 * all by exactly 1 LSB (never more) — matching psx-spx author nocash's own
 * conclusion after his hardware testing that the IDCT "is not simple...I am
 * absolutely unable to reproduce this step without rounding errors." No
 * rounding-direction variant tried at any of the four truncation points
 * closes this further (plain floor at every point wins); see
 * `docs/ff8/psx/data-structure.md` for the full paths-tried table.
 */
function idct8x8Fixed(coeff: Int16Array): Int8Array {
  // The MDEC's own RLE->IDCT bus is 12 bits wide (11 integer + 1
  // fractional) — `coeff` arrives at this function's 16x (`<<4`) scale from
  // `dequantHardware`, so `>> 3` recovers that 12-bit value.
  const c12 = new Int16Array(64);
  for (let i = 0; i < 64; i++) c12[i] = coeff[i]! >> 3;

  // Pass 1: 13-bit table (`PSX_IDCT_M13`); each product is truncated to a
  // 17-bit partial sum before accumulating (`>> 7`, the netlist's own
  // latched-accumulator width), then the final sum's upper 13 bits are kept
  // (`>> 4`).
  const temp = new Int16Array(64);
  for (let row = 0; row < 8; row++) {
    for (let c = 0; c < 8; c++) {
      let acc = 0;
      for (let u = 0; u < 8; u++) acc += (c12[u * 8 + c]! * PSX_IDCT_M13[u * 8 + row]!) >> 7;
      temp[row * 8 + c] = acc >> 4;
    }
  }

  // Pass 2: 12-bit table (`PSX_IDCT_M12`, one bit narrower than pass 1's),
  // same per-multiply truncation, then the sum's upper 10 bits are kept
  // (`>> 7`) and re-truncated to that 10-bit signed window (sign-extend via
  // `<< 22 >> 22`, since "upper 10 bit... passed to next stage" is a real
  // width limit, not just a right-shift of an unbounded value — see this
  // function's doc for why this specific width was added on top of the
  // die/netlist model as found) before a signed division-by-2 with
  // round-half-up and saturation to signed 8 bits (Akari's enumerated table
  // on the psxdev.ru thread, reproduced exactly by
  // `clamp(-128, 127, (v + 1) >> 1)`).
  const out = new Int8Array(64);
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      let acc = 0;
      for (let u = 0; u < 8; u++) acc += (temp[row * 8 + u]! * PSX_IDCT_M12[u * 8 + col]!) >> 7;
      const w10 = ((acc >> 7) << 22) >> 22;
      const d = (w10 + 1) >> 1;
      out[row * 8 + col] = d < -128 ? -128 : d > 127 ? 127 : d;
    }
  }
  return out;
}

function matchAc(br: BitReader): [number, number] | null {
  let node = AC_TRIE;
  for (let i = 0; i < 17; i++) {
    const bit = br.readBits(1);
    const nxt = node[bit as 0 | 1];
    if (nxt === null) throw new Error('unknown AC VLC prefix');
    node = nxt;
    const term = node[2];
    if (term === null) continue;
    if (term === 'EOB') return null;
    if (term === 'ESC') {
      const run = br.readBits(6);
      const ac = br.readSigned(10);
      return [run, ac];
    }
    const [run, level] = term;
    const sign = br.readBits(1);
    return [run, sign ? -level : level];
  }
  throw new Error('unknown AC VLC prefix (too long)');
}

/**
 * Read one 8x8 block's VLC stream and re-emit it as the **MDEC command
 * halfwords** the game's own software VLC decoder would have DMA'd to the
 * MDEC: `[q_scale:6][dc:10]` first, then one `[run:6][level:10]` per AC
 * coefficient. BS v2 carries `q_scale` once in the frame header rather than
 * per block, so the same value is stamped into every block's first halfword
 * (exactly what the PSX software does).
 *
 * The end-of-block marker (`0xFE00`) is implied by the returned length.
 */
function readBlockCodes(br: BitReader, qScale: number): Uint16Array {
  const out: number[] = [((qScale & 0x3f) << 10) | (br.readSigned(10) & 0x3ff)];
  let i = 0;
  for (;;) {
    const ac = matchAc(br);
    if (ac === null) break;
    const [run, level] = ac;
    i += 1 + run;
    if (i >= 64) break;
    out.push(((run & 0x3f) << 10) | (level & 0x3ff));
  }
  return Uint16Array.from(out);
}

/**
 * Floating-point dequantization (the `'float'` precision path): coefficients
 * scattered to natural order, DC scaled by `Q[0][0]` alone and every other
 * coefficient additionally by `q_scale/8`, all in doubles.
 */
function dequantFloat(codes: Uint16Array): number[][] {
  const flat: number[] = new Array(64).fill(0);
  const qScale = (codes[0] ?? 0) >> 10;
  flat[0] = signExtend10((codes[0] ?? 0) & 0x3ff);
  let k = 0;
  for (let n = 1; n < codes.length; n++) {
    k += (codes[n]! >> 10) + 1;
    if (k >= 64) break;
    flat[UNZIGZAG[k]!] = signExtend10(codes[n]! & 0x3ff);
  }
  const scale = qScale / 8.0;
  const dq: number[][] = [];
  for (let r = 0; r < 8; r++) {
    const row: number[] = [];
    for (let c = 0; c < 8; c++) {
      let v = flat[r * 8 + c]! * QUANT[r]![c]!;
      if (!(r === 0 && c === 0)) v *= scale;
      row.push(v);
    }
    dq.push(row);
  }
  return dq;
}

/**
 * Fixed-point dequantization exactly as the MDEC does it (the `'hardware'`
 * precision path), with the result stored at a `<<4` (16x) fixed-point scale
 * for `idct8x8Fixed`:
 *
 * - DC: `(dc * qt[0]) << 4`, with **no** `q_scale` (psx-spx's
 *   "No QScale here!" — the DC entry is the only one `q_scale` skips).
 * - AC: `((level * q_scale * qt[k]) >> 3) << 4` — an arithmetic (floor)
 *   shift, not the float path's exact `/8`. psx-spx's published page instead
 *   specifies `(level * qt[k] * q_scale + 4) / 8` (round-to-nearest, no
 *   fractional bits) — the two disagree, and this is now **confirmed
 *   against a real PS1 console capture** to be the wrong one (see below).
 * - Both then biased one LSB **toward zero** (`-8` for positive input, `+8`
 *   for negative, at this function's 16x scale) and saturated to
 *   `[-0x4000, 0x3FFF]`, i.e. the signed-11-bit `[-0x400, +0x3FF]` range
 *   psx-spx documents, expressed at 16x precision. That saturation is inert
 *   on the DC (`qt[0] == 2`, so a signed-10-bit DC cannot exceed it) but
 *   genuinely fires on large `level x qt x q_scale` products, and the float
 *   path has no equivalent.
 *
 * **Only 1 of the 4 bits of headroom the `<<4` scale provides is ever real.**
 * Every dequantized AC coefficient this function produces is an exact
 * half-integer at the 16x scale (empirically: 739,425/739,425 = 100.0000% of
 * real FF8 AC coefficients read `=== 8 (mod 16)` before the final `sat()`).
 * That is not a coincidence of this formula — a die/netlist analysis of the
 * real MDEC chip (`emu-russia/psxcpu`'s mirror of the psxdev.ru MDEC
 * reverse-engineering thread) states the real RLE->IDCT bus is **12 bits
 * wide (11 integer + 1 fractional)**, and the `-8`/`+8` bias is exactly a
 * one-LSB round-down of that 12-bit value, not an arbitrary "half-LSB
 * fudge". This also explains why psx-spx's published formula is wrong: its
 * own author (nocash), after independently running hardware tests, reported
 * abandoning the published 11-bit/`+4`-rounding formula for a 12-bit
 * (1-fractional-bit) result with the `+4` removed and one further
 * round-down step — i.e. exactly Mednafen's reading, arrived at
 * independently and later than the still-unrevised published page.
 *
 * **Confirmed against real hardware, 2026-09-25** (a `re-codebreaker`
 * escalation; see `fixtures/mdec-console-oracle/` and
 * `mdec-console-oracle.test.ts`, vendored from `JaCzekanski/ps1-tests`, MIT).
 * Pooled over two real-console captures (3,136 samples spanning monochrome
 * and 15-bit colour output), this formula is wrong on 105/3,136 (3.35%)
 * samples vs. psx-spx's published formula's 138-145/3,136 (4.4-4.6%);
 * head-to-head on samples where the two disagree, this formula wins 78:45
 * and 81:41 (two-sided binomial p < 4e-3 both ways). A sweep of 121 dequant
 * variants, each independently optimized over 360 candidate IDCT models,
 * ranks this exact formula **#1 of 121** on both captures — no IDCT choice
 * makes psx-spx's formula competitive. See `docs/ff8/psx/data-structure.md`
 * § "Residual uncertainty" for the full evidence tables and sources.
 *
 * Transcribed from Mednafen's `WriteImageData`; DuckStation's own non-legacy
 * `DecodeRLE_New` is character-for-character the same arithmetic.
 */
function dequantHardware(codes: Uint16Array): Int16Array {
  const blk = new Int16Array(64);
  if (codes.length === 0) return blk;
  const qScale = codes[0]! >> 10;

  const bias = (raw: number): number => (raw === 0 ? 0 : raw < 0 ? 8 : -8);
  const sat = (v: number): number => (v < -0x4000 ? -0x4000 : v > 0x3fff ? 0x3fff : v);

  const dc = signExtend10(codes[0]! & 0x3ff);
  const q0 = QUANT_FLAT[0]!;
  blk[0] = sat(q0 !== 0 ? ((dc * q0) << 4) + bias(dc) : (dc * 2) << 4);

  let k = 0;
  for (let n = 1; n < codes.length; n++) {
    k += (codes[n]! >> 10) + 1;
    if (k >= 64) break;
    const pos = UNZIGZAG[k]!;
    const level = signExtend10(codes[n]! & 0x3ff);
    const q = qScale * QUANT_FLAT[pos]!;
    blk[pos] = sat(q !== 0 ? (((level * q) >> 3) << 4) + bias(level) : (level * 2) << 4);
  }
  return blk;
}

/**
 * Which arithmetic the dequantize -> IDCT -> YCbCr->RGB back end uses.
 *
 * - `'float'` — jPSXdec `PsxMdecIDCT_double`-style doubles plus the textbook
 *   BT.601 coefficients. The long-standing default: byte-exact against the
 *   `GabeRealB/parasite-eve-2-decomp` community reference decoder this
 *   module was ported from, and the basis of every rendered-output claim in
 *   `docs/ff8/psx/data-structure.md`.
 * - `'hardware'` — the PSX MDEC ASIC's own fixed-point arithmetic: dequant +
 *   YCbCr->RGB are Mednafen's formulas (byte-exact against a compiled run of
 *   Mednafen's own C on real FF8 data — see module doc, "Hardware
 *   fixed-point path"), both confirmed against a real PS1 console capture
 *   (see `dequantHardware`'s doc, `mdec-console-oracle.test.ts`). The IDCT
 *   (`idct8x8Fixed`) is **not** Mednafen's model — see its own doc — it is a
 *   die/netlist-sourced model adopted 2026-09-26 for scoring decisively
 *   better (50,144/230,400 vs. 55,512/230,400 real-console samples wrong,
 *   bias 41x smaller) on the largest of three real-console oracles this
 *   project has. Still **not** bit-exact against silicon: it misses on
 *   21.8% of that oracle's samples, always by exactly 1 LSB, and Mednafen's
 *   own source concedes its green channel is imperfect. See
 *   `idct8x8Fixed`'s doc for the full model and evidence.
 */
export type MdecPrecision = 'float' | 'hardware';

/**
 * Fixed-point YCbCr->RGB, per Mednafen's `YCbCr_to_RGB` (which DuckStation's
 * non-legacy path cites verbatim as "rounding formula from Mednafen").
 *
 * Q8 coefficients `359 / -88 / -183 / 454` are exactly the textbook BT.601
 * constants psx-spx documents (`1.402 / -0.3437 / -0.7143 / 1.772`) rounded
 * to 1/256 — they agree to the last unit, which is itself a corroboration
 * that psx-spx's decimals and Mednafen's integers describe the same
 * hardware. The two `&~` masks on the green partial products (clearing the
 * low 5 bits of the Cb term and the low 3 bits of the Cr term) are
 * Mednafen's empirical hardware finding and are the part psx-spx's
 * "the exact fixed point resolution for yuv_to_rgb is unknown" refers to;
 * Mednafen's own comment still calls green "a bit off".
 *
 * `y`/`cb`/`cr` are signed (`Int8Array`) MDEC block samples; the returned
 * components are unsigned 0..255 (the hardware's `xor 0x80`).
 */
function yuvToRgbHardware(y: number, cb: number, cr: number): [number, number, number] {
  const r = mask9ClampS8(y + ((359 * cr + 0x80) >> 8));
  const g = mask9ClampS8(y + ((((-88 * cb) & ~0x1f) + ((-183 * cr) & ~0x07) + 0x80) >> 8));
  const b = mask9ClampS8(y + ((454 * cb + 0x80) >> 8));
  return [r + 128, g + 128, b + 128];
}

/**
 * Dequantize + IDCT + colour-convert one macroblock's six MDEC code blocks
 * (Cr, Cb, Y1..Y4) to interleaved RGB (row-major, 16x16x3).
 *
 * Exported alongside `decodeFrameMdecCodes()` so the MDEC back end can be
 * driven directly from a halfword stream of any provenance (a synthetic
 * fixture, an external reference implementation's own test vectors) without
 * going through the VLC/container layers.
 */
export function renderMdecMacroblock(
  codes: Uint16Array[],
  precision: MdecPrecision,
): Uint8ClampedArray {
  if (codes.length < 6)
    throw new Error(`a macroblock needs 6 code blocks (Cr, Cb, Y1..Y4), got ${codes.length}`);
  const out = new Uint8ClampedArray(16 * 16 * 3);

  if (precision === 'hardware') {
    const blocks = codes.map((c) => idct8x8Fixed(dequantHardware(c)));
    const [crB, cbB, y1, y2, y3, y4] = blocks as [
      Int8Array,
      Int8Array,
      Int8Array,
      Int8Array,
      Int8Array,
      Int8Array,
    ];
    const yq = [y1, y2, y3, y4];
    for (let r = 0; r < 16; r++) {
      for (let c = 0; c < 16; c++) {
        const y = yq[(r >> 3) * 2 + (c >> 3)]![(r & 7) * 8 + (c & 7)]!;
        const idx = (r >> 1) * 8 + (c >> 1);
        const [rr, gg, bb] = yuvToRgbHardware(y, cbB[idx]!, crB[idx]!);
        const o = (r * 16 + c) * 3;
        out[o] = rr;
        out[o + 1] = gg;
        out[o + 2] = bb;
      }
    }
    return out;
  }

  const blocks = codes.map((c) => idct8x8(dequantFloat(c)));
  const [crB, cbB, y1, y2, y3, y4] = blocks as [
    number[][],
    number[][],
    number[][],
    number[][],
    number[][],
    number[][],
  ];

  const y: number[][] = Array.from({ length: 16 }, () => new Array(16).fill(0));
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      y[r]![c] = y1[r]![c]! + 128.0;
      y[r]![c + 8] = y2[r]![c]! + 128.0;
      y[r + 8]![c] = y3[r]![c]! + 128.0;
      y[r + 8]![c + 8] = y4[r]![c]! + 128.0;
    }
  }

  for (let r = 0; r < 16; r++) {
    for (let c = 0; c < 16; c++) {
      const cb = cbB[r >> 1]![c >> 1]!;
      const cr = crB[r >> 1]![c >> 1]!;
      const yy = y[r]![c]!;
      const rr = yy + 1.402 * cr;
      const gg = yy - 0.3437 * cb - 0.7143 * cr;
      const bb = yy + 1.772 * cb;
      // numpy `.astype(np.uint8)` truncates toward zero after clipping to
      // [0,255] (not round) — match that exactly for parity with the
      // reference decoder this port was checked against (see module doc).
      const o = (r * 16 + c) * 3;
      out[o] = Math.trunc(Math.min(255, Math.max(0, rr)));
      out[o + 1] = Math.trunc(Math.min(255, Math.max(0, gg)));
      out[o + 2] = Math.trunc(Math.min(255, Math.max(0, bb)));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// BS frame API
// ---------------------------------------------------------------------------

export interface BsHeader {
  /** Number of 32-bit MDEC words the frame decodes to (the header's halved code count). */
  mdecCodeCountDiv2: number;
  magic: number;
  quantScale: number;
  version: number;
}

/** Read the 8-byte BS header (no validation; see `isBsV2`). */
export function parseBsHeader(data: Uint8Array): BsHeader {
  if (data.length < BS_HEADER_SIZE) throw new Error('BS data too small');
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    mdecCodeCountDiv2: view.getUint16(0, true),
    magic: view.getUint16(2, true),
    quantScale: view.getUint16(4, true),
    version: view.getUint16(6, true),
  };
}

/** True if `data` starts with a BS header with magic 0x3800 and version 2. */
export function isBsV2(data: Uint8Array): boolean {
  if (data.length < BS_HEADER_SIZE) return false;
  const hdr = parseBsHeader(data);
  return hdr.magic === BS_MAGIC && hdr.version === 2;
}

function assertBsV2(data: Uint8Array, minLength: number): BsHeader {
  if (data.length < minLength) throw new Error('BS frame data too small');
  const hdr = parseBsHeader(data);
  if (hdr.magic !== BS_MAGIC)
    throw new Error(`not a BS frame (magic=0x${hdr.magic.toString(16)}, want 0x3800)`);
  if (hdr.version !== 2)
    throw new Error(`unsupported BS version ${hdr.version} (only v2 implemented)`);
  return hdr;
}

export interface BsMdecCodes {
  /** Per decoded macroblock, its 6 blocks' MDEC halfword streams (Cr, Cb, Y1..Y4). */
  codes: Uint16Array[][];
  macroblocksExpected: number;
}

/**
 * Run the VLC stage only: decode a BS v2 frame to the MDEC halfword stream
 * the CPU would DMA to the MDEC, one entry per macroblock. Decoding stops at
 * the first bitstream underrun or unknown VLC prefix (the frame's end
 * padding), or after `ceil(width/16) * ceil(height/16)` macroblocks; it
 * throws only if not even one macroblock decodes.
 *
 * `quantScale` defaults to the header's own; pass one to override it (e.g.
 * a container that stores the scale outside the BS header).
 */
export function decodeBsMdecCodes(
  data: Uint8Array,
  width = 320,
  height = 240,
  quantScale?: number,
): BsMdecCodes {
  const hdr = assertBsV2(data, BS_HEADER_SIZE + 2);
  const qs = quantScale ?? hdr.quantScale;
  const need = Math.ceil(width / 16) * Math.ceil(height / 16);
  const br = new BitReader(data, BS_HEADER_SIZE);
  const codes: Uint16Array[][] = [];
  for (let i = 0; i < need; i++) {
    try {
      const mb: Uint16Array[] = [];
      for (let b = 0; b < 6; b++) mb.push(readBlockCodes(br, qs));
      codes.push(mb);
    } catch (e) {
      if (codes.length === 0)
        throw new Error(`no macroblocks decoded from BS stream: ${(e as Error).message}`);
      break;
    }
  }
  return { codes, macroblocksExpected: need };
}

/**
 * Lay out 16x16 RGB macroblocks column-major on a `width x height` image
 * (cropping a macroblock-padded canvas if needed). Missing trailing
 * macroblocks are left black. Returns interleaved RGB, `width*height*3` bytes.
 */
export function assembleMdecMacroblocks(
  macroblocks: Uint8ClampedArray[],
  width: number,
  height: number,
): Uint8ClampedArray {
  const wMb = Math.ceil(width / 16);
  const hMb = Math.ceil(height / 16);
  const canvasW = wMb * 16;
  const canvasH = hMb * 16;
  const canvas = new Uint8ClampedArray(canvasW * canvasH * 3);
  let idx = 0;
  for (let col = 0; col < wMb; col++) {
    for (let row = 0; row < hMb; row++) {
      const mb = macroblocks[idx++];
      if (!mb) continue;
      const x0 = col * 16;
      const y0 = row * 16;
      for (let r = 0; r < 16; r++) {
        const srcOff = r * 16 * 3;
        canvas.set(mb.subarray(srcOff, srcOff + 16 * 3), ((y0 + r) * canvasW + x0) * 3);
      }
    }
  }
  if (canvasW === width && canvasH === height) return canvas;
  const rgb = new Uint8ClampedArray(width * height * 3);
  for (let r = 0; r < height; r++) {
    const src = r * canvasW * 3;
    rgb.set(canvas.subarray(src, src + width * 3), r * width * 3);
  }
  return rgb;
}

export interface DecodedBsImage {
  width: number;
  height: number;
  /** Interleaved RGB, row-major, `width*height*3` bytes. */
  rgb: Uint8ClampedArray;
  macroblocksDecoded: number;
  macroblocksExpected: number;
  quantScale: number;
  version: number;
  precision: MdecPrecision;
}

export interface DecodeBsOptions {
  /** Back-end arithmetic; defaults to `'float'`. */
  precision?: MdecPrecision;
  /** Override the header's quant scale. */
  quantScale?: number;
}

/**
 * Decode a BS version-2 frame (8-byte header + VLC stream, no sector
 * wrapper) to RGB. Tolerant of a truncated stream: see `decodeBsMdecCodes`.
 */
export function decodeBsV2(
  data: Uint8Array,
  width = 320,
  height = 240,
  opts: DecodeBsOptions = {},
): DecodedBsImage {
  const precision = opts.precision ?? 'float';
  const hdr = parseBsHeader(data);
  const { codes, macroblocksExpected } = decodeBsMdecCodes(data, width, height, opts.quantScale);
  const mbs = codes.map((mb) => renderMdecMacroblock(mb, precision));
  return {
    width,
    height,
    rgb: assembleMdecMacroblocks(mbs, width, height),
    macroblocksDecoded: mbs.length,
    macroblocksExpected,
    quantScale: opts.quantScale ?? hdr.quantScale,
    version: hdr.version,
    precision,
  };
}
