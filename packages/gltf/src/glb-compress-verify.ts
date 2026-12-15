/* eslint-disable @typescript-eslint/no-explicit-any -- glTF JSON is walked generically here */
/**
 * Checks a compressed GLB against its source before it replaces the file
 * (`compressGlbDir` runs it on every file). Three layers:
 *
 * 1. `glbSummary` — structure, node transforms and material factors
 *    *exactly* (the glTF-Transform near-default rounding would show here),
 *    attribute sets, counts and every `extras` object.
 * 2. Data — both sides decoded to plain GLBs and read with this package's
 *    own reader: every primitive attribute and morph target, every skin's
 *    inverse bind matrices and every animation sampler's input/output must
 *    match value for value (component type and normalisation too). Index
 *    buffers must hold the same triangles in the same order; a triangle's
 *    corners may be rotated (meshopt's index codec does that) but the
 *    winding may not change. Embedded images must decode pixel-identical,
 *    except images the lossy `webp` mode was allowed to touch (size only).
 * 3. Optionally the Khronos `gltf-validator` (an optional peer): errors the
 *    source already had are not counted against the output.
 */
import { isDeepStrictEqual } from 'node:util';
import { parseGLB, readAccessor, type GlbFile } from './reader.js';
import { readImage } from './node.js';
import {
  decompressGlb,
  glbJson,
  imageSlots,
  isExternalImage,
  replaceGlbJson,
  type GlbCompressOptions,
} from './glb-compress.js';

/**
 * Structural summary of a GLB for comparing a compressed file with its
 * source: counts, attribute names, exact node transforms (a missing value
 * reads as its glTF default) and material factors, and every `extras`
 * object (`extrasTextureRefs` values replaced by the image they resolve to).
 */
export function glbSummary(
  glb: Uint8Array,
  extrasTextureRefs: readonly (readonly string[])[] = [],
): Record<string, unknown> {
  const j = glbJson(glb);
  const prims = (j.meshes ?? []).flatMap((m: any) => m.primitives);
  const imageOf = (t: unknown) => {
    if (typeof t !== 'number') return t;
    const tex = j.textures?.[t];
    return `<image ${tex?.source ?? tex?.extensions?.EXT_texture_webp?.source}>`;
  };
  const normaliseExtras = (extras: any, isMaterial: boolean) => {
    if (!isMaterial || extrasTextureRefs.length === 0 || !extras || typeof extras !== 'object')
      return extras;
    const copy = structuredClone(extras);
    for (const path of extrasTextureRefs) {
      let o = copy;
      for (const k of path.slice(0, -1)) o = o?.[k];
      const last = path[path.length - 1];
      if (o && typeof o === 'object' && last in o) o[last] = imageOf(o[last]);
    }
    return copy;
  };
  const extras: unknown[] = [];
  const walk = (o: any, path: string) => {
    if (!o || typeof o !== 'object') return;
    for (const k of Object.keys(o)) {
      if (k === 'extras') extras.push([path, normaliseExtras(o[k], /^materials\.#$/.test(path))]);
      else walk(o[k], `${path}.${Array.isArray(o) ? '#' : k}`);
    }
  };
  for (const key of ['scenes', 'nodes', 'meshes', 'materials', 'skins', 'animations'])
    walk(j[key], key);
  const dflt = (v: unknown, d: unknown) => JSON.stringify(v ?? d);
  return {
    scenes: (j.scenes ?? []).map((s: any) => JSON.stringify(s.nodes ?? [])),
    nodes: (j.nodes ?? []).map((n: any) =>
      [
        n.name ?? '',
        JSON.stringify(n.children ?? []),
        n.mesh ?? '',
        n.skin ?? '',
        n.matrix !== undefined
          ? JSON.stringify(n.matrix)
          : [
              dflt(n.translation, [0, 0, 0]),
              dflt(n.rotation, [0, 0, 0, 1]),
              dflt(n.scale, [1, 1, 1]),
            ].join(' '),
      ].join('|'),
    ),
    materials: (j.materials ?? []).map((m: any) =>
      [
        m.name ?? '',
        dflt(m.pbrMetallicRoughness?.baseColorFactor, [1, 1, 1, 1]),
        dflt(m.pbrMetallicRoughness?.metallicFactor, 1),
        dflt(m.pbrMetallicRoughness?.roughnessFactor, 1),
        dflt(m.emissiveFactor, [0, 0, 0]),
        dflt(m.alphaMode, 'OPAQUE'),
        dflt(m.alphaCutoff, 0.5),
        dflt(m.doubleSided, false),
        dflt(m.normalTexture?.scale, 1),
        dflt(m.occlusionTexture?.strength, 1),
        imageOf(m.pbrMetallicRoughness?.baseColorTexture?.index),
        imageOf(m.normalTexture?.index),
      ].join(' '),
    ),
    meshes: (j.meshes ?? []).map((m: any) => m.primitives.length),
    attributes: prims.map((p: any) => Object.keys(p.attributes).sort().join(',')),
    primitiveMaterials: prims.map((p: any) => p.material ?? null),
    targets: prims.map((p: any) => p.targets?.length ?? 0),
    vertexCounts: prims.map((p: any) => j.accessors[p.attributes.POSITION]?.count),
    indexCounts: prims.map((p: any) =>
      p.indices === undefined ? null : j.accessors[p.indices].count,
    ),
    skins: (j.skins ?? []).map((s: any) => `${JSON.stringify(s.joints)} ${s.skeleton ?? ''}`),
    animations: (j.animations ?? []).map((a: any) =>
      a.channels
        .map(
          (c: any) =>
            `${c.target.node}.${c.target.path}:${a.samplers[c.sampler].interpolation ?? 'LINEAR'}`,
        )
        .join(','),
    ),
    images: (j.images ?? []).map((i: any) =>
      isExternalImage(i)
        ? `uri:${i.uri.replace(/\.(png|webp)$/i, '')}`
        : `embedded:${i.name ?? ''}`,
    ),
    extras,
  };
}

export interface VerifyCompressedGlbOptions extends Partial<
  Pick<GlbCompressOptions, 'textures' | 'extrasTextureRefs' | 'reorder'>
> {
  /**
   * Run `gltf-validator` on the output: `'auto'` (default) when the optional
   * peer is installed, `true` requires it, `false` skips it.
   */
  validator?: boolean | 'auto';
  /** Loads an external image/buffer URI for the validator (without it, external URIs are reported unloaded). */
  externalResource?: (uri: string) => Promise<Uint8Array>;
}

export interface VerifyCompressedGlbResult {
  /** Problems found; empty means the output is equivalent to the source. */
  problems: string[];
  /** Whether `gltf-validator` ran. */
  validated: boolean;
}

function sameValues(a: Float64Array, b: Float64Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i] && !(Number.isNaN(a[i]) && Number.isNaN(b[i]))) return false;
  }
  return true;
}

/** Same triangles in the same order; a triangle's corners may rotate (a,b,c -> b,c,a), its winding may not flip. */
export function sameTriangles(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length || a.length % 3 !== 0) return false;
  for (let t = 0; t < a.length; t += 3) {
    const [x, y, z] = [a[t], a[t + 1], a[t + 2]];
    const [p, q, r] = [b[t], b[t + 1], b[t + 2]];
    if (!(
      (x === p && y === q && z === r) ||
      (x === q && y === r && z === p) ||
      (x === r && y === p && z === q)
    ))
      return false;
  }
  return true;
}

function compareAccessor(
  src: GlbFile,
  out: GlbFile,
  si: number | undefined,
  oi: number | undefined,
  label: string,
  problems: string[],
  indices = false,
) {
  if (si === undefined && oi === undefined) return;
  if (si === undefined || oi === undefined)
    return void problems.push(`${label}: accessor present on one side only`);
  const sa = src.json.accessors[si];
  const oa = out.json.accessors[oi];
  if (
    sa.type !== oa.type ||
    sa.componentType !== oa.componentType ||
    (sa.normalized ?? false) !== (oa.normalized ?? false)
  ) {
    return void problems.push(
      `${label}: accessor type changed (${sa.type}/${sa.componentType} -> ${oa.type}/${oa.componentType})`,
    );
  }
  try {
    const s = readAccessor(src, si).values;
    const o = readAccessor(out, oi).values;
    if (indices ? !sameTriangles(s, o) : !sameValues(s, o))
      problems.push(`${label}: values differ`);
  } catch (e) {
    problems.push(`${label}: ${(e as Error).message}`);
  }
}

function compareData(
  src: GlbFile,
  out: GlbFile,
  opts: VerifyCompressedGlbOptions,
  problems: string[],
) {
  const sm = src.json.meshes;
  const om = out.json.meshes;
  // `reorder` permutes vertices and triangles, so mesh data is no longer index-comparable (counts still are, in glbSummary).
  if (!opts.reorder)
    sm.forEach((mesh, m) => {
      mesh.primitives.forEach((prim: any, p: number) => {
        const op: any = om[m]?.primitives[p];
        if (!op) return void problems.push(`mesh ${m} primitive ${p} missing`);
        for (const k of Object.keys(prim.attributes))
          compareAccessor(
            src,
            out,
            prim.attributes[k],
            op.attributes[k],
            `mesh ${m}.${p} ${k}`,
            problems,
          );
        const triangles = (prim.mode ?? 4) === 4;
        compareAccessor(
          src,
          out,
          prim.indices,
          op.indices,
          `mesh ${m}.${p} indices`,
          problems,
          triangles,
        );
        (prim.targets ?? []).forEach((t: Record<string, number>, ti: number) => {
          for (const k of Object.keys(t))
            compareAccessor(
              src,
              out,
              t[k],
              op.targets?.[ti]?.[k],
              `mesh ${m}.${p} target ${ti} ${k}`,
              problems,
            );
        });
      });
    });
  (src.json.skins ?? []).forEach((s, i) => {
    compareAccessor(
      src,
      out,
      s.inverseBindMatrices,
      out.json.skins?.[i]?.inverseBindMatrices,
      `skin ${i} inverseBindMatrices`,
      problems,
    );
  });
  (src.json.animations ?? []).forEach((a, ai) => {
    a.samplers.forEach((s, si) => {
      const os = out.json.animations?.[ai]?.samplers[si];
      compareAccessor(
        src,
        out,
        s.input,
        os?.input,
        `animation ${ai} sampler ${si} input`,
        problems,
      );
      compareAccessor(
        src,
        out,
        s.output,
        os?.output,
        `animation ${ai} sampler ${si} output`,
        problems,
      );
    });
  });
  const slots = imageSlots(src.json as any, opts.extrasTextureRefs ?? []);
  (src.json.images ?? []).forEach((img, i) => {
    if (isExternalImage(img)) return;
    try {
      const a = readImage(src, i);
      const b = readImage(out, i);
      if (a.width !== b.width || a.height !== b.height)
        return void problems.push(`image ${i}: size changed`);
      const lossyAllowed =
        opts.textures === 'webp' &&
        slots[i]?.size &&
        [...slots[i]].every((s) => s === 'baseColorTexture');
      if (!lossyAllowed && !Buffer.from(a.rgba).equals(Buffer.from(b.rgba)))
        problems.push(`image ${i}: pixels differ`);
    } catch (e) {
      problems.push(`image ${i}: ${(e as Error).message}`);
    }
  });
}

/**
 * `parseGLB` on a decoded GLB. External WebP images keep `EXT_texture_webp`
 * required after decoding (the files they name are WebP), which `parseGLB`
 * refuses; that requirement says nothing about the accessors compared here,
 * so it is dropped from this parse-only copy.
 */
function parseDecoded(glb: Uint8Array): GlbFile {
  const j = glbJson(glb);
  const req: string[] | undefined = j.extensionsRequired;
  if (!req?.includes('EXT_texture_webp')) return parseGLB(glb);
  const embeddedWebp = (j.images ?? []).some(
    (i: any) => !isExternalImage(i) && i.mimeType === 'image/webp',
  );
  if (embeddedWebp) return parseGLB(glb);
  j.extensionsRequired = req.filter((e) => e !== 'EXT_texture_webp');
  return parseGLB(replaceGlbJson(glb, j));
}

type ValidateBytes = (
  data: Uint8Array,
  options?: object,
) => Promise<{
  issues: { numErrors: number; messages: { code: string; pointer?: string; severity: number }[] };
}>;

async function loadValidator(required: boolean): Promise<ValidateBytes | undefined> {
  try {
    const specifier = 'gltf-validator';
    return ((await import(specifier)) as { validateBytes: ValidateBytes }).validateBytes;
  } catch (e) {
    if (required)
      throw new Error(
        `verifyCompressedGlb: gltf-validator is not installed (${(e as Error).message})`,
      );
    return undefined;
  }
}

/** Checks `out` (from `compressGlb`) against `src`; see the file header for what is compared. */
export async function verifyCompressedGlb(
  src: Uint8Array,
  out: Uint8Array,
  opts: VerifyCompressedGlbOptions = {},
): Promise<VerifyCompressedGlbResult> {
  const problems: string[] = [];
  const refs = opts.extrasTextureRefs ?? [];
  if (!isDeepStrictEqual(glbSummary(src, refs), glbSummary(out, refs)))
    problems.push('structure, transforms, factors or extras differ (glbSummary)');
  try {
    const srcPlain = parseDecoded(await decompressGlb(src, { extrasTextureRefs: refs }));
    const outPlain = parseDecoded(await decompressGlb(out, { extrasTextureRefs: refs }));
    compareData(srcPlain, outPlain, opts, problems);
  } catch (e) {
    problems.push(`decode: ${(e as Error).message}`);
  }
  let validated = false;
  const validate =
    opts.validator === false ? undefined : await loadValidator(opts.validator === true);
  if (validate) {
    validated = true;
    const run = (bytes: Uint8Array) =>
      validate(bytes, {
        maxIssues: 10,
        ...(opts.externalResource ? { externalResourceFunction: opts.externalResource } : {}),
      });
    const report = await run(out);
    if (report.issues.numErrors > 0) {
      // Errors the source already has are the exporter's, not the compressor's: count only new ones.
      const srcReport = await run(src);
      const key = (m: { code: string; pointer?: string }) => `${m.code} ${m.pointer ?? ''}`;
      const srcErrors = new Set(srcReport.issues.messages.filter((m) => m.severity === 0).map(key));
      const added = report.issues.messages.filter(
        (m) => m.severity === 0 && !srcErrors.has(key(m)),
      );
      if (added.length > 0 || report.issues.numErrors > srcReport.issues.numErrors) {
        problems.push(
          `gltf-validator: ${report.issues.numErrors} errors (${added.map(key).join(', ')})`,
        );
      }
    }
  }
  return { problems, validated };
}
