/**
 * Flag-aware 65816 (SNES main CPU) instruction decoder and recursive-descent
 * control-flow walker. Pure; reads code through a byte-fetch callback, so it
 * is mapping-agnostic — pair it with `rom-mapping.ts` (or any other bus).
 *
 * **Why flag-aware.** On the 65816 the length of an immediate operand depends
 * on the processor status: `LDA/ADC/CMP/AND/ORA/EOR/SBC/BIT #` take 1 byte
 * when M=1 and 2 when M=0, `LDX/LDY/CPX/CPY #` likewise follow X. A
 * disassembler that does not carry M/X through `REP`/`SEP` (radare2's 65816
 * mode, for instance) desynchronises on the first 16-bit immediate and
 * produces plausible-looking garbage from there on. Here M/X are an explicit
 * input to {@link decode65816} and {@link walk65816} propagates them along
 * each path via {@link nextFlags65816}.
 *
 * What the walker does NOT know: flags restored by `PLP` / changed by `XCE`
 * or `RTI` keep their pre-instruction value, and a subroutine that returns
 * with different M/X than it was called with is not modelled (the caller's
 * flags continue after a `JSR`/`JSL`). Seed entries with the flags the code
 * actually expects.
 *
 * Generalised from ceres's Trials of Mana walker (tools/secretofmana2), which
 * walks the game's ~9,000-instruction reset path cleanly under ExHiROM.
 * Opcode table: WDC W65C816S datasheet; operand sizes cross-checked with
 * fullsnes.txt "65XX Opcodes".
 */

/**
 * Addressing modes. `imm` is a fixed 1-byte immediate (REP/SEP/BRK/COP/WDM);
 * `immM`/`immX` follow the M/X flag. `rel`/`rell` are 8/16-bit PC-relative,
 * `mv` is the MVN/MVP bank pair, `abxind` is `(abs,X)`, `absindl` is `[abs]`.
 */
export type Mode65816 =
  | 'imp'
  | 'acc'
  | 'imm'
  | 'immM'
  | 'immX'
  | 'dp'
  | 'dpx'
  | 'dpy'
  | 'abs'
  | 'absx'
  | 'absy'
  | 'long'
  | 'longx'
  | 'ind'
  | 'indx'
  | 'indl'
  | 'dpind'
  | 'dpindx'
  | 'dpindy'
  | 'dpindl'
  | 'dpindly'
  | 'sr'
  | 'srindy'
  | 'rel'
  | 'rell'
  | 'mv'
  | 'abxind'
  | 'absindl';

/** Register-width flags: `true` = 8-bit (flag set). */
export interface Flags65816 {
  /** Accumulator/memory 8-bit (P.M = 1). */
  m: boolean;
  /** Index registers 8-bit (P.X = 1). */
  x: boolean;
}

/** One decoded instruction. */
export interface Insn65816 {
  /** 24-bit CPU address of the opcode byte. */
  pc: number;
  op: number;
  /** Total length in bytes, including the opcode. */
  len: number;
  mnem: string;
  mode: Mode65816;
  /** Little-endian operand value (0 for implied). */
  operand: number;
  /** Assembly text, e.g. `LDA #$00FF`, `JSL $C0049C`, `BNE $C08012`. */
  text: string;
  /** M flag in force when this instruction was decoded. */
  m: boolean;
  /** X flag in force when this instruction was decoded. */
  x: boolean;
  /**
   * 24-bit target of direct control flow — JSR/JMP abs (same bank), JSL/JML
   * long, branches/BRL — and PER's pushed address; `undefined` otherwise
   * (including indirect jumps).
   */
  target?: number;
}

/** A byte fetch: 24-bit CPU address -> byte, or `undefined` if unmapped. */
export type BusRead65816 = (cpu: number) => number | undefined;

const TABLE: Array<readonly [string, Mode65816] | undefined> = new Array(256);
function def(op: number, mnem: string, mode: Mode65816): void {
  TABLE[op] = [mnem, mode];
}
// ALU group (low bits 01/11): ORA AND EOR ADC STA LDA CMP SBC.
const ALU_MNEMS = ['ORA', 'AND', 'EOR', 'ADC', 'STA', 'LDA', 'CMP', 'SBC'];
const ALU_MODES: Array<[number, Mode65816]> = [
  [0x01, 'dpindx'],
  [0x03, 'sr'],
  [0x05, 'dp'],
  [0x07, 'dpindl'],
  [0x09, 'immM'],
  [0x0d, 'abs'],
  [0x0f, 'long'],
  [0x11, 'dpindy'],
  [0x12, 'dpind'],
  [0x13, 'srindy'],
  [0x15, 'dpx'],
  [0x17, 'dpindly'],
  [0x19, 'absy'],
  [0x1d, 'absx'],
  [0x1f, 'longx'],
];
ALU_MNEMS.forEach((n, i) => {
  for (const [lo, mode] of ALU_MODES) def(i * 0x20 + lo, n, mode);
});
def(0x89, 'BIT', 'immM'); // 0x89 would be "STA #", which does not exist
['ASL', 'ROL', 'LSR', 'ROR'].forEach((n, i) => {
  const b = i * 0x20;
  def(b + 0x06, n, 'dp');
  def(b + 0x0a, n, 'acc');
  def(b + 0x0e, n, 'abs');
  def(b + 0x16, n, 'dpx');
  def(b + 0x1e, n, 'absx');
});
def(0xc6, 'DEC', 'dp');
def(0xce, 'DEC', 'abs');
def(0xd6, 'DEC', 'dpx');
def(0xde, 'DEC', 'absx');
def(0x3a, 'DEC', 'acc');
def(0xe6, 'INC', 'dp');
def(0xee, 'INC', 'abs');
def(0xf6, 'INC', 'dpx');
def(0xfe, 'INC', 'absx');
def(0x1a, 'INC', 'acc');
def(0x24, 'BIT', 'dp');
def(0x2c, 'BIT', 'abs');
def(0x34, 'BIT', 'dpx');
def(0x3c, 'BIT', 'absx');
def(0x04, 'TSB', 'dp');
def(0x0c, 'TSB', 'abs');
def(0x14, 'TRB', 'dp');
def(0x1c, 'TRB', 'abs');
def(0x84, 'STY', 'dp');
def(0x8c, 'STY', 'abs');
def(0x94, 'STY', 'dpx');
def(0x86, 'STX', 'dp');
def(0x8e, 'STX', 'abs');
def(0x96, 'STX', 'dpy');
def(0x64, 'STZ', 'dp');
def(0x74, 'STZ', 'dpx');
def(0x9c, 'STZ', 'abs');
def(0x9e, 'STZ', 'absx');
def(0xa0, 'LDY', 'immX');
def(0xa4, 'LDY', 'dp');
def(0xac, 'LDY', 'abs');
def(0xb4, 'LDY', 'dpx');
def(0xbc, 'LDY', 'absx');
def(0xa2, 'LDX', 'immX');
def(0xa6, 'LDX', 'dp');
def(0xae, 'LDX', 'abs');
def(0xb6, 'LDX', 'dpy');
def(0xbe, 'LDX', 'absy');
def(0xc0, 'CPY', 'immX');
def(0xc4, 'CPY', 'dp');
def(0xcc, 'CPY', 'abs');
def(0xe0, 'CPX', 'immX');
def(0xe4, 'CPX', 'dp');
def(0xec, 'CPX', 'abs');
for (const [o, n] of [
  [0x10, 'BPL'],
  [0x30, 'BMI'],
  [0x50, 'BVC'],
  [0x70, 'BVS'],
  [0x80, 'BRA'],
  [0x90, 'BCC'],
  [0xb0, 'BCS'],
  [0xd0, 'BNE'],
  [0xf0, 'BEQ'],
] as const)
  def(o, n, 'rel');
def(0x82, 'BRL', 'rell');
for (const [o, n] of [
  [0x18, 'CLC'],
  [0x38, 'SEC'],
  [0x58, 'CLI'],
  [0x78, 'SEI'],
  [0xb8, 'CLV'],
  [0xd8, 'CLD'],
  [0xf8, 'SED'],
  [0xfb, 'XCE'],
  [0xeb, 'XBA'],
  [0xaa, 'TAX'],
  [0xa8, 'TAY'],
  [0x8a, 'TXA'],
  [0x98, 'TYA'],
  [0x9a, 'TXS'],
  [0xba, 'TSX'],
  [0x9b, 'TXY'],
  [0xbb, 'TYX'],
  [0x5b, 'TCD'],
  [0x7b, 'TDC'],
  [0x1b, 'TCS'],
  [0x3b, 'TSC'],
  [0xca, 'DEX'],
  [0x88, 'DEY'],
  [0xe8, 'INX'],
  [0xc8, 'INY'],
  [0x48, 'PHA'],
  [0x68, 'PLA'],
  [0xda, 'PHX'],
  [0xfa, 'PLX'],
  [0x5a, 'PHY'],
  [0x7a, 'PLY'],
  [0x08, 'PHP'],
  [0x28, 'PLP'],
  [0x8b, 'PHB'],
  [0xab, 'PLB'],
  [0x0b, 'PHD'],
  [0x2b, 'PLD'],
  [0x4b, 'PHK'],
  [0x60, 'RTS'],
  [0x6b, 'RTL'],
  [0x40, 'RTI'],
  [0xea, 'NOP'],
  [0xcb, 'WAI'],
  [0xdb, 'STP'],
] as const)
  def(o, n, 'imp');
def(0x00, 'BRK', 'imm');
def(0x02, 'COP', 'imm');
def(0x42, 'WDM', 'imm');
def(0xc2, 'REP', 'imm');
def(0xe2, 'SEP', 'imm');
def(0x20, 'JSR', 'abs');
def(0x22, 'JSL', 'long');
def(0x4c, 'JMP', 'abs');
def(0x5c, 'JML', 'long');
def(0x6c, 'JMP', 'ind');
def(0x7c, 'JMP', 'abxind');
def(0xdc, 'JML', 'absindl');
def(0xfc, 'JSR', 'abxind');
def(0xf4, 'PEA', 'abs');
def(0xd4, 'PEI', 'dp');
def(0x62, 'PER', 'rell');
def(0x44, 'MVP', 'mv');
def(0x54, 'MVN', 'mv');

/** Number of defined opcodes in the table (all 256 on a real 65816). */
export const DEFINED_OPCODE_COUNT_65816 = TABLE.filter(Boolean).length;

/** Whether `op` has a table entry. */
export function isDefinedOpcode65816(op: number): boolean {
  return TABLE[op & 0xff] !== undefined;
}

/** Instruction length in bytes for `mode` under flags `f`. */
export function insnLength65816(mode: Mode65816, f: Flags65816): number {
  switch (mode) {
    case 'imp':
    case 'acc':
      return 1;
    case 'imm':
    case 'dp':
    case 'dpx':
    case 'dpy':
    case 'dpind':
    case 'dpindx':
    case 'dpindy':
    case 'dpindl':
    case 'dpindly':
    case 'sr':
    case 'srindy':
    case 'rel':
      return 2;
    case 'immM':
      return f.m ? 2 : 3;
    case 'immX':
      return f.x ? 2 : 3;
    case 'long':
    case 'longx':
      return 4;
    default:
      return 3;
  }
}

const hex = (v: number, n: number): string => '$' + v.toString(16).toUpperCase().padStart(n, '0');

/**
 * Decode one instruction at 24-bit `pc` under flags `f`. Operand bytes are
 * fetched with the PC wrapping inside its bank, as the CPU does. Returns
 * `null` if any byte is unmapped (`read` returned `undefined`).
 */
export function decode65816(read: BusRead65816, pc: number, f: Flags65816): Insn65816 | null {
  const op = read(pc);
  if (op === undefined) return null;
  const e = TABLE[op];
  if (!e) return null;
  const [mnem, mode] = e;
  const len = insnLength65816(mode, f);
  const bank = pc & 0xff0000;
  let operand = 0;
  for (let i = 1; i < len; i++) {
    const v = read(bank | (((pc & 0xffff) + i) & 0xffff));
    if (v === undefined) return null;
    operand |= v << (8 * (i - 1));
  }
  operand >>>= 0;
  let text = mnem;
  let target: number | undefined;
  switch (mode) {
    case 'imp':
    case 'acc':
      break;
    case 'imm':
      text += ' #' + hex(operand, 2);
      break;
    case 'immM':
      text += ' #' + hex(operand, f.m ? 2 : 4);
      break;
    case 'immX':
      text += ' #' + hex(operand, f.x ? 2 : 4);
      break;
    case 'dp':
      text += ' ' + hex(operand, 2);
      break;
    case 'dpx':
      text += ' ' + hex(operand, 2) + ',X';
      break;
    case 'dpy':
      text += ' ' + hex(operand, 2) + ',Y';
      break;
    case 'dpind':
      text += ' (' + hex(operand, 2) + ')';
      break;
    case 'dpindx':
      text += ' (' + hex(operand, 2) + ',X)';
      break;
    case 'dpindy':
      text += ' (' + hex(operand, 2) + '),Y';
      break;
    case 'dpindl':
      text += ' [' + hex(operand, 2) + ']';
      break;
    case 'dpindly':
      text += ' [' + hex(operand, 2) + '],Y';
      break;
    case 'sr':
      text += ' ' + hex(operand, 2) + ',S';
      break;
    case 'srindy':
      text += ' (' + hex(operand, 2) + ',S),Y';
      break;
    case 'abs':
      text += ' ' + hex(operand, 4);
      if (mnem === 'JSR' || mnem === 'JMP') target = bank | operand;
      break;
    case 'absx':
      text += ' ' + hex(operand, 4) + ',X';
      break;
    case 'absy':
      text += ' ' + hex(operand, 4) + ',Y';
      break;
    case 'long':
      text += ' ' + hex(operand, 6);
      if (mnem === 'JSL' || mnem === 'JML') target = operand;
      break;
    case 'longx':
      text += ' ' + hex(operand, 6) + ',X';
      break;
    case 'ind':
      text += ' (' + hex(operand, 4) + ')';
      break;
    case 'indx':
      text += ' (' + hex(operand, 4) + ',X)';
      break;
    case 'indl':
      text += ' [' + hex(operand, 4) + ']';
      break;
    case 'abxind':
      text += ' (' + hex(operand, 4) + ',X)';
      break;
    case 'absindl':
      text += ' [' + hex(operand, 4) + ']';
      break;
    case 'rel': {
      const d = operand & 0x80 ? operand - 0x100 : operand;
      target = bank | ((pc + 2 + d) & 0xffff);
      text += ' ' + hex(target, 6);
      break;
    }
    case 'rell': {
      const d = operand & 0x8000 ? operand - 0x10000 : operand;
      target = bank | ((pc + 3 + d) & 0xffff);
      text += ' ' + hex(target, 6);
      break;
    }
    case 'mv':
      // Assembler order is `MVN src,dst`; the encoding is opcode, dst, src.
      text += ' ' + hex(operand >> 8, 2) + ',' + hex(operand & 0xff, 2);
      break;
  }
  return { pc, op, len, mnem, mode, operand, text, m: f.m, x: f.x, target };
}

/** Flags after executing `i` (REP/SEP only; every other instruction, including PLP/XCE/RTI, leaves them as they were). */
export function nextFlags65816(i: Insn65816, f: Flags65816): Flags65816 {
  if (i.mnem === 'REP')
    return { m: i.operand & 0x20 ? false : f.m, x: i.operand & 0x10 ? false : f.x };
  if (i.mnem === 'SEP')
    return { m: i.operand & 0x20 ? true : f.m, x: i.operand & 0x10 ? true : f.x };
  return f;
}

const TERMINATORS = new Set(['RTS', 'RTL', 'RTI', 'JMP', 'JML', 'BRA', 'BRL', 'STP']);
/** Whether execution never falls through to the next instruction (returns, unconditional jumps/branches, STP). */
export function isTerminator65816(i: Insn65816): boolean {
  return TERMINATORS.has(i.mnem);
}

export interface Walk65816Options {
  /** Stop after this many decoded instructions (default 200,000). */
  limit?: number;
  /** Return `false` to not queue a direct target (e.g. one outside ROM, or to walk a single routine). Default: follow all. */
  canFollow?: (target: number) => boolean;
}

export interface Walk65816Result {
  /** Decoded instructions keyed by 24-bit CPU address. */
  insns: Map<number, Insn65816>;
  /** Addresses on a followed path that hit an undefined opcode, BRK, COP, or an unmapped byte. */
  bad: number[];
  /** JSL/JML target -> the addresses of the instructions that reference it. */
  longTargets: Map<number, number[]>;
}

/**
 * Recursive-descent walk from `entries` (each with its starting flags).
 * Follows fall-through, branches and direct JSR/JSL/JMP/JML/BRL targets
 * (filtered by `canFollow`); indirect jumps end a path. Each path carries
 * its own M/X; the first visit to an address wins, so code reached with two
 * different flag states is decoded only under the first.
 */
export function walk65816(
  read: BusRead65816,
  entries: Array<[number, Flags65816]>,
  opts: Walk65816Options = {},
): Walk65816Result {
  const insns = new Map<number, Insn65816>();
  const bad: number[] = [];
  const longTargets = new Map<number, number[]>();
  const queue: Array<[number, Flags65816]> = [...entries];
  const limit = opts.limit ?? 200_000;
  while (queue.length && insns.size < limit) {
    let [pc, f] = queue.pop()!;
    for (;;) {
      if (insns.has(pc) || insns.size >= limit) break;
      const i = decode65816(read, pc, f);
      if (!i || i.mnem === 'BRK' || i.mnem === 'COP') {
        bad.push(pc);
        break;
      }
      insns.set(pc, i);
      if (i.target !== undefined) {
        if (i.mnem === 'JSL' || i.mnem === 'JML') {
          const refs = longTargets.get(i.target) ?? [];
          refs.push(pc);
          longTargets.set(i.target, refs);
        }
        if (!opts.canFollow || opts.canFollow(i.target)) queue.push([i.target, f]);
      }
      f = nextFlags65816(i, f);
      if (isTerminator65816(i)) break;
      pc = (pc & 0xff0000) | ((pc + i.len) & 0xffff);
    }
  }
  return { insns, bad, longTargets };
}
