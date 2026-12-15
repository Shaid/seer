/**
 * `@seer-project/gltf/compress` — GLB compression (lossless
 * `EXT_meshopt_compression` + `EXT_texture_webp`) for exporters, and the
 * decode path for Node tools that read compressed GLBs back. Node-only.
 *
 * Needs the optional peers `@gltf-transform/core`,
 * `@gltf-transform/extensions`, `meshoptimizer` and `sharp`;
 * `@gltf-transform/functions` only for `reorder`/`quantize`, and
 * `gltf-validator` for the validator layer of `verifyCompressedGlb`.
 */
export {
  DEFAULT_GLB_COMPRESSION,
  GLB_COMPRESSION_EXTENSIONS,
  GLB_COMPRESS_STAMP,
  TEXTURE_CODEC_README,
  assertTextureCodec,
  compressGlb,
  decompressGlb,
  readGlbFile,
  isCompressedGlb,
  isExternalImage,
  imageSlots,
  glbJson,
  hasBinaryData,
  replaceGlbJson,
  type GlbTextureMode,
  type GlbTextureCodec,
  type GlbGeometryMode,
  type GlbCompressOptions,
  type GlbCompressResult,
  type DecompressGlbOptions,
} from './glb-compress.js';
export {
  glbSummary,
  sameTriangles,
  verifyCompressedGlb,
  type VerifyCompressedGlbOptions,
  type VerifyCompressedGlbResult,
} from './glb-compress-verify.js';
export {
  alreadyCompressed,
  compressGlbDir,
  compressGlbOutputs,
  glbCompressionDisabled,
  readGlbHead,
  type CompressDirOptions,
  type CompressDirResult,
} from './glb-compress-dir.js';
