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
 *    External images are compared too when their files can be read
 *    (`srcImage` / `outImage`), whatever their encoding, so a GLB whose
 *    images moved to shared files (`sharedTextures`) is checked pixel for
 *    pixel against the embedded originals.
 * 3. Optionally the Khronos `gltf-validator` (an optional peer): errors the
 *    source already had are not counted against the output.
 */
import { isDeepStrictEqual } from 'node:util';
import { parseGLB, readAccessor, type GlbFile } from './reader.js';
import { readImage } from './node.js';
import { decodeImagePixels, samePixels, type ImagePixels } from './glb-shared-textures.js';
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
  opts: { imagePlacement?: boolean } = {},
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
    // With `imagePlacement: false` (images may move between embedded and shared files) only the count is
    // structural; which pixels each index holds is checked by `verifyCompressedGlb`'s image layer.
    images:
      opts.imagePlacement === false
        ? (j.images ?? []).length
        : (j.images ?? []).map((i: any) =>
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
  /**
   * Reads an external image of the source GLB by its URI (`undefined` when
   * absent). With it, external source images are compared by pixels.
   */
  srcImage?: (uri: string) => Uint8Array | undefined;
  /** As `srcImage`, for the output GLB (e.g. `SharedTextureStore.read` on the resolved path). */
  outImage?: (uri: string) => Uint8Array | undefined;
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
}

/** The encoded bytes of image `i` (embedded, `data:`, or external through `resolve`), or `undefined` for an unresolvable external one. */
function imageBytes(
  glb: GlbFile,
  i: number,
  resolve: ((uri: string) => Uint8Array | undefined) | undefined,
): Uint8Array | undefined {
  const img: any = glb.json.images?.[i];
  if (isExternalImage(img)) return resolve?.(img.uri);
  if (typeof img?.uri === 'string')
    return Buffer.from(img.uri.slice(img.uri.indexOf(',') + 1), 'base64');
  const bv = glb.json.bufferViews[img.bufferView];
  return glb.bin.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength);
}

async function compareImages(
  src: GlbFile,
  out: GlbFile,
  opts: VerifyCompressedGlbOptions,
  problems: string[],
) {
  const slots = imageSlots(src.json as any, opts.extrasTextureRefs ?? []);
  const srcImages: any[] = src.json.images ?? [];
  const outImages: any[] = out.json.images ?? [];
  if (srcImages.length !== outImages.length)
    return void problems.push(`image count ${srcImages.length} -> ${outImages.length}`);
  for (let i = 0; i < srcImages.length; i++) {
    const srcExternal = isExternalImage(srcImages[i]);
    const outExternal = isExternalImage(outImages[i]);
    try {
      let a: ImagePixels;
      let b: ImagePixels;
      if (!srcExternal && !outExternal && !opts.srcImage && !opts.outImage) {
        // Both embedded (PNG after decoding): the package's own PNG reader, as before.
        a = readImage(src, i);
        b = readImage(out, i);
      } else {
        const sa = imageBytes(src, i, opts.srcImage);
        const ob = imageBytes(out, i, opts.outImage);
        // An external image nobody can read is not compared (the stage never reads external images it was given)...
        if (srcExternal && !sa) continue;
        // ...but an image that moved out of the GLB must be found and match.
        if (!sa) throw new Error('source bytes unavailable');
        if (!ob) throw new Error(`output image ${outImages[i].uri ?? ''} not found`);
        a = await decodeImagePixels(sa);
        b = await decodeImagePixels(ob);
      }
      if (a.width !== b.width || a.height !== b.height) {
        problems.push(`image ${i}: size changed`);
        continue;
      }
      const lossyAllowed =
        opts.textures === 'webp' &&
        slots[i]?.size &&
        [...slots[i]].every((s) => s === 'baseColorTexture');
      if (!lossyAllowed && !samePixels(a, b)) problems.push(`image ${i}: pixels differ`);
    } catch (e) {
      problems.push(`image ${i}: ${(e as Error).message}`);
    }
  }
}

/**
 * `parseGLB` on a decoded GLB. A file decoded with `images: 'keep'` can
 * still embed WebP, so `EXT_texture_webp` may be required; that says nothing
 * about the accessors compared here (images are decoded separately), so it
 * is dropped from this parse-only copy.
 */
function parseDecoded(glb: Uint8Array): GlbFile {
  const j = glbJson(glb);
  const req: string[] | undefined = j.extensionsRequired;
  if (!req?.includes('EXT_texture_webp')) return parseGLB(glb);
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
  // Images may move between the GLB and shared files when either side's external images can be read.
  const placement = { imagePlacement: !(opts.srcImage || opts.outImage) };
  if (!isDeepStrictEqual(glbSummary(src, refs, placement), glbSummary(out, refs, placement)))
    problems.push('structure, transforms, factors or extras differ (glbSummary)');
  try {
    // When images may have moved, pixels are decoded from whatever encoding each side holds (sharp), so the
    // decode skips converting embedded WebP to PNG.
    const images = placement.imagePlacement ? 'png' : 'keep';
    const srcPlain = parseDecoded(await decompressGlb(src, { extrasTextureRefs: refs, images }));
    const outPlain = parseDecoded(await decompressGlb(out, { extrasTextureRefs: refs, images }));
    compareData(srcPlain, outPlain, opts, problems);
    await compareImages(srcPlain, outPlain, opts, problems);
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
