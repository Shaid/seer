/**
 * Lit mode for the asset viewer: what a three.js object is made of, as loose triangles, lines and points in world
 * space (mesh-geometry.ts), whatever loader it came from.
 */
import * as THREE from 'three';
import type { MeshInput } from './mesh-geometry.js';

export interface Paint {
  /** Linear light, 0 to 1 a channel. */
  colour: readonly [number, number, number];
  /** 1: a light of its own. */
  emissive: number;
}

/**
 * What a colour in the file means. `raw` is the number the file holds, before any reading of it as linear
 * or sRGB; the default takes glTF at its word, that it is linear reflectance.
 */
export type PaintRule = (raw: readonly [number, number, number], material: THREE.Material | null, kind: 'face' | 'line') => Paint;
export const asLinear: PaintRule = (colour) => ({ colour, emissive: 0 });

/** Materials to use instead of an object's own (another render mode may have swapped them). */
export type Materials = ReadonlyMap<THREE.Object3D, THREE.Material | THREE.Material[]>;

class Floats {
  private data = new Float32Array(1024);
  length = 0;
  push3(x: number, y: number, z: number): void {
    this.room(3);
    this.data[this.length++] = x;
    this.data[this.length++] = y;
    this.data[this.length++] = z;
  }
  push(x: number): void {
    this.room(1);
    this.data[this.length++] = x;
  }
  private room(n: number): void {
    if (this.length + n > this.data.length) {
      const more = new Float32Array(this.data.length * 2);
      more.set(this.data);
      this.data = more;
    }
  }
  done(): Float32Array {
    return this.data.slice(0, this.length);
  }
}

const isLines = (o: THREE.Object3D): o is THREE.Line => (o as THREE.Line).isLine === true;
const isPoints = (o: THREE.Object3D): o is THREE.Points => (o as THREE.Points).isPoints === true;
const isMesh = (o: THREE.Object3D): o is THREE.Mesh => (o as THREE.Mesh).isMesh === true;

/**
 * `apart`: asked of every visible node; one it takes is left out, with all that hangs from it.
 */
export function collect(root: THREE.Object3D, rule: PaintRule = asLinear, materials?: Materials, apart?: (o: THREE.Object3D) => boolean): MeshInput {
  root.updateWorldMatrix(true, false);
  const positions = new Floats(), normals = new Floats(), colours = new Floats(), emissive = new Floats(), layers = new Floats();
  const lines = new Floats(), lineColours = new Floats(), points = new Floats(), pointColours = new Floats(), stars: number[] = [];
  const oneSided: number[] = [], sizes = new Floats(), onCard: number[] = [], cards: number[] = [];
  const cardOf = new Map<THREE.Object3D, number>();
  let sea: number | null = null;
  const v = new THREE.Vector3(), normalMatrix = new THREE.Matrix3();
  let anyNormals = false;

  /** A node marked `billboard: "y"` turns about its own upright axis to face the camera. */
  const cardFor = (o: THREE.Object3D): number => {
    for (let n: THREE.Object3D | null = o; n; n = n.parent) {
      if (n.userData.billboard !== 'y') continue;
      if (!cardOf.has(n)) {
        cards.push(...v.setFromMatrixPosition(n.matrixWorld).toArray());
        cardOf.set(n, cardOf.size + 1);
      }
      return cardOf.get(n)!;
    }
    return 0;
  };

  const visit = (o: THREE.Object3D): void => {
    if (!o.visible) return;
    if (o !== root) {
      if (o.matrixAutoUpdate) o.updateMatrix();
      o.matrixWorld.multiplyMatrices(o.parent!.matrixWorld, o.matrix);
      if (apart?.(o)) return;
    }
    read(o);
    for (const child of o.children) visit(child);
  };
  const read = (o: THREE.Object3D): void => {
    if (typeof o.userData.seaLevel === 'number') sea = v.set(0, o.userData.seaLevel, 0).applyMatrix4(o.matrixWorld).y;
    if (!isMesh(o) && !isLines(o) && !isPoints(o)) return;
    const g = o.geometry as THREE.BufferGeometry;
    const position = g.getAttribute('position');
    if (!position) return;
    const index = g.getIndex();
    const at = (i: number) => (index ? index.getX(i) : i);
    const count = index ? index.count : position.count;
    const own = materials?.get(o) ?? o.material;
    const place = (i: number) => {
      if (isMesh(o)) o.getVertexPosition(i, v);
      else v.fromBufferAttribute(position, i);
      return v.applyMatrix4(o.matrixWorld);
    };
    const vertexColour = g.getAttribute('color');
    /** The numbers in the file: three.js keeps glTF's factors and vertex colours as they are, as linear. */
    const paint = (material: THREE.Material | null, i: number, kind: 'face' | 'line'): Paint => {
      const m = material as THREE.MeshStandardMaterial | null, c = m?.color;
      const raw: [number, number, number] = c ? [c.r, c.g, c.b] : [1, 1, 1];
      if (vertexColour && m?.vertexColors) {
        raw[0] *= vertexColour.getX(i);
        raw[1] *= vertexColour.getY(i);
        raw[2] *= vertexColour.getZ(i);
      }
      const p = rule(raw, material, kind), glow = m?.emissive;
      if (!glow || !(m.emissiveIntensity > 0) || glow.r + glow.g + glow.b === 0) return p;
      return { colour: [glow.r, glow.g, glow.b].map((x) => Math.min(1, x * m.emissiveIntensity)) as [number, number, number], emissive: 1 };
    };

    if (isPoints(o)) {
      for (let i = 0; i < count; i++) {
        points.push3(...place(at(i)).toArray());
        stars.push(o.userData.stars ? 1 : 0);
        pointColours.push3(...paint(own as THREE.Material, at(i), 'line').colour);
      }
      return;
    }
    if (isLines(o)) {
      const step = (o as THREE.LineSegments).isLineSegments ? 2 : 1, loop = (o as THREE.LineLoop).isLineLoop;
      const end = loop ? count : count - 1;
      for (let i = 0; i < end; i += step) {
        const a = at(i), b = at((i + 1) % count);
        lines.push3(...place(a).toArray());
        lines.push3(...place(b).toArray());
        lineColours.push3(...paint(own as THREE.Material, a, 'line').colour);
      }
      return;
    }

    const normal = g.getAttribute('normal'), layer = g.getAttribute('_layer');
    const size = new THREE.Box3().setFromObject(o).getSize(new THREE.Vector3()).length() / 2;
    const card = cardFor(o);
    normalMatrix.getNormalMatrix(o.matrixWorld);
    const mirrored = o.matrixWorld.determinant() < 0;
    const list = Array.isArray(own) ? own : [own];
    const runs = g.groups.length && Array.isArray(own) ? g.groups : [{ start: 0, count: Infinity, materialIndex: 0 }];
    for (const run of runs) {
      const material = list[run.materialIndex ?? 0];
      if (!material?.visible) continue;
      const from = Math.max(run.start, g.drawRange.start), to = Math.min(count, run.start + run.count, g.drawRange.start + g.drawRange.count);
      const same = vertexColour && (material as THREE.MeshStandardMaterial).vertexColors ? null : paint(material, 0, 'face');
      const flat = !normal || (o as THREE.SkinnedMesh).isSkinnedMesh || !!o.morphTargetInfluences?.length || (material as THREE.MeshStandardMaterial).flatShading;
      if (!flat) anyNormals = true;
      const back = material.side === THREE.BackSide;
      for (let i = from; i + 2 < to; i += 3) {
        const c = [at(i), at(i + 1), at(i + 2)];
        if (mirrored !== back) c.reverse();
        let glow = 0;
        for (const k of c) {
          place(k);
          positions.push3(v.x, v.y, v.z);
          const p = same ?? paint(material, k, 'face');
          colours.push3(p.colour[0], p.colour[1], p.colour[2]);
          glow = Math.max(glow, p.emissive);
          // Skinned or morphed, the file's normals are not where it is now: such faces go flat.
          if (!flat) {
            v.fromBufferAttribute(normal, k).applyMatrix3(normalMatrix);
            normals.push3(v.x, v.y, v.z);
          } else normals.push3(0, 0, 0);
        }
        emissive.push(glow);
        sizes.push(size);
        onCard.push(card);
        layers.push(layer ? layer.getX(c[0]!) : 0);
        oneSided.push(material.side === THREE.DoubleSide ? 0 : 1);
      }
    }
  };
  visit(root);

  return {
    positions: positions.done(), normals: anyNormals ? normals.done() : null, colours: colours.done(), emissive: emissive.done(),
    sizes: sizes.done(), onCard: Uint16Array.from(onCard), cards: Float32Array.from(cards), sea,
    layers: layers.done(), oneSided: Uint8Array.from(oneSided),
    lines: lines.done(), lineColours: lineColours.done(), points: points.done(), pointColours: pointColours.done(), stars: Uint8Array.from(stars),
  };
}

/** A three.js perspective camera as the renderer takes it. */
export function cameraOf(camera: THREE.PerspectiveCamera): import('./mesh-renderer.js').MeshCamera {
  camera.updateMatrixWorld();
  const e = camera.matrixWorld.elements, p = camera.projectionMatrix.elements;
  return {
    eye: [e[12]!, e[13]!, e[14]!], right: [e[0]!, e[1]!, e[2]!], up: [e[4]!, e[5]!, e[6]!], forward: [-e[8]!, -e[9]!, -e[10]!],
    half: [1 / p[0]!, 1 / p[5]!], shift: [p[8]! / p[0]!, p[9]! / p[5]!],
  };
}

export interface Scenery {
  /** sRGB, 0 to 1. */
  sky: readonly [number, number, number];
  sea: readonly [number, number, number];
  /** What to take the scene's size for, in the file's units: how far contact shading reaches and how long the waves are follow from it. */
  radius?: number;
}

/** A whole scene's own sky and sea, from its root's extras (docs/explore/CarrierCommand/data-structure.md); null for a model. */
export function sceneryOf(root: THREE.Object3D): Scenery | null {
  let found: Scenery | null = null;
  root.traverse((o) => {
    const { seaLevel, skyColour, seaColour, radius } = o.userData as { seaLevel?: unknown; skyColour?: string; seaColour?: string; radius?: number };
    if (typeof seaLevel !== 'number' || !skyColour || !seaColour) return;
    const rgb = (c: string) => new THREE.Color(c).getRGB({ r: 0, g: 0, b: 0 }, THREE.SRGBColorSpace);
    const a = rgb(skyColour), b = rgb(seaColour);
    found = { sky: [a.r, a.g, a.b], sea: [b.r, b.g, b.b], ...(radius ? { radius } : {}) };
  });
  return found;
}

/**
 * Where to first look at a scene from: low, behind and to one side of what its own camera stands on, looking
 * the way that camera does. Null without a camera in the file.
 */
export function openingOf(root: THREE.Object3D, fov: number): { position: THREE.Vector3; target: THREE.Vector3 } | null {
  root.updateWorldMatrix(true, true);
  let camera: THREE.Object3D | null = null;
  root.traverse((o) => {
    if ((o as THREE.Camera).isCamera) camera ??= o;
  });
  if (!camera) return null;
  const at = (camera as THREE.Object3D).getWorldPosition(new THREE.Vector3()), box = new THREE.Box3();
  let nearest = Infinity;
  root.traverse((o) => {
    if (!(o as THREE.Mesh).isMesh) return;
    const b = new THREE.Box3().setFromObject(o), d = b.getCenter(new THREE.Vector3()).distanceTo(at);
    if (d < nearest) {
      nearest = d;
      box.copy(b);
    }
  });
  if (box.isEmpty()) return null;
  const target = box.getCenter(new THREE.Vector3()), radius = box.getSize(new THREE.Vector3()).length() / 2;
  const way = (camera as THREE.Object3D).getWorldDirection(new THREE.Vector3()).setY(0).normalize().negate();
  way.applyAxisAngle(new THREE.Vector3(0, 1, 0), 0.6).setY(0.24).normalize();
  return { position: target.clone().addScaledVector(way, (radius * 1.05) / Math.tan((fov * Math.PI) / 360)), target };
}
