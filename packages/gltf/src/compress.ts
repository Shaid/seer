/**
 * `@seer-project/gltf/compress` — GLB compression (lossless
 * `EXT_meshopt_compression` + `EXT_texture_webp`) for exporters, and the
 * decode path for Node tools that read compressed GLBs back. Node-only.
 *
 * Needs the optional peers `@gltf-transform/core`,
 * `@gltf-transform/extensions`, `meshoptimizer` and `sharp`;
 * `@gltf-transform/functions` only for `reorder`/`quantize`, and
 * `gltf-validator` for the validator layer of `verifyCompressedGlb`.
 *
 * Shared textures (`SharedTextureStore`, the `sharedTextures` option): the
 * variant for trees whose models reuse the same textures, where each image is
 * written once to a shared directory and the GLBs name it by relative URI.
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
  type SharedTexturesOption,
} from './glb-compress.js';
export {
  SharedTextureStore,
  decodeImagePixels,
  samePixels,
  sharedTextureBaseName,
  type ImagePixels,
  type SharedTexture,
  type SharedTextureNaming,
  type SharedTextureStats,
  type SharedTextureStoreOptions,
} from './glb-shared-textures.js';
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
  sharedTextureUriPrefix,
  type CompressDirOptions,
  type SharedTexturesDirOption,
  type CompressDirResult,
} from './glb-compress-dir.js';
