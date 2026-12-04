/**
 * A small, strict 65816 (SNES main CPU) interpreter for running a game's own
 * routines — decompressors, table builders, checksum loops — against the real
 * ROM, to get ground-truth output for a reimplementation to match.
 *
 * Scope:
 * - Native mode only (E=0). The complete native-mode instruction set,
 *   binary arithmetic, all addressing modes, MVN/MVP.
 * - **Anything outside that scope throws, never silently no-ops**: BRK, COP,
 *   RTI, WAI, STP, `XCE` into emulation mode, and ADC/SBC with the D (decimal)
 *   flag set. A bounded interpreter that skipped an instruction would hand
 *   back plausible wrong output; a throw names the instruction and address.
 * - No cycle counting, interrupts, DMA or PPU/APU registers.
 *
 * Memory: 128 KB WRAM at `$7E/$7F`, mirrored at `$00-$3F/$80-$BF:0000-1FFF`;
 * everything else is read through `readRom` (pair it with `rom-mapping.ts`).
 * An unmapped read throws. Writes outside WRAM are dropped and counted in
 * `ignoredWrites` (a decompressor writing to a PPU port shows up there).
 * Optional {@link Cpu65816Hooks} see every access first, for MMIO such as the
 * `$4202/$4203` multiplier or for logging.
 *
 * Generalised from ceres's Trials of Mana interpreter (tools/secretofmana2),
 * which reproduces the game's own LZ decompressor output byte for byte.
 * Instruction semantics: WDC W65C816S datasheet; flag rules as in the
 * 6502-family ADC/SBC/CMP/BIT conventions (BIT # changes only Z).
 */

/** CPU state. `p` holds N V M X D I Z C = 0x80 0x40 0x20 0x10 0x08 0x04 0x02 0x01. */
export interface Cpu65816 {
  a: number;
  x: number;
  y: number;
  s: number;
  d: number;
  /** Data bank. */
  db: number;
  /** Program bank. */
  pb: number;
  /** 16-bit PC within `pb`. */
  pc: number;
  p: number;
  /** 128 KB WRAM (`$7E0000-$7FFFFF`). */
  wram: Uint8Array;
  /** Writes outside WRAM (dropped unless a hook claimed them). */
  ignoredWrites: number;
  /** Instructions executed so far (also the `maxSteps` counter). */
  steps: number;
}

/** A ROM byte fetch: 24-bit CPU address -> byte, or `undefined` if unmapped. */
export type RomRead65816 = (cpu24: number) => number | undefined;

/** Optional bus hooks, consulted before WRAM/ROM on every access. */
export interface Cpu65816Hooks {
  /** Return a byte to override the read, or `undefined` to fall through to WRAM/ROM. */
  read?: (addr: number, cpu: Cpu65816) => number | undefined;
  /** Return `true` if the hook handled the write (it is then not stored or counted). */
  write?: (addr: number, value: number, cpu: Cpu65816) => boolean;
}

/** P register bits. */
export const P65816 = {
  N: 0x80,
  V: 0x40,
  M: 0x20,
  X: 0x10,
  D: 0x08,
  I: 0x04,
  Z: 0x02,
  C: 0x01,
} as const;

/** New native-mode CPU, 8-bit A and X/Y (`p = 0x30`), stack at `$1FFF`. */
export function createCpu65816(wram: Uint8Array = new Uint8Array(0x20000)): Cpu65816 {
  if (wram.length < 0x20000) throw new RangeError(`WRAM must be 128 KB, got ${wram.length} bytes`);
  return {
    a: 0,
    x: 0,
    y: 0,
    s: 0x1fff,
    d: 0,
    db: 0,
    pb: 0,
    pc: 0,
    p: 0x30,
    wram,
    ignoredWrites: 0,
    steps: 0,
  };
}

/** WRAM index for a 24-bit address, or -1. */
export function wramIndex65816(addr: number): number {
  const bank = (addr >>> 16) & 0xff;
  const off = addr & 0xffff;
  if (bank === 0x7e) return off;
  if (bank === 0x7f) return 0x10000 + off;
  if ((bank & 0x40) === 0 && off < 0x2000) return off;
  return -1;
}

const { N, V, M, X, D, I, Z, C } = P65816;

/**
 * Execute from `cpu.pb:cpu.pc` until `stopAt(cpu)` returns true (checked
 * before each instruction). Throws on an unsupported instruction, an
 * unmapped read, or after `maxSteps` instructions.
 *
 * Typical use: push a sentinel return address, point PC at the routine,
 * `stopAt: c => c.pb === 0 && c.pc === SENTINEL`.
 */
export function run65816(
  cpu: Cpu65816,
  readRom: RomRead65816,
  stopAt: (cpu: Cpu65816) => boolean,
  maxSteps = 5_000_000,
  hooks: Cpu65816Hooks = {},
): void {
  let pcAddr = 0;
  const fail = (what: string): never => {
    throw new Error(`${what} at 0x${pcAddr.toString(16).padStart(6, '0')}`);
  };
  const rd = (addr: number): number => {
    addr &= 0xffffff;
    if (hooks.read) {
      const h = hooks.read(addr, cpu);
      if (h !== undefined) return h & 0xff;
    }
    const w = wramIndex65816(addr);
    if (w >= 0) return cpu.wram[w]!;
    const r = readRom(addr);
    if (r === undefined) return fail(`read of unmapped 0x${addr.toString(16)}`);
    return r;
  };
  const wr = (addr: number, v: number): void => {
    addr &= 0xffffff;
    if (hooks.write && hooks.write(addr, v & 0xff, cpu)) return;
    const w = wramIndex65816(addr);
    if (w >= 0) cpu.wram[w] = v & 0xff;
    else cpu.ignoredWrites++;
  };
  const m8 = (): boolean => (cpu.p & M) !== 0;
  const x8 = (): boolean => (cpu.p & X) !== 0;
  const fetch8 = (): number => {
    const v = rd((cpu.pb << 16) | cpu.pc);
    cpu.pc = (cpu.pc + 1) & 0xffff;
    return v;
  };
  const fetch16 = (): number => fetch8() | (fetch8() << 8);
  const fetch24 = (): number => fetch16() | (fetch8() << 16);
  const rd16 = (addr: number): number => rd(addr) | (rd(addr + 1) << 8);
  /** 16-bit read that wraps within bank 0 (direct-page and stack pointers). */
  const rd16b0 = (addr: number): number => rd(addr & 0xffff) | (rd((addr + 1) & 0xffff) << 8);
  const wr16 = (addr: number, v: number): void => {
    wr(addr, v);
    wr(addr + 1, v >> 8);
  };
  const push8 = (v: number): void => {
    wr(cpu.s, v);
    cpu.s = (cpu.s - 1) & 0xffff;
  };
  const push16 = (v: number): void => {
    push8(v >> 8);
    push8(v & 0xff);
  };
  const pull8 = (): number => {
    cpu.s = (cpu.s + 1) & 0xffff;
    return rd(cpu.s);
  };
  const pull16 = (): number => pull8() | (pull8() << 8);
  const setNZ = (v: number, eight: boolean): void => {
    const sign = eight ? 0x80 : 0x8000;
    const mask = eight ? 0xff : 0xffff;
    cpu.p = (cpu.p & ~(N | Z)) | (v & sign ? N : 0) | ((v & mask) === 0 ? Z : 0);
  };
  const ix = (): number => (x8() ? cpu.x & 0xff : cpu.x);
  const iy = (): number => (x8() ? cpu.y & 0xff : cpu.y);
  const dpAddr = (o: number): number => (cpu.d + o) & 0xffff;
  const ea = {
    dp: (): number => dpAddr(fetch8()),
    dpx: (): number => dpAddr(fetch8() + ix()),
    dpy: (): number => dpAddr(fetch8() + iy()),
    abs: (): number => (cpu.db << 16) | fetch16(),
    absx: (): number => (((cpu.db << 16) | fetch16()) + ix()) & 0xffffff,
    absy: (): number => (((cpu.db << 16) | fetch16()) + iy()) & 0xffffff,
    long: (): number => fetch24(),
    longx: (): number => (fetch24() + ix()) & 0xffffff,
    sr: (): number => (cpu.s + fetch8()) & 0xffff,
    dpind: (): number => (cpu.db << 16) | rd16b0(dpAddr(fetch8())),
    dpindx: (): number => (cpu.db << 16) | rd16b0(dpAddr(fetch8() + ix())),
    dpindy: (): number => (((cpu.db << 16) | rd16b0(dpAddr(fetch8()))) + iy()) & 0xffffff,
    dpindl: (): number => {
      const p = dpAddr(fetch8());
      return rd16b0(p) | (rd((p + 2) & 0xffff) << 16);
    },
    dpindly: (): number => {
      const p = dpAddr(fetch8());
      return ((rd16b0(p) | (rd((p + 2) & 0xffff) << 16)) + iy()) & 0xffffff;
    },
    srindy: (): number => {
      const p = (cpu.s + fetch8()) & 0xffff;
      return (((cpu.db << 16) | rd16b0(p)) + iy()) & 0xffffff;
    },
  };
  type EA = keyof typeof ea;
  const load = (addr: number, eight: boolean): number => (eight ? rd(addr) : rd16(addr));
  const store = (addr: number, v: number, eight: boolean): void => {
    if (eight) wr(addr, v);
    else wr16(addr, v);
  };
  const setA = (v: number, eight: boolean): void => {
    cpu.a = eight ? (cpu.a & 0xff00) | (v & 0xff) : v & 0xffff;
  };
  const aluOp = (kind: number, v: number): void => {
    const eight = m8();
    const mask = eight ? 0xff : 0xffff;
    const sign = eight ? 0x80 : 0x8000;
    const a = cpu.a & mask;
    switch (kind) {
      case 0:
        setA(a | v, eight);
        setNZ(cpu.a, eight);
        break; // ORA
      case 1:
        setA(a & v, eight);
        setNZ(cpu.a, eight);
        break; // AND
      case 2:
        setA(a ^ v, eight);
        setNZ(cpu.a, eight);
        break; // EOR
      case 3: {
        // ADC
        if (cpu.p & D) fail('decimal-mode ADC (unsupported)');
        const r = a + v + (cpu.p & C);
        cpu.p = (cpu.p & ~(C | V)) | (r > mask ? C : 0) | (~(a ^ v) & (a ^ r) & sign ? V : 0);
        setA(r, eight);
        setNZ(cpu.a, eight);
        break;
      }
      case 5:
        setA(v, eight);
        setNZ(cpu.a, eight);
        break; // LDA
      case 6:
        cpu.p = (cpu.p & ~C) | (a >= v ? C : 0);
        setNZ(a - v, eight);
        break; // CMP
      case 7: {
        // SBC
        if (cpu.p & D) fail('decimal-mode SBC (unsupported)');
        const vv = ~v & mask;
        const r = a + vv + (cpu.p & C);
        cpu.p = (cpu.p & ~(C | V)) | (r > mask ? C : 0) | (~(a ^ vv) & (a ^ r) & sign ? V : 0);
        setA(r, eight);
        setNZ(cpu.a, eight);
        break;
      }
    }
  };
  const compare = (reg: number, v: number, eight: boolean): void => {
    const r = reg & (eight ? 0xff : 0xffff);
    cpu.p = (cpu.p & ~C) | (r >= v ? C : 0);
    setNZ(r - v, eight);
  };
  /** ASL/ROL/LSR/ROR (kind 0-3) on a value of the accumulator width; returns the result and sets N Z C. */
  const shift = (kind: number, v: number): number => {
    const eight = m8();
    const mask = eight ? 0xff : 0xffff;
    const top = eight ? 0x80 : 0x8000;
    const cin = cpu.p & C;
    let r: number;
    let cout: number;
    if (kind < 2) {
      cout = v & top ? 1 : 0;
      r = ((v << 1) | (kind === 1 ? cin : 0)) & mask;
    } else {
      cout = v & 1;
      r = (v >> 1) | (kind === 3 && cin ? top : 0);
    }
    cpu.p = (cpu.p & ~C) | cout;
    setNZ(r, eight);
    return r;
  };
  /** Read-modify-write at `addr` (accumulator width). */
  const rmw = (addr: number, f: (v: number) => number): void => {
    const eight = m8();
    store(addr, f(load(addr, eight)), eight);
  };
  const incdec = (v: number, delta: number): number => {
    const eight = m8();
    const r = (v + delta) & (eight ? 0xff : 0xffff);
    setNZ(r, eight);
    return r;
  };
  const branch = (cond: boolean): void => {
    const o = fetch8();
    if (cond) cpu.pc = (cpu.pc + (o & 0x80 ? o - 0x100 : o)) & 0xffff;
  };
  const ALU_EA: Record<number, EA> = {
    0x01: 'dpindx',
    0x03: 'sr',
    0x05: 'dp',
    0x07: 'dpindl',
    0x0d: 'abs',
    0x0f: 'long',
    0x11: 'dpindy',
    0x12: 'dpind',
    0x13: 'srindy',
    0x15: 'dpx',
    0x17: 'dpindly',
    0x19: 'absy',
    0x1d: 'absx',
    0x1f: 'longx',
  };
  const SHIFT_EA: Record<number, EA> = { 0x06: 'dp', 0x0e: 'abs', 0x16: 'dpx', 0x1e: 'absx' };

  for (; cpu.steps < maxSteps; cpu.steps++) {
    if (stopAt(cpu)) return;
    pcAddr = (cpu.pb << 16) | cpu.pc;
    const op = fetch8();
    const lo5 = op & 0x1f;
    const grp = op >> 5;
    // ALU group (ORA AND EOR ADC STA LDA CMP SBC), every memory operand mode.
    const aluMode = ALU_EA[lo5];
    if (aluMode !== undefined) {
      const eight = m8();
      const addr = ea[aluMode]();
      if (grp === 4)
        store(addr, cpu.a, eight); // STA
      else aluOp(grp, load(addr, eight));
      continue;
    }
    // ASL ROL LSR ROR on memory (grp 0-3).
    const shiftMode = SHIFT_EA[lo5];
    if (shiftMode !== undefined && grp < 4) {
      rmw(ea[shiftMode](), (v) => shift(grp, v));
      continue;
    }
    switch (op) {
      // Immediates (ORA AND EOR ADC LDA CMP SBC #).
      case 0x09:
      case 0x29:
      case 0x49:
      case 0x69:
      case 0xa9:
      case 0xc9:
      case 0xe9:
        aluOp(grp, m8() ? fetch8() : fetch16());
        break;
      // Accumulator shifts.
      case 0x0a:
      case 0x2a:
      case 0x4a:
      case 0x6a: {
        const eight = m8();
        setA(shift(grp, cpu.a & (eight ? 0xff : 0xffff)), eight);
        break;
      }
      // Flags.
      case 0x18:
        cpu.p &= ~C;
        break;
      case 0x38:
        cpu.p |= C;
        break;
      case 0x58:
        cpu.p &= ~I;
        break;
      case 0x78:
        cpu.p |= I;
        break;
      case 0xb8:
        cpu.p &= ~V;
        break;
      case 0xd8:
        cpu.p &= ~D;
        break;
      case 0xf8:
        cpu.p |= D;
        break; // allowed; decimal ADC/SBC then throws
      case 0xc2:
        cpu.p &= ~fetch8();
        break; // REP
      case 0xe2: // SEP
        cpu.p |= fetch8();
        if (cpu.p & X) {
          cpu.x &= 0xff;
          cpu.y &= 0xff;
        }
        break;
      case 0xfb: // XCE: native only — C must be clear (E stays 0, C receives the old E = 0)
        if (cpu.p & C) fail('XCE into emulation mode (unsupported)');
        break;
      // INC/DEC.
      case 0x1a: {
        const e = m8();
        setA(incdec(cpu.a & (e ? 0xff : 0xffff), 1), e);
        break;
      }
      case 0x3a: {
        const e = m8();
        setA(incdec(cpu.a & (e ? 0xff : 0xffff), -1), e);
        break;
      }
      case 0xe6:
      case 0xee:
      case 0xf6:
      case 0xfe:
        rmw(ea[op === 0xe6 ? 'dp' : op === 0xee ? 'abs' : op === 0xf6 ? 'dpx' : 'absx'](), (v) =>
          incdec(v, 1),
        );
        break;
      case 0xc6:
      case 0xce:
      case 0xd6:
      case 0xde:
        rmw(ea[op === 0xc6 ? 'dp' : op === 0xce ? 'abs' : op === 0xd6 ? 'dpx' : 'absx'](), (v) =>
          incdec(v, -1),
        );
        break;
      case 0xe8: {
        const e = x8();
        cpu.x = (cpu.x + 1) & (e ? 0xff : 0xffff);
        setNZ(cpu.x, e);
        break;
      }
      case 0xc8: {
        const e = x8();
        cpu.y = (cpu.y + 1) & (e ? 0xff : 0xffff);
        setNZ(cpu.y, e);
        break;
      }
      case 0xca: {
        const e = x8();
        cpu.x = (cpu.x - 1) & (e ? 0xff : 0xffff);
        setNZ(cpu.x, e);
        break;
      }
      case 0x88: {
        const e = x8();
        cpu.y = (cpu.y - 1) & (e ? 0xff : 0xffff);
        setNZ(cpu.y, e);
        break;
      }
      // TSB/TRB: Z from A & mem, then set/clear A's bits in mem.
      case 0x04:
      case 0x0c:
      case 0x14:
      case 0x1c: {
        const eight = m8();
        const mask = eight ? 0xff : 0xffff;
        const addr = ea[op === 0x04 || op === 0x14 ? 'dp' : 'abs']();
        const v = load(addr, eight);
        const a = cpu.a & mask;
        cpu.p = (cpu.p & ~Z) | ((a & v) === 0 ? Z : 0);
        store(addr, op < 0x10 ? v | a : v & ~a & mask, eight);
        break;
      }
      // Index loads/stores/compares.
      case 0xa2: {
        const e = x8();
        cpu.x = e ? fetch8() : fetch16();
        setNZ(cpu.x, e);
        break;
      }
      case 0xa0: {
        const e = x8();
        cpu.y = e ? fetch8() : fetch16();
        setNZ(cpu.y, e);
        break;
      }
      case 0xa6:
      case 0xae:
      case 0xb6:
      case 0xbe: {
        const e = x8();
        cpu.x = load(
          ea[op === 0xa6 ? 'dp' : op === 0xae ? 'abs' : op === 0xb6 ? 'dpy' : 'absy'](),
          e,
        );
        setNZ(cpu.x, e);
        break;
      }
      case 0xa4:
      case 0xac:
      case 0xb4:
      case 0xbc: {
        const e = x8();
        cpu.y = load(
          ea[op === 0xa4 ? 'dp' : op === 0xac ? 'abs' : op === 0xb4 ? 'dpx' : 'absx'](),
          e,
        );
        setNZ(cpu.y, e);
        break;
      }
      case 0x86:
      case 0x8e:
      case 0x96:
        store(ea[op === 0x86 ? 'dp' : op === 0x8e ? 'abs' : 'dpy'](), cpu.x, x8());
        break;
      case 0x84:
      case 0x8c:
      case 0x94:
        store(ea[op === 0x84 ? 'dp' : op === 0x8c ? 'abs' : 'dpx'](), cpu.y, x8());
        break;
      case 0x64:
      case 0x74:
      case 0x9c:
      case 0x9e:
        store(
          ea[op === 0x64 ? 'dp' : op === 0x74 ? 'dpx' : op === 0x9c ? 'abs' : 'absx'](),
          0,
          m8(),
        );
        break;
      case 0xc0: {
        const e = x8();
        compare(cpu.y, e ? fetch8() : fetch16(), e);
        break;
      }
      case 0xe0: {
        const e = x8();
        compare(cpu.x, e ? fetch8() : fetch16(), e);
        break;
      }
      case 0xc4:
      case 0xcc: {
        const e = x8();
        compare(cpu.y, load(ea[op === 0xc4 ? 'dp' : 'abs'](), e), e);
        break;
      }
      case 0xe4:
      case 0xec: {
        const e = x8();
        compare(cpu.x, load(ea[op === 0xe4 ? 'dp' : 'abs'](), e), e);
        break;
      }
      // BIT: immediate changes only Z; memory forms also copy N and V from the operand.
      case 0x89: {
        const e = m8();
        const v = e ? fetch8() : fetch16();
        cpu.p = (cpu.p & ~Z) | ((cpu.a & (e ? 0xff : 0xffff) & v) === 0 ? Z : 0);
        break;
      }
      case 0x24:
      case 0x2c:
      case 0x34:
      case 0x3c: {
        const e = m8();
        const v = load(
          ea[op === 0x24 ? 'dp' : op === 0x2c ? 'abs' : op === 0x34 ? 'dpx' : 'absx'](),
          e,
        );
        cpu.p =
          (cpu.p & ~(Z | N | V)) |
          ((cpu.a & (e ? 0xff : 0xffff) & v) === 0 ? Z : 0) |
          (v & (e ? 0x80 : 0x8000) ? N : 0) |
          (v & (e ? 0x40 : 0x4000) ? V : 0);
        break;
      }
      // Transfers.
      case 0xaa:
        cpu.x = x8() ? cpu.a & 0xff : cpu.a & 0xffff;
        setNZ(cpu.x, x8());
        break;
      case 0xa8:
        cpu.y = x8() ? cpu.a & 0xff : cpu.a & 0xffff;
        setNZ(cpu.y, x8());
        break;
      case 0x8a:
        setA(cpu.x, m8());
        setNZ(cpu.a, m8());
        break;
      case 0x98:
        setA(cpu.y, m8());
        setNZ(cpu.a, m8());
        break;
      case 0x9b:
        cpu.y = cpu.x;
        setNZ(cpu.y, x8());
        break;
      case 0xbb:
        cpu.x = cpu.y;
        setNZ(cpu.x, x8());
        break;
      case 0x5b:
        cpu.d = cpu.a & 0xffff;
        setNZ(cpu.d, false);
        break;
      case 0x7b:
        cpu.a = cpu.d;
        setNZ(cpu.a, false);
        break;
      case 0x1b:
        cpu.s = cpu.a & 0xffff;
        break;
      case 0x3b:
        cpu.a = cpu.s;
        setNZ(cpu.a, false);
        break;
      case 0xba:
        cpu.x = x8() ? cpu.s & 0xff : cpu.s;
        setNZ(cpu.x, x8());
        break;
      case 0x9a:
        cpu.s = cpu.x & 0xffff;
        break; // native TXS copies all 16 bits (X's high byte is 0 when X=1)
      case 0xeb: {
        const lo = cpu.a & 0xff,
          hi = (cpu.a >> 8) & 0xff;
        cpu.a = (lo << 8) | hi;
        setNZ(hi, true);
        break;
      }
      // Stack.
      case 0x48:
        if (m8()) push8(cpu.a);
        else push16(cpu.a);
        break;
      case 0x68:
        if (m8()) setA(pull8(), true);
        else cpu.a = pull16();
        setNZ(cpu.a, m8());
        break;
      case 0xda:
        if (x8()) push8(cpu.x);
        else push16(cpu.x);
        break;
      case 0xfa:
        cpu.x = x8() ? pull8() : pull16();
        setNZ(cpu.x, x8());
        break;
      case 0x5a:
        if (x8()) push8(cpu.y);
        else push16(cpu.y);
        break;
      case 0x7a:
        cpu.y = x8() ? pull8() : pull16();
        setNZ(cpu.y, x8());
        break;
      case 0x08:
        push8(cpu.p);
        break;
      case 0x28:
        cpu.p = pull8();
        if (cpu.p & X) {
          cpu.x &= 0xff;
          cpu.y &= 0xff;
        }
        break;
      case 0x8b:
        push8(cpu.db);
        break;
      case 0xab:
        cpu.db = pull8();
        setNZ(cpu.db, true);
        break;
      case 0x0b:
        push16(cpu.d);
        break;
      case 0x2b:
        cpu.d = pull16();
        setNZ(cpu.d, false);
        break;
      case 0x4b:
        push8(cpu.pb);
        break;
      case 0xf4:
        push16(fetch16());
        break; // PEA
      case 0xd4:
        push16(rd16b0(dpAddr(fetch8())));
        break; // PEI
      case 0x62: {
        const o = fetch16();
        push16((cpu.pc + o) & 0xffff);
        break;
      } // PER
      // Jumps and calls.
      case 0x20: {
        const t = fetch16();
        push16((cpu.pc - 1) & 0xffff);
        cpu.pc = t;
        break;
      }
      case 0xfc: {
        // JSR (abs,X): pointer read from the program bank
        const base = fetch16();
        push16((cpu.pc - 1) & 0xffff);
        const p = (base + ix()) & 0xffff;
        cpu.pc = rd((cpu.pb << 16) | p) | (rd((cpu.pb << 16) | ((p + 1) & 0xffff)) << 8);
        break;
      }
      case 0x22: {
        const t = fetch24();
        push8(cpu.pb);
        push16((cpu.pc - 1) & 0xffff);
        cpu.pb = t >>> 16;
        cpu.pc = t & 0xffff;
        break;
      }
      case 0x60:
        cpu.pc = (pull16() + 1) & 0xffff;
        break;
      case 0x6b: {
        const r = pull16();
        cpu.pb = pull8();
        cpu.pc = (r + 1) & 0xffff;
        break;
      }
      case 0x4c:
        cpu.pc = fetch16();
        break;
      case 0x5c: {
        const t = fetch24();
        cpu.pb = t >>> 16;
        cpu.pc = t & 0xffff;
        break;
      }
      case 0x6c:
        cpu.pc = rd16b0(fetch16());
        break; // JMP (abs): pointer in bank 0
      case 0x7c: {
        // JMP (abs,X): pointer in the program bank
        const p = (fetch16() + ix()) & 0xffff;
        cpu.pc = rd((cpu.pb << 16) | p) | (rd((cpu.pb << 16) | ((p + 1) & 0xffff)) << 8);
        break;
      }
      case 0xdc: {
        // JML [abs]: 24-bit pointer in bank 0
        const p = fetch16();
        const lo = rd16b0(p);
        cpu.pb = rd((p + 2) & 0xffff);
        cpu.pc = lo;
        break;
      }
      // Branches.
      case 0x80:
        branch(true);
        break;
      case 0x10:
        branch(!(cpu.p & N));
        break;
      case 0x30:
        branch(!!(cpu.p & N));
        break;
      case 0x50:
        branch(!(cpu.p & V));
        break;
      case 0x70:
        branch(!!(cpu.p & V));
        break;
      case 0x90:
        branch(!(cpu.p & C));
        break;
      case 0xb0:
        branch(!!(cpu.p & C));
        break;
      case 0xd0:
        branch(!(cpu.p & Z));
        break;
      case 0xf0:
        branch(!!(cpu.p & Z));
        break;
      case 0x82: {
        const o = fetch16();
        cpu.pc = (cpu.pc + o) & 0xffff;
        break;
      } // BRL
      // Block moves: encoding is opcode, dst bank, src bank; copy A+1 bytes, DB := dst.
      case 0x54:
      case 0x44: {
        const dst = fetch8();
        const src = fetch8();
        cpu.db = dst;
        const xm = x8() ? 0xff : 0xffff;
        const step = op === 0x54 ? 1 : -1;
        for (;;) {
          wr((dst << 16) | cpu.y, rd((src << 16) | cpu.x));
          cpu.x = (cpu.x + step) & xm;
          cpu.y = (cpu.y + step) & xm;
          cpu.a = (cpu.a - 1) & 0xffff;
          if (cpu.a === 0xffff) break;
        }
        break;
      }
      case 0xea:
        break; // NOP
      case 0x42:
        fetch8();
        break; // WDM: two-byte NOP
      case 0x00:
        fail('BRK (unsupported)');
        break;
      case 0x02:
        fail('COP (unsupported)');
        break;
      case 0x40:
        fail('RTI (unsupported)');
        break;
      case 0xcb:
        fail('WAI (unsupported)');
        break;
      case 0xdb:
        fail('STP (unsupported)');
        break;
      default:
        fail(`unimplemented opcode 0x${op.toString(16)}`);
    }
  }
  throw new Error(
    `maxSteps (${maxSteps}) exceeded at 0x${((cpu.pb << 16) | cpu.pc).toString(16).padStart(6, '0')}`,
  );
}
