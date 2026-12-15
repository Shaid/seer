#!/usr/bin/env node
/**
 * Compress every GLB under one or more directories in place, verified file
 * by file (see @seer-project/gltf/compress, `compressGlbDir`).
 *
 *   seer-compress-glbs <dir>... [--texture-codec webp] [--textures webp-lossless|webp|keep] [--geometry lossless|off]
 *                      [--quality 90] [--jobs 4] [--dry-run] [--no-validator]
 *                      [--shared-textures <dir> [--shared-naming name|hash]]
 *
 * `--shared-textures <dir>` moves every embedded image into <dir> (written once, lossless WebP, deduplicated by
 * pixels) and points each GLB at it by relative URI: the gltf README's "Shared textures: external WebP files".
 * `--texture-codec ktx2` is reserved (see the gltf README, "Texture codec: WebP or KTX2") and exits 2.
 * Honours the opt-out: `--no-compress-glb` or SEER_GLB_COMPRESS=0 makes it a no-op.
 * Exits 1 when any file failed verification (those files are left as they were).
 */
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const distEntry = resolve(dirname(fileURLToPath(import.meta.url)), '../dist/compress.js');
if (!existsSync(distEntry)) {
  console.error('seer-compress-glbs: dist/compress.js not found. Run `npm run build` in packages/gltf first.');
  process.exit(1);
}
const { assertTextureCodec, compressGlbOutputs } = await import(pathToFileURL(distEntry).href);

const args = process.argv.slice(2);
const VALUE_FLAGS = new Set(['--texture-codec', '--textures', '--geometry', '--quality', '--jobs', '--shared-textures', '--shared-naming']);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const dirs = args.filter((a, i) => !a.startsWith('--') && !VALUE_FLAGS.has(args[i - 1]));
if (dirs.length === 0 || args.includes('--help') || args.includes('-h')) {
  console.error(
    'usage: seer-compress-glbs <dir>... [--texture-codec webp] [--textures webp-lossless|webp|keep] [--geometry lossless|off] ' +
      '[--quality 90] [--jobs 4] [--dry-run] [--no-validator] [--shared-textures <dir> [--shared-naming name|hash]]',
  );
  process.exit(dirs.length === 0 ? 2 : 0);
}
const geometry = flag('--geometry') ?? 'lossless';
if (geometry === 'quantize') {
  console.error('seer-compress-glbs: --geometry quantize is not offered here (it rewrites skins); call compressGlb directly if you need it.');
  process.exit(2);
}
const textureCodec = flag('--texture-codec') ?? 'webp';
if (textureCodec !== 'webp') {
  try {
    assertTextureCodec(textureCodec);
  } catch (e) {
    console.error(`seer-compress-glbs: ${e instanceof Error ? e.message : e}`);
  }
  process.exit(2);
}
try {
  await compressGlbOutputs(
    dirs.map((d) => resolve(d)),
    {
      textureCodec,
      textures: flag('--textures') ?? 'webp-lossless',
      geometry,
      webpQuality: Number(flag('--quality') ?? 90),
      jobs: Number(flag('--jobs') ?? 4),
      dryRun: args.includes('--dry-run'),
      validator: args.includes('--no-validator') ? false : 'auto',
      ...(flag('--shared-textures')
        ? { sharedTextures: { dir: resolve(flag('--shared-textures')), naming: flag('--shared-naming') ?? 'name' } }
        : {}),
    },
  );
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
}
