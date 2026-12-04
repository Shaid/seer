import { describe, it, expect } from 'vitest';
import {
  createCpu65816,
  run65816,
  wramIndex65816,
  P65816,
  type Cpu65816,
} from '../wdc65816-cpu.js';

/**
 * Hand-assembled programs with hand-computed expected state (65816 datasheet
 * semantics), not outputs captured from this implementation.
 */

const BASE = 0xc08000;
/** ROM image at $C0:8000 plus a data block at $C0:9000. */
function rom(code: number[], data: number[] = []): (a: number) => number | undefined {
  return (a) => {
    if (a >= BASE && a < BASE + code.length) return code[a - BASE];
    if (a >= 0xc09000 && a < 0xc09000 + data.length) return data[a - 0xc09000];
    return undefined;
  };
}
/** Run `code` from $C0:8000 until PC reaches the end of the code. */
function exec(
  code: number[],
  data: number[] = [],
  setup?: (c: Cpu65816) => void,
  maxSteps = 10_000,
): Cpu65816 {
  const cpu = createCpu65816();
  cpu.pb = 0xc0;
  cpu.pc = 0x8000;
  setup?.(cpu);
  const end = 0x8000 + code.length;
  run65816(cpu, rom(code, data), (c) => c.pb === 0xc0 && c.pc === end, maxSteps);
  return cpu;
}
const { N, V, Z, C } = P65816;

describe('run65816', () => {
  it('16-bit copy loop: long,X load, long,X store, INX, CPX, BNE', () => {
    const code = [
      0xc2,
      0x30, //             REP #$30
      0xa2,
      0x00,
      0x00, //       LDX #$0000
      0xbf,
      0x00,
      0x90,
      0xc0, // LDA $C09000,X
      0x9f,
      0x00,
      0x20,
      0x7e, // STA $7E2000,X
      0xe8,
      0xe8, //             INX ; INX
      0xe0,
      0x04,
      0x00, //       CPX #$0004
      0xd0,
      0xf1, //             BNE -15 (to LDA)
    ];
    const cpu = exec(code, [0x11, 0x22, 0x33, 0x44]);
    expect([...cpu.wram.subarray(0x2000, 0x2004)]).toEqual([0x11, 0x22, 0x33, 0x44]);
    expect(cpu.a).toBe(0x4433);
    expect(cpu.x).toBe(4);
    expect(cpu.p & Z).toBe(Z);
  });

  it('null control: the same loop without REP runs 8-bit and copies different bytes', () => {
    const code = [
      0xea,
      0xea, //             NOP ; NOP (instead of REP #$30)
      0xa2,
      0x00, //             LDX #$00
      0xbf,
      0x00,
      0x90,
      0xc0, // LDA $C09000,X
      0x9f,
      0x00,
      0x20,
      0x7e, // STA $7E2000,X
      0xe8,
      0xe8, //             INX ; INX
      0xe0,
      0x04, //             CPX #$04
      0xd0,
      0xf2, //             BNE -14
    ];
    const cpu = exec(code, [0x11, 0x22, 0x33, 0x44]);
    expect([...cpu.wram.subarray(0x2000, 0x2004)]).toEqual([0x11, 0x00, 0x33, 0x00]);
  });

  it('ADC/SBC binary flags at 8 and 16 bits', () => {
    // CLC ; LDA #$7F ; ADC #$01  -> $80, V=1 N=1 C=0
    let cpu = exec([0x18, 0xa9, 0x7f, 0x69, 0x01]);
    expect(cpu.a & 0xff).toBe(0x80);
    expect(cpu.p & (N | V | C)).toBe(N | V);
    // SEC ; LDA #$00 ; SBC #$01 -> $FF, borrow (C=0), N=1
    cpu = exec([0x38, 0xa9, 0x00, 0xe9, 0x01]);
    expect(cpu.a & 0xff).toBe(0xff);
    expect(cpu.p & (N | C)).toBe(N);
    // REP #$20 ; CLC ; LDA #$FFFF ; ADC #$0001 -> $0000, C=1 Z=1
    cpu = exec([0xc2, 0x20, 0x18, 0xa9, 0xff, 0xff, 0x69, 0x01, 0x00]);
    expect(cpu.a).toBe(0);
    expect(cpu.p & (C | Z)).toBe(C | Z);
  });

  it('8-bit A writes keep B; XBA swaps', () => {
    // REP #$20 ; LDA #$1234 ; SEP #$20 ; LDA #$56 ; XBA
    const cpu = exec([0xc2, 0x20, 0xa9, 0x34, 0x12, 0xe2, 0x20, 0xa9, 0x56, 0xeb]);
    expect(cpu.a).toBe(0x5612);
    expect(cpu.p & (N | Z)).toBe(0);
  });

  it('JSL/RTL and JSR/RTS balance the stack', () => {
    const code: number[] = new Array(0x210).fill(0xea);
    code.splice(0x000, 4, 0x22, 0x00, 0x81, 0xc0); // JSL $C08100
    code.splice(0x004, 2, 0x80, 0x7e); //             BRA +126 -> $C08084 (skip filler)
    code.splice(0x100, 4, 0x20, 0x00, 0x82, 0x6b); // JSR $8200 ; RTL
    code.splice(0x200, 3, 0xa9, 0x42, 0x60); //       LDA #$42 ; RTS
    const cpu = createCpu65816();
    cpu.pb = 0xc0;
    cpu.pc = 0x8000;
    run65816(cpu, rom(code), (c) => c.pc === 0x8084);
    expect(cpu.a & 0xff).toBe(0x42);
    expect(cpu.s).toBe(0x1fff);
    expect(cpu.wram[0x1fff]).toBe(0xc0); // PB pushed by JSL
    expect(cpu.wram[0x1ffe]).toBe(0x80); // return-1 = $8003
    expect(cpu.wram[0x1ffd]).toBe(0x03);
  });

  it('MVN copies A+1 bytes ascending and sets DB to the destination bank', () => {
    const code = [
      0xc2,
      0x30, //       REP #$30
      0xa9,
      0x03,
      0x00, // LDA #$0003
      0xa2,
      0x00,
      0x90, // LDX #$9000
      0xa0,
      0x00,
      0x30, // LDY #$3000
      0x54,
      0x7e,
      0xc0, // MVN $C0,$7E
    ];
    const cpu = exec(code, [1, 2, 3, 4, 5]);
    expect([...cpu.wram.subarray(0x3000, 0x3005)]).toEqual([1, 2, 3, 4, 0]);
    expect(cpu.a).toBe(0xffff);
    expect(cpu.x).toBe(0x9004);
    expect(cpu.y).toBe(0x3004);
    expect(cpu.db).toBe(0x7e);
  });

  it('read-modify-write on memory: ASL, ROL, INC, TSB, TRB', () => {
    const code = [
      0xa9,
      0x81,
      0x85,
      0x10, // LDA #$81 ; STA $10
      0x06,
      0x10, //             ASL $10      -> $02, C=1
      0x26,
      0x10, //             ROL $10      -> $05, C=0
      0xee,
      0x10,
      0x00, //       INC $0010    -> $06
      0xa9,
      0xf0,
      0x04,
      0x10, // LDA #$F0 ; TSB $10 -> $F6, Z=1 (A & $06 = 0)
      0xa9,
      0x30,
      0x14,
      0x10, // LDA #$30 ; TRB $10 -> $C6, Z=0
    ];
    const cpu = exec(code);
    expect(cpu.wram[0x10]).toBe(0xc6);
    expect(cpu.p & Z).toBe(0);
  });

  it('JMP (abs,X) reads its pointer from the program bank', () => {
    const code: number[] = new Array(0x30).fill(0xea);
    code.splice(0, 5, 0xa2, 0x02, 0x7c, 0x20, 0x80); // LDX #$02 ; JMP ($8020,X)
    code.splice(0x20, 4, 0x00, 0x00, 0x28, 0x80); //  table: $0000, $8028
    code.splice(0x28, 3, 0xa9, 0x99, 0xdb); //        LDA #$99 ; STP
    const cpu = createCpu65816();
    cpu.pb = 0xc0;
    cpu.pc = 0x8000;
    run65816(cpu, rom(code), (c) => c.pc === 0x802a);
    expect(cpu.a & 0xff).toBe(0x99);
  });

  it('hooks see MMIO before WRAM/ROM', () => {
    const regs: Record<number, number> = {};
    // LDA #$12 ; STA $4202 ; LDA #$10 ; STA $4203 ; LDA $4216
    const code = [0xa9, 0x12, 0x8d, 0x02, 0x42, 0xa9, 0x10, 0x8d, 0x03, 0x42, 0xad, 0x16, 0x42];
    const cpu = createCpu65816();
    cpu.pb = 0xc0;
    cpu.pc = 0x8000;
    run65816(cpu, rom(code), (c) => c.pc === 0x800d, 100, {
      write: (a, v) => ((a & 0xffff) >= 0x4200 ? ((regs[a & 0xffff] = v), true) : false),
      read: (a) => ((a & 0xffff) === 0x4216 ? (regs[0x4202]! * regs[0x4203]!) & 0xff : undefined),
    });
    expect(cpu.a & 0xff).toBe(0x20);
    expect(cpu.ignoredWrites).toBe(0);
  });

  it('throws instead of skipping what it does not support', () => {
    expect(() => exec([0x00, 0x00])).toThrow(/BRK.*0xc08000/);
    expect(() => exec([0xea, 0xdb])).toThrow(/STP.*0xc08001/);
    expect(() => exec([0xf8, 0x69, 0x01])).toThrow(/decimal/);
    expect(() => exec([0x38, 0xfb])).toThrow(/emulation/);
    expect(() => exec([0xad, 0x00, 0x00, 0xea], [], (c) => (c.db = 0xd0))).toThrow(
      /unmapped 0xd00000/,
    );
    expect(() => exec([0x80, 0xfe, 0xea], [], undefined, 50)).toThrow(/maxSteps/);
  });

  it('drops and counts writes outside WRAM', () => {
    const cpu = exec([0xa9, 0x80, 0x8d, 0x00, 0x21, 0x8d, 0x00, 0x00]); // STA $2100 ; STA $0000
    expect(cpu.ignoredWrites).toBe(1);
    expect(cpu.wram[0]).toBe(0x80);
  });
});

describe('wramIndex65816', () => {
  it('maps $7E/$7F and the low-bank mirror', () => {
    expect(wramIndex65816(0x7e1234)).toBe(0x1234);
    expect(wramIndex65816(0x7f0000)).toBe(0x10000);
    expect(wramIndex65816(0x001fff)).toBe(0x1fff);
    expect(wramIndex65816(0x801fff)).toBe(0x1fff);
    expect(wramIndex65816(0x002000)).toBe(-1);
    expect(wramIndex65816(0x401000)).toBe(-1);
  });
});
