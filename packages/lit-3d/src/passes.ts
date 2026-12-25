/**
 * Lit mode: the passes that light a picture of part numbers. What makes that picture, and the tables behind
 * it, is the front end, a subclass of `LitPasses`: mesh-renderer.ts draws a triangle mesh with a depth
 * test. A host may bring its own (Frontier's intro draws a painter's list).
 *
 * The passes read part numbers (four samples a pixel, as four images side by side), the surface
 * table (parts.ts), the caster tree (bvh.ts) and the camera.
 */
import type { PointLight, Vec3 } from './types.js';
import { NODE_FLOATS, TRI_FLOATS, type CasterTree } from './bvh.js';
import type { LitQuality } from './quality.js';
import {
  DEBUG_FS, FILTER_FS, FINISH_FS, FULL_VS, GLOW_DOWN_FS, GLOW_FIRST_FS, GLOW_UP_FS, MAX_LIGHTS, MAX_SPHERES, NODES_PER_ROW, SHADE_FS,
  TRACE_FS, TRIS_PER_ROW,
} from './shaders.js';
import { PARTS_PER_ROW, PART_TEXELS, toLinear } from './parts.js';
import { NO_PARTICLES, PARTICLE_FLOATS, PARTICLE_FS, PARTICLE_VS } from './particles.js';
import { treeAfter, type StillWhole } from './still.js';
import { APERTURES, COPY_FS, LENS_FILL_FS, LEAST_CAP, LENS_FS, MOST_BLUR, NEARNESS_FS, TILES_FS, type Aperture } from './lens.js';

/** What the scene looks like: the only taste in the renderer is here and in the shaders' two curves. */
export interface LitLook {
  /** Light of the sun, linear RGB: 1 shows a white wall square to it as white. */
  sun: readonly [number, number, number];
  /** Ambient light from the sunward side (the sky), and from the other (light off the ground). */
  sky: readonly [number, number, number];
  bounce: readonly [number, number, number];
  /** Tangent of the sun's angular radius: how soft its shadows are. */
  sunSize: number;
  /** Ambient occlusion distance as a share of view depth. */
  reach: number;
  /** Strength of point lights: the light on a surface touching one, against its colour. */
  lights: number;
  /** Extra light of glowing parts over their shown colour, and how much of it spreads. */
  glow: number;
  spread: number;
  /** Brightness of halos (engine glows, fireballs) and their size over the game's discs. */
  halo: number;
  haloSize: number;
  /** Share of a light its shadows take (0: no shadows). */
  shadow: number;
  /** Strength of ambient occlusion (0: none, 1: as traced, on fill light alone; more: on all light). */
  occlusion: number;
  /** Strength of highlights. */
  highlight: number;
  /** Mesh front end, water: height of its waves (0: flat), and how much it mirrors. */
  waves: number;
  mirror: number;
  /** On everything in the view, before the tone curve. */
  exposure: number;
  planet: PlanetShading;
  /** Depth of field, where the front end says what is in focus: radius of the disc of a point infinitely far away, as a share of the picture's height (0: none). */
  blur: number;
  aperture: Aperture;
}

/** How planets go from day to night: the game's three hard edges, one, or a smooth fade. */
export type PlanetShading = 'bands' | 'hard' | 'smooth';
const PLANET_MODES: readonly PlanetShading[] = ['smooth', 'hard', 'bands'];
/** Banded planets: day and night sides over the game's own colours, at the default light. */
const PLANET_DAY = 1.1;
const PLANET_NIGHT = 0.8;

export const DEFAULT_LOOK: LitLook = {
  sun: [1.3, 1.22, 1.08],
  sky: [0.15, 0.18, 0.25],
  bounce: [0.055, 0.055, 0.07],
  sunSize: 0.012,
  reach: 0.12,
  lights: 2.2,
  glow: 0.5,
  spread: 0.22,
  halo: 1.8,
  haloSize: 1.15,
  shadow: 1,
  occlusion: 1,
  highlight: 1,
  waves: 1,
  mirror: 1,
  exposure: 1,
  planet: 'bands',
  blur: 0,
  aperture: 'round',
};

export interface LitStats {
  parts: number;
  instances: number;
  drawCalls: number;
  particles: number;
  triangles: number;
  nodes: number;
  /** ms on the CPU: the caster tree (built or refitted), and everything. */
  treeMs: number;
  refitted: boolean;
  cpuMs: number;
  /** Internal size of the view. */
  width: number;
  height: number;
}

/** What the debug pass can show (see DEBUG_FS). */
export const LIT_DEBUG = { part: 0, shown: 1, position: 2, normal: 3, shadow: 4, mean: 5, band: 6 } as const;

/** Ray start offset, in pixel widths at the surface. */
const BIAS_PIXELS = 0.5;
const GLOW_LEVELS = 6;

export type Uniforms = Record<string, WebGLUniformLocation | null>;
export interface Program {
  p: WebGLProgram;
  u: Uniforms;
}

export interface Target {
  fbo: WebGLFramebuffer;
  textures: WebGLTexture[];
  w: number;
  h: number;
}

/** A float texture rewritten every frame, but for the rows it is told to keep. */
export class DataTexture {
  readonly texture: WebGLTexture;
  private rows = 0;
  private staging = new Float32Array(0);
  private kept: Float32Array | null = null;
  private keptStale = false;
  private readonly gl: WebGL2RenderingContext;
  private readonly width: number;

  constructor(gl: WebGL2RenderingContext, width: number) {
    this.gl = gl;
    this.width = width;
    this.texture = gl.createTexture()!;
  }

  /** Full rows that stay as they are, at the head; what is uploaded goes after them. */
  keep(data: Float32Array | null): void {
    this.kept = data?.length ? data : null;
    this.keptStale = true;
  }

  upload(data: Float32Array): void {
    const gl = this.gl;
    const rowFloats = this.width * 4;
    const first = (this.kept?.length ?? 0) / rowFloats, rows = Math.max(1, Math.ceil(data.length / rowFloats));
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    if (rows * rowFloats > this.staging.length) this.staging = new Float32Array(Math.max(rows * rowFloats, this.staging.length * 2));
    if (first + rows > this.rows) {
      this.rows = Math.max(first + rows, Math.min(this.rows * 2, MOST_ROWS));
      this.keptStale = true;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, this.width, this.rows, 0, gl.RGBA, gl.FLOAT, null);
      nearest(gl);
    }
    if (this.kept && this.keptStale) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.width, first, gl.RGBA, gl.FLOAT, this.kept);
    this.keptStale = false;
    this.staging.set(data);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, first, this.width, rows, gl.RGBA, gl.FLOAT, this.staging);
  }

  dispose(): void {
    this.gl.deleteTexture(this.texture);
  }
}

/** As tall as a texture may be anywhere. */
const MOST_ROWS = 2048;

function nearest(gl: WebGL2RenderingContext, filter: number = gl.NEAREST): void {
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
}

/** Why this context cannot run lit mode, or null if it can. */
export function litUnsupported(gl: WebGL2RenderingContext): string | null {
  if (!gl.getExtension('EXT_color_buffer_float')) return 'this browser cannot draw to float buffers (EXT_color_buffer_float)';
  return null;
}

/** What the passes need to know of a frame besides the part numbers. */
export interface LitScene {
  sun: Vec3;
  lights: readonly PointLight[];
  look: LitLook;
  /** Internal pixels per unit of the front end's picture coordinates, each way. */
  scale: readonly [number, number];
  /** Width of a pixel at depth 1. */
  pixel: number;
  centre?: boolean;
  /** Depth that is in focus; without it everything is. */
  focus?: number;
  /** One of `of` pictures whose average is shown, after the last. */
  share?: { index: number; of: number } | null;
}

/** What a front end's shaders and buffers differ in. */
export interface LitFlavour {
  /** GLSL put before every shared shader. */
  defines: string;
  /** Format of part numbers and of surface groups. */
  ids: number;
  /** Format of the visibility pass's depth or stencil buffer, and where it attaches. */
  aux: number;
  attach: number;
}

export abstract class LitPasses {
  protected readonly gl: WebGL2RenderingContext;
  private readonly flavour: LitFlavour;
  private readonly trace: Program;
  private readonly filter: Program;
  private readonly shade: Program;
  private readonly glowFirst: Program;
  private readonly glowDown: Program;
  private readonly glowUp: Program;
  private readonly finish: Program;
  protected debugProgram: Program | null = null;
  protected readonly emptyVao: WebGLVertexArrayObject;
  protected readonly parts: DataTexture;
  private readonly nodes: DataTexture;
  private readonly tris: DataTexture;
  private readonly spheres: DataTexture;
  protected targets: { key: string; vis: Target; aux: WebGLRenderbuffer; trace: Target; filtered: Target; image: Target; glow: Target[] } | null = null;
  private lens: { key: string; nearness: Target; tiles: Target; spread: Target; filled: Target } | null = null;
  private lensPrograms: Record<'nearness' | 'tiles' | 'spread' | 'fill', Program> | null = null;
  private sum: Target | null = null;
  private copy: Program | null = null;
  private still: StillWhole | null = null;
  private nodeCount = 0;
  private sphereCount = 0;
  private readonly timer: { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null;
  private queries: WebGLQuery[] = [];
  private querying = false;
  /** Called with a frame's GPU time in ms, a few frames later, where the browser can measure it. */
  onGpuTime: ((ms: number) => void) | null = null;
  readonly stats: LitStats = { parts: 0, instances: 0, drawCalls: 0, particles: 0, triangles: 0, nodes: 0, treeMs: 0, refitted: false, cpuMs: 0, width: 0, height: 0 };

  constructor(gl: WebGL2RenderingContext, flavour: LitFlavour) {
    this.gl = gl;
    this.flavour = flavour;
    const why = litUnsupported(gl);
    if (why) throw new Error(why);
    const make = (fs: string) => program(gl, FULL_VS, fs, flavour.defines);
    this.trace = make(TRACE_FS);
    this.filter = make(FILTER_FS);
    this.shade = make(SHADE_FS);
    this.glowFirst = make(GLOW_FIRST_FS);
    this.glowDown = make(GLOW_DOWN_FS);
    this.glowUp = make(GLOW_UP_FS);
    this.finish = make(FINISH_FS);
    this.emptyVao = gl.createVertexArray()!;
    this.parts = new DataTexture(gl, PARTS_PER_ROW * PART_TEXELS);
    this.nodes = new DataTexture(gl, NODES_PER_ROW * (NODE_FLOATS / 4));
    this.tris = new DataTexture(gl, TRIS_PER_ROW * (TRI_FLOATS / 4));
    this.spheres = new DataTexture(gl, MAX_SPHERES);
    this.timer = gl.getExtension('EXT_disjoint_timer_query_webgl2') as typeof this.timer;
  }

  /** The front end's own uniforms, for each program that reads parts. */
  protected bindMore(u: Uniforms): void {
    void u;
  }
  /** Light added to the shaded image before the glow. */
  protected addLight(image: Target): void {
    void image;
  }

  /** What is laid over the shaded image before the glow, furthest first (`farthestFirst`); in the space of the front end's camera, or the model's. */
  private cloud: Float32Array = NO_PARTICLES.data;
  private cloudVao: WebGLVertexArrayObject | null = null;
  private cloudBuffer: WebGLBuffer | null = null;
  private cloudProgram: Program | null = null;
  protected setParticles(sorted: Float32Array): void {
    this.cloud = sorted;
  }

  /** `nearness`: only how near they are, into the image of that. */
  private drawParticles(scene: LitScene, image: Target, nearness = false): void {
    const count = this.cloud.length / PARTICLE_FLOATS;
    this.stats.particles = count;
    if (!count) return;
    const gl = this.gl, { look } = scene;
    // Made when first wanted: most models have none.
    this.cloudProgram ??= program(gl, PARTICLE_VS, PARTICLE_FS, this.flavour.defines);
    if (!this.cloudVao) {
      this.cloudVao = gl.createVertexArray()!;
      this.cloudBuffer = gl.createBuffer()!;
      gl.bindVertexArray(this.cloudVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.cloudBuffer);
      for (let i = 0; i < PARTICLE_FLOATS / 4; i++) {
        gl.enableVertexAttribArray(i);
        gl.vertexAttribPointer(i, 4, gl.FLOAT, false, PARTICLE_FLOATS * 4, i * 16);
        gl.vertexAttribDivisor(i, 1);
      }
    }
    gl.bindVertexArray(this.cloudVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.cloudBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.cloud, gl.STREAM_DRAW);
    const { u } = this.cloudProgram;
    this.use(this.cloudProgram, image);
    this.bindScene(u, scene);
    gl.uniform3f(u.uSunColour!, ...look.sun);
    gl.uniform3f(u.uSky!, ...look.sky);
    gl.uniform3f(u.uBounce!, ...look.bounce);
    gl.uniform1f(u.uShadow!, look.shadow);
    gl.uniform1f(u.uPixel!, scene.pixel);
    gl.uniform1i(u.uNearnessOnly!, nearness ? 1 : 0);
    gl.enable(gl.BLEND);
    if (nearness) {
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
      gl.disable(gl.BLEND);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      return;
    }
    // Light goes over what is hidden. How much of a pixel's light glows is kept apart, in alpha, and only grows.
    gl.colorMask(true, true, true, false);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform1i(u.uGlowOnly!, 0);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    gl.colorMask(false, false, false, true);
    gl.blendEquation(gl.MAX);
    gl.uniform1i(u.uGlowOnly!, 1);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    gl.blendEquation(gl.FUNC_ADD);
    gl.colorMask(true, true, true, true);
    gl.disable(gl.BLEND);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  /** What stands still, for the trees uploaded from now on. */
  protected keepTree(still: StillWhole | null): void {
    this.still = still;
    this.nodes.keep(still?.nodes ?? null);
    this.tris.keep(still?.tris ?? null);
  }

  protected uploadTree(tree: CasterTree, spheres: Float32Array): void {
    const { nodes, nodeCount } = this.still ? treeAfter(tree, this.still) : tree;
    this.nodes.upload(nodes);
    this.tris.upload(tree.tris);
    this.spheres.upload(spheres.subarray(0, MAX_SPHERES * 4));
    this.nodeCount = nodeCount;
    this.sphereCount = Math.min(MAX_SPHERES, Math.floor(spheres.length / 4));
    this.stats.triangles = tree.triCount + (this.still?.triCount ?? 0);
    this.stats.nodes = nodeCount;
  }

  /** Light the part numbers and put the picture on the canvas, in the rectangle `view` of it; `pixels`: as square pixels. */
  protected light(scene: LitScene, quality: LitQuality, view: readonly [x: number, y: number, w: number, h: number], pattern = 0, pixels = false): void {
    const gl = this.gl;
    const { look } = scene;
    const T = this.targets!;
    gl.bindVertexArray(this.emptyVao);
    // 2. Trace.
    this.use(this.trace, T.trace);
    this.bindScene(this.trace.u, scene);
    gl.uniform1i(this.trace.u.uDiv!, quality.div);
    const [sunRays, skyRays, lightRays] = quality.rays;
    gl.uniform3i(this.trace.u.uRays!, look.shadow ? sunRays : 0, look.occlusion ? skyRays : 0, look.shadow ? lightRays : 0);
    gl.uniform1i(this.trace.u.uPattern!, pattern);
    gl.uniform1f(this.trace.u.uReach!, look.reach);
    this.fullscreen();
    // 3. Filter.
    this.use(this.filter, T.filtered);
    this.bind(this.filter.u.uTrace, 0, T.trace.textures[0]!);
    this.bind(this.filter.u.uGroups, 1, T.trace.textures[1]!);
    this.fullscreen();
    // 4. Shade.
    this.use(this.shade, T.image);
    this.bindScene(this.shade.u, scene);
    this.bind(this.shade.u.uFiltered, 5, T.filtered.textures[0]!);
    this.bind(this.shade.u.uGroups, 6, T.trace.textures[1]!);
    gl.uniform1i(this.shade.u.uDiv!, quality.div);
    gl.uniform3f(this.shade.u.uSunColour!, ...look.sun);
    gl.uniform3f(this.shade.u.uSky!, ...look.sky);
    gl.uniform3f(this.shade.u.uBounce!, ...look.bounce);
    gl.uniform1f(this.shade.u.uGlow!, look.glow);
    gl.uniform1f(this.shade.u.uShadow!, look.shadow);
    gl.uniform1f(this.shade.u.uOcclusion!, look.occlusion);
    gl.uniform1f(this.shade.u.uHighlight!, look.highlight);
    const day = PLANET_DAY / DEFAULT_LOOK.sun[1];
    gl.uniform4f(this.shade.u.uPlanetLight!, look.sun[0] * day, look.sun[1] * day, look.sun[2] * day, (PLANET_NIGHT * look.sky[1]) / DEFAULT_LOOK.sky[1]);
    this.fullscreen();
    // 5. What the front end adds (the intro's halos).
    this.addLight(T.image);
    this.drawParticles(scene, T.image);
    gl.bindVertexArray(this.emptyVao);
    let image = look.blur > 0 && scene.focus ? this.throughLens(scene, quality) : T.image;
    if (scene.share) {
      image = this.average(image, scene.share);
      if (scene.share.index < scene.share.of - 1) return;
    }
    // 6. Glow: down the pyramid, then back up, each size laid over the next.
    T.glow.forEach((to, i) => {
      const p = i === 0 ? this.glowFirst : this.glowDown;
      this.use(p, to);
      this.bind(p.u.uImage, 0, (i === 0 ? image : T.glow[i - 1]!).textures[0]!);
      if (i > 0) gl.uniform2f(p.u.uSize!, to.w, to.h);
      this.fullscreen();
    });
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    for (let i = T.glow.length - 2; i >= 0; i--) {
      const to = T.glow[i]!;
      this.use(this.glowUp, to);
      this.bind(this.glowUp.u.uImage, 0, T.glow[i + 1]!.textures[0]!);
      gl.uniform2f(this.glowUp.u.uSize!, to.w, to.h);
      gl.uniform1f(this.glowUp.u.uSpread!, 0.6);
      this.fullscreen();
    }
    gl.disable(gl.BLEND);
    // 7. Finish, onto the canvas.
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.viewport(...view);
    gl.useProgram(this.finish.p);
    this.bind(this.finish.u.uImage, 0, image.textures[0]!);
    this.bind(this.finish.u.uGlowImage, 1, T.glow[0]!.textures[0]!);
    gl.uniform4f(this.finish.u.uView!, ...view);
    gl.uniform1f(this.finish.u.uGlowAmount!, look.spread);
    gl.uniform1f(this.finish.u.uExposure!, look.exposure);
    gl.uniform1i(this.finish.u.uPixels!, pixels ? 1 : 0);
    this.fullscreen();
  }

  /** The picture with depth of field (lens.ts). */
  private throughLens(scene: LitScene, quality: LitQuality): Target {
    const gl = this.gl, image = this.targets!.image, { w, h } = image, blur = scene.look.blur * h, most = Math.max(blur * LEAST_CAP, Math.min(h * MOST_BLUR, blur * 8)), tile = Math.max(4, Math.ceil(most));
    const make = (fs: string) => program(gl, FULL_VS, fs, this.flavour.defines);
    this.lensPrograms ??= { nearness: make(NEARNESS_FS), tiles: make(TILES_FS), spread: make(LENS_FS), fill: make(LENS_FILL_FS) };
    const key = `${w}x${h}/${tile}`;
    if (this.lens?.key !== key) {
      this.freeLens();
      this.lens = {
        key,
        nearness: target(gl, w, h, [gl.R16F]),
        tiles: target(gl, Math.ceil(w / tile), Math.ceil(h / tile), [gl.R16F]),
        spread: target(gl, w, h, [gl.RGBA16F, gl.R16F]),
        filled: target(gl, w, h, [gl.RGBA16F], gl.LINEAR),
      };
    }
    const { nearness, tiles, spread, filled } = this.lens, P = this.lensPrograms;
    this.use(P.nearness, nearness);
    this.bindScene(P.nearness.u, scene);
    gl.uniform1f(P.nearness.u.uInFocus!, scene.focus!);
    this.fullscreen();
    this.drawParticles(scene, nearness, true);
    gl.bindVertexArray(this.emptyVao);
    const discs = (u: Uniforms) => {
      this.bind(u.uNearness, 2, nearness.textures[0]!);
      gl.uniform3f(u.uLens!, blur, scene.focus!, most);
      gl.uniform1i(u.uTile!, tile);
    };
    this.use(P.tiles, tiles);
    discs(P.tiles.u);
    this.fullscreen();
    this.use(P.spread, spread);
    discs(P.spread.u);
    this.bind(P.spread.u.uImage, 0, image.textures[0]!);
    this.bind(P.spread.u.uTiles, 1, tiles.textures[0]!);
    gl.uniform1i(P.spread.u.uMost!, quality.rays[0] >= 4 ? 192 : quality.scale === 1 ? 96 : 48);
    gl.uniform1i(P.spread.u.uAperture!, APERTURES.indexOf(scene.look.aperture));
    this.fullscreen();
    this.use(P.fill, filled);
    this.bind(P.fill.u.uImage, 0, spread.textures[0]!);
    this.bind(P.fill.u.uGaps, 1, spread.textures[1]!);
    this.fullscreen();
    return filled;
  }

  /** The average of the pictures so far with this one. */
  private average(image: Target, { index }: { index: number }): Target {
    const gl = this.gl;
    if (this.sum?.w !== image.w || this.sum.h !== image.h) {
      if (this.sum) freeTarget(gl, this.sum);
      this.sum = target(gl, image.w, image.h, [gl.RGBA16F], gl.LINEAR);
    }
    this.copy ??= program(gl, FULL_VS, COPY_FS, this.flavour.defines);
    this.use(this.copy, this.sum);
    this.bind(this.copy.u.uImage, 0, image.textures[0]!);
    gl.enable(gl.BLEND);
    gl.blendColor(0, 0, 0, 1 / (index + 1));
    gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
    this.fullscreen();
    gl.disable(gl.BLEND);
    return this.sum;
  }

  private freeLens(): void {
    if (this.lens) for (const t of [this.lens.nearness, this.lens.tiles, this.lens.spread, this.lens.filled]) freeTarget(this.gl, t);
    this.lens = null;
  }

  protected bindScene(u: Uniforms, scene: LitScene): void {
    const gl = this.gl;
    const { look } = scene;
    const w = this.targets!.vis.w >> 1, h = this.targets!.vis.h >> 1;
    this.bind(u.uVis, 0, this.targets!.vis.textures[0]!);
    this.bind(u.uParts, 1, this.parts.texture);
    this.bind(u.uNodes, 2, this.nodes.texture);
    this.bind(u.uTris, 3, this.tris.texture);
    this.bind(u.uSpheres, 4, this.spheres.texture);
    gl.uniform1i(u.uNodeCount!, this.nodeCount);
    gl.uniform1i(u.uSphereCount!, this.sphereCount);
    gl.uniform1i(u.uCentre!, scene.centre ? 1 : 0);
    gl.uniform2i(u.uVisSize!, w, h);
    gl.uniform2f(u.uScale!, ...scene.scale);
    gl.uniform1f(u.uBias!, BIAS_PIXELS * scene.pixel);
    gl.uniform3f(u.uSun!, ...scene.sun);
    gl.uniform1f(u.uSunSize!, look.sunSize);
    gl.uniform1i(u.uPlanet!, PLANET_MODES.indexOf(look.planet));
    this.bindMore(u);
    const lights = strongest(scene.lights);
    gl.uniform1i(u.uLightCount!, lights.length);
    if (!lights.length) return;
    const pos = new Float32Array(lights.length * 4);
    const colour = new Float32Array(lights.length * 3);
    lights.forEach((l, i) => {
      pos.set(l.position, i * 4);
      pos[i * 4 + 3] = l.radius;
      for (let k = 0; k < 3; k++) colour[i * 3 + k] = look.lights * toLinear(((l.colour >> (8 - 4 * k)) & 15) / 15);
    });
    gl.uniform4fv(u.uLightPos!, pos);
    gl.uniform3fv(u.uLightColour!, colour);
  }

  protected use(p: Program, to: Target): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, to.fbo);
    gl.viewport(0, 0, to.w, to.h);
    gl.useProgram(p.p);
  }

  protected bind(at: WebGLUniformLocation | null | undefined, unit: number, texture: WebGLTexture): void {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(at ?? null, unit);
  }

  protected fullscreen(): void {
    this.gl.drawArrays(this.gl.TRIANGLES, 0, 3);
  }

  /** Leave the shared context as the other renderers expect it. */
  protected release(): void {
    const gl = this.gl;
    for (let i = 6; i >= 0; i--) {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  protected ensureTargets(w: number, h: number, div: number): void {
    const key = `${w}x${h}/${div}`;
    if (this.targets?.key === key) return;
    this.freeTargets();
    const gl = this.gl;
    const vis = target(gl, w * 2, h * 2, [this.flavour.ids]);
    const aux = gl.createRenderbuffer()!;
    gl.bindRenderbuffer(gl.RENDERBUFFER, aux);
    gl.renderbufferStorage(gl.RENDERBUFFER, this.flavour.aux, w * 2, h * 2);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, this.flavour.attach, gl.RENDERBUFFER, aux);
    complete(gl);
    const tw = Math.ceil(w / div);
    const th = Math.ceil(h / div);
    const glow: Target[] = [];
    let gw = w;
    let gh = h;
    for (let i = 0; i < GLOW_LEVELS && Math.min(gw, gh) > 4; i++) {
      gw = Math.ceil(gw / 2);
      gh = Math.ceil(gh / 2);
      glow.push(target(gl, gw, gh, [gl.RGBA16F], gl.LINEAR));
    }
    if (!glow.length) glow.push(target(gl, 1, 1, [gl.RGBA16F], gl.LINEAR));
    this.targets = {
      key,
      vis,
      aux,
      trace: target(gl, tw, th, [gl.RGBA8, this.flavour.ids]),
      filtered: target(gl, tw, th, [gl.RGBA16F]),
      image: target(gl, w, h, [gl.RGBA16F], gl.LINEAR),
      glow,
    };
  }

  private freeTargets(): void {
    this.freeLens();
    if (this.sum) freeTarget(this.gl, this.sum);
    this.sum = null;
    const T = this.targets;
    if (!T) return;
    this.targets = null;
    this.gl.deleteRenderbuffer(T.aux);
    for (const t of [T.vis, T.trace, T.filtered, T.image, ...T.glow]) freeTarget(this.gl, t);
  }

  /** Hand on the GPU times that have arrived; returns how many are still to come. */
  collectTimes(): number {
    const gl = this.gl;
    if (!this.timer) return 0;
    while (this.queries.length && gl.getQueryParameter(this.queries[0]!, gl.QUERY_RESULT_AVAILABLE)) {
      const q = this.queries.shift()!;
      const ns = gl.getQueryParameter(q, gl.QUERY_RESULT) as number;
      if (!gl.getParameter(this.timer.GPU_DISJOINT_EXT) && ns > 0) this.onGpuTime?.(ns / 1e6);
      gl.deleteQuery(q);
    }
    return this.queries.length;
  }

  protected startTimer(): void {
    const gl = this.gl;
    if (!this.timer || !this.onGpuTime || this.collectTimes() > 8) return;
    const q = gl.createQuery()!;
    gl.beginQuery(this.timer.TIME_ELAPSED_EXT, q);
    this.queries.push(q);
    this.querying = true;
  }

  protected endTimer(): void {
    if (this.querying) this.gl.endQuery(this.timer!.TIME_ELAPSED_EXT);
    this.querying = false;
  }

  /** Whether GPU times will reach `onGpuTime`. */
  get timed(): boolean {
    return this.timer !== null;
  }

  /** Checks only: run the debug shader (DEBUG_FS) over part numbers drawn at the pixel centres; top row first. */
  protected readBack(scene: LitScene, w: number, h: number, show: number): Float32Array {
    const gl = this.gl;
    this.debugProgram ??= program(gl, FULL_VS, DEBUG_FS, this.flavour.defines);
    const to = target(gl, w, h, [gl.RGBA32F]);
    gl.bindVertexArray(this.emptyVao);
    this.use(this.debugProgram, to);
    this.bindScene(this.debugProgram.u, scene);
    gl.uniform1i(this.debugProgram.u.uShow!, show);
    this.fullscreen();
    const raw = new Float32Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, raw);
    const out = new Float32Array(raw.length);
    for (let y = 0; y < h; y++) out.set(raw.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
    freeTarget(gl, to);
    this.release();
    return out;
  }

  dispose(): void {
    const gl = this.gl;
    this.freeTargets();
    for (const q of this.queries) gl.deleteQuery(q);
    this.queries = [];
    for (const t of [this.parts, this.nodes, this.tris, this.spheres]) t.dispose();
    gl.deleteVertexArray(this.emptyVao);
    for (const p of [this.trace, this.filter, this.shade, this.glowFirst, this.glowDown, this.glowUp, this.finish, this.debugProgram, this.cloudProgram, this.copy, ...Object.values(this.lensPrograms ?? {})]) if (p) gl.deleteProgram(p.p);
    gl.deleteBuffer(this.cloudBuffer);
    gl.deleteVertexArray(this.cloudVao);
  }
}

/** The lights that matter most from the camera, strongest first: by the size and brightness of each one's glow. */
export function strongest(lights: readonly PointLight[]): PointLight[] {
  const power = (l: PointLight) => {
    const [x, y, z] = l.position;
    const bright = Math.max((l.colour >> 8) & 15, (l.colour >> 4) & 15, l.colour & 15);
    return (bright * l.radius * l.radius) / (x * x + y * y + z * z + l.radius * l.radius);
  };
  return lights
    .filter((l) => l.radius > 0 && Number.isFinite(power(l)))
    .sort((a, b) => power(b) - power(a))
    .slice(0, MAX_LIGHTS);
}

/** Compile a program; `defines` goes under the `#version` line of both shaders. */
export function program(gl: WebGL2RenderingContext, vs: string, fs: string, defines = ''): Program {
  const p = gl.createProgram()!;
  const shaders = ([[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const).map(([type, src]) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, defines ? src.replace('\n', `\n${defines}\n`) : src);
    gl.compileShader(s);
    gl.attachShader(p, s);
    return s;
  });
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    throw new Error(`lit shader: ${shaders.map((s) => gl.getShaderInfoLog(s) ?? '').join('')}${gl.getProgramInfoLog(p) ?? ''}`);
  }
  for (const s of shaders) gl.deleteShader(s);
  const u: Uniforms = {};
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) as number;
  for (let i = 0; i < n; i++) {
    const name = gl.getActiveUniform(p, i)!.name.replace(/\[0\]$/, '');
    u[name] = gl.getUniformLocation(p, name);
  }
  return { p, u };
}

function complete(gl: WebGL2RenderingContext): void {
  const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
  if (status !== gl.FRAMEBUFFER_COMPLETE) throw new Error(`lit framebuffer incomplete: 0x${status.toString(16)}`);
}

function target(gl: WebGL2RenderingContext, w: number, h: number, formats: number[], filter: number = gl.NEAREST): Target {
  const fbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.activeTexture(gl.TEXTURE0);
  const textures = formats.map((format, i) => {
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, w, h);
    nearest(gl, filter);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0);
    return t;
  });
  gl.drawBuffers(formats.map((_, i) => gl.COLOR_ATTACHMENT0 + i));
  complete(gl);
  return { fbo, textures, w, h };
}

function freeTarget(gl: WebGL2RenderingContext, t: Target): void {
  gl.deleteFramebuffer(t.fbo);
  for (const x of t.textures) gl.deleteTexture(x);
}
