/**
 * Shared external textures: the variant of the GLB-everywhere convention for
 * a tree whose models reuse the same textures (README, "Shared textures:
 * external WebP files"). Geometry, skins and animation stay in each GLB;
 * every image is written once to a shared directory and each GLB names it by
 * a relative `images[].uri`. Node-only (it loads `sharp`).
 *
 * `SharedTextureStore` owns that directory. `put` takes an image's encoded
 * bytes (PNG or WebP) and returns the file that holds the same pixels,
 * writing it the first time:
 *
 * - **Naming** — `name` (the default) uses the image's own name (a glTF
 *   `images[].name`, or the stem of the URI it was packed from), so files stay
 *   recognisable; `hash` uses the first 16 hex digits of a SHA-256 over the
 *   decoded pixels. A name already taken by different pixels gets
 *   `<name>-<8 hex digits of the pixel hash>`, so two textures never share a
 *   file by accident.
 * - **Dedupe** — by pixels: an image whose decoded RGBA matches an existing
 *   file of the chosen name (`.webp` or `.png`) reuses it, whatever its
 *   encoding. Identical input bytes are recognised without decoding again.
 * - **Encoding** — a PNG becomes lossless WebP (`exact`, so RGB under
 *   alpha 0 is kept) unless the PNG is smaller (then it stays PNG). A WebP
 *   source (an image the embedded stage already encoded) is stored as given.
 *   Images that are not 8 bits a channel (16-bit PNG) are stored as given.
 * - **Writes** are atomic (temp file + rename), so several processes may
 *   share a directory; within a process, `put` calls for one name are
 *   serialised. `dryRun` keeps new files in memory (`read` still returns
 *   them, so verification works).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type SharedTextureNaming = 'name' | 'hash';

export interface SharedTextureStoreOptions {
  /** `name` (default): the image's own name; `hash`: a pixel hash. */
  naming?: SharedTextureNaming;
  /** libwebp effort 0-6, default 4. */
  webpEffort?: number;
  /** Write nothing: new files are kept in memory (see `read`). */
  dryRun?: boolean;
}

export interface SharedTexture {
  /** Absolute path of the file. */
  file: string;
  /** Its name inside the shared directory (what a URI ends with). */
  fileName: string;
  mimeType: 'image/webp' | 'image/png';
  /** Whether this `put` created the file (false: an existing file with the same pixels was reused). */
  created: boolean;
}

export interface SharedTextureStats {
  /** `put` calls. */
  puts: number;
  /** Files written (or, in a dry run, that would be). */
  created: number;
  /** Bytes of those files. */
  createdBytes: number;
  /** `put` calls answered by an existing file with the same pixels. */
  reused: number;
  /** Files given a `-<hash>` suffix because their name was taken by other pixels. */
  renamed: number;
}

/** Decoded pixels: 8-bit RGBA, row-major. */
export interface ImagePixels {
  width: number;
  height: number;
  rgba: Uint8Array;
}

type Sharp = (typeof import('sharp'))['default'];
let sharpModule: Sharp | undefined;
async function getSharp(): Promise<Sharp> {
  sharpModule ??= (await import('sharp')).default;
  return sharpModule;
}

/**
 * Decodes a PNG or WebP (anything `sharp` reads) to 8-bit RGBA. Used to
 * compare images by pixels across encodings (`verifyCompressedGlb` for
 * external images, `SharedTextureStore`).
 */
export async function decodeImagePixels(bytes: Uint8Array): Promise<ImagePixels> {
  const sharp = await getSharp();
  const { data, info } = await sharp(bytes)
    .ensureAlpha()
    .raw({ depth: 'uchar' })
    .toBuffer({ resolveWithObject: true });
  return {
    width: info.width,
    height: info.height,
    rgba: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
  };
}

/** Whether two decoded images are the same size with identical RGBA. */
export function samePixels(a: ImagePixels, b: ImagePixels): boolean {
  return (
    a.width === b.width &&
    a.height === b.height &&
    Buffer.from(a.rgba.buffer, a.rgba.byteOffset, a.rgba.byteLength).equals(
      Buffer.from(b.rgba.buffer, b.rgba.byteOffset, b.rgba.byteLength),
    )
  );
}

function pixelHash(p: ImagePixels): string {
  return createHash('sha256').update(`${p.width}x${p.height}:`).update(p.rgba).digest('hex');
}

/** A file-name-safe base: anything outside `[A-Za-z0-9._-]` becomes `_` (so URIs need no escaping). */
export function sharedTextureBaseName(name: string): string {
  const base = name
    .replace(/^.*[\\/]/, '')
    .replace(/\.(png|webp)$/i, '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '_');
  return base || '_';
}

interface Claim {
  key: string;
  fileName: string;
  mimeType: 'image/webp' | 'image/png';
}

function isWebp(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 12 &&
    Buffer.from(bytes.buffer, bytes.byteOffset, 4).toString('latin1') === 'RIFF' &&
    Buffer.from(bytes.buffer, bytes.byteOffset + 8, 4).toString('latin1') === 'WEBP'
  );
}

/** The shared texture directory of one tree; see the file header. */
export class SharedTextureStore {
  readonly dir: string;
  readonly naming: SharedTextureNaming;
  readonly stats: SharedTextureStats = {
    puts: 0,
    created: 0,
    createdBytes: 0,
    reused: 0,
    renamed: 0,
  };
  private readonly effort: number;
  private readonly dryRun: boolean;
  /** Input bytes hash -> result, so identical bytes skip the decode. */
  private readonly bySource = new Map<string, Promise<Omit<SharedTexture, 'created'>>>();
  /** Base name -> what holds it (from this process or found on disk); `null` = free. */
  private readonly claims = new Map<string, Claim | null>();
  /** Per-base-name serialisation. */
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Dry-run files. */
  private readonly pending = new Map<string, Uint8Array>();

  constructor(dir: string, opts: SharedTextureStoreOptions = {}) {
    this.dir = dir;
    this.naming = opts.naming ?? 'name';
    this.effort = opts.webpEffort ?? 4;
    this.dryRun = opts.dryRun ?? false;
    if (this.naming !== 'name' && this.naming !== 'hash')
      throw new Error(`SharedTextureStore: unknown naming ${JSON.stringify(this.naming)}`);
  }

  /** A file of the store, from memory (dry run) or disk; `undefined` when absent. */
  read(file: string): Uint8Array | undefined {
    const p = this.pending.get(file);
    if (p) return p;
    if (!existsSync(file)) return undefined;
    const b = readFileSync(file);
    return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  }

  /**
   * The shared file holding `bytes`' pixels, written on first use. `name` is
   * the image's name (ignored under `naming: 'hash'`); without one the pixel
   * hash names the file.
   */
  async put(bytes: Uint8Array, name?: string): Promise<SharedTexture> {
    this.stats.puts++;
    const sourceKey = createHash('sha256').update(bytes).digest('hex') + `|${name ?? ''}`;
    let entry = this.bySource.get(sourceKey);
    let created = false;
    if (!entry) {
      const placed = this.place(bytes, name);
      entry = placed.then(({ created: c, ...rest }) => {
        created = c;
        return rest;
      });
      this.bySource.set(sourceKey, entry);
    }
    const result = await entry;
    if (!created) this.stats.reused++;
    return { ...result, created };
  }

  private async place(bytes: Uint8Array, name: string | undefined): Promise<SharedTexture> {
    const sharp = await getSharp();
    const meta = await sharp(bytes).metadata();
    const eightBit = meta.depth === 'uchar' || meta.depth === undefined;
    // A 16-bit image is keyed and stored by its bytes (an 8-bit decode would hide a difference).
    const pixels = eightBit ? await decodeImagePixels(bytes) : undefined;
    const key = pixels
      ? `px:${pixelHash(pixels)}`
      : `raw:${createHash('sha256').update(bytes).digest('hex')}`;
    const hex = key.slice(key.indexOf(':') + 1);
    const base = this.naming === 'hash' || !name ? hex.slice(0, 16) : sharedTextureBaseName(name);
    for (const candidate of [base, `${base}-${hex.slice(0, 8)}`]) {
      const r = await this.withLock(candidate, () =>
        this.claim(candidate, key, bytes, pixels, meta.format === 'webp' || isWebp(bytes)),
      );
      if (r) {
        if (candidate !== base && r.created) this.stats.renamed++;
        return r;
      }
    }
    throw new Error(
      `SharedTextureStore: ${base} and ${base}-${hex.slice(0, 8)} both hold other pixels in ${this.dir}`,
    );
  }

  private async withLock<T>(base: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(base) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    this.locks.set(
      base,
      run.catch(() => undefined),
    );
    return run;
  }

  /** What holds `base` on disk (first `.webp`, then `.png`), keyed the same way as `place`. */
  private async probe(base: string): Promise<Claim | null> {
    for (const [ext, mimeType] of [
      ['webp', 'image/webp'],
      ['png', 'image/png'],
    ] as const) {
      const fileName = `${base}.${ext}`;
      const bytes = this.read(join(this.dir, fileName));
      if (!bytes) continue;
      const meta = await (await getSharp())(bytes).metadata();
      const eightBit = meta.depth === 'uchar' || meta.depth === undefined;
      const key = eightBit
        ? `px:${pixelHash(await decodeImagePixels(bytes))}`
        : `raw:${createHash('sha256').update(bytes).digest('hex')}`;
      return { key, fileName, mimeType };
    }
    return null;
  }

  private async claim(
    base: string,
    key: string,
    bytes: Uint8Array,
    pixels: ImagePixels | undefined,
    sourceIsWebp: boolean,
  ): Promise<SharedTexture | undefined> {
    let holder = this.claims.get(base);
    if (holder === undefined) {
      holder = await this.probe(base);
      this.claims.set(base, holder);
    }
    if (holder) {
      if (holder.key !== key) return undefined;
      return {
        file: join(this.dir, holder.fileName),
        fileName: holder.fileName,
        mimeType: holder.mimeType,
        created: false,
      };
    }
    let out: Uint8Array = bytes;
    let webp = sourceIsWebp;
    // A WebP source is kept as given (the embedded stage already chose lossless WebP over PNG for it).
    if (pixels && !sourceIsWebp) {
      const sharp = await getSharp();
      const encoded = await sharp(pixels.rgba, {
        raw: { width: pixels.width, height: pixels.height, channels: 4 },
      })
        .webp({ lossless: true, exact: true, effort: this.effort })
        .toBuffer();
      if (encoded.byteLength < bytes.byteLength) {
        out = new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
        webp = true;
      }
    }
    const fileName = `${base}.${webp ? 'webp' : 'png'}`;
    const file = join(this.dir, fileName);
    if (this.dryRun) this.pending.set(file, out);
    else {
      mkdirSync(this.dir, { recursive: true });
      const tmp = join(this.dir, `.${fileName}.tmp-${process.pid}`);
      writeFileSync(tmp, out);
      renameSync(tmp, file);
    }
    const mimeType = webp ? 'image/webp' : 'image/png';
    this.claims.set(base, { key, fileName, mimeType });
    this.stats.created++;
    this.stats.createdBytes += out.byteLength;
    return { file, fileName, mimeType, created: true };
  }
}
