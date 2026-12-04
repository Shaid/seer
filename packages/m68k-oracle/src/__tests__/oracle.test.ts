/**
 * Drives the real core over synthetic programs (no game data). Skipped when the core has not been
 * built: `node bin/build-m68k-oracle.mjs` (from this package) puts it where these tests look.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildHunkExe, type HunkSpec } from '@seer-project/amiga';
import {
  OracleScript,
  parseBytes,
  parseCall,
  parseDasm,
  parseHex,
  parseRegs,
  parseStubs,
  type OracleTarget,
} from '../client.js';

const BIN =
  process.env.M68K_ORACLE_BIN ??
  resolve(import.meta.dirname, '..', '..', 'build', 'oracle', 'm68k-oracle');
const have = existsSync(BIN);
const dir = mkdtempSync(join(tmpdir(), 'm68k-oracle-test-'));

const w = (...words: number[]): Uint8Array => {
  const b = new Uint8Array(words.length * 2);
  words.forEach((v, i) => {
    b[2 * i] = v >> 8;
    b[2 * i + 1] = v & 0xff;
  });
  return b;
};
const MOVE_L_4SP_D0 = [0x202f, 0x0004];
const ADD_L_8SP_D0 = [0xd0af, 0x0008];
const RTS = 0x4e75;

function exe(name: string, specs: HunkSpec[], overlays: HunkSpec[][] = []): string {
  const p = join(dir, name);
  writeFileSync(p, buildHunkExe(specs, overlays));
  return p;
}
const target = (path: string, extra: Partial<OracleTarget> = {}): OracleTarget => ({
  id: 'test',
  executables: [path],
  binary: BIN,
  ...extra,
});

describe.skipIf(!have)('m68k-oracle core', () => {
  let sas: string;
  beforeAll(() => {
    // SAS/C-shaped: CODE (add two args; a caller that BSRs to an external routine), DATA, BSS.
    sas = exe('sas', [
      {
        type: 'CODE',
        payload: w(...MOVE_L_4SP_D0, ...ADD_L_8SP_D0, RTS, 0x6100, 0x0004, RTS, 0x7063, RTS),
        symbols: [
          { name: '_add', value: 0 },
          { name: '_caller', value: 10 },
          { name: '_callee', value: 16 },
        ],
      },
      { type: 'DATA', payload: w(0x4ef9, 0, 0x10) },
      { type: 'BSS', memLongwords: 4 },
    ]);
  });

  it('keeps the old default layout and info prefix for a SAS/C program', () => {
    const s = new OracleScript(
      target(sas, { expect: { code: 0x20000, data: 0x30000, bss: 0x40000 } }),
    );
    s.run();
    expect(s.map).toMatchObject({
      a4: 0x37ffe,
      origin: 0x20000,
      trampolineLength: 6,
      mode: 'hunk',
    });
    expect(s.jumpTarget(-0x7ffe)).toEqual({ offset: 0x10, name: '_callee' });
  });

  it('calls a routine by symbol and stubs its callees', () => {
    const s = new OracleScript(target(sas));
    s.reset();
    const sum = s.call('_add', 40, 2);
    s.stubReturn('_callee', 0x77);
    const stubbed = s.call('_caller');
    const log = s.stubLog();
    s.allowSym('_callee');
    const allowed = s.call('_caller');
    const r = s.run();
    expect(parseCall(r[sum]).d0).toBe(42);
    expect(parseCall(r[stubbed]).d0).toBe(0x77);
    expect(parseStubs(r[log])).toEqual([expect.objectContaining({ target: 0x10, caller: 0x0a })]);
    expect(parseCall(r[allowed]).d0).toBe(0x63);
  });

  it('loads any number of hunks, relocating across them', () => {
    // Hunk 0: LEA (abs.l into hunk 11),A0; JSR (A0); RTS. Hunk 11: MOVEQ #9,D0; RTS. Hunks 1-10: BSS.
    const specs: HunkSpec[] = [
      {
        type: 'CODE',
        payload: w(0x41f9, 0, 2, 0x4e90, RTS),
        relocs: [{ targetHunk: 11, offsets: [2] }],
      },
      ...Array.from({ length: 10 }, (): HunkSpec => ({ type: 'BSS', memLongwords: 1 })),
      { type: 'CODE', payload: w(0x4e71, 0x7009, RTS) },
    ];
    const s = new OracleScript(target(exe('many', specs), { options: { align: 0x10 } }));
    s.reset();
    s.allow(0, 0x100000);
    const r = s.call(0);
    const out = s.run();
    expect(s.map.hunkCount).toBe(12);
    expect(s.placedHunks[11].type).toBe('code');
    expect(parseCall(out[r]).d0).toBe(9);
  });

  it('loads overlay nodes resident and calls into them by hunk', () => {
    const p = exe(
      'ovl',
      [
        { type: 'CODE', payload: w(RTS) },
        { type: 'DATA', payload: w(0) },
      ],
      [[{ type: 'CODE', payload: w(0x7011, RTS) }], [{ type: 'CODE', payload: w(0x7022, RTS) }]],
    );
    const s = new OracleScript(target(p));
    s.reset();
    const a = s.call({ hunk: 2, offset: 0 });
    const b = s.call({ hunk: 3, offset: 0 });
    const out = s.run();
    expect(s.placedHunks.map((h) => h.type)).toEqual(['code', 'data', 'code', 'code']);
    expect([parseCall(out[a]).d0, parseCall(out[b]).d0]).toEqual([0x11, 0x22]);
  });

  it('runs a flat image at a fixed base with absolute offsets, presets and bulk loads', () => {
    // At 0x800: MOVE.L A6,D0; RTS. At 0x804: JSR (8,A0,D1.W); RTS.
    const img = join(dir, 'flat.bin');
    writeFileSync(img, Buffer.concat([Buffer.from('HDR!'), w(0x200e, RTS, 0x4eb0, 0x1008, RTS)]));
    const blob = join(dir, 'blob.bin');
    writeFileSync(blob, Buffer.from([1, 2, 3, 4, 5, 6]));
    const t = target(img, {
      options: {
        flat: { base: 0x800, skip: 4 },
        regs: { a6: 0x2c102 },
        loads: [{ addr: 0x9000, path: blob, skip: 2 }],
      },
      expect: { mode: 'flat', origin: 0, a4: 0, code: 0x800 },
    });
    const s = new OracleScript(t);
    s.reset();
    const a6 = s.call(0x800);
    const pre = s.readBytes(0x9000, 4);
    const wf = s.writeFile(0xa000, blob, 1, 2);
    const back = s.readBytes(0xa000, 2);
    s.setReg('a0', 0x7e8); // 0x7e8 + 8 + D1.W 0x10 = 0x800
    s.setReg('d1', 0x10);
    const indexed = s.call(0x804);
    const log = s.stubLog();
    const regs = s.regs();
    const out = s.run();
    expect(parseCall(out[a6]).d0).toBe(0x2c102);
    expect([...parseBytes(out[pre])]).toEqual([3, 4, 5, 6]);
    expect(parseHex(out[wf])).toBe(2);
    expect([...parseBytes(out[back])]).toEqual([2, 3]);
    expect(parseCall(out[indexed]).stubCount).toBe(1);
    expect(parseStubs(out[log])[0]).toMatchObject({ target: 0x800, caller: 0x804 });
    expect(parseRegs(out[regs]).a6).toBe(0x2c102);
  });

  it('restores bulk-written memory on reset but keeps --load bytes', () => {
    const img = join(dir, 'flat2.bin');
    writeFileSync(img, w(RTS));
    const blob = join(dir, 'blob2.bin');
    writeFileSync(blob, Buffer.alloc(0x3000, 0xaa));
    const s = new OracleScript(
      target(img, { options: { flat: { base: 0x400 }, loads: [{ addr: 0x20000, path: blob }] } }),
    );
    s.writeFile(0x10000, blob);
    s.reset();
    const gone = s.read(32, 0x12ffc);
    const kept = s.read(32, 0x22ffc);
    const out = s.run();
    expect(parseHex(out[gone])).toBe(0);
    expect(parseHex(out[kept])).toBe(0xaaaaaaaa);
  });

  it('refuses a flat image that covers the return sentinel', () => {
    const img = join(dir, 'big.bin');
    writeFileSync(img, Buffer.alloc(0x2000));
    const s = new OracleScript(target(img, { options: { flat: { base: 0x800 } } }));
    expect(() => s.run()).toThrow(/sentinel/);
    const moved = new OracleScript(
      target(img, { options: { flat: { base: 0x800 }, sentinel: 0x300000 } }),
    );
    moved.run();
    expect(moved.map.sentinel).toBe(0x300000);
  });

  it('selects the CPU: EXTB.L runs on a 68020 and faults on a 68000', () => {
    const img = join(dir, 'extb.bin');
    writeFileSync(img, w(0x70ff, 0x49c0, RTS)); // MOVEQ #-1,D0; EXTB.L D0; RTS
    const run = (cpu: '68000' | '68020') => {
      const s = new OracleScript(target(img, { options: { flat: { base: 0x400 }, cpu } }));
      s.reset();
      const c = s.call(0x400);
      const d = s.dasm(0x402, 0x404);
      return { out: s.run(), c, d };
    };
    const r20 = run('68020');
    expect(parseCall(r20.out[r20.c]).d0).toBe(-1);
    expect(parseDasm(r20.out[r20.d])[0].text).toMatch(/extb\.l/);
    const r00 = run('68000');
    expect(r00.out[r00.c].ok).toBe(false);
  });

  it('accepts hex lines longer than the old 8 KB limit', () => {
    const img = join(dir, 'flat3.bin');
    writeFileSync(img, w(RTS));
    const big = new Uint8Array(20000).map((_, i) => i & 0xff);
    const s = new OracleScript(target(img, { options: { flat: { base: 0x400 } } }));
    s.wb(0x10000, big);
    const back = s.readBytes(0x10000, big.length);
    const dump = join(dir, 'dump.bin');
    const rf = s.readFile(0x10000, big.length, dump);
    const out = s.run();
    expect(parseBytes(out[back])).toEqual(big);
    expect(out[rf].ok).toBe(true);
    expect(new Uint8Array(readFileSync(dump))).toEqual(big);
  });

  it('rejects truncated and malformed HUNK files instead of overrunning', () => {
    const good = buildHunkExe([{ type: 'CODE', payload: w(RTS, RTS) }]);
    const cut = join(dir, 'cut');
    writeFileSync(cut, good.subarray(0, good.length - 6));
    const r = spawnSync(BIN, [cut], { input: 'quit\n', encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/truncated|ends inside/);
  });
});
