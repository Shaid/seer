/**
 * The directory pass and the exporter final stage built on `compressGlb`.
 *
 * `compressGlbDir` compresses every GLB under a directory in place: each
 * file is compressed to a per-process temp directory, checked with
 * `verifyCompressedGlb`, and only then renamed over the original, so an
 * interrupted run leaves every GLB either untouched or fully compressed.
 * Files with nothing left to do (`alreadyCompressed`, judged from the JSON
 * chunk alone) are skipped, so a rerun resumes cheaply.
 *
 * `compressGlbOutputs` is the one-line final stage for a project's exporter:
 * it runs the pass over the given output directories with the lossless
 * defaults, honours the opt-out (`--no-compress-glb` or
 * `SEER_GLB_COMPRESS=0`), and throws when any file failed verification.
 *
 * With `sharedTextures: { dir }` both move every embedded image into that
 * shared directory (one `SharedTextureStore` for the pass; each GLB gets a
 * relative URI to it) and verify each image by pixels against the embedded
 * original (README, "Shared textures: external WebP files").
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  DEFAULT_GLB_COMPRESSION,
  GLB_COMPRESS_STAMP,
  assertTextureCodec,
  compressGlb,
  glbJson,
  hasBinaryData,
  isExternalImage,
  type GlbCompressOptions,
} from './glb-compress.js';
import { verifyCompressedGlb, type VerifyCompressedGlbOptions } from './glb-compress-verify.js';
import { SharedTextureStore, type SharedTextureNaming } from './glb-shared-textures.js';

/** The GLB header and JSON chunk only, without reading the BIN chunk. */
export function readGlbHead(file: string): Uint8Array {
  const fd = openSync(file, 'r');
  try {
    const head = new Uint8Array(20);
    readSync(fd, head, 0, 20, 0);
    const len = new DataView(head.buffer).getUint32(12, true);
    const out = new Uint8Array(20 + len);
    out.set(head);
    readSync(fd, out, 20, len, 20);
    return out;
  } finally {
    closeSync(fd);
  }
}

/**
 * Whether the stage has nothing left to do for this GLB: meshopt (or Draco)
 * geometry already, unless geometry is `off`/`decode`; and no embedded PNG
 * left, unless textures are `keep`/`png` or the file carries the stage's
 * `asset.extras` stamp from a texture-compressing run (an image WebP could
 * not beat stays PNG, and must not make every rerun redo the file). Not just "any compression
 * extension is used": a GLB whose only WebP images are external still has
 * plain geometry (chimera's 2026-12-15 map rebuild found 352 such files
 * skipped by the cruder test).
 */
export function alreadyCompressed(
  glb: Uint8Array,
  opts: Pick<GlbCompressOptions, 'textures' | 'geometry'> & { sharedTextures?: unknown },
): boolean {
  const j = glbJson(glb);
  const used: string[] = j.extensionsUsed ?? [];
  const geometryDone =
    !hasBinaryData(j) ||
    opts.geometry === 'off' ||
    opts.geometry === 'decode' ||
    used.includes('EXT_meshopt_compression') ||
    used.includes('KHR_draco_mesh_compression');
  const stamped: unknown = j.asset?.extras?.[GLB_COMPRESS_STAMP]?.textures;
  // Shared textures: done when no image is left inside the file.
  if (opts.sharedTextures)
    return geometryDone && !(j.images ?? []).some((i: { uri?: string }) => !isExternalImage(i));
  const texturesDone =
    opts.textures === 'keep' ||
    opts.textures === 'png' ||
    stamped === 'webp' ||
    stamped === 'webp-lossless' ||
    !(j.images ?? []).some(
      (i: { uri?: string; mimeType?: string }) => !isExternalImage(i) && i.mimeType === 'image/png',
    );
  return geometryDone && texturesDone;
}

/** `CompressDirOptions.sharedTextures`: the shared texture directory of a tree. */
export interface SharedTexturesDirOption {
  /** The shared directory (absolute, or relative to the working directory), e.g. `<tree>/model-textures`. */
  dir: string;
  /** File naming (default `name`; see `SharedTextureStore`). */
  naming?: SharedTextureNaming;
  /** A store to use instead of a new one (to share one across several passes and read its stats). */
  store?: SharedTextureStore;
}

/** The relative URI prefix from a GLB's directory to the shared directory (`'../model-textures/'`). */
export function sharedTextureUriPrefix(glbFile: string, texturesDir: string): string {
  const rel = relative(dirname(resolve(glbFile)), resolve(texturesDir))
    .split(sep)
    .join('/');
  return rel === '' ? '' : `${rel}/`;
}

export interface CompressDirOptions extends Omit<GlbCompressOptions, 'sharedTextures'> {
  /**
   * Shared textures: every embedded image moves to this directory (see the
   * file header). External images already in a GLB stay as they are.
   */
  sharedTextures?: SharedTexturesDirOption;
  /** Files compressed concurrently (default 4). */
  jobs?: number;
  /** Compress and verify, but write nothing. */
  dryRun?: boolean;
  /** Passed to `verifyCompressedGlb` (default `'auto'`). */
  validator?: VerifyCompressedGlbOptions['validator'];
  /**
   * Per-file hook for GLBs with external images: may rewrite the source
   * bytes and return compress options (e.g. an `imageUri` pointing `.png`
   * URIs at `.webp` files beside them) and an `externalResource` loader for
   * the validator.
   */
  prepare?: (
    file: string,
    src: Uint8Array,
  ) =>
    | {
        src?: Uint8Array;
        options?: Partial<GlbCompressOptions>;
        externalResource?: (uri: string) => Promise<Uint8Array>;
      }
    | undefined;
  log?: (line: string) => void;
}

export interface CompressDirResult {
  files: number;
  compressed: number;
  skipped: number;
  /** `<file>: <reason>` for each file left uncompressed. */
  failed: string[];
  bytesBefore: number;
  bytesAfter: number;
}

function listGlbs(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...listGlbs(p));
    else if (e.name.toLowerCase().endsWith('.glb')) out.push(p);
  }
  return out.sort();
}

/** Compresses every uncompressed GLB under `dir` (recursively, skipping dot-directories) in place. */
export async function compressGlbDir(
  dir: string,
  opts: CompressDirOptions = { ...DEFAULT_GLB_COMPRESSION },
): Promise<CompressDirResult> {
  assertTextureCodec(opts.textureCodec);
  const log = opts.log ?? ((l: string) => console.log(l));
  const files = listGlbs(dir);
  const shared = opts.sharedTextures;
  const store = shared
    ? (shared.store ??
      new SharedTextureStore(resolve(shared.dir), {
        naming: shared.naming,
        webpEffort: opts.webpEffort,
        dryRun: opts.dryRun,
      }))
    : undefined;
  // Per process: two runs over the same tree must not share temp names.
  const tmp = join(dir, `.glb-compress-tmp-${process.pid}`);
  if (!opts.dryRun) mkdirSync(tmp, { recursive: true });
  const res: CompressDirResult = {
    files: files.length,
    compressed: 0,
    skipped: 0,
    failed: [],
    bytesBefore: 0,
    bytesAfter: 0,
  };
  let next = 0;
  let done = 0;
  const progress = () => {
    if (++done % 200 === 0)
      log(
        `  ${done}/${files.length} (${(res.bytesBefore / 1e9).toFixed(2)} -> ${(res.bytesAfter / 1e9).toFixed(2)} GB)`,
      );
  };
  const worker = async () => {
    while (next < files.length) {
      const index = next++;
      const file = files[index];
      if (alreadyCompressed(readGlbHead(file), opts)) {
        const size = statSync(file).size;
        res.skipped++;
        res.bytesBefore += size;
        res.bytesAfter += size;
        progress();
        continue;
      }
      const seen = statSync(file);
      let src: Uint8Array = new Uint8Array(readFileSync(file));
      res.bytesBefore += src.byteLength;
      try {
        const prepared = opts.prepare?.(file, src);
        if (prepared?.src) src = prepared.src;
        const o: GlbCompressOptions = {
          ...opts,
          sharedTextures: undefined,
          ...(store
            ? { sharedTextures: { store, uriPrefix: sharedTextureUriPrefix(file, store.dir) } }
            : {}),
          ...prepared?.options,
        };
        const r = await compressGlb(src, o);
        // External images resolve relative to the GLB; the store answers for files it holds in a dry run.
        const local = (uri: string) => {
          const path = resolve(dirname(file), decodeURI(uri));
          return store
            ? store.read(path)
            : existsSync(path)
              ? new Uint8Array(readFileSync(path))
              : undefined;
        };
        const { problems } = await verifyCompressedGlb(src, r.glb, {
          textures: o.textures,
          extrasTextureRefs: o.extrasTextureRefs,
          reorder: o.reorder,
          validator: opts.validator ?? 'auto',
          externalResource:
            prepared?.externalResource ??
            (store
              ? async (uri: string) => {
                  const b = local(uri);
                  if (!b) throw new Error(`not found: ${uri}`);
                  return b;
                }
              : undefined),
          ...(store ? { srcImage: local, outImage: local } : {}),
        });
        if (problems.length > 0) throw new Error(problems.join('; '));
        if (!opts.dryRun) {
          const t = join(tmp, `${index}-${file.split('/').pop()}`);
          writeFileSync(t, r.glb);
          // Rewritten by a builder while it was being compressed: keep the new file (a later run compresses it).
          const now = statSync(file, { throwIfNoEntry: false });
          if (!now || now.mtimeMs !== seen.mtimeMs || now.size !== seen.size) {
            rmSync(t, { force: true });
            throw new Error('changed on disk during compression; left as written');
          }
          renameSync(t, file);
        }
        res.compressed++;
        res.bytesAfter += r.glb.byteLength;
      } catch (e) {
        res.failed.push(`${file}: ${(e as Error).message}`);
        res.bytesAfter += src.byteLength;
      }
      progress();
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.max(1, opts.jobs ?? 4) }, worker));
  } finally {
    if (!opts.dryRun) rmSync(tmp, { recursive: true, force: true });
  }
  log(
    `${dir}: ${res.compressed} compressed, ${res.skipped} already compressed, ${res.failed.length} failed; ` +
      `${(res.bytesBefore / 1e9).toFixed(3)} -> ${(res.bytesAfter / 1e9).toFixed(3)} GB` +
      (store
        ? `; shared textures ${store.dir}: ${store.stats.created} written (${(store.stats.createdBytes / 1e9).toFixed(3)} GB), ${store.stats.reused} reused`
        : ''),
  );
  for (const f of res.failed) log(`  FAILED ${f}`);
  return res;
}

/** Whether this run opted out of GLB compression: `--no-compress-glb` on the command line or `SEER_GLB_COMPRESS=0`. */
export function glbCompressionDisabled(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return argv.includes('--no-compress-glb') || env.SEER_GLB_COMPRESS === '0';
}

/**
 * The exporter final stage: `compressGlbDir` over each directory (missing
 * ones are ignored) with the lossless defaults unless `opts` says otherwise.
 * A no-op when `glbCompressionDisabled()`. Throws when any file failed
 * verification (those files are left uncompressed).
 */
export async function compressGlbOutputs(
  dirs: readonly string[],
  opts: Partial<CompressDirOptions> = {},
): Promise<CompressDirResult[]> {
  assertTextureCodec(opts.textureCodec);
  const log = opts.log ?? ((l: string) => console.log(l));
  if (glbCompressionDisabled()) {
    log('GLB compression skipped (--no-compress-glb / SEER_GLB_COMPRESS=0)');
    return [];
  }
  const results: CompressDirResult[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    results.push(await compressGlbDir(dir, { ...DEFAULT_GLB_COMPRESSION, ...opts }));
  }
  const failed = results.reduce((n, r) => n + r.failed.length, 0);
  if (failed > 0)
    throw new Error(`GLB compression: ${failed} file(s) failed verification (left uncompressed)`);
  return results;
}
