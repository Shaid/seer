import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { createGltfLoader, loadGltfModel, withGltfDecoders } from '../gltf.js';
import { loadPlacedScene } from '../placed-scene.js';
import { isMesh } from '../three-utils.js';

/**
 * A two-triangle quad (4 vertices) written by `@seer-project/gltf/compress`'s
 * `compressGlb` with `{ textures: 'keep', geometry: 'lossless' }`:
 * `extensionsRequired: ["EXT_meshopt_compression"]`, 1,340 bytes.
 */
const MESHOPT_QUAD_GLB =
  'Z2xURgIAAAA8BQAAwAQAAEpTT057ImFzc2V0Ijp7ImdlbmVyYXRvciI6ImdsVEYtVHJhbnNmb3JtIHY0LjUuMSIsInZlcnNpb24iOiIyLjAiLCJleHRyYXMiOnsiU0VFUl9nbGJfY29tcHJlc3MiOnsidGV4dHVyZXMiOiJrZWVwIiwiZ2VvbWV0cnkiOiJsb3NzbGVzcyJ9fX0sImFjY2Vzc29ycyI6W3sidHlwZSI6IlZFQzMiLCJjb21wb25lbnRUeXBlIjo1MTI2LCJjb3VudCI6NCwibWF4IjpbMSwxLDAuNV0sIm1pbiI6WzAsMCwwXSwibm9ybWFsaXplZCI6ZmFsc2UsImJ5dGVPZmZzZXQiOjAsImJ1ZmZlclZpZXciOjB9LHsidHlwZSI6IlNDQUxBUiIsImNvbXBvbmVudFR5cGUiOjUxMjMsImNvdW50Ijo2LCJub3JtYWxpemVkIjpmYWxzZSwiYnl0ZU9mZnNldCI6MCwiYnVmZmVyVmlldyI6MX1dLCJidWZmZXJWaWV3cyI6W3siYnVmZmVyIjoxLCJieXRlT2Zmc2V0IjowLCJieXRlTGVuZ3RoIjo0OCwidGFyZ2V0IjozNDk2MiwiYnl0ZVN0cmlkZSI6MTIsImV4dGVuc2lvbnMiOnsiRVhUX21lc2hvcHRfY29tcHJlc3Npb24iOnsiYnVmZmVyIjowLCJieXRlT2Zmc2V0IjowLCJieXRlTGVuZ3RoIjo3NCwibW9kZSI6IkFUVFJJQlVURVMiLCJieXRlU3RyaWRlIjoxMiwiY291bnQiOjR9fX0seyJidWZmZXIiOjEsImJ5dGVPZmZzZXQiOjQ4LCJieXRlTGVuZ3RoIjoxMiwidGFyZ2V0IjozNDk2MywiZXh0ZW5zaW9ucyI6eyJFWFRfbWVzaG9wdF9jb21wcmVzc2lvbiI6eyJidWZmZXIiOjAsImJ5dGVPZmZzZXQiOjc2LCJieXRlTGVuZ3RoIjoxOSwibW9kZSI6IlRSSUFOR0xFUyIsImJ5dGVTdHJpZGUiOjIsImNvdW50Ijo2fX19XSwiYnVmZmVycyI6W3siYnl0ZUxlbmd0aCI6OTZ9LHsiYnl0ZUxlbmd0aCI6NjAsImV4dGVuc2lvbnMiOnsiRVhUX21lc2hvcHRfY29tcHJlc3Npb24iOnsiZmFsbGJhY2siOnRydWV9fX1dLCJtYXRlcmlhbHMiOlt7Im5hbWUiOiJtIiwicGJyTWV0YWxsaWNSb3VnaG5lc3MiOnt9fV0sIm1lc2hlcyI6W3sibmFtZSI6InF1YWQiLCJwcmltaXRpdmVzIjpbeyJhdHRyaWJ1dGVzIjp7IlBPU0lUSU9OIjowfSwibW9kZSI6NCwibWF0ZXJpYWwiOjAsImluZGljZXMiOjF9XX1dLCJub2RlcyI6W3sibmFtZSI6InF1YWQiLCJtZXNoIjowfV0sInNjZW5lcyI6W3sibm9kZXMiOlswXX1dLCJzY2VuZSI6MCwiZXh0ZW5zaW9uc1VzZWQiOlsiRVhUX21lc2hvcHRfY29tcHJlc3Npb24iXSwiZXh0ZW5zaW9uc1JlcXVpcmVkIjpbIkVYVF9tZXNob3B0X2NvbXByZXNzaW9uIl19YAAAAEJJTgCgAAABPwAAAP///wE/AAAAfn1+AAABDAAAAP8BDAAAAH4AAAABAwAAAH4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA4fAQAHaHVmd4qYZliWiYAWkAAAA=';

// three's FileLoader reports progress with `ProgressEvent`, which Node lacks (browsers and jsdom have it).
const g = globalThis as { ProgressEvent?: unknown };
g.ProgressEvent ??= class ProgressEvent extends Event {
  lengthComputable: boolean;
  loaded: number;
  total: number;
  constructor(
    type: string,
    init: { lengthComputable?: boolean; loaded?: number; total?: number } = {},
  ) {
    super(type);
    this.lengthComputable = init.lengthComputable ?? false;
    this.loaded = init.loaded ?? 0;
    this.total = init.total ?? 0;
  }
};

function fixtureBuffer(): ArrayBuffer {
  const bytes = Buffer.from(MESHOPT_QUAD_GLB, 'base64');
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function firstMesh(root: THREE.Object3D): THREE.Mesh {
  let found: THREE.Mesh | undefined;
  root.traverse((o) => {
    if (!found && isMesh(o)) found = o;
  });
  if (!found) throw new Error('no mesh');
  return found;
}

describe('compressed glTF loading', () => {
  it("createGltfLoader registers three's meshopt decoder", () => {
    expect(createGltfLoader().meshoptDecoder).toBe(MeshoptDecoder);
  });

  it('withGltfDecoders keeps a decoder the caller already set', () => {
    const own = { ...MeshoptDecoder };
    const loader = new GLTFLoader().setMeshoptDecoder(own as typeof MeshoptDecoder);
    expect(withGltfDecoders(loader).meshoptDecoder).toBe(own);
  });

  it('decodes a meshopt-compressed GLB', async () => {
    const gltf = await createGltfLoader().parseAsync(fixtureBuffer(), '');
    const pos = firstMesh(gltf.scene).geometry.getAttribute('position');
    expect(Array.from(pos.array)).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0.5]);
    const index = firstMesh(gltf.scene).geometry.getIndex()!;
    expect(index.count).toBe(6);
  });

  it('a bare GLTFLoader cannot (the decoder is what makes it work)', async () => {
    await expect(new GLTFLoader().parseAsync(fixtureBuffer(), '')).rejects.toThrow(
      /meshopt|EXT_meshopt_compression/i,
    );
  });

  it('loadGltfModel reads a compressed GLB with no loader passed', async () => {
    const model = await loadGltfModel(`data:model/gltf-binary;base64,${MESHOPT_QUAD_GLB}`);
    expect(firstMesh(model.object).geometry.getAttribute('position').count).toBe(4);
  });

  it('loadGltfModel and loadPlacedScene add the decoder to an injected loader', async () => {
    const injected = new GLTFLoader();
    await loadGltfModel(`data:model/gltf-binary;base64,${MESHOPT_QUAD_GLB}`, injected);
    expect(injected.meshoptDecoder).toBe(MeshoptDecoder);

    const another = new GLTFLoader();
    const root = new THREE.Group();
    const r = await loadPlacedScene(
      root,
      [{ mesh: 'quad', translation: [1, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }],
      () => `data:model/gltf-binary;base64,${MESHOPT_QUAD_GLB}`,
      { loader: another },
    );
    expect(another.meshoptDecoder).toBe(MeshoptDecoder);
    expect(r).toMatchObject({ placed: 1, meshLoadFailures: 0 });
  });
});
