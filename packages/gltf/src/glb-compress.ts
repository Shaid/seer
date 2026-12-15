/* eslint-disable @typescript-eslint/no-explicit-any -- glTF JSON is walked generically here */
/**
 * GLB compression for exporters, and the decode path for Node tools that read
 * compressed GLBs back. Node-only (it loads `sharp`); reached through the
 * `@seer-project/gltf/compress` subpath so neither the browser-safe barrel nor
 * a project that never compresses pulls in the heavy optional peers
 * (`@gltf-transform/core`, `@gltf-transform/extensions`, `meshoptimizer`,
 * `sharp`; `@gltf-transform/functions` only for `reorder`/`quantize`).
 *
 * - **Geometry** — `EXT_meshopt_compression`. `lossless` (the default)
 *   byte-encodes the existing accessors with meshopt's `QUANTIZE` filter
 *   method but *without* running `quantize()`: every vertex, morph target,
 *   inverse bind matrix and animation sample decodes bit-identical. The only
 *   change is meshopt's index codec rotating a triangle's three corners
 *   (same winding, same triangle order). `quantize` additionally runs
 *   glTF-Transform's `quantize()` (`KHR_mesh_quantization`) and is **not safe
 *   for skinned exports**: it rewrites skins (a 2026-12-07 trial in chimera
 *   changed the joint lists of 41 of 50 and 65 of 65 files in two corpora).
 * - **Textures** — embedded PNG -> `EXT_texture_webp`. `webp-lossless` (the
 *   default) is pixel-exact (`exact`, so RGB under alpha 0 is kept too).
 *   `webp` (lossy) only touches images used solely as `baseColorTexture`;
 *   every data map (normal, occlusion, metallic-roughness, emissive,
 *   extension slots, `extrasTextureRefs`, unreferenced images) stays
 *   lossless. An image stays PNG when WebP would be larger.
 *
 * **glTF-Transform's writer drops near-default values.** It omits a node
 * `translation`/`rotation`/`scale` and a material `baseColorFactor`/
 * `emissiveFactor` within 1e-5 of the default, and decomposes a node
 * `matrix` into TRS. Exported bind poses carry such values (rotations of
 * 1e-7, scales of 1.0000019 in chimera's Three Houses packs), so
 * `compressGlb` copies them back from the source exactly, by index, with
 * node names checked; `glbSummary` compares them exactly so a regression
 * fails `verifyCompressedGlb`.
 *
 * External images (`images[].uri` naming a file) are never read: they stay
 * external, optionally re-pointed through `imageUri` (e.g. at a `.webp` a
 * tree pass wrote beside the `.png`).
 *
 * **Shared textures** (`sharedTextures`): instead of staying embedded, every
 * embedded image is handed to a `SharedTextureStore` (glb-shared-textures.ts),
 * which writes it once to the tree's shared directory (lossless WebP, PNG
 * where that is smaller, deduplicated by pixels); the GLB then names it by
 * a relative URI. For trees whose models reuse the same textures (README,
 * "Shared textures: external WebP files").
 */
import { readFileSync } from 'node:fs';
import {
  Document,
  GLB_BUFFER,
  Logger,
  NodeIO,
  VertexLayout,
  type Texture,
} from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTMeshoptCompression, EXTTextureWebP } from '@gltf-transform/extensions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import { GLB_CHUNK_BIN, GLB_CHUNK_JSON, GLB_JSON_PAD, GLB_MAGIC } from './glb-container.js';
import type { SharedTextureStore } from './glb-shared-textures.js';

/** `png` is the reverse stage: embedded WebP images back to PNG (what `decompressGlb` uses). */
export type GlbTextureMode = 'keep' | 'webp-lossless' | 'webp' | 'png';
/**
 * `off` leaves geometry as read; `decode` drops `EXT_meshopt_compression`
 * (plain buffer views). `quantize` is unsafe for skinned exports — see the
 * file header.
 */
export type GlbGeometryMode = 'off' | 'lossless' | 'quantize' | 'decode';
/**
 * The texture codec a project ships: a per-project choice (see the README
 * section "Texture codec: WebP or KTX2"). `webp` (the default) is what
 * `textures` modes encode with. `ktx2` is reserved: no KTX2 encoder is
 * implemented yet, and asking for it throws rather than half-working.
 */
export type GlbTextureCodec = 'webp' | 'ktx2';

/** The README section a `textureCodec: 'ktx2'` rejection points at. */
export const TEXTURE_CODEC_README =
  "packages/gltf/README.md, section 'Texture codec: WebP or KTX2'";

/**
 * Throws unless `codec` is an implemented texture codec (`undefined` means
 * the default, `webp`). Called by `compressGlb`, `compressGlbDir` and
 * `compressGlbOutputs` before any file is touched.
 */
export function assertTextureCodec(codec: unknown): asserts codec is 'webp' | undefined {
  if (codec === undefined || codec === 'webp') return;
  if (codec === 'ktx2')
    throw new Error(
      `GLB compression: textureCodec 'ktx2' is reserved and not implemented yet; ship 'webp' ` +
        `(the default) for now. The trade-offs and what KTX2 would need are in ${TEXTURE_CODEC_README}.`,
    );
  throw new Error(
    `GLB compression: unknown textureCodec ${JSON.stringify(codec)} (expected 'webp' or 'ktx2'; see ${TEXTURE_CODEC_README})`,
  );
}

export interface GlbCompressOptions {
  /**
   * Texture codec, default `webp` (the only one implemented; `ktx2` is
   * reserved and throws). `textures` picks the WebP mode.
   */
  textureCodec?: GlbTextureCodec;
  textures: GlbTextureMode;
  geometry: GlbGeometryMode;
  /** WebP quality for lossy base-colour images (`textures: 'webp'`), default 90. */
  webpQuality?: number;
  /** libwebp effort 0-6, default 4. */
  webpEffort?: number;
  /**
   * Run meshopt's `reorder` before encoding (default false; needs
   * `@gltf-transform/functions`). Smaller output, but vertex and triangle
   * order change, so the output is no longer index-comparable with the
   * source and overlapping coplanar triangles can z-fight differently.
   */
  reorder?: boolean;
  /**
   * Paths inside `materials[].extras` whose number is a glTF *texture* index
   * that no standard property references (chimera's Three Houses
   * `['SEER_kt_params', 'ccrMap']`). glTF-Transform rebuilds the texture
   * array on write, so these are remapped to a texture of the same image and
   * sampler, and their images are treated as data maps (never lossy).
   */
  extrasTextureRefs?: readonly (readonly string[])[];
  /**
   * For external images: the URI (and MIME type) to write instead of each
   * source URI; `undefined` keeps it. An `image/webp` result marks the file
   * with `EXT_texture_webp`.
   */
  imageUri?: (uri: string) => { uri: string; mimeType: string } | undefined;
  /**
   * Move every embedded image out of the GLB into a shared directory
   * (`store`), naming it by `uriPrefix` + its file name (`uriPrefix` is the
   * relative path from the GLB's directory to the store's, ending in `/`,
   * e.g. `'../model-textures/'`). Always lossless: `textures` must be
   * `webp-lossless` (or `keep`, which here means the same). Images that were
   * already external are left as they are (`imageUri` still applies to them).
   */
  sharedTextures?: SharedTexturesOption;
}

/** `GlbCompressOptions.sharedTextures`. */
export interface SharedTexturesOption {
  store: SharedTextureStore;
  /** Relative URI from the GLB's directory to the store's directory, ending in `/` (empty: the same directory). */
  uriPrefix: string;
}

/** The default final stage: lossless meshopt geometry, pixel-exact WebP textures. */
export const DEFAULT_GLB_COMPRESSION: Readonly<
  Pick<GlbCompressOptions, 'textureCodec' | 'textures' | 'geometry'>
> = Object.freeze({
  textureCodec: 'webp',
  textures: 'webp-lossless',
  geometry: 'lossless',
});

export interface GlbCompressResult {
  glb: Uint8Array;
  inputBytes: number;
  outputBytes: number;
  /** Embedded images written as WebP. */
  imagesWebp: number;
  /** Embedded PNGs left as PNG (WebP was larger), or WebP turned back to PNG in `png` mode. */
  imagesKeptPng: number;
  /** `extrasTextureRefs` values remapped. */
  extrasRefsRemapped: number;
  /** External images whose URI was rewritten through `imageUri`. */
  imagesRewritten: number;
  /** Embedded images moved to the shared texture directory (`sharedTextures`). */
  imagesShared: number;
}

/** Whether a glTF JSON references any binary data (buffer views or embedded images); one with none has nothing to compress. */
export function hasBinaryData(json: Record<string, any>): boolean {
  return (
    (json.bufferViews ?? []).length > 0 ||
    (json.buffers ?? []).some((b: any) => (b.byteLength ?? 0) > 0)
  );
}

/** Extensions that mean a GLB carries compressed geometry or textures. */
export const GLB_COMPRESSION_EXTENSIONS: readonly string[] = [
  'EXT_meshopt_compression',
  'EXT_texture_webp',
  'KHR_texture_basisu',
  'KHR_draco_mesh_compression',
  'KHR_mesh_quantization',
];

function isGlb(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 20 &&
    new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true) === GLB_MAGIC
  );
}

/** Parses a GLB's JSON chunk only (no validation beyond the magic and chunk type). */
export function glbJson(glb: Uint8Array): Record<string, any> {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  if (!isGlb(glb)) throw new Error('glbJson: not a GLB container (bad magic)');
  if (view.getUint32(16, true) !== GLB_CHUNK_JSON)
    throw new Error('glbJson: first chunk is not JSON');
  const len = view.getUint32(12, true);
  return JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + len)));
}

/** The GLB's BIN chunk (empty when it has none). */
function glbBin(glb: Uint8Array): Uint8Array {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const off = 20 + view.getUint32(12, true);
  if (off + 8 > glb.byteLength || view.getUint32(off + 4, true) !== GLB_CHUNK_BIN)
    return new Uint8Array(0);
  return glb.subarray(off + 8, off + 8 + view.getUint32(off, true));
}

/** Re-emits a GLB with a new JSON chunk; the BIN chunk is copied unchanged. */
export function replaceGlbJson(glb: Uint8Array, json: unknown): Uint8Array {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const oldLen = view.getUint32(12, true);
  const rest = glb.subarray(20 + oldLen);
  const text = new TextEncoder().encode(JSON.stringify(json));
  const padded = (text.byteLength + 3) & ~3;
  const out = new Uint8Array(20 + padded + rest.byteLength);
  const ov = new DataView(out.buffer);
  out.set(glb.subarray(0, 12));
  ov.setUint32(8, out.byteLength, true);
  ov.setUint32(12, padded, true);
  ov.setUint32(16, GLB_CHUNK_JSON, true);
  out.set(text, 20);
  out.fill(GLB_JSON_PAD, 20 + text.byteLength, 20 + padded);
  out.set(rest, 20 + padded);
  return out;
}

/** Whether an image entry points at a file outside the GLB (not a bufferView, not a `data:` URI). */
export function isExternalImage(image: { uri?: unknown } | undefined): image is { uri: string } {
  return typeof image?.uri === 'string' && !image.uri.startsWith('data:');
}

/** Whether a GLB names any compression extension in `extensionsUsed` (reads the JSON chunk only). */
export function isCompressedGlb(glb: Uint8Array): boolean {
  if (!isGlb(glb)) return false;
  const used: string[] = glbJson(glb).extensionsUsed ?? [];
  return used.some((e) => GLB_COMPRESSION_EXTENSIONS.includes(e));
}

// ---------------------------------------------------------------------------
// I/O setup (lazy, shared)
// ---------------------------------------------------------------------------

const QUIET = new Logger(Logger.Verbosity.WARN);
let ioPromise: Promise<NodeIO> | undefined;
function getIO(): Promise<NodeIO> {
  ioPromise ??= (async () => {
    await MeshoptEncoder.ready;
    await MeshoptDecoder.ready;
    return (
      new NodeIO()
        .setLogger(QUIET)
        // One buffer view per attribute, as seer's builder writes: three.js turns interleaved views into
        // InterleavedBufferAttributes, which viewer code that edits attributes treats differently.
        .setVertexLayout(VertexLayout.SEPARATE)
        .registerExtensions(ALL_EXTENSIONS)
        .registerDependencies({
          'meshopt.encoder': MeshoptEncoder,
          'meshopt.decoder': MeshoptDecoder,
        })
    );
  })();
  return ioPromise;
}

type Sharp = (typeof import('sharp'))['default'];
let sharpModule: Sharp | undefined;
async function getSharp(): Promise<Sharp> {
  sharpModule ??= (await import('sharp')).default;
  return sharpModule;
}

// ---------------------------------------------------------------------------
// Texture slots (from the source JSON, so `@gltf-transform/functions` is not needed)
// ---------------------------------------------------------------------------

function textureImage(json: Record<string, any>, textureIndex: unknown): number | undefined {
  if (typeof textureIndex !== 'number') return undefined;
  const tex = json.textures?.[textureIndex];
  const src =
    tex?.source ??
    tex?.extensions?.EXT_texture_webp?.source ??
    tex?.extensions?.KHR_texture_basisu?.source;
  return typeof src === 'number' ? src : undefined;
}

function getPath(obj: any, path: readonly string[]): unknown {
  let o = obj;
  for (const k of path) {
    if (o === null || typeof o !== 'object') return undefined;
    o = o[k];
  }
  return o;
}

function setPath(obj: any, path: readonly string[], value: unknown): void {
  let o = obj;
  for (const k of path.slice(0, -1)) o = o[k];
  o[path[path.length - 1]] = value;
}

/**
 * For each image index, the material slots that use it: the five core
 * slots by name, `ext:<name>` for a `{ index }` inside `material.extensions`,
 * `extras` for an `extrasTextureRefs` path. An image no material references
 * gets an empty set.
 */
export function imageSlots(
  json: Record<string, any>,
  extrasTextureRefs: readonly (readonly string[])[] = [],
): Set<string>[] {
  const slots: Set<string>[] = (json.images ?? []).map(() => new Set<string>());
  const add = (texIndex: unknown, slot: string) => {
    const img = textureImage(json, texIndex);
    if (img !== undefined) slots[img]?.add(slot);
  };
  const walkExt = (o: any, name: string) => {
    if (!o || typeof o !== 'object') return;
    if (typeof o.index === 'number' && !Array.isArray(o)) add(o.index, `ext:${name}`);
    for (const v of Object.values(o)) walkExt(v, name);
  };
  for (const m of json.materials ?? []) {
    const pbr = m.pbrMetallicRoughness;
    add(pbr?.baseColorTexture?.index, 'baseColorTexture');
    add(pbr?.metallicRoughnessTexture?.index, 'metallicRoughnessTexture');
    add(m.normalTexture?.index, 'normalTexture');
    add(m.occlusionTexture?.index, 'occlusionTexture');
    add(m.emissiveTexture?.index, 'emissiveTexture');
    for (const [name, ext] of Object.entries(m.extensions ?? {})) walkExt(ext, name);
    for (const path of extrasTextureRefs) add(getPath(m.extras, path), 'extras');
  }
  return slots;
}

/** Whether `textures: 'webp'` may encode image `i` lossy: only when every use is as a base colour. */
function lossyEligible(slots: Set<string> | undefined): boolean {
  return !!slots && slots.size > 0 && [...slots].every((s) => s === 'baseColorTexture');
}

async function compressTextures(doc: Document, srcSlots: Set<string>[], opts: GlbCompressOptions) {
  const sharp = await getSharp();
  const quality = opts.webpQuality ?? 90;
  const effort = opts.webpEffort ?? 4;
  let webp = 0;
  let kept = 0;
  const textures = doc.getRoot().listTextures();
  if (opts.textures === 'png') {
    for (const texture of textures) {
      const image = texture.getImage();
      if (!image || texture.getMimeType() !== 'image/webp') continue;
      const encoded = await sharp(image).png().toBuffer();
      texture
        .setImage(new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength))
        .setMimeType('image/png');
      if (texture.getURI()) texture.setURI(texture.getURI().replace(/\.webp$/i, '.png'));
      kept++;
    }
    return { webp, kept };
  }
  for (const [i, texture] of textures.entries()) {
    const image = texture.getImage();
    if (!image || texture.getMimeType() !== 'image/png') continue;
    const lossy = opts.textures === 'webp' && lossyEligible(srcSlots[i]);
    const encoded = lossy
      ? await sharp(image).webp({ quality, alphaQuality: 100, exact: true, effort }).toBuffer()
      : await sharp(image).webp({ lossless: true, exact: true, effort }).toBuffer();
    if (encoded.byteLength >= image.byteLength) {
      kept++;
      continue;
    }
    texture
      .setImage(new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength))
      .setMimeType('image/webp');
    if (texture.getURI()) texture.setURI(texture.getURI().replace(/\.png$/i, '.webp'));
    webp++;
  }
  return { webp, kept };
}

/**
 * Reads a GLB whose images may be external without touching the image
 * files: each external image gets an empty placeholder and its Texture's
 * image is then cleared, so the writer emits no data for it (its URI is put
 * back after writing).
 */
async function readGlb(
  io: NodeIO,
  input: Uint8Array,
  srcJson: Record<string, any>,
): Promise<{ doc: Document; external: Map<Texture, string> }> {
  const images: any[] = srcJson.images ?? [];
  if (!images.some(isExternalImage))
    return { doc: await io.readBinary(input), external: new Map() };
  if ((srcJson.buffers ?? []).some((b: any) => b.uri !== undefined))
    throw new Error('compressGlb: external buffers are not supported');
  const resources: Record<string, Uint8Array<ArrayBuffer>> = {
    [GLB_BUFFER]: glbBin(input).slice(),
  };
  for (const image of images) if (isExternalImage(image)) resources[image.uri] = new Uint8Array(0);
  const doc = await io.readJSON({ json: structuredClone(srcJson) as any, resources });
  const external = new Map<Texture, string>();
  doc
    .getRoot()
    .listTextures()
    .forEach((texture, i) => {
      if (!isExternalImage(images[i])) return;
      external.set(texture, images[i].uri);
      texture.setImage(null as unknown as Uint8Array);
    });
  return { doc, external };
}

/**
 * Copies node TRS/matrix and material `baseColorFactor`/`emissiveFactor`
 * back from the source exactly (see the file header). Node and material
 * order is kept by glTF-Transform; counts and node names are checked.
 */
function restoreExactValues(src: Record<string, any>, out: Record<string, any>): void {
  const srcNodes: any[] = src.nodes ?? [];
  const outNodes: any[] = out.nodes ?? [];
  if (srcNodes.length !== outNodes.length)
    throw new Error(`compressGlb: node count changed (${srcNodes.length} -> ${outNodes.length})`);
  srcNodes.forEach((n, i) => {
    const o = outNodes[i];
    // glTF-Transform drops an empty name, so "" and no name are the same node name here.
    if ((n.name || null) !== (o.name || null))
      throw new Error(`compressGlb: node ${i} name changed (${n.name} -> ${o.name})`);
    for (const k of ['translation', 'rotation', 'scale', 'matrix']) {
      if (n[k] === undefined) delete o[k];
      else o[k] = n[k];
    }
  });
  const srcMats: any[] = src.materials ?? [];
  const outMats: any[] = out.materials ?? [];
  if (srcMats.length !== outMats.length)
    throw new Error(`compressGlb: material count changed (${srcMats.length} -> ${outMats.length})`);
  srcMats.forEach((m, i) => {
    const o = outMats[i];
    if (m.emissiveFactor === undefined) delete o.emissiveFactor;
    else o.emissiveFactor = m.emissiveFactor;
    const f = m.pbrMetallicRoughness?.baseColorFactor;
    if (f === undefined) {
      if (o.pbrMetallicRoughness) delete o.pbrMetallicRoughness.baseColorFactor;
    } else (o.pbrMetallicRoughness ??= {}).baseColorFactor = f;
  });
}

/**
 * Compresses (or, with `geometry: 'decode'` / `textures: 'png'`,
 * decompresses) one GLB in memory; the caller decides where the bytes go.
 * Throws when the input has external buffers or when node/material counts
 * or node names change through glTF-Transform. Pair it with
 * `verifyCompressedGlb` before replacing a file.
 */
export async function compressGlb(
  input: Uint8Array,
  opts: GlbCompressOptions = DEFAULT_GLB_COMPRESSION,
): Promise<GlbCompressResult> {
  assertTextureCodec(opts.textureCodec);
  const srcJson = glbJson(input);
  if (!hasBinaryData(srcJson)) {
    // Nothing to compress (e.g. a camera GLB with no animation: no buffer at all). Writing it through glTF-Transform
    // would add a zero-length buffer that gltf-validator rejects, so the file comes back unchanged.
    return {
      glb: input,
      inputBytes: input.byteLength,
      outputBytes: input.byteLength,
      imagesWebp: 0,
      imagesKeptPng: 0,
      extrasRefsRemapped: 0,
      imagesRewritten: 0,
      imagesShared: 0,
    };
  }
  if (opts.sharedTextures) {
    if (opts.textures !== 'webp-lossless' && opts.textures !== 'keep')
      throw new Error(
        `compressGlb: sharedTextures is lossless only; textures must be 'webp-lossless' (got '${opts.textures}')`,
      );
    const prefix = opts.sharedTextures.uriPrefix;
    if (prefix !== '' && !prefix.endsWith('/'))
      throw new Error(
        `compressGlb: sharedTextures.uriPrefix must be empty or end in '/' (got '${prefix}')`,
      );
  }
  const io = await getIO();
  const refs = opts.extrasTextureRefs ?? [];
  const srcSlots = imageSlots(srcJson, refs);
  const { doc, external } = await readGlb(io, input, srcJson);
  doc.setLogger(QUIET);
  const root = doc.getRoot();

  // Extras texture refs: (material, path) -> the Texture object (one per source image, in image order) + sampler.
  const textures = root.listTextures();
  const extrasRefs: {
    materialIndex: number;
    path: readonly string[];
    texture: Texture;
    sampler: unknown;
  }[] = [];
  (srcJson.materials ?? []).forEach((m: any, i: number) => {
    for (const path of refs) {
      const index = getPath(m?.extras, path);
      if (typeof index !== 'number') continue;
      const source = textureImage(srcJson, index);
      if (source === undefined || !textures[source])
        throw new Error(
          `compressGlb: extras ${path.join('.')} = ${index} of material ${i} has no image`,
        );
      const sampler = srcJson.textures[index].sampler;
      extrasRefs.push({
        materialIndex: i,
        path,
        texture: textures[source],
        sampler: sampler === undefined ? undefined : srcJson.samplers[sampler],
      });
    }
  });

  let imagesWebp = 0;
  let imagesKeptPng = 0;
  let imagesShared = 0;
  /** Embedded images moved out (`sharedTextures`): texture -> its new URI. */
  const shared = new Map<Texture, string>();
  if (opts.sharedTextures) {
    const { store, uriPrefix } = opts.sharedTextures;
    for (const texture of textures) {
      const image = texture.getImage();
      if (!image || external.has(texture)) continue;
      const name = texture.getName() || texture.getURI() || undefined;
      const put = await store.put(image, name);
      const uri = uriPrefix + put.fileName;
      texture.setURI(uri).setMimeType(put.mimeType);
      texture.setImage(null as unknown as Uint8Array);
      shared.set(texture, uri);
      if (put.mimeType === 'image/webp') imagesWebp++;
      else imagesKeptPng++;
      imagesShared++;
    }
  } else if (opts.textures !== 'keep') {
    const r = await compressTextures(doc, srcSlots, opts);
    imagesWebp = r.webp;
    imagesKeptPng = r.kept;
  }

  let imagesRewritten = 0;
  for (const [texture, uri] of external) {
    const to = opts.imageUri?.(uri);
    if (!to) continue;
    texture.setURI(to.uri).setMimeType(to.mimeType);
    imagesRewritten++;
  }
  if (root.listTextures().some((t) => t.getMimeType() === 'image/webp'))
    doc.createExtension(EXTTextureWebP).setRequired(true);
  else
    root
      .listExtensionsUsed()
      .find((e) => e.extensionName === EXTTextureWebP.EXTENSION_NAME)
      ?.dispose();

  if (opts.geometry === 'decode') {
    root
      .listExtensionsUsed()
      .find((e) => e.extensionName === EXTMeshoptCompression.EXTENSION_NAME)
      ?.dispose();
  } else if (opts.geometry !== 'off') {
    if (opts.reorder === true || opts.geometry === 'quantize') {
      const fns = await import('@gltf-transform/functions');
      if (opts.reorder === true)
        await doc.transform(fns.reorder({ encoder: MeshoptEncoder, target: 'size' }));
      if (opts.geometry === 'quantize') await doc.transform(fns.quantize());
    }
    doc
      .createExtension(EXTMeshoptCompression)
      .setRequired(true)
      .setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.QUANTIZE });
  }

  const written = await io.writeBinary(doc);
  const json = glbJson(written);
  const outTextures = root.listTextures();
  json.textures ??= [];
  json.samplers ??= [];
  for (const { materialIndex, path, texture, sampler } of extrasRefs) {
    const image = outTextures.indexOf(texture);
    if (image < 0) throw new Error('compressGlb: an extras-referenced texture was lost');
    let samplerIndex: number | undefined;
    if (sampler !== undefined) {
      samplerIndex = json.samplers.findIndex(
        (s: unknown) => JSON.stringify(s) === JSON.stringify(sampler),
      );
      if (samplerIndex! < 0) samplerIndex = json.samplers.push(sampler) - 1;
    }
    const entry: Record<string, unknown> =
      texture.getMimeType() === 'image/webp'
        ? { extensions: { EXT_texture_webp: { source: image } } }
        : { source: image };
    if (samplerIndex !== undefined) entry.sampler = samplerIndex;
    let t = json.textures.findIndex((x: unknown) => JSON.stringify(x) === JSON.stringify(entry));
    if (t < 0) t = json.textures.push(entry) - 1;
    setPath(json.materials[materialIndex].extras, path, t);
  }
  if (json.textures.length === 0) delete json.textures;
  if (json.samplers.length === 0) delete json.samplers;
  for (const [texture, uri] of [...external, ...shared]) {
    const image = json.images[outTextures.indexOf(texture)];
    // As the source wrote it: a bare URI (the MIME type is implied by the file).
    delete image.mimeType;
    image.uri = texture.getURI() || uri;
  }
  restoreExactValues(srcJson, json);
  stampStage(json, opts);
  const glb = replaceGlbJson(written, json);
  return {
    glb,
    inputBytes: input.byteLength,
    outputBytes: glb.byteLength,
    imagesWebp,
    imagesKeptPng,
    extrasRefsRemapped: extrasRefs.length,
    imagesRewritten,
    imagesShared,
  };
}

/**
 * `asset.extras` key recording which stage produced the file, so
 * `alreadyCompressed` can tell "an image stayed PNG because WebP was
 * larger" from "textures were never compressed". The decode direction
 * removes it.
 */
export const GLB_COMPRESS_STAMP = 'SEER_glb_compress';

function stampStage(json: Record<string, any>, opts: GlbCompressOptions): void {
  json.asset ??= { version: '2.0' };
  if (opts.geometry === 'decode' || opts.textures === 'png') {
    if (json.asset.extras && GLB_COMPRESS_STAMP in json.asset.extras) {
      delete json.asset.extras[GLB_COMPRESS_STAMP];
      if (Object.keys(json.asset.extras).length === 0) delete json.asset.extras;
    }
    return;
  }
  json.asset.extras = {
    ...json.asset.extras,
    [GLB_COMPRESS_STAMP]: {
      textures: opts.textures,
      geometry: opts.geometry,
      ...(opts.sharedTextures ? { images: 'shared' } : {}),
    },
  };
}

export interface DecompressGlbOptions {
  /** As `GlbCompressOptions.extrasTextureRefs`: extras texture indices to remap. */
  extrasTextureRefs?: readonly (readonly string[])[];
  /**
   * `png` (default): embedded WebP images back to PNG. `keep`: embedded
   * images untouched (geometry decoded only; cheaper when the caller decodes
   * pixels itself, e.g. with `decodeImagePixels`); `parseGLB` then refuses a
   * file that still embeds WebP.
   */
  images?: 'png' | 'keep';
}

/**
 * A plain GLB for Node tools that read accessors or images themselves:
 * meshopt decoded to ordinary buffer views (vertex and animation data
 * bit-identical; meshopt's index codec may rotate a triangle's three
 * corners, same winding), embedded WebP back to PNG (pixel-exact for the
 * lossless default). Input that is not a GLB, or not compressed, is
 * returned unchanged, so the caller's own parser still rejects garbage.
 * External images (shared textures) keep their URIs and their files are not
 * read or converted: when some of them are WebP, `EXT_texture_webp` stays in
 * `extensionsUsed` (their textures still name them through it) but is
 * dropped from `extensionsRequired`, so `parseGLB` reads the accessors. Read
 * such an image's pixels with `decodeImagePixels` on the file the URI names
 * (`readImage` decodes PNG only). A `KHR_mesh_quantization` file stays
 * quantized (and `parseGLB` refuses it).
 *
 * (Until 2026-12-16 an external WebP left `EXT_texture_webp` required, so
 * `parseGLB` refused the decoded file.)
 */
export async function decompressGlb(
  input: Uint8Array,
  opts: DecompressGlbOptions = {},
): Promise<Uint8Array> {
  if (!isGlb(input) || !isCompressedGlb(input)) return input;
  const { glb } = await compressGlb(input, {
    textures: opts.images === 'keep' ? 'keep' : 'png',
    geometry: 'decode',
    extrasTextureRefs: opts.extrasTextureRefs,
  });
  const json = glbJson(glb);
  const required: string[] | undefined = json.extensionsRequired;
  if (!required?.includes('EXT_texture_webp')) return glb;
  // Embedded images are PNG now; only external files can still be WebP, and those are outside this file.
  const embeddedWebp = (json.images ?? []).some(
    (i: any) => !isExternalImage(i) && i.mimeType === 'image/webp',
  );
  if (embeddedWebp) return glb;
  json.extensionsRequired = required.filter((e) => e !== 'EXT_texture_webp');
  if (json.extensionsRequired.length === 0) delete json.extensionsRequired;
  return replaceGlbJson(glb, json);
}

/** Reads a GLB file through `decompressGlb`. */
export async function readGlbFile(
  path: string,
  opts: DecompressGlbOptions = {},
): Promise<Uint8Array> {
  const b = readFileSync(path);
  return decompressGlb(new Uint8Array(b.buffer, b.byteOffset, b.byteLength), opts);
}
