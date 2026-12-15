import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import {
  ARRAY_BUFFER,
  ELEMENT_ARRAY_BUFFER,
  addAnimationChannel,
  addEmbeddedTexture,
  assembleGLB,
  newAnimation,
  newBuilder,
  pushAccessor,
  pushView,
} from '../builder.js';
import { FLOAT, UNSIGNED_SHORT, parseGLB, readAccessor, readNodes } from '../reader.js';
import { readImage } from '../node.js';
import {
  DEFAULT_GLB_COMPRESSION,
  alreadyCompressed,
  assertTextureCodec,
  compressGlb,
  compressGlbDir,
  compressGlbOutputs,
  decompressGlb,
  glbCompressionDisabled,
  glbJson,
  glbSummary,
  isCompressedGlb,
  readGlbFile,
  replaceGlbJson,
  sameTriangles,
  verifyCompressedGlb,
  SharedTextureStore,
  decodeImagePixels,
  samePixels,
  sharedTextureUriPrefix,
} from '../compress.js';

const EXTRAS_REFS = [['SEER_test', 'dataMap']] as const;

function noisePng(size: number, seed: number): Uint8Array {
  const png = new PNG({ width: size, height: size });
  let s = seed;
  for (let i = 0; i < png.data.length; i++) {
    s = (s * 1103515245 + 12345) >>> 0;
    png.data[i] = s >>> 24;
  }
  // Some fully transparent pixels with non-zero RGB: `exact` must keep them.
  for (let p = 0; p < 16; p++) png.data[p * 4 + 3] = 0;
  return new Uint8Array(PNG.sync.write(png));
}

/** A smooth (compressible) image, so WebP is smaller than PNG and the image really is converted. */
function gradientPng(size: number): Uint8Array {
  const png = new PNG({ width: size, height: size });
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = (y * size + x) * 4;
      png.data[o] = x * 4;
      png.data[o + 1] = y * 4;
      png.data[o + 2] = (x + y) * 2;
      png.data[o + 3] = x < 4 ? 0 : 255;
    }
  }
  return new Uint8Array(PNG.sync.write(png));
}

/**
 * A small skinned, animated, textured GLB with the values glTF-Transform's
 * writer rounds away: near-identity bone rotations and scales, a
 * near-default base colour and emissive factor.
 */
function skinnedGlb(): Uint8Array {
  const b = newBuilder([{ name: 'body' }]);
  const N = 8; // 8x8 vertex grid
  const pos: number[] = [];
  const nrm: number[] = [];
  const uv: number[] = [];
  const joints: number[] = [];
  const weights: number[] = [];
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      pos.push(x * 0.1 + 1e-7 * y, y * 0.25, Math.sin(x + y) * 0.01);
      nrm.push(0, 0, 1);
      uv.push(x / (N - 1), y / (N - 1));
      const j = y < N / 2 ? 1 : 2;
      joints.push(j, 0, 0, 0);
      const w = 0.25 + (x % 3) * 0.125;
      weights.push(1 - w, w, 0, 0);
    }
  }
  const idx: number[] = [];
  for (let y = 0; y < N - 1; y++) {
    for (let x = 0; x < N - 1; x++) {
      const i = y * N + x;
      idx.push(i, i + 1, i + N, i + 1, i + N + 1, i + N);
    }
  }
  const count = N * N;
  const P = pushAccessor(
    b,
    pushView(b, new Float32Array(pos), ARRAY_BUFFER),
    'VEC3',
    FLOAT,
    count,
    {
      min: [0, 0, -0.01],
      max: [0.7 + 7e-7, 1.75, 0.01],
    },
  );
  const Nm = pushAccessor(
    b,
    pushView(b, new Float32Array(nrm), ARRAY_BUFFER),
    'VEC3',
    FLOAT,
    count,
  );
  const T = pushAccessor(b, pushView(b, new Float32Array(uv), ARRAY_BUFFER), 'VEC2', FLOAT, count);
  const J = pushAccessor(
    b,
    pushView(b, new Uint16Array(joints), ARRAY_BUFFER),
    'VEC4',
    UNSIGNED_SHORT,
    count,
  );
  const W = pushAccessor(
    b,
    pushView(b, new Float32Array(weights), ARRAY_BUFFER),
    'VEC4',
    FLOAT,
    count,
  );
  const I = pushAccessor(
    b,
    pushView(b, new Uint16Array(idx), ELEMENT_ARRAY_BUFFER),
    'SCALAR',
    UNSIGNED_SHORT,
    idx.length,
  );

  const base = addEmbeddedTexture(b, { name: 'base', png: gradientPng(64) });
  const normal = addEmbeddedTexture(b, { name: 'normal', png: noisePng(16, 7) });
  const data = addEmbeddedTexture(b, { name: 'data', png: gradientPng(32) });
  b.json.materials = [
    {
      name: 'body',
      pbrMetallicRoughness: {
        baseColorTexture: { index: base },
        metallicFactor: 0,
        roughnessFactor: 0.75,
      },
      normalTexture: { index: normal },
      extras: { SEER_test: { dataMap: data, note: 'kept' } },
    },
  ];
  const mat = b.json.materials[0] as Record<string, unknown>;
  (mat.pbrMetallicRoughness as Record<string, unknown>).baseColorFactor = [1, 1, 1, 0.9999999];
  mat.emissiveFactor = [1e-7, 0, 0];

  b.json.meshes.push({
    name: 'body',
    primitives: [
      {
        attributes: { POSITION: P, NORMAL: Nm, TEXCOORD_0: T, JOINTS_0: J, WEIGHTS_0: W },
        indices: I,
        material: 0,
      },
    ],
  });
  // Nodes: 0 mesh, 1 root bone, 2 child bone (near-default TRS, as real bind poses carry).
  b.json.nodes.push({ name: 'mesh', mesh: 0, skin: 0 });
  b.json.nodes.push({
    name: 'root',
    children: [2],
    translation: [0, -1.2e-6, 0],
    rotation: [6e-7, 0, 0, 1],
    scale: [1.0000019, 1, 1],
  });
  b.json.nodes.push({ name: 'spine', translation: [0, 1, 0], rotation: [0, 0, 1e-7, 1] });
  b.json.scenes[0].nodes.push(0, 1);
  b.json.scenes[0].extras = { springBones: [1, 2] };
  const ibm = new Float32Array(32);
  ibm.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1.2e-6, 0, 1], 0);
  ibm.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1, 0, 1], 16);
  const IBM = pushAccessor(b, pushView(b, ibm, 0), 'MAT4', FLOAT, 2);
  b.json.skins = [{ joints: [1, 2], inverseBindMatrices: IBM }];
  const anim = newAnimation(b, 'wave');
  const times = new Float32Array([0, 1 / 30, 2 / 30, 0.1]);
  const rot = new Float32Array([
    0, 0, 0, 1, 0, 0, 1e-7, 1, 0, 0, 0.2588190451, 0.9659258263, 0, 0, 0.5, 0.8660254038,
  ]);
  addAnimationChannel(b, anim, 2, 'rotation', times, rot);
  addAnimationChannel(
    b,
    anim,
    1,
    'translation',
    times.slice(0, 2),
    new Float32Array([0, 0, 0, 0, 1e-8, 0]),
    'STEP',
  );
  return new Uint8Array(assembleGLB(b));
}

let src: Uint8Array;
let compressed: Uint8Array;

beforeAll(async () => {
  src = skinnedGlb();
  compressed = (
    await compressGlb(src, {
      textures: 'webp-lossless',
      geometry: 'lossless',
      extrasTextureRefs: EXTRAS_REFS,
    })
  ).glb;
}, 30_000);

describe('compressGlb (lossless default)', () => {
  it('writes meshopt geometry and WebP images, both required', () => {
    const j = glbJson(compressed);
    expect(j.extensionsRequired).toEqual(
      expect.arrayContaining(['EXT_meshopt_compression', 'EXT_texture_webp']),
    );
    expect(j.images.some((i: { mimeType?: string }) => i.mimeType === 'image/webp')).toBe(true);
    expect(isCompressedGlb(compressed)).toBe(true);
    expect(isCompressedGlb(src)).toBe(false);
    expect(compressed.byteLength).toBeLessThan(src.byteLength);
  });

  it('parseGLB still refuses the compressed file', () => {
    expect(() => parseGLB(compressed)).toThrow(
      /unsupported extension\(s\): .*EXT_meshopt_compression/,
    );
  });

  it('keeps node transforms and colour factors exactly (no near-default rounding)', () => {
    const j = glbJson(compressed);
    expect(j.nodes[1].rotation).toEqual([6e-7, 0, 0, 1]);
    expect(j.nodes[1].scale).toEqual([1.0000019, 1, 1]);
    expect(j.nodes[1].translation).toEqual([0, -1.2e-6, 0]);
    expect(j.nodes[2].rotation).toEqual([0, 0, 1e-7, 1]);
    expect(j.materials[0].pbrMetallicRoughness.baseColorFactor).toEqual([1, 1, 1, 0.9999999]);
    expect(j.materials[0].emissiveFactor).toEqual([1e-7, 0, 0]);
    expect(glbSummary(compressed, EXTRAS_REFS)).toEqual(glbSummary(src, EXTRAS_REFS));
  });

  it('remaps an extras texture reference to the same image', () => {
    const s = glbJson(src);
    const c = glbJson(compressed);
    const t = c.materials[0].extras.SEER_test.dataMap;
    const tex = c.textures[t];
    const image = tex.source ?? tex.extensions.EXT_texture_webp.source;
    expect(c.images[image].name).toBe(
      s.images[s.textures[s.materials[0].extras.SEER_test.dataMap].source].name,
    );
    expect(c.materials[0].extras.SEER_test.note).toBe('kept');
  });

  it('passes verifyCompressedGlb, validator included', async () => {
    const r = await verifyCompressedGlb(src, compressed, {
      textures: 'webp-lossless',
      extrasTextureRefs: EXTRAS_REFS,
      validator: true,
    });
    expect(r.problems).toEqual([]);
    expect(r.validated).toBe(true);
  }, 30_000);
});

describe('decompressGlb round trip', () => {
  let plain: ReturnType<typeof parseGLB>;
  let orig: ReturnType<typeof parseGLB>;
  beforeAll(async () => {
    orig = parseGLB(src);
    plain = parseGLB(await decompressGlb(compressed, { extrasTextureRefs: EXTRAS_REFS }));
  });

  it('gives a plain GLB the reader accepts', () => {
    expect(plain.json.extensionsRequired ?? []).toEqual([]);
  });

  it('decodes every vertex attribute bit-identically', () => {
    const sp = orig.json.meshes[0].primitives[0];
    const dp = plain.json.meshes[0].primitives[0];
    for (const k of Object.keys(sp.attributes)) {
      const a = readAccessor(orig, sp.attributes[k]!);
      const b = readAccessor(plain, dp.attributes[k]!);
      expect(plain.json.accessors[dp.attributes[k]!].componentType).toBe(
        orig.json.accessors[sp.attributes[k]!].componentType,
      );
      expect(Array.from(b.values), k).toEqual(Array.from(a.values));
    }
  });

  it('keeps the triangles (corners may rotate, winding may not)', () => {
    const a = readAccessor(orig, orig.json.meshes[0].primitives[0].indices!).values;
    const b = readAccessor(plain, plain.json.meshes[0].primitives[0].indices!).values;
    expect(sameTriangles(a, b)).toBe(true);
  });

  it('decodes inverse bind matrices and animation samples identically', () => {
    const ibmA = readAccessor(orig, orig.json.skins![0].inverseBindMatrices!).values;
    const ibmB = readAccessor(plain, plain.json.skins![0].inverseBindMatrices!).values;
    expect(Array.from(ibmB)).toEqual(Array.from(ibmA));
    orig.json.animations![0].samplers.forEach((s, i) => {
      const d = plain.json.animations![0].samplers[i];
      expect(Array.from(readAccessor(plain, d.input).values)).toEqual(
        Array.from(readAccessor(orig, s.input).values),
      );
      expect(Array.from(readAccessor(plain, d.output).values)).toEqual(
        Array.from(readAccessor(orig, s.output).values),
      );
      expect(d.interpolation ?? 'LINEAR').toBe(s.interpolation ?? 'LINEAR');
    });
    expect(plain.json.skins![0].joints).toEqual(orig.json.skins![0].joints);
  });

  it('keeps node TRS exactly', () => {
    expect(readNodes(plain)).toEqual(readNodes(orig));
  });

  it('decodes images back to PNG, pixel-identical', () => {
    for (let i = 0; i < orig.json.images!.length; i++) {
      expect(plain.json.images![i].mimeType).toBe('image/png');
      const a = readImage(orig, i);
      const b = readImage(plain, i);
      expect([b.width, b.height]).toEqual([a.width, a.height]);
      expect(Buffer.from(b.rgba).equals(Buffer.from(a.rgba)), `image ${i}`).toBe(true);
    }
  });

  it('returns uncompressed and non-GLB input unchanged', async () => {
    expect(await decompressGlb(src)).toBe(src);
    const junk = new Uint8Array([1, 2, 3]);
    expect(await decompressGlb(junk)).toBe(junk);
  });
});

describe('external images', () => {
  it('are never read: they stay external, optionally re-pointed through imageUri', async () => {
    const j = glbJson(src);
    j.images.push({ uri: '../textures/skin.png' });
    j.textures.push({ source: j.images.length - 1 });
    j.materials[0].occlusionTexture = { index: j.textures.length - 1 };
    const withExternal = replaceGlbJson(src, j);
    const r = await compressGlb(withExternal, {
      textures: 'webp-lossless',
      geometry: 'lossless',
      extrasTextureRefs: EXTRAS_REFS,
      imageUri: (uri) => ({ uri: uri.replace(/\.png$/, '.webp'), mimeType: 'image/webp' }),
    });
    expect(r.imagesRewritten).toBe(1);
    const out = glbJson(r.glb);
    expect(out.images[out.images.length - 1]).toEqual({ uri: '../textures/skin.webp' });
    const v = await verifyCompressedGlb(withExternal, r.glb, {
      extrasTextureRefs: EXTRAS_REFS,
      validator: false,
    });
    expect(v.problems).toEqual([]);
  }, 30_000);
});

describe('lossy base colour option', () => {
  it('touches only base-colour images; data maps stay pixel-exact', async () => {
    const r = await compressGlb(src, {
      textures: 'webp',
      geometry: 'lossless',
      webpQuality: 50,
      extrasTextureRefs: EXTRAS_REFS,
    });
    const v = await verifyCompressedGlb(src, r.glb, {
      textures: 'webp',
      extrasTextureRefs: EXTRAS_REFS,
      validator: false,
    });
    expect(v.problems).toEqual([]);
    // A strict (lossless) check of the same output must flag only the base colour image.
    const strict = await verifyCompressedGlb(src, r.glb, {
      textures: 'webp-lossless',
      extrasTextureRefs: EXTRAS_REFS,
      validator: false,
    });
    expect(strict.problems).toEqual(['image 0: pixels differ']);
  }, 30_000);
});

describe('verifyCompressedGlb', () => {
  it('catches a transform rounded to its default', async () => {
    const j = glbJson(compressed);
    j.nodes[1].rotation = [0, 0, 0, 1];
    const bad = replaceGlbJson(compressed, j);
    const r = await verifyCompressedGlb(src, bad, {
      extrasTextureRefs: EXTRAS_REFS,
      validator: false,
    });
    expect(r.problems.some((p) => p.includes('glbSummary'))).toBe(true);
  });

  it('fails quantize output (unsafe for skinned exports)', async () => {
    const r = await compressGlb(src, {
      textures: 'keep',
      geometry: 'quantize',
      extrasTextureRefs: EXTRAS_REFS,
    });
    const v = await verifyCompressedGlb(src, r.glb, {
      extrasTextureRefs: EXTRAS_REFS,
      validator: false,
    });
    expect(v.problems.length).toBeGreaterThan(0);
  }, 30_000);

  it('sameTriangles allows rotation and rejects a flipped winding', () => {
    expect(sameTriangles([0, 1, 2], [1, 2, 0])).toBe(true);
    expect(sameTriangles([0, 1, 2], [2, 0, 1])).toBe(true);
    expect(sameTriangles([0, 1, 2], [0, 2, 1])).toBe(false);
  });
});

describe('directory pass and final stage', () => {
  it('compresses in place, verifies, and skips on rerun', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'seer-glb-compress-'));
    try {
      mkdirSync(join(dir, 'sub'));
      writeFileSync(join(dir, 'a.glb'), src);
      writeFileSync(join(dir, 'sub', 'b.glb'), src);
      const log: string[] = [];
      const r = await compressGlbDir(dir, {
        textures: 'webp-lossless',
        geometry: 'lossless',
        extrasTextureRefs: EXTRAS_REFS,
        validator: false,
        log: (l) => log.push(l),
      });
      expect(r).toMatchObject({ files: 2, compressed: 2, skipped: 0, failed: [] });
      const a = new Uint8Array(readFileSync(join(dir, 'a.glb')));
      expect(alreadyCompressed(a, { textures: 'webp-lossless', geometry: 'lossless' })).toBe(true);
      expect(readdirSync(dir).filter((n) => n.startsWith('.'))).toEqual([]);
      const decoded = await readGlbFile(join(dir, 'a.glb'), { extrasTextureRefs: EXTRAS_REFS });
      expect(() => parseGLB(decoded)).not.toThrow();
      const again = await compressGlbDir(dir, {
        textures: 'webp-lossless',
        geometry: 'lossless',
        validator: false,
        log: () => {},
      });
      expect(again).toMatchObject({ compressed: 0, skipped: 2 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('honours the opt-out', async () => {
    expect(glbCompressionDisabled(['node', 'x', '--no-compress-glb'], {})).toBe(true);
    expect(glbCompressionDisabled(['node', 'x'], { SEER_GLB_COMPRESS: '0' })).toBe(true);
    expect(glbCompressionDisabled(['node', 'x'], {})).toBe(false);
    const prev = process.env.SEER_GLB_COMPRESS;
    process.env.SEER_GLB_COMPRESS = '0';
    try {
      const dir = mkdtempSync(join(tmpdir(), 'seer-glb-compress-'));
      try {
        writeFileSync(join(dir, 'a.glb'), src);
        expect(await compressGlbOutputs([dir], { log: () => {} })).toEqual([]);
        expect(isCompressedGlb(new Uint8Array(readFileSync(join(dir, 'a.glb'))))).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      if (prev === undefined) delete process.env.SEER_GLB_COMPRESS;
      else process.env.SEER_GLB_COMPRESS = prev;
    }
  });
});

describe('texture codec', () => {
  it('defaults to webp, the only codec implemented', async () => {
    expect(DEFAULT_GLB_COMPRESSION.textureCodec).toBe('webp');
    expect(() => assertTextureCodec(undefined)).not.toThrow();
    expect(() => assertTextureCodec('webp')).not.toThrow();
    const r = await compressGlb(src, {
      ...DEFAULT_GLB_COMPRESSION,
      extrasTextureRefs: EXTRAS_REFS,
    });
    expect(glbJson(r.glb).extensionsUsed).toContain('EXT_texture_webp');
  });

  it('rejects the reserved ktx2 codec everywhere, naming the README section, before touching files', async () => {
    const reserved = /'ktx2' is reserved.*Texture codec: WebP or KTX2/;
    expect(() => assertTextureCodec('ktx2')).toThrow(reserved);
    expect(() => assertTextureCodec('basis')).toThrow(/unknown textureCodec "basis"/);
    await expect(
      compressGlb(src, { ...DEFAULT_GLB_COMPRESSION, textureCodec: 'ktx2' }),
    ).rejects.toThrow(reserved);
    const dir = mkdtempSync(join(tmpdir(), 'seer-glb-compress-'));
    try {
      writeFileSync(join(dir, 'a.glb'), src);
      await expect(
        compressGlbDir(dir, { ...DEFAULT_GLB_COMPRESSION, textureCodec: 'ktx2', log: () => {} }),
      ).rejects.toThrow(reserved);
      await expect(
        compressGlbOutputs([dir], { textureCodec: 'ktx2', log: () => {} }),
      ).rejects.toThrow(reserved);
      expect(readdirSync(dir)).toEqual(['a.glb']);
      expect(isCompressedGlb(new Uint8Array(readFileSync(join(dir, 'a.glb'))))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('edge cases found adopting the stage (lucina, 2026-12-15)', () => {
  /** A GLB with only a JSON chunk: no buffers, as an exporter writes a camera with no animation. */
  function jsonOnlyGlb(json: unknown): Uint8Array {
    let text = JSON.stringify(json);
    while (text.length % 4 !== 0) text += ' ';
    const body = new TextEncoder().encode(text);
    const out = new Uint8Array(12 + 8 + body.byteLength);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x46546c67, true);
    dv.setUint32(4, 2, true);
    dv.setUint32(8, out.byteLength, true);
    dv.setUint32(12, body.byteLength, true);
    dv.setUint32(16, 0x4e4f534a, true);
    out.set(body, 20);
    return out;
  }

  it('treats an empty node name as no name (glTF-Transform drops it)', async () => {
    const json = glbJson(src);
    json.nodes[0].name = '';
    const named = replaceGlbJson(src, json);
    const r = await compressGlb(named);
    expect(isCompressedGlb(r.glb)).toBe(true);
    expect((await verifyCompressedGlb(named, r.glb)).problems).toEqual([]);
  });

  it('leaves a GLB with no binary data unchanged and counts it as done', async () => {
    const cam = jsonOnlyGlb({
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ name: 'camera', camera: 0, translation: [0, 1, 2] }],
      cameras: [{ type: 'perspective', perspective: { yfov: 0.8, znear: 0.1 } }],
    });
    const r = await compressGlb(cam);
    expect(r.glb).toBe(cam);
    expect(alreadyCompressed(cam, DEFAULT_GLB_COMPRESSION)).toBe(true);
  });
});

describe('shared textures (external WebP files)', () => {
  const withDir = async (fn: (dir: string) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), 'seer-glb-shared-'));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const reader = (base: string) => (uri: string) => {
    try {
      return new Uint8Array(readFileSync(join(base, uri)));
    } catch {
      return undefined;
    }
  };

  it('moves every embedded image to the shared dir, verified by pixels, and decodes to a plain GLB', async () => {
    await withDir(async (dir) => {
      const store = new SharedTextureStore(join(dir, 'model-textures'));
      const r = await compressGlb(src, {
        ...DEFAULT_GLB_COMPRESSION,
        extrasTextureRefs: EXTRAS_REFS,
        sharedTextures: { store, uriPrefix: '../model-textures/' },
      });
      expect(r.imagesShared).toBe(3);
      const j = glbJson(r.glb);
      for (const image of j.images) {
        expect(image.bufferView).toBeUndefined();
        expect(image.uri).toMatch(/^\.\.\/model-textures\/(base|normal|data)\.(webp|png)$/);
      }
      expect(j.asset.extras.SEER_glb_compress).toEqual({
        textures: 'webp-lossless',
        geometry: 'lossless',
        images: 'shared',
      });
      expect(j.extensionsRequired).toContain('EXT_texture_webp');
      expect(readdirSync(join(dir, 'model-textures')).sort()).toEqual(
        j.images.map((i: { uri: string }) => i.uri.split('/').pop()).sort(),
      );
      // The smooth base colour compresses as WebP; the noise normal map is smaller as PNG and stays PNG.
      expect(j.images.find((i: { name: string }) => i.name === 'base').uri).toMatch(/\.webp$/);
      expect(j.images.find((i: { name: string }) => i.name === 'normal').uri).toMatch(/\.png$/);
      const meshes = join(dir, 'meshes');
      const v = await verifyCompressedGlb(src, r.glb, {
        extrasTextureRefs: EXTRAS_REFS,
        validator: true,
        outImage: reader(meshes),
        externalResource: async (uri) => reader(meshes)(uri) ?? new Uint8Array(0),
      });
      expect(v).toEqual({ problems: [], validated: true });
      // Decoded: accessors readable by parseGLB even though the shared files stay WebP.
      const plain = await decompressGlb(r.glb, { extrasTextureRefs: EXTRAS_REFS });
      const pj = glbJson(plain);
      expect(pj.extensionsRequired ?? []).not.toContain('EXT_texture_webp');
      expect(pj.extensionsUsed).toContain('EXT_texture_webp');
      expect(() => parseGLB(plain)).not.toThrow();
      // The shared file decodes to the same pixels as the embedded original.
      const baseFile = j.images.find((i: { name: string }) => i.name === 'base').uri;
      const shared = await decodeImagePixels(reader(meshes)(baseFile)!);
      expect(samePixels(shared, readImage(parseGLB(src), 0))).toBe(true);
    });
  }, 60_000);

  it('fails verification when a shared file holds other pixels, or is missing', async () => {
    await withDir(async (dir) => {
      const store = new SharedTextureStore(join(dir, 'model-textures'));
      const r = await compressGlb(src, {
        ...DEFAULT_GLB_COMPRESSION,
        extrasTextureRefs: EXTRAS_REFS,
        sharedTextures: { store, uriPrefix: '../model-textures/' },
      });
      const meshes = join(dir, 'meshes');
      const j = glbJson(r.glb);
      const baseUri: string = j.images.find((i: { name: string }) => i.name === 'base').uri;
      writeFileSync(join(meshes, baseUri), Buffer.from(gradientPng(32)));
      const v = await verifyCompressedGlb(src, r.glb, {
        extrasTextureRefs: EXTRAS_REFS,
        validator: false,
        outImage: reader(meshes),
      });
      expect(v.problems.some((p) => /image 0: size changed/.test(p))).toBe(true);
      rmSync(join(meshes, baseUri));
      const w = await verifyCompressedGlb(src, r.glb, {
        extrasTextureRefs: EXTRAS_REFS,
        validator: false,
        outImage: reader(meshes),
      });
      expect(w.problems.some((p) => /image 0: output image .* not found/.test(p))).toBe(true);
      // Without a resolver the moved images cannot be checked: that is a problem too, not a pass.
      const x = await verifyCompressedGlb(src, r.glb, {
        extrasTextureRefs: EXTRAS_REFS,
        validator: false,
      });
      expect(x.problems.length).toBeGreaterThan(0);
    });
  }, 60_000);

  it('writes each texture once across models, renames a name taken by other pixels, and names by hash on request', async () => {
    await withDir(async (dir) => {
      const store = new SharedTextureStore(join(dir, 'tex'));
      const opts = {
        ...DEFAULT_GLB_COMPRESSION,
        extrasTextureRefs: EXTRAS_REFS,
        sharedTextures: { store, uriPrefix: '../tex/' },
      };
      await compressGlb(src, opts);
      const second = await compressGlb(src, opts);
      expect(store.stats).toMatchObject({ puts: 6, created: 3, reused: 3, renamed: 0 });
      expect(glbJson(second.glb).images.map((i: { uri: string }) => i.uri)).toEqual(
        glbJson((await compressGlb(src, opts)).glb).images.map((i: { uri: string }) => i.uri),
      );
      // A different image under an existing name gets a pixel-hash suffix.
      const j = glbJson(src);
      j.images[0].name = 'data';
      const clash = await compressGlb(replaceGlbJson(src, j), opts);
      const uris = glbJson(clash.glb).images.map((i: { uri: string }) => i.uri);
      expect(uris[0]).toMatch(/^\.\.\/tex\/data-[0-9a-f]{8}\.webp$/);
      expect(store.stats.renamed).toBe(1);
      // A fresh store over the same directory finds the existing files by pixels (another process, a rerun).
      const again = new SharedTextureStore(join(dir, 'tex'));
      await compressGlb(src, { ...opts, sharedTextures: { store: again, uriPrefix: '../tex/' } });
      expect(again.stats).toMatchObject({ created: 0, reused: 3 });
      const hashed = new SharedTextureStore(join(dir, 'hashed'), { naming: 'hash' });
      const h = await compressGlb(src, {
        ...opts,
        sharedTextures: { store: hashed, uriPrefix: '' },
      });
      for (const image of glbJson(h.glb).images)
        expect(image.uri).toMatch(/^[0-9a-f]{16}\.(webp|png)$/);
    });
  }, 60_000);

  it('refuses lossy textures and a prefix without a trailing slash', async () => {
    const store = new SharedTextureStore(join(tmpdir(), 'seer-never-written'), { dryRun: true });
    await expect(
      compressGlb(src, {
        textures: 'webp',
        geometry: 'lossless',
        sharedTextures: { store, uriPrefix: 't/' },
      }),
    ).rejects.toThrow(/lossless only/);
    await expect(
      compressGlb(src, { ...DEFAULT_GLB_COMPRESSION, sharedTextures: { store, uriPrefix: 't' } }),
    ).rejects.toThrow(/end in '\/'/);
  });

  it('directory pass: converts embedded (also already-compressed) GLBs in place, then skips them', async () => {
    await withDir(async (dir) => {
      const meshes = join(dir, 'meshes');
      mkdirSync(meshes);
      writeFileSync(join(meshes, 'a.glb'), src);
      writeFileSync(join(meshes, 'b.glb'), compressed); // embedded WebP, as a tree compressed before the switch
      expect(sharedTextureUriPrefix(join(meshes, 'a.glb'), join(dir, 'model-textures'))).toBe(
        '../model-textures/',
      );
      const opts = {
        ...DEFAULT_GLB_COMPRESSION,
        extrasTextureRefs: EXTRAS_REFS,
        validator: false as const,
        sharedTextures: { dir: join(dir, 'model-textures') },
        log: () => {},
      };
      // The embedded-image GLB counts as done for the embedded stage, not for the shared one.
      expect(alreadyCompressed(compressed, opts)).toBe(false);
      const dry = await compressGlbDir(meshes, { ...opts, dryRun: true });
      expect(dry).toMatchObject({ compressed: 2, failed: [] });
      expect(readdirSync(dir)).toEqual(['meshes']);
      const r = await compressGlbDir(meshes, opts);
      expect(r).toMatchObject({ files: 2, compressed: 2, skipped: 0, failed: [] });
      expect(readdirSync(join(dir, 'model-textures'))).toHaveLength(3);
      const a = new Uint8Array(readFileSync(join(meshes, 'a.glb')));
      const b = new Uint8Array(readFileSync(join(meshes, 'b.glb')));
      expect(alreadyCompressed(a, opts)).toBe(true);
      expect(glbJson(a).images).toEqual(glbJson(b).images);
      const again = await compressGlbDir(meshes, opts);
      expect(again).toMatchObject({ compressed: 0, skipped: 2 });
    });
  }, 60_000);
});
