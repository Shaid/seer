/**
 * TypeScript client for the m68k-oracle core (`csrc/oracle.c`).
 *
 * The core speaks a line protocol on stdin/stdout. Commands are queued in an {@link OracleScript}
 * and run in one process (`run()`); the replies of the commands the caller asked for come back in
 * order, so a whole vector set costs one process launch.
 *
 * Addresses given to `call`/`region`/`allow`/`allowTarget`/`trace`/`exec` and stub targets are
 * ORIGIN-relative offsets: CODE-hunk offsets for a HUNK executable (what IRA listings and
 * `HUNK_SYMBOL` tables print), absolute addresses for a flat image. Every other address is absolute.
 * The memory map is whatever the core reports in its `info` reply; a target may pin the parts it
 * relies on with `expect`, and `run()` throws when the core disagrees.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readProgramImage, type ImageSymbol, type ProgramImage } from './image.js';

/** The harness memory map, as the core's `info` reply states it. */
export interface MemoryMap {
  mode: 'hunk' | 'flat';
  /** Base of hunk 0, or of the flat image. */
  code: number;
  /** Base of hunk 1 (0 when absent or flat). */
  data: number;
  /** Base of hunk 2 (0 when absent or flat). */
  bss: number;
  /** A4 planted on every reset (0 = none). */
  a4: number;
  stackTop: number;
  /** Start of free scratch memory (ends where the stack area starts). */
  heap: number;
  /** Address that offset 0 means on the protocol. */
  origin: number;
  /** Return sentinel: `call` pushes it as the return address. */
  sentinel: number;
  memSize: number;
  /** Hunks loaded (1 for a flat image). */
  hunkCount: number;
  /** Bytes in hunk 0 (or the flat image). */
  codeLength: number;
  /** Length in bytes of the SAS/C `JMP.L` jump table found at the start of hunk 1. */
  trampolineLength: number;
  /** `[lo, hi)` of everything loaded. */
  imageLo: number;
  imageHi: number;
  cpu: string;
}

/** One loaded hunk as the core placed it (`hunks` reply). */
export interface PlacedHunk {
  type: 'code' | 'data' | 'bss' | 'flat' | 'none';
  base: number;
  size: number;
}

export type CpuType = '68000' | '68010' | '68EC020' | '68020' | '68030' | '68040';

/** Load and map options; each maps onto one core flag (see `m68k-oracle --help`). */
export interface OracleOptions {
  /** Load the file as a raw image at `base` (after skipping `skip` bytes, `len` bytes long). */
  flat?: { base: number; skip?: number; len?: number };
  /** HUNK: base of hunk 0 (default 0x20000). */
  base?: number;
  /** HUNK: hunk alignment (default 0x10000). */
  align?: number;
  origin?: number;
  /** Absolute A4, or `'none'` to plant nothing. Default: hunk 1 base + `a4Offset` for a HUNK file. */
  a4?: number | 'none';
  a4Offset?: number;
  /** Registers set on every reset, after A4: `{ a6: 0x2c102 }`. */
  regs?: Record<string, number>;
  /** A4 displacement of graphics.library's base, for the `InitBitMap` emulation. */
  gfxBaseA4?: number;
  cpu?: CpuType;
  sentinel?: number;
  stackTop?: number;
  heap?: number;
  memSize?: number;
  /** Host-file bytes baked into memory before the first reset (they survive `reset`). */
  loads?: { addr: number; path: string; skip?: number; len?: number }[];
  maxCycles?: number;
  /** Do not look for a SAS/C jump table at the start of hunk 1. */
  noTrampolines?: boolean;
}

/** A program the oracle runs, with how to load it. */
export interface OracleTarget {
  /** Short id used in messages and fixture names. */
  id: string;
  /** Candidate paths of the program file; the first that exists wins. */
  executables: string[];
  options?: OracleOptions;
  /** Raw extra core flags, appended after those `options` produce. */
  args?: string[];
  /** Map fields the bindings depend on; `run()` throws when the core reports anything else. */
  expect?: Partial<MemoryMap>;
  /** Core binary for this target (default {@link oracleBinary}). */
  binary?: string;
}

/** `M68K_ORACLE_BIN`, else `./build/oracle/m68k-oracle` under the working directory (where `build-m68k-oracle` puts it). */
export function oracleBinary(): string {
  return process.env.M68K_ORACLE_BIN ?? join(process.cwd(), 'build', 'oracle', 'm68k-oracle');
}

const hex = (n: number): string => (n >>> 0).toString(16);

/** The core's command-line arguments for a target (without the program path). */
export function oracleArgs(target: OracleTarget): string[] {
  const o = target.options ?? {};
  const a: string[] = [];
  if (o.flat) {
    a.push('--flat', hex(o.flat.base));
    if (o.flat.skip) a.push('--skip', hex(o.flat.skip));
    if (o.flat.len) a.push('--len', hex(o.flat.len));
  }
  if (o.base !== undefined) a.push('--base', hex(o.base));
  if (o.align !== undefined) a.push('--align', hex(o.align));
  if (o.origin !== undefined) a.push('--origin', hex(o.origin));
  if (o.a4 !== undefined) a.push('--a4', o.a4 === 'none' ? 'none' : hex(o.a4));
  if (o.a4Offset !== undefined) a.push('--a4-off', hex(o.a4Offset));
  for (const [r, v] of Object.entries(o.regs ?? {})) a.push('--reg', `${r}=${hex(v)}`);
  if (o.gfxBaseA4 !== undefined) a.push('--gfxbase-a4', String(o.gfxBaseA4));
  if (o.cpu) a.push('--cpu', o.cpu);
  if (o.sentinel !== undefined) a.push('--sentinel', hex(o.sentinel));
  if (o.stackTop !== undefined) a.push('--stack', hex(o.stackTop));
  if (o.heap !== undefined) a.push('--heap', hex(o.heap));
  if (o.memSize !== undefined) a.push('--mem-size', hex(o.memSize));
  for (const l of o.loads ?? [])
    a.push('--load', `${hex(l.addr)}:${hex(l.skip ?? 0)}:${hex(l.len ?? 0)}:${l.path}`);
  if (o.maxCycles !== undefined) a.push('--max-cycles', String(o.maxCycles));
  if (o.noTrampolines) a.push('--no-tramp');
  return [...a, ...(target.args ?? [])];
}

/** Resolves a target's program file, or undefined when the user has not supplied it. */
export function findExecutable(target: OracleTarget): string | undefined {
  return target.executables.find((p) => existsSync(p));
}

/** Whether the core is built and the target's program file is present (gate tests on this). */
export function oracleAvailableFor(target: OracleTarget): boolean {
  return existsSync(target.binary ?? oracleBinary()) && findExecutable(target) !== undefined;
}

export interface OracleReply {
  ok: boolean;
  /** Everything after `ok `/`err `. */
  text: string;
}

export interface CallResult {
  d0: number;
  d1: number;
  cycles: number;
  stubCount: number;
  /** Why the run ended: 1 = returned / reached `end`, 2 = reached `end2`, 3 = a `stubStop`. */
  stop: number;
}

/** Parses an `info` reply. */
export function parseInfo(reply: OracleReply): MemoryMap {
  if (!reply.ok) throw new Error(`oracle: ${reply.text}`);
  const f = Object.fromEntries(
    reply.text
      .trim()
      .split(/\s+/)
      .map((kv) => kv.split('=') as [string, string]),
  );
  const h = (k: string): number => {
    if (f[k] === undefined) throw new Error(`oracle info reply lacks ${k}: ${reply.text}`);
    return parseInt(f[k], 16);
  };
  return {
    mode: f.mode === 'flat' ? 'flat' : 'hunk',
    code: h('code'),
    data: h('data'),
    bss: h('bss'),
    a4: h('a4'),
    stackTop: h('stack'),
    heap: h('heap'),
    origin: h('origin'),
    sentinel: h('sentinel'),
    memSize: h('memsize'),
    hunkCount: parseInt(f.nh, 10),
    codeLength: h('codelen'),
    trampolineLength: h('tramp'),
    imageLo: h('lo'),
    imageHi: h('hi'),
    cpu: f.cpu,
  };
}

/** Parses a `hunks` reply. */
export function parseHunks(reply: OracleReply): PlacedHunk[] {
  if (!reply.ok) throw new Error(`oracle: ${reply.text}`);
  return reply.text
    .trim()
    .split(/\s+/)
    .slice(1)
    .map((p) => {
      const [type, base, size] = p.split(':');
      return {
        type: type as PlacedHunk['type'],
        base: parseInt(base, 16),
        size: parseInt(size, 16),
      };
    });
}

function spawnCore(target: OracleTarget, script: string): string[] {
  const exe = findExecutable(target);
  if (!exe)
    throw new Error(`${target.id}: program file not found (${target.executables.join(', ')})`);
  const res = spawnSync(target.binary ?? oracleBinary(), [exe, ...oracleArgs(target)], {
    input: script,
    maxBuffer: 1 << 30,
    encoding: 'utf8',
  });
  if (res.error) throw res.error;
  if (res.status !== 0)
    throw new Error(`${target.id}: m68k-oracle exited ${res.status}: ${res.stderr.trim()}`);
  return res.stdout.split('\n');
}

const layoutCache = new Map<string, { map: MemoryMap; hunks: PlacedHunk[] }>();
const imageCache = new Map<string, ProgramImage>();

/** The map and hunk placement the core uses for a target (one short run, cached per target and flags). */
export function layoutOf(target: OracleTarget): { map: MemoryMap; hunks: PlacedHunk[] } {
  const key = JSON.stringify([findExecutable(target), oracleArgs(target), target.binary]);
  let l = layoutCache.get(key);
  if (!l) {
    const [info, hunks] = spawnCore(target, 'info\nhunks\nquit\n');
    const asReply = (s: string): OracleReply => ({ ok: s.startsWith('ok'), text: s.slice(3) });
    l = { map: parseInfo(asReply(info)), hunks: parseHunks(asReply(hunks)) };
    layoutCache.set(key, l);
  }
  return l;
}

function imageOf(target: OracleTarget): ProgramImage {
  const exe = findExecutable(target);
  if (!exe) throw new Error(`${target.id}: program file not found`);
  const key = `${exe}\0${target.options?.flat ? 'flat' : 'hunk'}`;
  let img = imageCache.get(key);
  if (!img) {
    img = readProgramImage(exe, target.options?.flat !== undefined);
    imageCache.set(key, img);
  }
  return img;
}

/** A routine: an ORIGIN-relative offset, a `HUNK_SYMBOL` name, or an offset inside a given hunk. */
export type Routine = number | string | { hunk: number; offset: number };

/** A queued batch of oracle commands; `run()` executes it in a single process. */
export class OracleScript {
  private readonly lines: string[] = [];
  /** Indices (into `lines`) of the commands whose reply the caller wants. */
  private readonly wanted: number[] = [];
  readonly target: OracleTarget;

  constructor(target: OracleTarget) {
    this.target = target;
  }

  // ---- layout and symbols ------------------------------------------------------------------

  /** The memory map the core will use (cached). */
  get map(): MemoryMap {
    return layoutOf(this.target).map;
  }

  /** Where each hunk was placed (cached). */
  get placedHunks(): PlacedHunk[] {
    return layoutOf(this.target).hunks;
  }

  /** Every `HUNK_SYMBOL` entry of the program (empty for stripped binaries and flat images). */
  get symbols(): readonly ImageSymbol[] {
    return imageOf(this.target).symbols;
  }

  /** Looks a symbol up by name; throws when absent so a typo can never become offset 0. */
  sym(name: string): ImageSymbol {
    const hit = this.symbols.find((s) => s.name === name);
    if (!hit) throw new Error(`${this.target.id}: no HUNK_SYMBOL named ${name}`);
    return hit;
  }

  /** Absolute address of an offset inside hunk `hunk`. */
  hunkAddr(hunk: number, offset: number): number {
    const h = this.placedHunks[hunk];
    if (!h) throw new Error(`${this.target.id}: no hunk ${hunk}`);
    return h.base + offset;
  }

  /** ORIGIN-relative offset of a routine (what `call`, `region` and the stub commands take). */
  codeOffset(r: Routine): number {
    if (typeof r === 'number') return r;
    const at = typeof r === 'string' ? this.sym(r) : r;
    return this.hunkAddr(at.hunk, at.offset) - this.map.origin;
  }

  /** Absolute address of a routine or a DATA/BSS symbol. */
  addrOf(r: Routine): number {
    return this.codeOffset(r) + this.map.origin;
  }

  /** `[start, end)` of a symbol, ORIGIN-relative, the end being the next symbol in its hunk (or the hunk end). */
  codeRange(name: string): [number, number] {
    const s = this.sym(name);
    const img = imageOf(this.target);
    const next = img.symbols
      .filter((o) => o.hunk === s.hunk && o.offset > s.offset)
      .reduce((m, o) => Math.min(m, o.offset), img.sizes[s.hunk]);
    const o = this.codeOffset(s);
    return [o, o + next - s.offset];
  }

  /**
   * The routine behind a SAS/C A4 jump-table slot (`JSR -32298(A4)`): reads the `JMP.L` trampoline from
   * hunk 1 and names its target. `undefined` when the slot is not a trampoline.
   */
  jumpTarget(a4Disp: number, a4Offset = 0x7ffe): { offset: number; name?: string } | undefined {
    const data = imageOf(this.target).data;
    const at = a4Offset + a4Disp;
    if (at < 0 || at + 6 > data.length) return undefined;
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (dv.getUint16(at) !== 0x4ef9) return undefined;
    const offset = dv.getUint32(at + 2);
    return { offset, name: this.symbols.find((s) => s.hunk === 0 && s.offset === offset)?.name };
  }

  /** Name of the symbol at (or the nearest before) a hunk-0 offset, as `name+0xN`. */
  nameOf(offset: number, hunk = 0): string {
    let best: ImageSymbol | undefined;
    for (const s of this.symbols)
      if (s.hunk === hunk && s.offset <= offset && (!best || s.offset > best.offset)) best = s;
    if (!best) return `0x${offset.toString(16)}`;
    return best.offset === offset
      ? best.name
      : `${best.name}+0x${(offset - best.offset).toString(16)}`;
  }

  // ---- commands ------------------------------------------------------------------------------

  /** Restore pristine memory and registers; clear stubs, return values, services and traces. */
  reset(): void {
    this.lines.push('reset');
  }
  w8(addr: number, v: number): void {
    this.lines.push(`w8 ${hex(addr)} ${hex(v & 0xff)}`);
  }
  w16(addr: number, v: number): void {
    this.lines.push(`w16 ${hex(addr)} ${hex(v & 0xffff)}`);
  }
  w32(addr: number, v: number): void {
    this.lines.push(`w32 ${hex(addr)} ${hex(v)}`);
  }
  /** Write raw bytes (any length, one line). */
  wb(addr: number, bytes: Uint8Array): void {
    this.lines.push(`wb ${hex(addr)} ${Buffer.from(bytes).toString('hex')}`);
  }
  /** Copy `len` bytes (0 = to the end) from `skip` in a host file to `addr`. Undone by `reset`. */
  writeFile(addr: number, path: string, skip = 0, len = 0): number {
    return this.want(`wfile ${hex(addr)} ${hex(skip)} ${hex(len)} ${path}`);
  }
  /** Dump `len` bytes of memory at `addr` to a host file. */
  readFile(addr: number, len: number, path: string): number {
    return this.want(`rfile ${hex(addr)} ${hex(len)} ${path}`);
  }
  setReg(name: string, v: number): void {
    this.lines.push(`setreg ${name} ${hex(v)}`);
  }
  getReg(name: string): number {
    return this.want(`getreg ${name}`);
  }
  /** Queue a dump of every register; read it with {@link parseRegs}. */
  regs(): number {
    return this.want('regs');
  }
  /** Range of routines allowed to run for real, with their callees. Persists across `reset`. */
  allow(lo: number, hi: number): void {
    this.lines.push(`allow ${hex(lo)} ${hex(hi)}`);
  }
  /** `allow` for a whole symbol: from its start to the next symbol. */
  allowSym(name: string): void {
    const [lo, hi] = this.codeRange(name);
    this.allow(lo, hi);
  }
  /**
   * Allow the SAS/C runtime arithmetic library (`.divs` ... end of hunk 0). Needs `HUNK_SYMBOL` names.
   * The range can also hold game routines (Spirit's `_fclose`); allow chosen routines with `allowSym`
   * when that matters.
   */
  allowRuntimeLib(): void {
    const lo = Math.min(
      ...['.divs', '.mods', '.modu', '.divu', '.mulu'].map((n) => this.codeOffset(n)),
    );
    this.allow(lo, this.codeOffset({ hunk: 0, offset: imageOf(this.target).sizes[0] }));
  }
  /** Like `allow`, but only the routine itself runs for real; its own calls are still stubbed. */
  allowTarget(lo: number, hi: number): void {
    this.lines.push(`allowt ${hex(lo)} ${hex(hi)}`);
  }
  /** Treat `[lo, hi)` as executable too (code the program copies into RAM). Persists across `reset`. */
  exec(lo: number, hi: number): void {
    this.lines.push(`exec ${hex(lo)} ${hex(hi)}`);
  }
  /** Log every call whose target is in this range (read with `traceLog`). */
  trace(lo: number, hi: number): void {
    this.lines.push(`trace ${hex(lo)} ${hex(hi)}`);
  }
  traceLog(): number {
    return this.want('tracelog');
  }
  /** Return value (D0) of a stubbed routine. */
  stubReturn(target: Routine, d0: number): void {
    this.lines.push(`stubret ${hex(this.codeOffset(target))} ${hex(d0)}`);
  }
  /** Successive stubbed calls of `target` return `values` in order (the last repeats; at most 512). */
  stubSequence(target: Routine, values: number[]): void {
    this.lines.push(
      `stubseq ${hex(this.codeOffset(target))} ${values.map(hex).join(' ')}`.trimEnd(),
    );
  }
  /** On the `nth` (0-based) stubbed call of `target`, write `value` (`size` bytes) at `addr`. */
  stubWrite(target: Routine, nth: number, addr: number, size: 1 | 2 | 4, value: number): void {
    this.lines.push(
      `stubwrite ${hex(this.codeOffset(target))} ${hex(nth)} ${hex(addr)} ${hex(size)} ${hex(value >>> 0)}`,
    );
  }
  /** End the run (stop reason 3) at the `nth` (0-based) stubbed call of `target`. */
  stubStop(target: Routine, nth: number): void {
    this.lines.push(`stubstop ${hex(this.codeOffset(target))} ${hex(nth)}`);
  }
  read(width: 8 | 16 | 32, addr: number): number {
    return this.want(`r${width} ${hex(addr)}`);
  }
  readBytes(addr: number, len: number): number {
    return this.want(`rb ${hex(addr)} ${hex(len)}`);
  }
  /** Run a routine to its RTS with long arguments pushed right to left (C calling convention). */
  call(entry: Routine, ...args: number[]): number {
    return this.want(`call ${hex(this.codeOffset(entry))} ${args.map(hex).join(' ')}`.trimEnd());
  }
  /** Run from `start` until PC reaches `end` or `end2`. */
  region(start: Routine, end: Routine, end2?: Routine): number {
    const e2 = end2 === undefined ? '' : ` ${hex(this.codeOffset(end2))}`;
    return this.want(`region ${hex(this.codeOffset(start))} ${hex(this.codeOffset(end))}${e2}`);
  }
  /** Native service at a call target address (1 open, 2 read, 3 seek, 4 alloc, 5 release, 6 close, 7 no-op). */
  service(addr: number, kind: number): void {
    this.lines.push(`svc ${hex(addr)} ${kind}`);
  }
  /** Host file visible to the open/read/seek services, matched on the last path component. Persists across `reset`. */
  hostFile(name: string, path: string): void {
    this.lines.push(`hostfile\t${name}\t${path}`);
  }
  /** Bump-allocator arena for the alloc service (zeroed on allocation). */
  bumpArena(lo: number, hi: number): void {
    this.lines.push(`bump ${hex(lo)} ${hex(hi)}`);
  }
  openLog(): number {
    return this.want('openlog');
  }
  chipClear(): void {
    this.lines.push('chipclear');
  }
  /** Every store to the custom-chip and CIA windows since the last reset; read with {@link parseChipLog}. */
  chipLog(): number {
    return this.want('chiplog');
  }
  /** Disassemble `[lo, hi)` with musashi's disassembler; read with {@link parseDasm}. */
  dasm(lo: number, hi: number): number {
    return this.want(`dasm ${hex(lo)} ${hex(hi)}`);
  }
  stubLog(): number {
    return this.want('stubs');
  }
  /** The stub log with twelve stack words per call. */
  stubLogWide(): number {
    return this.want('stubsw');
  }
  /** The stub log with sixteen stack words per call. */
  stubLogX(): number {
    return this.want('stubsx');
  }

  private want(line: string): number {
    this.lines.push(line);
    this.wanted.push(this.lines.length - 1);
    return this.wanted.length - 1;
  }

  /** Execute the script. Throws on a protocol failure or a map mismatch; per-command `err` replies are returned. */
  run(): OracleReply[] {
    const out = spawnCore(this.target, `info\n${this.lines.join('\n')}\nquit\n`);
    if (out.length - 1 < this.lines.length + 1)
      throw new Error(
        `oracle returned ${out.length - 1} replies for ${this.lines.length + 1} commands`,
      );
    const map = parseInfo({ ok: out[0].startsWith('ok'), text: out[0].slice(3) });
    for (const [k, v] of Object.entries(this.target.expect ?? {}))
      if (map[k as keyof MemoryMap] !== v)
        throw new Error(
          `${this.target.id}: harness ${k} is ${String(map[k as keyof MemoryMap])}, expected ${String(v)}`,
        );
    return this.wanted.map((i) => {
      const line = out[i + 1];
      const ok = line.startsWith('ok');
      return { ok, text: line.slice(ok ? 3 : 4) };
    });
  }
}

/** Parses a `call`/`region` reply. */
export function parseCall(reply: OracleReply): CallResult {
  if (!reply.ok) throw new Error(`oracle: ${reply.text}`);
  const m = /d0=([0-9a-f]+) d1=([0-9a-f]+) cyc=(\d+) stubs=(\d+) stop=(\d+)/.exec(reply.text);
  if (!m) throw new Error(`bad call reply: ${reply.text}`);
  return {
    d0: parseInt(m[1], 16) | 0,
    d1: parseInt(m[2], 16) | 0,
    cycles: Number(m[3]),
    stubCount: Number(m[4]),
    stop: Number(m[5]),
  };
}

export const parseHex = (reply: OracleReply): number => {
  if (!reply.ok) throw new Error(`oracle: ${reply.text}`);
  return parseInt(reply.text, 16);
};

/** Parses a `readBytes` reply. */
export function parseBytes(reply: OracleReply): Uint8Array {
  if (!reply.ok) throw new Error(`oracle: ${reply.text}`);
  return new Uint8Array(Buffer.from(reply.text.trim(), 'hex'));
}

/** Parses a `regs` reply into `{ d0..d7, a0..a7, pc, sr }`. */
export function parseRegs(reply: OracleReply): Record<string, number> {
  if (!reply.ok) throw new Error(`oracle: ${reply.text}`);
  return Object.fromEntries(
    reply.text
      .trim()
      .split(/\s+/)
      .map((kv) => {
        const [k, v] = kv.split('=');
        return [k, parseInt(v, 16) >>> 0];
      }),
  );
}

export interface StubCall {
  /** ORIGIN-relative target of the skipped call. */
  target: number;
  /** ORIGIN-relative address of the call instruction. */
  caller: number;
  /** Stack words at the call (4, 12 or 16 of them, by which log was read). */
  args: number[];
}

/** Parses the reply of `stubLog`, `stubLogWide` or `stubLogX`. */
export function parseStubs(reply: OracleReply): StubCall[] {
  if (!reply.ok) throw new Error(`oracle: ${reply.text}`);
  return reply.text
    .trim()
    .split(/\s+/)
    .slice(1)
    .filter((p) => p.length > 0)
    .map((p) => {
      const m = /^([0-9a-f]+)@([0-9a-f]+)\(([0-9a-f,]+)\)$/.exec(p);
      if (!m) throw new Error(`bad stub entry ${p}`);
      return {
        target: parseInt(m[1], 16),
        caller: parseInt(m[2], 16),
        args: m[3].split(',').map((h) => parseInt(h, 16)),
      };
    });
}

/** Parses the reply of `traceLog` into `{target, caller, arg}`. */
export function parseTrace(reply: OracleReply): { target: number; caller: number; arg: number }[] {
  if (!reply.ok) throw new Error(`oracle: ${reply.text}`);
  return reply.text
    .trim()
    .split(/\s+/)
    .slice(1)
    .filter((p) => p.length > 0)
    .map((p) => {
      const m = /^([0-9a-f]+)@([0-9a-f]+)\(([0-9a-f]+)\)$/.exec(p);
      if (!m) throw new Error(`bad trace entry ${p}`);
      return { target: parseInt(m[1], 16), caller: parseInt(m[2], 16), arg: parseInt(m[3], 16) };
    });
}

/** Parses the reply of `dasm` into `{offset, text}` lines. */
export function parseDasm(reply: OracleReply): { offset: number; text: string }[] {
  if (!reply.ok) throw new Error(`oracle: ${reply.text}`);
  return reply.text
    .split(';')
    .filter((l) => l.trim().length > 0)
    .map((l) => {
      const i = l.indexOf(':');
      return { offset: parseInt(l.slice(0, i), 16), text: l.slice(i + 1) };
    });
}

/** One store to the custom-chip window (`reg` = offset from 0xDFF000) or the CIA window (`reg` = 0x4000 + offset from 0xBFD000). */
export interface ChipWrite {
  reg: number;
  /** Access size in bytes: 1, 2 or 4. */
  size: number;
  value: number;
}

/** Parses the reply of `chipLog`. */
export function parseChipLog(reply: OracleReply): ChipWrite[] {
  if (!reply.ok) throw new Error(`oracle: ${reply.text}`);
  return reply.text
    .trim()
    .split(/\s+/)
    .slice(1)
    .filter((p) => p.length > 0)
    .map((p) => {
      const [reg, size, value] = p.split(':');
      return { reg: parseInt(reg, 16), size: parseInt(size, 10), value: parseInt(value, 16) >>> 0 };
    });
}
