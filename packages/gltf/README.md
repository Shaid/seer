# @seer-project/gltf

A byte-level glTF 2.0 / GLB read+write pipeline for extraction tools:

- **`builder.ts`** — GLB assembly: buffer/accessor bookkeeping, 4x4 matrix
  math for skeleton world transforms (Euler/quaternion <-> matrix, inverse,
  multiply), embedded-PNG textures, animation channels, and final binary
  packing (`assembleGLB`).
- **`reader.ts`** — the read direction: the two-chunk GLB container
  (`parseGLB`), accessors (including `normalized` denormalization and
  interleaved `byteStride`), node TRS (`matrix` decomposed when present),
  skins, and primitives.
- **`glb-compress*.ts`** (`./compress` subpath, Node-only) — GLB compression
  for exporters (lossless meshopt + WebP), its verification, a directory
  pass and exporter final stage, and the decode path back to a plain GLB.
  See "GLB compression" below.
- **`mesh-shape-classifier.ts`** — a geometry-only "is this prop weapon-
  shaped" heuristic that reads nothing but a built GLB's own POSITION
  accessors, so it works against any project's prop corpus. **Its default
  thresholds are calibrated against one game's art style and scale — see the
  file's doc comment before assuming they transfer to yours.**

This is a narrower scope than the full glTF 2.0 spec — just what a skinned-
mesh exporter/importer needs. No sparse-accessor support, and only the
`TRIANGLES` primitive mode (the only one `builder.ts` ever emits).

## Import paths

The default entry point (`@seer-project/gltf`) is **browser-safe** — no
`node:*` imports, no `Buffer` — so it works in a bundled viewer as well as
offline pipeline code. Decoding an embedded PNG's actual pixels needs
`pngjs`, and lives in the `./node` subpath:

```ts
import { newBuilder, assembleGLB, parseGLB, readAccessor } from '@seer-project/gltf';
import { readImage, readBaseColorImage } from '@seer-project/gltf/node';
```

`reader.ts`'s `baseColorImageSource` (browser-safe) resolves a material's
base-color texture down to an image index; `readImage`/`readBaseColorImage`
(Node-only) decode that image's actual pixels.

## GLB compression (`@seer-project/gltf/compress`)

Every GLB a seer 3D project writes for its viewer is compressed:
`EXT_meshopt_compression` geometry and `EXT_texture_webp` textures, both
lossless by default. This third subpath (Node-only) is the exporter side of
that and the way back for Node tools. `@seer-project/engine-3d`'s loaders
read the output in the browser.

Its dependencies are **optional peers**, so neither the browser barrel nor a
project that never compresses installs them. A project that compresses adds:

```bash
npm install -D @gltf-transform/core @gltf-transform/extensions meshoptimizer sharp
npm install -D gltf-validator              # optional: validator layer of verifyCompressedGlb
npm install -D @gltf-transform/functions   # only for reorder / quantize
```

```ts
import { compressGlbOutputs, readGlbFile, compressGlb, decompressGlb, verifyCompressedGlb } from '@seer-project/gltf/compress';

// Exporter final stage: compress every GLB under these dirs in place, each one verified first.
await compressGlbOutputs(['public/assets/mygame/meshes', 'public/assets/mygame/anims']);

// A Node tool reading an exported GLB back: decode first, then the plain reader.
const glb = parseGLB(await readGlbFile('public/assets/mygame/meshes/hero.glb'));
```

| Export | What it does |
| --- | --- |
| `compressGlb(bytes, opts?)` | One GLB in memory. Default `DEFAULT_GLB_COMPRESSION` = `{ textures: 'webp-lossless', geometry: 'lossless' }`. |
| `decompressGlb(bytes, opts?)` / `readGlbFile(path, opts?)` | A plain GLB: meshopt decoded to ordinary buffer views, embedded WebP back to PNG. Uncompressed or non-GLB input comes back unchanged. |
| `verifyCompressedGlb(src, out, opts?)` | `{ problems, validated }`: exact structure/transform/factor/extras summary, then every attribute, morph target, inverse bind matrix and animation sample value for value, triangles (corner rotation allowed, winding not), embedded images pixel for pixel, then `gltf-validator` if installed (`validator: 'auto'`). |
| `compressGlbDir(dir, opts?)` | Every GLB under `dir`, in place: compress to a temp dir, verify, rename over. Skips files already done (`alreadyCompressed`, from the JSON chunk only), so reruns resume. |
| `compressGlbOutputs(dirs, opts?)` | The exporter final stage: `compressGlbDir` over each existing dir with the defaults; no-op under the opt-out; throws when any file failed verification (those are left uncompressed). |
| `glbCompressionDisabled(argv?, env?)` | The opt-out: `--no-compress-glb` or `SEER_GLB_COMPRESS=0`. Use it for importer fixtures, golden comparisons and debugging a raw export. |
| `seer-compress-glbs <dir>...` (bin) | The same pass from the command line (`--textures`, `--geometry lossless\|off`, `--quality`, `--jobs`, `--dry-run`, `--no-validator`). |

Options worth knowing:

- **`textures: 'webp'`** encodes lossy (`webpQuality`, default 90) only the
  images used solely as `baseColorTexture`. Normal, occlusion,
  metallic-roughness and emissive maps, extension slots, `extrasTextureRefs`
  targets and unreferenced images stay lossless. Any image stays PNG when
  WebP would be larger.
- **`geometry: 'quantize'` is unsafe for skinned exports.** It runs
  glTF-Transform's `quantize()` (`KHR_mesh_quantization`), which rewrites
  skins: in chimera's 2026-12-07 trial it changed the joint lists of 41 of 50
  Three Houses files and all 65 Hyrule Warriors files. `verifyCompressedGlb`
  fails such output (the accessor types change), and the CLI refuses the mode.
- **`reorder: true`** (meshopt vertex/triangle reordering) is smaller but
  permutes the mesh, so verification can then only compare counts for meshes.
- **`extrasTextureRefs`**: paths in `materials[].extras` holding a glTF
  texture index that no standard slot uses (chimera's
  `['SEER_kt_params', 'ccrMap']`). glTF-Transform rebuilds the texture array,
  so these are remapped to the same image. Pass the same paths to
  `decompressGlb`/`readGlbFile` and `verifyCompressedGlb`.
- **External images** (`images[].uri`) are never read. They stay external and
  can be re-pointed with `imageUri` (e.g. at a `.webp` beside the `.png`). A
  decoded GLB with external WebP images keeps `EXT_texture_webp` required.

**The writer-rounding fix.** glTF-Transform's writer drops a node
`translation`/`rotation`/`scale` and a material `baseColorFactor`/
`emissiveFactor` within 1e-5 of its default, and decomposes a node `matrix`
into TRS. Real bind poses carry such values: chimera found 146 of 195 nodes
changed in one Three Houses pack (rotations of 6e-7, scale 1.0000019).
`compressGlb` copies those values back from the source exactly, by index,
with node names checked. `glbSummary` compares them exactly, so a regression
fails verification.

**`parseGLB` still refuses compressed input.** Its `extensionsRequired`
check is deliberate: an importer or golden test handed a compressed file
fails loudly rather than reading zeros. Decode with `decompressGlb` first.

Each file the stage writes carries `asset.extras.SEER_glb_compress`
(`{ textures, geometry }`). That is how `alreadyCompressed` tells an image
that stayed PNG because WebP was larger from one that was never compressed.
The decode direction removes it.

## What's deliberately not here

- A three.js scene loader for a live viewer (`@seer-project/engine-3d`'s
  `gltf.ts` covers that — a different concern from this package's byte-level
  read/write of `.glb` files for extraction tooling).
- `uri`-referenced external images beyond what `GlbFile.resolveUri` can
  resolve, and JPEG images — every writer in this ecosystem embeds PNGs via
  `bufferView`, so that's the only image path exercised.

## Testing

```bash
npm test
npm run lint
```
