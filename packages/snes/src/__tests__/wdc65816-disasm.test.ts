import { describe, it, expect } from 'vitest';
import {
  decode65816,
  walk65816,
  nextFlags65816,
  isTerminator65816,
  insnLength65816,
  isDefinedOpcode65816,
  DEFINED_OPCODE_COUNT_65816,
  type BusRead65816,
  type Flags65816,
} from '../wdc65816-disasm.js';

/** A bus with `bytes` placed at 24-bit `base`; everything else unmapped. */
function bus(base: number, bytes: number[]): BusRead65816 {
  return (a) => (a >= base && a < base + bytes.length ? bytes[a - base] : undefined);
}
/** Linear decode of `count` instructions, carrying flags through REP/SEP. */
function listing(read: BusRead65816, pc: number, f: Flags65816, count: number): string[] {
  const out: string[] = [];
  for (let n = 0; n < count; n++) {
    const i = decode65816(read, pc, f);
    if (!i) break;
    out.push(i.text);
    f = nextFlags65816(i, f);
    pc = (pc & 0xff0000) | ((pc + i.len) & 0xffff);
  }
  return out;
}

const F8: Flags65816 = { m: true, x: true };
const F16: Flags65816 = { m: false, x: false };

// Hand-assembled: immediate widths change after each REP/SEP.
const WIDTHS = [
  0xc2,
  0x30, //       REP #$30      -> M=0 X=0
  0xa9,
  0x34,
  0x12, // LDA #$1234
  0xa2,
  0xff,
  0x00, // LDX #$00FF
  0xe2,
  0x20, //       SEP #$20      -> M=1 X=0
  0xa9,
  0x12, //       LDA #$12
  0xa0,
  0x00,
  0x01, // LDY #$0100
  0xe2,
  0x10, //       SEP #$10      -> M=1 X=1
  0xa0,
  0x05, //       LDY #$05
  0x60, //             RTS
];

describe('decode65816', () => {
  it('defines all 256 opcodes', () => {
    expect(DEFINED_OPCODE_COUNT_65816).toBe(256);
    expect(isDefinedOpcode65816(0xdb)).toBe(true);
  });

  it('tracks M/X immediate widths through REP/SEP', () => {
    expect(listing(bus(0xc08000, WIDTHS), 0xc08000, F8, 9)).toEqual([
      'REP #$30',
      'LDA #$1234',
      'LDX #$00FF',
      'SEP #$20',
      'LDA #$12',
      'LDY #$0100',
      'SEP #$10',
      'LDY #$05',
      'RTS',
    ]);
  });

  it('null control: ignoring REP (flags pinned 8-bit) desynchronises the same bytes', () => {
    const read = bus(0xc08000, WIDTHS);
    const out: string[] = [];
    let pc = 0xc08000;
    for (let n = 0; n < 4; n++) {
      const i = decode65816(read, pc, F8)!;
      out.push(i.text);
      pc += i.len;
    }
    expect(out[1]).toBe('LDA #$34');
    expect(out[2]).not.toBe('LDX #$00FF'); // 0x12 now decodes as ORA ($A2)
    expect(out[2]).toBe('ORA ($A2)');
  });

  it('immediate lengths follow the right flag', () => {
    expect(insnLength65816('immM', { m: false, x: true })).toBe(3);
    expect(insnLength65816('immX', { m: false, x: true })).toBe(2);
    expect(decode65816(bus(0, [0xc9, 0x00, 0x80]), 0, { m: false, x: true })!.text).toBe(
      'CMP #$8000',
    );
    expect(decode65816(bus(0, [0xe0, 0x00, 0x80]), 0, { m: false, x: true })!.text).toBe(
      'CPX #$00',
    );
    expect(decode65816(bus(0, [0x89, 0x40]), 0, F8)!.text).toBe('BIT #$40');
  });

  it('control-flow targets: branches, BRL, JSR/JMP (same bank), JSL/JML', () => {
    const d = (bytes: number[], pc: number) => decode65816(bus(pc, bytes), pc, F16)!;
    expect(d([0xd0, 0xfe], 0xc08010).target).toBe(0xc08010); // BNE to self
    expect(d([0x80, 0x10], 0xc08010).text).toBe('BRA $C08022');
    expect(d([0x82, 0x00, 0x80], 0xc08000).target).toBe(0xc00003); // BRL -32768 wraps in bank
    expect(d([0x20, 0x34, 0x12], 0xc58000).target).toBe(0xc51234);
    expect(d([0x22, 0x9c, 0x04, 0xc0], 0x00ff00).text).toBe('JSL $C0049C');
    expect(d([0x5c, 0x00, 0x80, 0xfd], 0x00ff00).target).toBe(0xfd8000);
    expect(d([0x7c, 0x00, 0x90], 0xc08000).target).toBeUndefined(); // JMP (abs,X)
    expect(d([0x54, 0x7e, 0xc0], 0xc08000).text).toBe('MVN $C0,$7E'); // src,dst; encoded dst,src
  });

  it('operand fetch wraps within the bank and stops at unmapped bytes', () => {
    const read: BusRead65816 = (a) =>
      a === 0xc0ffff ? 0xa9 : a === 0xc00000 ? 0x34 : a === 0xc00001 ? 0x12 : undefined;
    expect(decode65816(read, 0xc0ffff, F16)!.text).toBe('LDA #$1234');
    expect(decode65816(bus(0, [0xa9, 0x34]), 0, F16)).toBeNull();
  });
});

describe('nextFlags65816 / isTerminator65816', () => {
  it('REP clears and SEP sets only the selected bits', () => {
    const rep = decode65816(bus(0, [0xc2, 0x20]), 0, F8)!;
    expect(nextFlags65816(rep, F8)).toEqual({ m: false, x: true });
    const sep = decode65816(bus(0, [0xe2, 0x10]), 0, F16)!;
    expect(nextFlags65816(sep, F16)).toEqual({ m: false, x: true });
  });
  it('terminators', () => {
    const t = (b: number[]) => isTerminator65816(decode65816(bus(0, b), 0, F8)!);
    expect(t([0x60])).toBe(true);
    expect(t([0x6b])).toBe(true);
    expect(t([0x80, 0x00])).toBe(true);
    expect(t([0x20, 0x00, 0x80])).toBe(false); // JSR returns
    expect(t([0xd0, 0x00])).toBe(false);
  });
});

describe('walk65816', () => {
  // $C0:8000  REP #$20 ; JSR $8010 ; JSL $C18000 ; BEQ +1 ; RTS ; BRK
  // $C0:8010  LDA #$1234 (decoded 16-bit only because flags flow into the JSR target) ; RTS
  const prog: number[] = new Array(0x20).fill(0xea);
  prog.splice(0x00, 12, 0xc2, 0x20, 0x20, 0x10, 0x80, 0x22, 0x00, 0x80, 0xc1, 0xf0, 0x01, 0x60);
  prog[0x0c] = 0x00; // BRK, reached via the taken BEQ
  prog.splice(0x10, 4, 0xa9, 0x34, 0x12, 0x60);
  const read = bus(0xc08000, prog);

  it('follows calls and branches, carries flags, records long targets and bad paths', () => {
    const w = walk65816(read, [[0xc08000, F8]]);
    expect(w.insns.get(0xc08010)!.text).toBe('LDA #$1234');
    expect(w.insns.get(0xc08013)!.text).toBe('RTS');
    expect(w.longTargets.get(0xc18000)).toEqual([0xc08005]);
    // C1:8000 is unmapped, and the BEQ target C0:800C is a BRK
    expect(w.bad.sort()).toEqual([0xc0800c, 0xc18000]);
    expect(w.insns.has(0xc0800b)).toBe(true); // RTS fall-through after BEQ
  });

  it('canFollow keeps the walk to one routine; limit caps it', () => {
    const w = walk65816(read, [[0xc08000, F8]], { canFollow: () => false });
    expect([...w.insns.keys()].sort()).toEqual([0xc08000, 0xc08002, 0xc08005, 0xc08009, 0xc0800b]);
    expect(w.bad).toEqual([]);
    expect(walk65816(read, [[0xc08000, F8]], { limit: 2, canFollow: () => false }).insns.size).toBe(
      2,
    );
  });
});
