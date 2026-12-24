/** Shows `arcade.stage` files with a movable camera. Reads nothing but the shared formats. */
import { validateStage, validateTileset } from '@seer-project/arcade-formats';
import type { ArcadeStage, Point } from '@seer-project/arcade-formats';
import { addStyle, button, check, el, field, fillEntries, setOptions, sizeCanvas } from './dom.js';
import { beside, loadBitmap, loadJson, redChannel } from './load.js';
import type { FileEntry } from './load.js';
import { cameraRange, layerPosition, renderStage } from './stage-view.js';
import type { CameraRange, StagePixels, TilesetPixels } from './stage-view.js';

export interface StagePanel {
  open(entry: number): Promise<void>;
  /** Moves the camera, inside its limits. */
  moveTo(camera: Point): void;
  state(): { stage: string; camera: Point; layers: Record<string, Point> } | null;
  readonly canvas: HTMLCanvasElement;
  dispose(): void;
}

const PLANE_COLOURS = ['#ff3b3b', '#3b8cff', '#ffb020', '#2fd36b', '#c9a0ff', '#20d5d5'];
const STEP = 8;

export function createStagePanel(host: HTMLElement, entries: readonly FileEntry[]): StagePanel {
  addStyle();
  let stage: ArcadeStage | null = null;
  let pixels: StagePixels = { tilesets: new Map(), images: new Map() };
  let range: CameraRange = { minX: 0, maxX: 0, minY: 0, maxY: 0 };
  let camera: Point = { x: 0, y: 0 };
  let load = 0;
  const hidden = new Set<string>();
  /** Tilesets are shared by many stages. */
  const tilesetCache = new Map<string, Promise<TilesetPixels>>();

  const pick = el('select');
  const palette = el('select');
  const plane = el('select');
  const zoom = el('select');
  for (const z of [1, 2, 3]) zoom.add(new Option(`${z}x`, String(z), z === 2, z === 2));
  const layers = el('div', { class: 'avu-bar' });
  const camX = el('input', { type: 'range', step: 1 });
  const camY = el('input', { type: 'range', step: 1 });
  const aspect = check('Original pixel shape', false, () => draw());
  const canvas = el('canvas', {
    tabindex: 0,
    'aria-label': 'Stage. Drag or use the arrow keys to move the camera.',
  });
  const info = el('p', { class: 'avu-info', role: 'status' });
  const root = el(
    'div',
    { class: 'avu' },
    el(
      'div',
      { class: 'avu-side' },
      field('Stage', pick),
      field('Colours', palette),
      field('Overlay', plane),
      el('span', {}, 'Layers, back to front'),
      layers,
      field('Camera x', camX),
      field('Camera y', camY),
    ),
    el(
      'div',
      { class: 'avu-main' },
      el(
        'div',
        { class: 'avu-bar' },
        field('Zoom', zoom),
        aspect.row,
        button(
          'Start position',
          'Camera to the start of the stage',
          () => stage && moveTo(stage.camera.start),
        ),
      ),
      el('div', { class: 'avu-view' }, canvas),
      info,
    ),
  );
  host.replaceChildren(root);
  fillEntries(pick, entries);

  const tileOf = (id: string): number => pixels.tilesets.get(id)!.tileset.tile;

  function loadTileset(url: string): Promise<TilesetPixels> {
    let found = tilesetCache.get(url);
    if (!found) {
      found = (async () => {
        const tileset = validateTileset(await loadJson(url));
        return {
          tileset,
          indices: redChannel(
            await loadBitmap(beside(url, tileset.indexed), tileset.width, tileset.height),
          ),
        };
      })();
      found.catch(() => tilesetCache.delete(url));
      tilesetCache.set(url, found);
    }
    return found;
  }

  async function open(entry: number): Promise<void> {
    const mine = ++load;
    const { url } = entries[entry]!;
    pick.value = String(entry);
    info.textContent = 'Loading...';
    try {
      const next = validateStage(await loadJson(url));
      const tilesets = new Map<string, TilesetPixels>();
      for (const t of next.tilesets) tilesets.set(t.id, await loadTileset(beside(url, t.src)));
      const images = new Map<string, Uint8ClampedArray>();
      for (const l of next.layers)
        if (l.kind === 'image')
          images.set(l.id, (await loadBitmap(beside(url, l.image), l.width, l.height)).rgba);
      if (mine !== load) return;
      stage = next;
      pixels = { tilesets, images };
      hidden.clear();
      setOptions(
        palette,
        next.palettes.map((p) => ({ label: p.name ?? p.id })),
      );
      setOptions(
        plane,
        ['none', ...Object.keys(next.planes ?? {})].map((label) => ({ label })),
      );
      layers.replaceChildren(
        ...next.layers.map(
          (l) =>
            check(`${l.id}${l.scroll.scripted ? ' (moved by code)' : ''}`, true, (on) => {
              if (on) hidden.delete(l.id);
              else hidden.add(l.id);
              draw();
            }).row,
        ),
      );
      range = cameraRange(next, tileOf);
      for (const [input, min, max] of [
        [camX, range.minX, range.maxX],
        [camY, range.minY, range.maxY],
      ] as const) {
        input.min = String(min);
        input.max = String(max);
        input.disabled = min === max;
      }
      moveTo(next.camera.start);
    } catch (e) {
      if (mine !== load) return;
      stage = null;
      canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
      info.replaceChildren(
        el('span', { class: 'avu-error' }, e instanceof Error ? e.message : String(e)),
      );
      throw e;
    }
  }

  function moveTo(to: Point): void {
    camera = {
      x: Math.round(Math.min(range.maxX, Math.max(range.minX, to.x))),
      y: Math.round(Math.min(range.maxY, Math.max(range.minY, to.y))),
    };
    camX.value = String(camera.x);
    camY.value = String(camera.y);
    draw();
  }

  function draw(): void {
    if (!stage) return;
    const { width, height } = stage.screen;
    const z = Number(zoom.value);
    const screen = el('canvas', { width, height });
    screen
      .getContext('2d')!
      .putImageData(
        new ImageData(
          renderStage(stage, pixels, { camera, palette: Number(palette.value), hidden }),
          width,
          height,
        ),
        0,
        0,
      );
    sizeCanvas(canvas, width, height, z, aspect.input.checked ? stage.pixel.aspect : 1);
    const ctx = canvas.getContext('2d')!;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(screen, 0, 0, width * z, height * z);
    drawPlane(ctx, z);
    const at = positions();
    info.textContent = [
      `Camera ${camera.x}, ${camera.y}`,
      ...Object.entries(at).map(([id, p]) => `${id} at ${p.x}, ${p.y}`),
    ].join(' · ');
  }

  function drawPlane(ctx: CanvasRenderingContext2D, z: number): void {
    const id = Object.keys(stage!.planes ?? {})[Number(plane.value) - 1];
    if (!id) return;
    const p = stage!.planes![id]!;
    const layer = stage!.layers.find((l) => l.id === p.layer)!;
    const at = layerPosition(stage!, layer, camera);
    const wrap = (v: number, n: number, on: boolean | undefined): number =>
      on ? ((v % n) + n) % n : v;
    for (let row = Math.floor(at.y / p.cell); row * p.cell < at.y + stage!.screen.height; row++)
      for (let col = Math.floor(at.x / p.cell); col * p.cell < at.x + stage!.screen.width; col++) {
        const r = wrap(row, p.rows, layer.wrapY);
        const c = wrap(col, p.cols, layer.wrapX);
        const v = r < 0 || c < 0 || r >= p.rows || c >= p.cols ? 0 : p.values[r * p.cols + c]!;
        if (!v) continue;
        ctx.fillStyle = `${PLANE_COLOURS[(v - 1) % PLANE_COLOURS.length]}66`;
        ctx.fillRect((col * p.cell - at.x) * z, (row * p.cell - at.y) * z, p.cell * z, p.cell * z);
      }
  }

  const positions = (): Record<string, Point> =>
    Object.fromEntries(stage!.layers.map((l) => [l.id, layerPosition(stage!, l, camera)]));

  pick.addEventListener('change', () => void open(Number(pick.value)).catch(() => undefined));
  for (const s of [palette, plane, zoom]) s.addEventListener('change', draw);
  for (const s of [camX, camY])
    s.addEventListener('input', () => moveTo({ x: Number(camX.value), y: Number(camY.value) }));
  canvas.addEventListener('keydown', (e) => {
    const by = {
      ArrowLeft: [-STEP, 0],
      ArrowRight: [STEP, 0],
      ArrowUp: [0, -STEP],
      ArrowDown: [0, STEP],
    }[e.key];
    if (!by) return;
    e.preventDefault();
    moveTo({ x: camera.x + by[0]!, y: camera.y + by[1]! });
  });
  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId);
    const from = { x: e.clientX, y: e.clientY, camera };
    const scale = canvas.width / canvas.clientWidth / Number(zoom.value);
    const move = (m: PointerEvent): void =>
      moveTo({
        x: from.camera.x - (m.clientX - from.x) * scale,
        y: from.camera.y - (m.clientY - from.y) * scale,
      });
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener(
      'lostpointercapture',
      () => canvas.removeEventListener('pointermove', move),
      { once: true },
    );
  });

  return {
    open,
    moveTo,
    state: () => stage && { stage: stage.slug, camera, layers: positions() },
    canvas,
    dispose() {
      load++;
      root.remove();
    },
  };
}
