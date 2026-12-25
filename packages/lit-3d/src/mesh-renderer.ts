/**
 * Lit mode for a triangle mesh: the front end to the shared passes (passes.ts).
 *
 * This rasterises the model with a depth test into the same
 * part-number images. Everything stands in the model's space (mesh-geometry.ts), so while the camera goes
 * round nothing is uploaded again and the caster tree is built once.
 */
import { buildTree, refitTree, type CasterTree } from './bvh.js';
import { DataTexture, LitPasses, program, type LitLook, type LitScene, type Program, type Uniforms } from './passes.js';
import { LIT_LEVELS, type LitQuality, type Retro } from './quality.js';
import { MESH_FS, MESH_VS, SOFT_PER_ROW, SOFT_TEXELS } from './shaders.js';
import { PART_TEXELS, toLinear } from './parts.js';
import { MESH_FLOATS, turnCards, type LitMesh } from './mesh-geometry.js';
import { NO_PARTICLES, farthestFirst, type ParticleCloud } from './particles.js';
import type { StillWhole } from './still.js';
import type { PointLight } from './types.js';
import { lensPoint } from './lens.js';

type Vec3 = readonly [number, number, number];

/** A perspective camera, in the file's coordinates. */
export interface MeshCamera {
  eye: Vec3;
  right: Vec3;
  up: Vec3;
  forward: Vec3;
  /** Half the picture's width and height at depth 1, and how far its middle is off the forward axis there. */
  half: readonly [number, number];
  shift: readonly [number, number];
}

export type Floor = 'off' | 'ground' | 'water';

export interface MeshView {
  camera: MeshCamera;
  look: LitLook;
  /** Towards the sun, in the model's axes. */
  sun: Vec3;
  floor: Floor;
  /** Instead of the neutral backdrop and the floor of `floor`: a scene's own flat sky, and its sea; sRGB. */
  scenery?: { sky: Vec3; sea: Vec3 } | null;
  /** Instead of the backdrop: a picture over the whole view, sRGB, top row first. Its pixels stay square and sharp. */
  picture?: { data: Uint8Array | Uint8ClampedArray; width: number; height: number } | null;
  /** Smoke, flame and sparks, and the lights they and engines are, in the model's space. */
  particles?: ParticleCloud | null;
  lights?: readonly PointLight[];
  quality: LitQuality;
  /** Distance from the eye, along the view, of what is in focus, in the file's units; without it everything is. */
  focus?: number | null;
  /** One picture of `of`, from one place on the lens: nothing is shown until the last, and then their average. */
  still?: { index: number; of: number } | null;
  /** How far such a view was turned to keep its focus, which the stars are put back by. */
  aside?: readonly [number, number];
  /** At an old machine's resolution instead of the canvas's; `quality` is then not used. */
  retro?: Retro | null;
  /** Seconds, for the waves. */
  time?: number;
  /** One sample at the pixel centre: for checks, and retro pictures with hard edges. */
  centre?: boolean;
  /** Checks only: moves the shadow rays' pattern. */
  pattern?: number;
}

/** Of the model's radius: how far contact shading reaches (`LitLook.reach` is a share of view depth with a fixed camera). */
const REACH = 2.5;
/** Of the model's radius: the nearest depth drawn; the floor's gap under the model, and where it fades out. */
const NEAR = 1e-4;
const FLOOR_GAP = 2e-3;
/** How much nearer what moves is taken to be than what stands still, as a share of its depth: a blob of paint on the ground is seen. */
const OVER = 1e-5;
const FLOOR_FADE = [1.2, 3.8] as const;
/** In a scene, whose model is a whole landscape: contact shading's reach, how far the sea goes, and how much it mirrors. */
const SCENE_REACH = 0.05;
const SEA = 600;
const SEA_MIRROR = 0.75;
/** Of the model's radius: the longest wave, on a scene's sea and on a model's floor of water. */
const SEA_WAVE = 0.012;
const FLOOR_WAVE = 0.3;
/** Seconds the longest wave takes to pass. */
const WAVE_PERIOD = 3.2;
/** sRGB. Middling greys, so that neither a black hull nor a white one is lost against them. */
const BACKDROP = [[0.36, 0.41, 0.48], [0.6, 0.63, 0.66], [0.5, 0.51, 0.53]] as const;
/** Light from all round, over `DEFAULT_LOOK`: a room has more of it than space. */
const FILL = 1.8;
/** sRGB reflectances. */
const FLOORS = { off: [0, 0, 0], ground: [0.47, 0.48, 0.5], water: [0.09, 0.22, 0.3] } as const;

export class MeshRenderer extends LitPasses {
  private readonly vis: Program;
  private readonly vao: WebGLVertexArrayObject;
  private readonly buffer: WebGLBuffer;
  private readonly floorVao: WebGLVertexArrayObject;
  private readonly floorBuffer: WebGLBuffer;
  private readonly soft: DataTexture;
  private readonly stillVao: WebGLVertexArrayObject;
  private readonly stillBuffer: WebGLBuffer;
  private whole: StillWhole | null = null;
  private readonly picture: WebGLTexture;
  private mesh: LitMesh | null = null;
  private tree: CasterTree | null = null;
  private built = 0;
  private floor = '';
  /** Which ways the cards were last turned: seen, and casting. */
  private turned = '';
  private castTurned = '';
  private vertices: Float32Array | null = null;
  private table: Float32Array | null = null;
  private view: MeshView | null = null;
  private size: readonly [number, number] = [1, 1];

  constructor(gl: WebGL2RenderingContext) {
    super(gl, { defines: '#define MESH', ids: gl.R32UI, aux: gl.DEPTH_COMPONENT32F, attach: gl.DEPTH_ATTACHMENT });
    this.vis = program(gl, MESH_VS, MESH_FS, '#define MESH');
    this.soft = new DataTexture(gl, SOFT_PER_ROW * SOFT_TEXELS);
    this.stillVao = gl.createVertexArray()!;
    this.stillBuffer = gl.createBuffer()!;
    this.picture = gl.createTexture()!;
    this.vao = gl.createVertexArray()!;
    this.buffer = gl.createBuffer()!;
    this.floorVao = gl.createVertexArray()!;
    this.floorBuffer = gl.createBuffer()!;
    for (const [vao, buffer] of [[this.vao, this.buffer], [this.floorVao, this.floorBuffer], [this.stillVao, this.stillBuffer]] as const) {
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, MESH_FLOATS, gl.FLOAT, false, 0, 0);
    }
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  /** Take a model. One with the same triangles as the last, moved, keeps its tree. `still`: what it moves about in, whose `base` its numbers start after. */
  setMesh(mesh: LitMesh, still: StillWhole | null = null): void {
    const gl = this.gl;
    this.claim();
    if (still !== this.whole) {
      this.whole = still;
      this.keepTree(still);
      this.parts.keep(still?.table ?? null);
      this.soft.keep(still?.soft ?? null);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.stillBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, still?.vertices ?? new Float32Array(0), gl.STATIC_DRAW);
    }
    this.vertices = mesh.cards ? mesh.vertices.slice() : null;
    this.table = mesh.cards ? mesh.table.slice() : mesh.table;
    this.turned = this.castTurned = '';
    const t0 = performance.now();
    const last = this.tree;
    let refitted = false;
    if (last && this.mesh && sameFaces(this.mesh, mesh) && last.triCount * 9 === mesh.casters.length) {
      refitTree(last, mesh.casters, mesh.faces, mesh.casterParts);
      refitted = last.cost < this.built * 1.25;
    }
    if (!refitted) {
      this.tree = buildTree(mesh.casters, mesh.faces, mesh.casterParts);
      this.built = this.tree.cost;
    }
    this.stats.treeMs = performance.now() - t0;
    this.stats.refitted = refitted;
    this.mesh = mesh;
    this.uploadTree(this.tree!, new Float32Array(0));
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.STATIC_DRAW);
    const f = mesh.sea ? SEA : FLOOR_FADE[1], y = this.floorAt(), part = mesh.base.parts + mesh.parts - 1;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.floorBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-f, y, -f, part, -f, y, f, part, f, y, -f, part, f, y, f, part]), gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.activeTexture(gl.TEXTURE0);
    this.soft.upload(mesh.soft);
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.stats.parts = mesh.base.parts + mesh.parts;
    this.stats.instances = mesh.casters.length / 9;
    this.floor = '';
  }

  /** A sea is exactly where it is, so that what lies in it is drawn over it; a floor is just below. */
  private floorAt(): number {
    return this.mesh!.lowest - (this.mesh!.sea ? 0 : FLOOR_GAP);
  }

  /** Cards face the camera where they are seen, and the sun where they cast shadows: edge on they would cast none. */
  private setCards(view: MeshView): void {
    const { mesh, tree } = this;
    if (!mesh?.cards || !tree) return;
    const gl = this.gl, { right } = view.camera, across = Math.hypot(right[0], right[2]);
    const seen = across > 1e-6 ? ([right[0] / across, right[2] / across] as const) : ([1, 0] as const);
    if (seen.join() !== this.turned) {
      this.turned = seen.join();
      turnCards(mesh, seen, this.vertices, this.table, null);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
      gl.bufferData(gl.ARRAY_BUFFER, this.vertices, gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      this.floor = '';
    }
    const level = Math.hypot(view.sun[0], view.sun[2]);
    const cast = level > 1e-6 ? ([view.sun[2] / level, -view.sun[0] / level] as const) : ([1, 0] as const);
    if (cast.join() === this.castTurned) return;
    this.castTurned = cast.join();
    const casters = mesh.casters.slice();
    turnCards(mesh, cast, null, null, casters);
    refitTree(tree, casters, mesh.faces);
    this.uploadTree(tree, new Float32Array(0));
  }

  /** The floor's colour is in the table, with every other surface's. */
  private setFloor(view: MeshView): void {
    const colour = view.scenery?.sea ?? FLOORS[view.floor];
    if (this.floor === colour.join()) return;
    this.floor = colour.join();
    const table = this.table!, o = (this.mesh!.parts - 1) * PART_TEXELS * 4;
    for (let k = 0; k < 3; k++) table[o + 8 + k] = table[o + 12 + k] = toLinear(colour[k]!);
    table[o + 7] = this.floorAt();
    this.gl.activeTexture(this.gl.TEXTURE0);
    this.parts.upload(table);
  }

  private setPicture(view: MeshView): void {
    const gl = this.gl, p = view.picture;
    gl.activeTexture(gl.TEXTURE8);
    gl.bindTexture(gl.TEXTURE_2D, this.picture);
    const data = p ? new Uint8Array(p.data.buffer, p.data.byteOffset, p.data.byteLength) : new Uint8Array(4);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, p?.width ?? 1, p?.height ?? 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    for (const q of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, q, gl.LINEAR);
    for (const q of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, q, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  /** Draw into the whole of the canvas. */
  render(asked: MeshView): void {
    if (!this.mesh) return;
    const gl = this.gl, t0 = performance.now(), { retro } = asked;
    const view = onLens(retro && !retro.smooth ? { ...asked, centre: true } : asked);
    const quality = retro ? LIT_LEVELS[0]! : view.quality;
    const W = gl.drawingBufferWidth, H = gl.drawingBufferHeight;
    this.claim();
    this.startTimer();
    // Never more pixels than the canvas has.
    const scale = retro ? Math.min(1, retro.lines / H) : quality.scale;
    const w = Math.max(1, Math.round(W * scale)), h = Math.max(1, Math.round(H * scale));
    this.draw(view, w, h, quality.div);
    this.setParticles(view.particles?.count ? farthestFirst(view.particles, view.camera.forward) : NO_PARTICLES.data);
    this.light(this.scene(view), quality, [0, 0, W, H], view.pattern, !!retro);
    this.release();
    this.endTimer();
    this.stats.cpuMs = performance.now() - t0;
  }

  /** Checks only: raw floats at every pixel centre, top row first (see LIT_DEBUG). */
  debug(view: MeshView, w: number, h: number, show: number): Float32Array {
    this.claim();
    const v = { ...view, centre: true };
    this.draw(v, w, h, 1);
    return this.readBack(this.scene(v), w, h, show);
  }

  private scene(view: MeshView): LitScene {
    const [, h] = this.size, eye = this.eye(view.camera);
    return {
      sun: view.sun,
      lights: (view.lights ?? []).map((l) => ({ ...l, position: [l.position[0] - eye[0], l.position[1] - eye[1], l.position[2] - eye[2]] as const })), look: { ...view.look, reach: view.look.reach * (this.mesh!.sea ? SCENE_REACH : REACH), sky: times(view.look.sky, FILL), bounce: times(view.look.bounce, FILL) }, scale: [1, 1],
      pixel: (2 * view.camera.half[1]) / h, centre: view.centre,
      focus: (view.focus ?? 0) * this.mesh!.scale, share: view.focus ? view.still ?? null : null,
    };
  }

  /** The GL state three.js may have left in the way (the context is shared). */
  private claim(): void {
    const gl = this.gl;
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE);
    gl.colorMask(true, true, true, true);
    gl.depthMask(true);
    gl.frontFace(gl.CCW);
    gl.cullFace(gl.BACK);
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    for (const p of [gl.UNPACK_ROW_LENGTH, gl.UNPACK_SKIP_ROWS, gl.UNPACK_SKIP_PIXELS]) gl.pixelStorei(p, 0);
    for (let i = 0; i < 9; i++) gl.bindSampler(i, null);
  }

  private draw(view: MeshView, w: number, h: number, div: number): void {
    const gl = this.gl, mesh = this.mesh!, { camera } = view;
    this.view = view;
    this.size = [w, h];
    this.stats.width = w;
    this.stats.height = h;
    this.setCards(view);
    this.setFloor(view);
    this.setPicture(view);
    this.ensureTargets(w, h, div);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.targets!.vis.fbo);
    gl.clearBufferuiv(gl.COLOR, 0, [0, 0, 0, 0]);
    gl.clearBufferfv(gl.DEPTH, 0, [0]);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.GEQUAL);
    gl.enable(gl.SCISSOR_TEST);
    const { u } = this.vis;
    gl.useProgram(this.vis.p);
    this.bind(u.uParts, 1, this.parts.texture);
    gl.uniform2i(u.uVisSize!, w, h);
    gl.uniform2f(u.uScale!, 1, 1);
    this.bindCamera(u);
    gl.uniformMatrix4fv(u.uClip!, false, this.clip(camera));
    gl.uniform1f(u.uNear!, NEAR);
    gl.uniform1f(u.uOver!, 0);
    gl.uniform1f(u.uLift!, (6 * camera.half[1]) / h);
    // Points and lines are a pixel of the canvas or more, whatever the internal size.
    gl.uniform1f(u.uPoint!, Math.max(1, (2.5 * h) / 800));
    let calls = 0;
    for (let s = 0; s < (view.centre ? 1 : 4); s++) {
      const x = (s & 1) * w, y = (s >> 1) * h;
      const [dx, dy] = view.centre ? [0, 0] : SAMPLES[s]!;
      gl.viewport(x, y, w, h);
      gl.scissor(x, y, w, h);
      gl.uniform2f(u.uShift!, (-2 * dx) / w, (-2 * dy) / h);
      gl.uniform2f(u.uFrom!, dx - x, dy - y);
      if (view.floor !== 'off' || mesh.sea) {
        // From below there is no floor, or it would hide the model.
        gl.enable(gl.CULL_FACE);
        gl.bindVertexArray(this.floorVao);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        gl.disable(gl.CULL_FACE);
        calls++;
      }
      for (const [vao, counts, over] of [[this.stillVao, this.whole?.counts, 0], [this.vao, mesh.counts, this.whole ? OVER : 0]] as const) {
        if (!counts) continue;
        const { triangles, lines, points } = counts, after = triangles * 3;
        gl.bindVertexArray(vao);
        gl.uniform1f(u.uOver!, over);
        if (triangles) gl.drawArrays(gl.TRIANGLES, 0, after);
        if (lines) gl.drawArrays(gl.LINES, after, lines * 2);
        if (points) {
          const [x, y] = view.aside ?? [0, 0];
          gl.uniform2f(u.uStars!, x / camera.half[0], y / camera.half[1]);
          gl.drawArrays(gl.POINTS, after + lines * 2, points);
          gl.uniform2f(u.uStars!, 0, 0);
        }
        calls++;
      }
    }
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.DEPTH_TEST);
    this.stats.drawCalls = calls;
  }

  private eye(camera: MeshCamera): [number, number, number] {
    const { centre, scale } = this.mesh!;
    return [0, 1, 2].map((k) => (camera.eye[k]! - centre[k]!) * scale) as [number, number, number];
  }

  private bindCamera(u: Uniforms): void {
    const gl = this.gl, { camera } = this.view!, [w, h] = this.size;
    gl.uniformMatrix3fv(u.uAxes!, false, [...camera.right, ...camera.up, ...camera.forward]);
    gl.uniform3f(u.uEye!, ...this.eye(camera));
    const [hx, hy] = camera.half, [sx, sy] = camera.shift;
    // A picture position X has its ray at (2X/w − 1)·half + shift.
    gl.uniform4f(u.uCamera!, w / 2 - (sx * w) / (2 * hx), h / 2 + (sy * h) / (2 * hy), (2 * hx) / w, (2 * hy) / h);
  }

  /** Model space to clip space, by column. Nothing is too far; depth itself is the fragment shader's. */
  private clip(c: MeshCamera): Float32Array {
    const eye = this.eye(c), m = new Float32Array(16);
    const row = (r: number, v: readonly number[], off: number) => {
      for (let k = 0; k < 3; k++) m[k * 4 + r] = v[k]!;
      m[12 + r] = off - (v[0]! * eye[0] + v[1]! * eye[1] + v[2]! * eye[2]);
    };
    const mix = (axis: Vec3, half: number, shift: number) => axis.map((v, k) => (v - shift * c.forward[k]!) / half);
    row(0, mix(c.right, c.half[0], c.shift[0]), 0);
    row(1, mix(c.up, c.half[1], c.shift[1]), 0);
    row(2, c.forward, -2 * NEAR);
    row(3, c.forward, 0);
    return m;
  }

  protected override bindMore(u: Uniforms): void {
    const gl = this.gl, view = this.view!;
    this.bindCamera(u);
    if (u.uClip) gl.uniformMatrix4fv(u.uClip, false, this.clip(view.camera));
    this.bind(u.uSoft, 7, this.soft.texture);
    if (u.uPicture) {
      this.bind(u.uPicture, 8, this.picture);
      gl.uniform1i(u.uHasPicture!, view.picture ? 1 : 0);
    }
    const s = view.scenery;
    // A scene's sky is flat, like the game's, to the horizon; its sea goes on until that is reached.
    if (u.uBackdrop) gl.uniform3fv(u.uBackdrop, (s ? [s.sky, s.sky, s.sky] : BACKDROP).flat().map(toLinear));
    if (u.uFloor) gl.uniform3f(u.uFloor, s ? SEA * 0.98 : FLOOR_FADE[0], s ? SEA : FLOOR_FADE[1], (s ? SEA_MIRROR : view.floor === 'water' ? 1 : 0) * view.look.mirror);
    if (u.uWaves) gl.uniform3f(u.uWaves, s ? SEA_WAVE : FLOOR_WAVE, s || view.floor === 'water' ? view.look.waves : 0, ((view.time ?? 0) * 2 * Math.PI) / WAVE_PERIOD);
    if (u.uFloorAt) gl.uniform2f(u.uFloorAt, 0, 0);
  }

  protected override release(): void {
    const gl = this.gl;
    for (const unit of [gl.TEXTURE8, gl.TEXTURE7]) {
      gl.activeTexture(unit);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    super.release();
  }

  override dispose(): void {
    super.dispose();
    const gl = this.gl;
    this.soft.dispose();
    gl.deleteTexture(this.picture);
    for (const b of [this.buffer, this.floorBuffer, this.stillBuffer]) gl.deleteBuffer(b);
    for (const v of [this.vao, this.floorVao, this.stillVao]) gl.deleteVertexArray(v);
    gl.deleteProgram(this.vis.p);
    this.mesh = this.tree = this.vertices = this.table = null;
  }
}

/**
 * The view from its place on the lens, turned so that what is in focus stays where it is. Each picture is still
 * blurred by the gap to the next place: the average then has no steps.
 */
function onLens(view: MeshView): MeshView {
  const { still, focus, camera, look } = view;
  if (!still || !focus || !look.blur) return view;
  const size = look.blur * focus * 2 * camera.half[1], [x, y] = lensPoint(still.index, still.of, look.aperture).map((v) => v * size) as [number, number];
  return {
    ...view, aside: [-x / focus, -y / focus], pattern: still.index, look: { ...look, blur: look.blur / Math.sqrt(still.of) },
    camera: { ...camera, eye: [0, 1, 2].map((k) => camera.eye[k]! + camera.right[k]! * x + camera.up[k]! * y) as unknown as Vec3, shift: [camera.shift[0] - x / focus, camera.shift[1] - y / focus] },
  };
}

const times = (v: Vec3, k: number): Vec3 => [v[0] * k, v[1] * k, v[2] * k];

/** `sampleOffset` of the shaders. */
const SAMPLES = [[-0.125, 0.375], [0.375, 0.125], [-0.375, -0.125], [0.125, -0.375]] as const;

function sameFaces(a: LitMesh, b: LitMesh): boolean {
  return a.faces.length === b.faces.length && a.faces.every((f, i) => f === b.faces[i]);
}
