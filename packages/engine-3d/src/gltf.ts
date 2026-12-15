import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import type { Model3D, ModelRepresentations } from './types.js';
import { isMesh, isTexture } from './three-utils.js';

/**
 * Whether `material` has a real base-colour texture bound. Not every
 * material class even has a `.map` (`MeshBasicMaterial` does,
 * `LineBasicMaterial` doesn't), so this duck-types the slot's value rather
 * than branching on the material class.
 */
function materialHasMap(material: THREE.Material): boolean {
  return isTexture((material as { map?: unknown }).map);
}

/**
 * Converts a loaded glTF document into the package's canonical `Model3D`.
 * Captures each mesh's original material (for `render-modes.ts`'s
 * `'textured'` mode to restore later) and whether *any* mesh carries a real
 * texture map, entirely via duck-typing — nothing here assumes a specific
 * material class.
 */
export function toModel3D(gltf: Pick<GLTF, 'scene' | 'animations'>): Model3D {
  const object = gltf.scene;
  const originalMaterials: ModelRepresentations['originalMaterials'] = new Map();
  let hasTextures = false;

  object.traverse((child) => {
    if (!isMesh(child)) return;
    originalMaterials.set(child, child.material);
    const materials = Array.isArray(child.material) ? child.material : [child.material];
    for (const material of materials) {
      if (material && materialHasMap(material)) hasTextures = true;
    }
  });

  const repr: ModelRepresentations = {
    faces: null,
    lines: null,
    points: null,
    originalMaterials,
  };

  return {
    object,
    source: 'gltf',
    animations: gltf.animations ?? [],
    hasTextures,
    repr,
  };
}

/**
 * Registers three's meshopt decoder on `loader` unless it already has one,
 * so it can read `EXT_meshopt_compression` geometry (the compressed GLBs
 * `@seer-project/gltf/compress` writes). `EXT_texture_webp` needs nothing:
 * `GLTFLoader` registers that extension itself and browsers decode WebP
 * natively. Returns `loader`.
 */
export function withGltfDecoders(loader: GLTFLoader): GLTFLoader {
  if (!loader.meshoptDecoder) loader.setMeshoptDecoder(MeshoptDecoder);
  return loader;
}

/**
 * A `GLTFLoader` that reads seer's compressed GLBs (meshopt geometry, WebP
 * textures) as well as plain ones. Use it wherever a project builds its own
 * loader, e.g. to attach plugins before passing it to `loadGltfModel`.
 */
export function createGltfLoader(manager?: THREE.LoadingManager): GLTFLoader {
  return withGltfDecoders(new GLTFLoader(manager));
}

/**
 * Loads a glTF document from `url` and converts it to a `Model3D` — the
 * "no manual path plumbing at all" integration flower's original comment
 * describes (`viewer.ts:993-998`): `GLTFLoader` resolves the glTF's own
 * relative `images[]`/`buffers[]` URIs against `url` itself. A passed-in
 * `loader` is used as is, except that it gets the meshopt decoder if it has
 * none (`withGltfDecoders`), so compressed GLBs load either way.
 */
export async function loadGltfModel(url: string, loader?: GLTFLoader): Promise<Model3D> {
  const gltf = await (loader ? withGltfDecoders(loader) : createGltfLoader()).loadAsync(url);
  return toModel3D(gltf);
}
