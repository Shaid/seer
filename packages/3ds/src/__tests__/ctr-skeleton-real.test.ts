import { describe, expect, it } from 'vitest';
import { existsSync, openSync, readFileSync, readSync, closeSync } from 'node:fs';
import { decompressLz13 } from '../lz.js';
import { parseBch, relocateBch } from '../bch.js';
import { parseCgfx } from '../cgfx.js';
import { matMul } from '../mat4-ctr.js';

/**
 * Real-data checks of the bone convention and the BCH texture-coordinate scale (skipped when the decrypted Fire Emblem images a
 * local seer-consumer keeps are absent). Oracles:
 *  - the inverse world matrix every bone stores (BCH record +0x2c; CGFX after the local and world 3x4 matrices): `bindMatrices`
 *    must invert it (null: the old composition, X and Y angles negated, which misses on most bones);
 *  - int16 UVs are stored normalised (each mesh reaches +-32767), so a scaled mesh's largest |u| / |v| equals its `IrScale`
 *    tex0 extent; the old raw / 32767 decode always gave 1.
 */
interface Index {
  container: { file: string };
  files: { path: string; offset: number; size: number }[];
}
function open(title: string): { read(path: string): Uint8Array; close(): void } | null {
  const path = `/home/ctemplet/Development/lucina/data/extracted/${title}/romfs-index.json`;
  if (!existsSync(path)) return null;
  const idx = JSON.parse(readFileSync(path, 'utf8')) as Index;
  if (!existsSync(idx.container.file)) return null;
  const by = new Map(idx.files.map((f) => [f.path, f]));
  const fd = openSync(idx.container.file, 'r');
  return {
    read(p) {
      const f = by.get(p)!;
      const b = new Uint8Array(f.size);
      readSync(fd, b, 0, f.size, f.offset);
      return decompressLz13(b);
    },
    close: () => closeSync(fd),
  };
}

/** Largest deviation of `world * inverse` (3x4 inverse padded) from identity; translation relative to the bone's reach. */
function inverseError(world: number[], inverse: number[]): number {
  // matMul(a, b) = b * a
  const p = matMul([...inverse, 0, 0, 0, 1], world);
  const reach = Math.max(1, Math.hypot(world[3]!, world[7]!, world[11]!));
  let e = 0;
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) e = Math.max(e, Math.abs(p[i * 4 + j]! - (i === j ? 1 : 0)));
    e = Math.max(e, Math.abs(p[i * 4 + 3]!) / reach);
  }
  return e;
}

/** Bone record offsets of BCH model 0 (0x64 bytes: flags, parent, S, R at +0x14, T, the 3x4 inverse at +0x2c). */
function bchBoneRecords(data: Uint8Array): number[] {
  const { view, mainHeaderOffset } = relocateBch(data);
  const base = view.getUint32(view.getUint32(mainHeaderOffset, true), true);
  const p = base + 4 + 48 + 12 + 8 + (data[4]! > 6 ? 0x28 : 0x20);
  const skeleton = view.getUint32(p, true);
  return Array.from({ length: view.getUint32(p + 4, true) }, (_, i) => skeleton + i * 0x64);
}
function bchStoredInverses(data: Uint8Array): number[][] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return bchBoneRecords(data).map((r) => Array.from({ length: 12 }, (_, k) => view.getFloat32(r + 0x2c + k * 4, true)));
}
/** Null model: a copy whose bone records hold (-rx, -ry, rz), i.e. what the old composition built from the file's angles. */
function negatedXY(data: Uint8Array): Uint8Array {
  const copy = new Uint8Array(data);
  const view = new DataView(copy.buffer);
  for (const r of bchBoneRecords(data)) for (const o of [0x14, 0x18]) view.setFloat32(r + o, -view.getFloat32(r + o, true), true);
  return copy;
}

const median = (a: number[]): number => [...a].sort((x, y) => x - y)[a.length >> 1]!;
const fates = open('fe-fates');
const awakening = open('fe-awakening');

describe.skipIf(!fates)('BCH skeleton and UVs (Fire Emblem Fates)', () => {
  it('bindMatrices invert the stored inverse world matrices', () => {
    const errs: number[] = [];
    const nullErrs: number[] = [];
    for (const path of ['bu/uBody_M_load_2.bch.lz', 'bu/uRide_R_hors_0.bch.lz', 'bu/uRide_R_drag_0.bch.lz']) {
      const data = fates!.read(path);
      const model = parseBch(data).models[0]!;
      const old = parseBch(negatedXY(data)).models[0]!;
      bchStoredInverses(data).forEach((inv, i) => {
        errs.push(inverseError(model.bindMatrices[i]!, inv));
        nullErrs.push(inverseError(old.bindMatrices[i]!, inv));
      });
    }
    expect(median(nullErrs)).toBeGreaterThan(0.01);
    expect(errs.length).toBeGreaterThan(100);
    expect(median(errs)).toBeLessThan(1e-3);
    expect(errs.filter((e) => e > 0.01).length).toBe(0);
  });

  it('int16 UVs take the IrScale tex0 extent (the largest |u|, |v| of a mesh equals tex0 * 32767)', () => {
    let scaled = 0;
    for (const path of ['bu/uHead_F_ch001_0.bch.lz', 'bu/uHead_F_ch011_0.bch.lz', 'bu/uBody_M_load_2.bch.lz']) {
      for (const model of parseBch(fates!.read(path)).models) {
        for (const mesh of model.meshes) {
          const k = mesh.irScale?.tex0;
          if (!mesh.uvs?.length || !k || k > 0.01) continue; // float UVs carry a scale of 1
          const extent = Math.max(...mesh.uvs.map(([u, v]) => Math.max(Math.abs(u), Math.abs(1 - v))));
          expect(extent / (k * 32767)).toBeGreaterThan(0.995);
          expect(extent / (k * 32767)).toBeLessThan(1.0001);
          if (Math.abs(k * 32767 - 1) > 1e-3) scaled++;
        }
      }
    }
    expect(scaled).toBeGreaterThan(0);
  });
});

describe.skipIf(!awakening)('CGFX skeleton (Fire Emblem Awakening)', () => {
  it('bindMatrices invert the stored inverse world matrices (CGFX bone: S, R, T, local, world, inverse)', () => {
    const errs: number[] = [];
    for (const path of ['b/uBody_M_arch_0.m.lz', 'b/uRide_R_kgre_0.m.lz']) {
      const data = awakening!.read(path);
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      const model = parseCgfx(data).models[0]!;
      model.bones.forEach((b, i) => {
        const key = Buffer.alloc(36);
        [...b.scale, ...b.rotation, ...b.translation].forEach((v, k) => key.writeFloatLE(v, k * 4));
        // the record whose self-relative name pointer (32 bytes before S) names this bone: identical S / R / T bytes recur
        let at = buf.indexOf(key);
        const named = (a: number): boolean => {
          const rec = a - 32;
          const rel = rec >= 0 ? view.getUint32(rec, true) : 0;
          if (!rel || rec + rel >= data.length) return false;
          const end = data.indexOf(0, rec + rel);
          return Buffer.from(data.subarray(rec + rel, end)).toString('utf8') === b.name;
        };
        while (at >= 0 && !named(at)) at = buf.indexOf(key, at + 4);
        if (at < 0) return;
        const inv = Array.from({ length: 12 }, (_, k) => view.getFloat32(at + 36 + 48 + 48 + k * 4, true));
        errs.push(inverseError(model.bindMatrices[i]!, inv));
      });
    }
    expect(errs.length).toBeGreaterThan(40);
    expect(median(errs)).toBeLessThan(1e-5);
    expect(errs.filter((e) => e > 0.01).length).toBe(0);
  });
});
