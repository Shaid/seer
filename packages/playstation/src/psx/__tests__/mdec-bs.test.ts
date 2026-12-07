import { describe, it, expect } from 'vitest';
import {
  assembleMdecMacroblocks,
  decodeBsMdecCodes,
  decodeBsV2,
  isBsV2,
  parseBsHeader,
  PSX_MDEC_SCALE_TABLE,
  renderMdecMacroblock,
} from '../mdec-bs.js';

/** MSB-first bit writer packing into 16-bit little-endian words, the BS bitstream layout. */
class BitWriter {
  private bits: number[] = [];
  write(value: number, n: number): void {
    for (let i = n - 1; i >= 0; i--) this.bits.push((value >> i) & 1);
  }
  code(s: string): void {
    for (const ch of s) this.bits.push(ch === '1' ? 1 : 0);
  }
  bytes(): Uint8Array {
    while (this.bits.length % 16 !== 0) this.bits.push(0);
    const out = new Uint8Array(this.bits.length / 8);
    for (let w = 0; w < this.bits.length / 16; w++) {
      let v = 0;
      for (let i = 0; i < 16; i++) v = (v << 1) | this.bits[w * 16 + i]!;
      out[w * 2] = v & 0xff;
      out[w * 2 + 1] = v >> 8;
    }
    return out;
  }
}

function bsFrame(
  body: Uint8Array,
  opts: { magic?: number; version?: number; quantScale?: number } = {},
): Uint8Array {
  const out = new Uint8Array(8 + body.length);
  const v = new DataView(out.buffer);
  v.setUint16(0, 0x10, true);
  v.setUint16(2, opts.magic ?? 0x3800, true);
  v.setUint16(4, opts.quantScale ?? 1, true);
  v.setUint16(6, opts.version ?? 2, true);
  out.set(body, 8);
  return out;
}

/** One macroblock whose six blocks are DC-only: [Cr, Cb, Y1, Y2, Y3, Y4]. */
function writeDcMacroblock(w: BitWriter, dcs: number[]): void {
  for (const dc of dcs) {
    w.write(dc & 0x3ff, 10);
    w.code('10'); // EOB
  }
}

describe('BS header', () => {
  it('parses fields and recognises v2', () => {
    const f = bsFrame(new Uint8Array(4), { quantScale: 7 });
    expect(parseBsHeader(f)).toEqual({
      mdecCodeCountDiv2: 0x10,
      magic: 0x3800,
      quantScale: 7,
      version: 2,
    });
    expect(isBsV2(f)).toBe(true);
    expect(isBsV2(bsFrame(new Uint8Array(4), { version: 3 }))).toBe(false);
    expect(isBsV2(new Uint8Array(4))).toBe(false);
  });

  it('rejects a wrong magic or version', () => {
    expect(() => decodeBsV2(bsFrame(new Uint8Array(4), { magic: 0x1234 }), 16, 16)).toThrow(
      /not a BS frame/,
    );
    expect(() => decodeBsV2(bsFrame(new Uint8Array(4), { version: 3 }), 16, 16)).toThrow(
      /unsupported BS version 3/,
    );
  });
});

describe('decodeBsV2', () => {
  it('decodes an all-zero-DC macroblock to mid grey in both back ends', () => {
    const w = new BitWriter();
    writeDcMacroblock(w, [0, 0, 0, 0, 0, 0]);
    const f = bsFrame(w.bytes());
    for (const precision of ['float', 'hardware'] as const) {
      const img = decodeBsV2(f, 16, 16, { precision });
      expect(img.macroblocksDecoded).toBe(1);
      expect(new Set(img.rgb)).toEqual(new Set([128]));
      expect(img.precision).toBe(precision);
    }
  });

  it('lays macroblocks out column-major and leaves undecoded ones black', () => {
    // 32x32 = 2x2 macroblocks; supply 2 (luma bright, then dark), stream ends.
    const w = new BitWriter();
    writeDcMacroblock(w, [0, 0, 100, 100, 100, 100]);
    writeDcMacroblock(w, [0, 0, -100, -100, -100, -100]);
    const img = decodeBsV2(bsFrame(w.bytes()), 32, 32);
    expect(img.macroblocksDecoded).toBe(2);
    expect(img.macroblocksExpected).toBe(4);
    const px = (x: number, y: number) => img.rgb[(y * 32 + x) * 3]!;
    // Column-major: MB0 at (0,0), MB1 directly *below* it at (0,16), not to its right.
    expect(px(4, 4)).toBeGreaterThan(128);
    expect(px(4, 20)).toBeLessThan(128);
    expect(px(20, 4)).toBe(0);
    expect(px(20, 20)).toBe(0);
  });

  it('crops a macroblock-padded canvas to a non-aligned size', () => {
    const w = new BitWriter();
    writeDcMacroblock(w, [0, 0, 0, 0, 0, 0]);
    const img = decodeBsV2(bsFrame(w.bytes()), 10, 6);
    expect(img.rgb.length).toBe(10 * 6 * 3);
  });

  it('decodes an escape-coded AC term and uses the header quant scale unless overridden', () => {
    const w = new BitWriter();
    for (let b = 0; b < 6; b++) {
      w.write(0, 10);
      w.code('000001'); // ESC
      w.write(0, 6); // run 0
      w.write(30, 10); // level 30
      w.code('10');
    }
    const f = bsFrame(w.bytes(), { quantScale: 5 });
    const { codes } = decodeBsMdecCodes(f, 16, 16);
    expect(Array.from(codes[0]![0]!)).toEqual([5 << 10, 30]);
    expect(decodeBsMdecCodes(f, 16, 16, 9).codes[0]![0]![0]).toBe(9 << 10);
  });

  it('throws when not even one macroblock decodes', () => {
    expect(() => decodeBsV2(bsFrame(new Uint8Array(2)), 16, 16)).toThrow(/no macroblocks decoded/);
  });
});

describe('codec parts', () => {
  it('renderMdecMacroblock needs six blocks', () => {
    expect(() => renderMdecMacroblock([new Uint16Array(1)], 'float')).toThrow(/6 code blocks/);
  });

  it('assembleMdecMacroblocks tolerates a short list', () => {
    expect(assembleMdecMacroblocks([], 16, 16).every((v) => v === 0)).toBe(true);
  });

  it("the scale table matches the psx-spx closed form (floored, one's-complement negatives)", () => {
    const s: number[] = [];
    for (let u = 0; u < 8; u++)
      s.push(Math.floor(Math.cos((u * Math.PI) / 16) * 32768 * (u === 0 ? Math.SQRT1_2 : 1)));
    const expected: number[] = [];
    for (let u = 0; u < 8; u++) {
      for (let x = 0; x < 8; x++) {
        let t = ((2 * x + 1) * u) % 32;
        let negative = false;
        if (t > 16) t = 32 - t;
        if (t > 8) {
          t = 16 - t;
          negative = true;
        }
        expected.push(negative ? ~s[t]! : s[t]!);
      }
    }
    expect([...PSX_MDEC_SCALE_TABLE]).toEqual(expected);
  });
});
