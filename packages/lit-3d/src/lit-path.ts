/**
 * Lit mode in the asset viewer: a render path for engine-3d's viewport, beside its own flat renderer.
 *
 * It draws with three.js's own WebGL context, on its canvas, under its camera and controls. A second
 * canvas would need its own copy of the size, the pointer events and the context, of which a browser
 * allows about 16; sharing costs a reset of three.js's state cache after each draw.
 *
 * The viewport calls `render` at every display refresh. This draws only if the picture would change: once
 * per movement of the camera, at a quality the machine keeps up with, and once more, better, when it has
 * come to rest. An idle viewer therefore costs no GPU time (the canvas keeps its picture).
 */
import * as THREE from 'three';
import type { RenderPath } from '@seer-project/engine-3d';
import { LIT_CHOICES, LIT_LEVELS, LitGovernor } from './quality.js';
import { DEFAULT_SETTINGS, lookOf, type LitSettings } from './settings.js';
import { litUnsupported } from './passes.js';
import { moveSun } from './sun.js';
import { buildLitMesh, frameOf, framing, type LitMesh, type MeshInput } from './mesh-geometry.js';
import { buildStill, joinStill, type StillBlock, type StillWhole } from './still.js';
import { PARTICLE_FLOATS, type ParticleCloud } from './particles.js';
import type { PointLight } from './types.js';
import { LENS_POINTS } from './lens.js';
import { MeshRenderer, type MeshView } from './mesh-renderer.js';
import { asLinear, cameraOf, collect, openingOf, sceneryOf, type Materials, type PaintRule, type Scenery } from './three-scene.js';

/** Where the sun stands with the panel at 0: high, left of the camera's first place. */
const SUN: readonly [number, number, number] = [-0.42, 0.68, 0.6];
/** The camera has come to rest after this long, in ms. */
const REST = 180;
/** Triangles of new still blocks to build for a picture of a moving scene; more at once if they are more than this share of the blocks, or have waited for so many pictures. */
const PER_PICTURE = 1500;
const MOST_DUE = 0.25;
const MOST_WAIT = 30;

export interface LitSubject {
  object: THREE.Object3D;
  rule?: PaintRule;
  /** The materials the object came with, if a render mode may have swapped them. */
  materials?: Materials;
  /** Whether it is moving now, so that it has to be read again for every picture. */
  moving?: () => boolean;
  /** Seconds, for what moves by itself: the waves. Without it they stand still, and an idle picture costs nothing. */
  time?: () => number;
  /** Smoke, flame and sparks as they are now (`PARTICLE_FLOATS`), and lights, in the scene's own units and place. */
  effects?: () => { particles: ParticleCloud; lights: readonly PointLight[] };
  /** How much of the day's light there is, 0 to 1: the sun's, the sky's and what is seen of the sky. */
  daylight?: () => number;
  /** Depth of field: the place in focus, in the scene; null: none now, as from a cockpit. Without it, `LitPath.target`. */
  focus?: () => readonly [number, number, number] | null;
  /** Draw at an old machine's resolution: its lines from top to bottom (`RETRO_LINES`). */
  retro?: number | null;
}

/** Why this renderer cannot draw lit pictures, or null. */
export const litProblem = (renderer: THREE.WebGLRenderer): string | null => litUnsupported(renderer.getContext() as WebGL2RenderingContext);

export class LitPath implements RenderPath {
  private readonly three: THREE.WebGLRenderer;
  private readonly lit: MeshRenderer;
  private readonly governor = new LitGovernor();
  private subject: LitSubject | null = null;
  private settings: LitSettings = { ...DEFAULT_SETTINGS };
  private stale = true;
  /** What the last picture showed. */
  private shown = '';
  private shownCamera: number[] = [];
  private changedAt = 0;
  private resting = false;
  private changes = 0;
  /** What the camera turns round: in focus unless the subject says otherwise. */
  target: THREE.Vector3 | null = null;
  /** The still picture that is being made of views through the lens, and how many there are. */
  private making: { view: MeshView; done: number } | null = null;
  /** Pictures drawn, for the checks. */
  draws = 0;
  mesh: LitMesh | null = null;
  /** A scene keeps the scale it was first read at, however its parts move. */
  private held: MeshInput['frame'] = null;
  /**
   * Nodes with `still` in their userData: they and all in them are read once, and again only when they are moved or
   * `still` is another value.
   */
  private blocks = new WeakMap<THREE.Object3D, { still: unknown; sea: number | null | undefined; at: THREE.Matrix4; block: StillBlock }>();
  /** Pictures since all that was new was shown. */
  private waited = 0;
  private joined: { blocks: StillBlock[]; whole: StillWhole } | null = null;
  /** The model is a whole scene, with a sky and a sea. */
  scenery: Scenery | null = null;

  constructor(three: THREE.WebGLRenderer) {
    this.three = three;
    this.lit = new MeshRenderer(three.getContext() as WebGL2RenderingContext);
    this.lit.onGpuTime = (ms) => this.governor.gpuTime(ms);
    three.resetState();
  }

  get stats() {
    return this.lit.stats;
  }

  setSubject(subject: LitSubject | null): void {
    this.subject = subject;
    this.scenery = subject && sceneryOf(subject.object);
    this.stale = true;
    this.held = null;
    this.blocks = new WeakMap();
    this.joined = null;
    this.governor.reset();
  }

  get floor(): LitSettings['floor'] {
    return this.settings.floor;
  }

  setSettings(s: LitSettings): void {
    this.settings = { ...s };
    this.changes++;
  }

  invalidateSceneContents(): void {
    this.stale = true;
  }

  /** The picture for a camera, at a quality level or the settings'. */
  view(camera: THREE.PerspectiveCamera, level: number): MeshView {
    const { settings, scenery } = this, day = Math.min(1, Math.max(0, this.subject?.daylight?.() ?? 1)), look = lookOf(settings);
    if (day < 1) {
      // The sun goes before the sky does, and what is left of it is blue
      look.sun = dim(look.sun, day * day, 0);
      look.sky = dim(look.sky, day, 1);
      look.bounce = dim(look.bounce, day, 1);
    }
    return { camera: cameraOf(camera), look, sun: unit(moveSun(SUN, settings)), floor: settings.floor, ...this.effects(),
      scenery: scenery && day < 1 ? { ...scenery, sky: dim(scenery.sky, Math.sqrt(day), 0.5) } : scenery, time: this.subject?.time?.() ?? 0, quality: LIT_LEVELS[level]!, focus: look.blur ? this.focusOf(camera) : null, retro: this.subject?.retro ? { lines: this.subject.retro, smooth: settings.edges === 'smooth' } : null };
  }

  private focusOf(camera: THREE.PerspectiveCamera): number | null {
    const at = this.subject?.focus ? this.subject.focus() : this.target?.toArray();
    if (!at) return null;
    const ahead = new THREE.Vector3(...at).applyMatrix4(camera.matrixWorldInverse).z * -1;
    return ahead > 0 ? ahead * 2 ** this.settings.focus : null;
  }

  /** The scene's own effects, moved into the model's space. */
  private effects(): Pick<MeshView, 'particles' | 'lights'> {
    const now = this.subject?.effects?.(), mesh = this.mesh;
    if (!now || !mesh) return {};
    const { centre, scale } = mesh, { count } = now.particles, data = now.particles.data.slice(0, count * PARTICLE_FLOATS);
    for (let i = 0; i < data.length; i += PARTICLE_FLOATS) {
      for (let k = 0; k < 3; k++) {
        data[i + k] = (data[i + k]! - centre[k]!) * scale;
        data[i + 8 + k]! *= scale;
      }
      data[i + 3]! *= scale;
    }
    return {
      particles: { data, count },
      lights: now.lights.map((l) => ({ ...l, radius: l.radius * scale, position: [0, 1, 2].map((k) => (l.position[k]! - centre[k]!) * scale) as unknown as PointLight['position'] })),
    };
  }

  /** Move the camera along its line of sight until the model fills the picture; into a scene, to a place low down in it. */
  frame(camera: THREE.PerspectiveCamera, target: THREE.Vector3): void {
    this.update();
    if (!this.mesh || !this.subject) return;
    const opening = this.scenery && openingOf(this.subject.object, camera.fov);
    if (opening) {
      camera.position.copy(opening.position);
      target.copy(opening.target);
      camera.lookAt(target);
      camera.near = opening.position.distanceTo(target) / 100;
      camera.far = 10 / this.mesh.scale;
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld();
      return;
    }
    const c = cameraOf(camera), all = this.joined ? [this.mesh, { ...this.mesh, vertices: this.joined.whole.vertices }] : [this.mesh];
    const d = Math.max(...all.map((m) => framing(m, c.right, c.up, c.forward, c.half)));
    target.set(...this.mesh.centre);
    camera.position.copy(target).addScaledVector(new THREE.Vector3(...c.forward), -d);
    camera.near = d / 1000;
    camera.far = d * 100;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
  }

  /** Read the model again if it has changed. */
  update(): void {
    if (!this.subject || !(this.stale || this.subject.moving?.())) return;
    this.stale = false;
    const rule = this.subject.rule ?? asLinear, { materials } = this.subject, nodes: THREE.Object3D[] = [];
    const input = collect(this.subject.object, rule, materials, (o) => o.userData.still !== undefined && nodes.push(o) > 0);
    const whole = this.standing(nodes, input, (o) => collect(o, rule, materials));
    this.mesh = buildLitMesh({ ...input, frame: this.held }, whole ? { base: whole.base, lowest: whole.lowest } : {});
    if (this.scenery) this.held ??= this.mesh;
    this.lit.setMesh(this.mesh, whole);
    this.three.resetState();
    this.changes++;
  }

  /** The blocks that stand still, built where they are new. */
  private standing(nodes: readonly THREE.Object3D[], moving: MeshInput, read: (o: THREE.Object3D) => MeshInput): StillWhole | null {
    if (!nodes.length) return (this.joined = null);
    if (!this.held) {
      const { centre, scale } = frameOf([moving, ...nodes.map(read)]), radius = this.scenery?.radius;
      this.held = { centre, scale: radius ? 1 / radius : scale };
    }
    const due = nodes.filter((o) => {
      const b = this.blocks.get(o);
      return !b || b.still !== o.userData.still || b.sea !== moving.sea || !b.at.equals(o.matrixWorld);
    });
    // A few new ones are built over the next pictures, and shown together: until then the old ones stand.
    const gradual = this.joined !== null && this.subject!.moving?.() === true && due.length < nodes.length * MOST_DUE && ++this.waited < MOST_WAIT;
    let left = PER_PICTURE, built = 0;
    for (const o of due) {
      if (gradual && left <= 0) break;
      const block = buildStill({ ...read(o), sea: moving.sea, frame: this.held });
      this.blocks.set(o, { still: o.userData.still, sea: moving.sea, at: o.matrixWorld.clone(), block });
      left -= Math.max(1, block.mesh.report.triangles);
      built++;
    }
    if (built < due.length) return this.joined!.whole;
    this.waited = 0;
    const blocks = nodes.map((o) => this.blocks.get(o)!.block);
    if (this.joined?.blocks.length !== blocks.length || blocks.some((b, i) => b !== this.joined!.blocks[i])) this.joined = { blocks, whole: joinStill(blocks) };
    return this.joined.whole;
  }

  render(_scene: THREE.Scene, camera: THREE.PerspectiveCamera): void {
    this.lit.collectTimes();
    if (!this.subject) return;
    this.update();
    camera.updateMatrixWorld();
    const { width, height } = this.three.domElement;
    const now = performance.now();
    const showing = `${width}x${height} ${this.changes} ${camera.projectionMatrix.elements.join()}`;
    if (showing !== this.shown || this.moved(camera)) {
      if (this.shown && now - this.changedAt < 100 && !this.lit.timed) this.governor.interval(now - this.changedAt);
      this.shown = showing;
      this.shownCamera = [...camera.matrixWorld.elements];
      this.changedAt = now;
      this.resting = false;
    } else if (this.resting) {
      this.refine();
      return;
    } else if (now - this.changedAt < REST) return;
    else this.resting = true;
    const { quality } = this.settings;
    const level = quality === 'auto' ? (this.resting ? Math.max(0, this.governor.level - 2) : this.governor.level) : LIT_CHOICES[quality];
    this.lit.onGpuTime = this.resting ? null : (ms) => this.governor.gpuTime(ms);
    const view = this.view(camera, level);
    this.draw(view);
    this.making = this.resting && view.focus ? { view: { ...view, quality: LIT_LEVELS[1]! }, done: 0 } : null;
  }

  /** One more view through the lens of a picture that stands still; after the last their average takes its place. */
  private refine(): void {
    const { making } = this;
    if (!making) return;
    this.lit.render({ ...making.view, still: { index: making.done++, of: LENS_POINTS } });
    this.three.resetState();
    if (making.done < LENS_POINTS) return;
    this.making = null;
    this.draws++;
  }

  /** Whether a better still picture is on its way. */
  get refining(): boolean {
    return this.making !== null;
  }

  /** Whether the camera is elsewhere by an amount that can be seen: the controls' damping creeps on long after. */
  private moved(camera: THREE.PerspectiveCamera): boolean {
    const m = camera.matrixWorld.elements, { mesh, shownCamera: old } = this;
    const near = mesh ? Math.max(1e-3 / mesh.scale, Math.hypot(...[0, 1, 2].map((k) => m[12 + k]! - mesh.centre[k]!))) : 1;
    return m.some((v, i) => !(Math.abs(v - old[i]!) <= (i < 12 ? 5e-5 : 5e-5 * near)));
  }

  draw(view: MeshView): void {
    this.lit.render(view);
    this.three.resetState();
    this.draws++;
  }

  /** Checks only: raw values at the pixel centres. */
  debug(view: MeshView, w: number, h: number, show: number): Float32Array {
    this.update();
    const out = this.lit.debug(view, w, h, show);
    this.three.resetState();
    return out;
  }

  dispose(): void {
    this.lit.dispose();
    this.three.resetState();
  }
}

/** Less light, and by `blue` the more of it blue. */
const dim = (c: readonly [number, number, number], by: number, blue: number): [number, number, number] =>
  [c[0] * by * (1 - 0.45 * blue * (1 - by)), c[1] * by * (1 - 0.25 * blue * (1 - by)), c[2] * by];

const unit = (v: readonly [number, number, number]): [number, number, number] => {
  const l = Math.hypot(...v);
  return [v[0] / l, v[1] / l, v[2] / l];
};
