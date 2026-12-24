/** Plays the clips of `arcade.sheet` files. Reads nothing but the shared format. */
import { validateSheet } from '@seer-project/arcade-formats/sheet';
import type { ArcadeSheet, BoxKind, Clip } from '@seer-project/arcade-formats/sheet';
import { clipBounds, colourCel, cutCel, placeBox, placeCel } from './cel.js';
import type { Rect } from './cel.js';
import { addStyle, button, check, el, field, fillEntries, setOptions, sizeCanvas } from './dom.js';
import { beside, loadBitmap, loadJson, redChannel } from './load.js';
import type { FileEntry } from './load.js';
import { advance, describeEnd, HOLD_PREVIEW_TICKS, START, stepFrame } from './playback.js';
import type { Playhead } from './playback.js';

export const BOX_COLOURS: Record<BoxKind, string> = {
  hurt: '#3b8cff',
  attack: '#ff3b3b',
  push: '#2fd36b',
  throw: '#ffb020',
  throwable: '#c9a0ff',
  guard: '#20d5d5',
  clash: '#ffffff',
};

export interface SheetPanelState {
  sheet: string;
  clip: string;
  frame: number;
  palette: string;
  playing: boolean;
  ticks: number;
}

export interface SheetPanel {
  /** Resolves when the file and its images are shown. */
  open(entry: number): Promise<void>;
  /** Shows a clip by id, stopped on `frame` if given. */
  show(clip: string, frame?: number): void;
  state(): SheetPanelState | null;
  readonly canvas: HTMLCanvasElement;
  dispose(): void;
}

const MARGIN = 6;

export function createSheetPanel(host: HTMLElement, entries: readonly FileEntry[]): SheetPanel {
  addStyle();
  let sheet: ArcadeSheet | null = null;
  let colour: (cel: number, palette: number) => Uint8ClampedArray<ArrayBuffer> = () =>
    new Uint8ClampedArray(0);
  let pictures = new Map<string, HTMLCanvasElement>();
  let shown: Clip[] = [];
  let clip: Clip | null = null;
  let view: Rect = { left: 0, top: 0, width: 1, height: 1 };
  let head: Playhead = START;
  let playing = true;
  let lastTime = 0;
  let load = 0;
  let raf = 0;

  const pick = el('select');
  const search = el('input', { type: 'search', placeholder: 'number, name or group' });
  const count = el('span');
  const list = el('select', { class: 'avu-list', size: 12, 'aria-label': 'Animations' });
  const palette = el('select');
  const canvas = el('canvas', { 'aria-label': 'Animation' });
  const zoom = el('select');
  for (const z of [1, 2, 3, 4, 6]) zoom.add(new Option(`${z}x`, String(z), z === 3, z === 3));
  const speed = el('select');
  for (const s of [1, 0.5, 0.25, 0.1])
    speed.add(new Option(s === 1 ? 'original' : `${s}x`, String(s)));
  const play = button('Pause', 'Play or pause (space)', () => setPlaying(!playing));
  const info = el('p', { class: 'avu-info', role: 'status' });
  const turned = check('Turn around', false, () => draw());
  const origin = check('Origin', true, () => draw());
  const boxes = check('Boxes', true, () => draw());
  const holds = check('Full holds', false, () => undefined);
  const aspect = check('Original pixel shape', false, () => layout());
  const legend = el('span');

  const root = el(
    'div',
    { class: 'avu' },
    el(
      'div',
      { class: 'avu-side' },
      field('Character', pick),
      field('Find animation', search),
      count,
      list,
    ),
    el(
      'div',
      { class: 'avu-main' },
      el(
        'div',
        { class: 'avu-bar' },
        field('Colours', palette),
        field('Zoom', zoom),
        field('Speed', speed),
        turned.row,
        origin.row,
        boxes.row,
        holds.row,
        aspect.row,
        legend,
      ),
      el('div', { class: 'avu-view' }, canvas),
      el(
        'div',
        { class: 'avu-bar' },
        play,
        button('◀ Frame', 'Previous frame (left arrow)', () => step(-1)),
        button('Frame ▶', 'Next frame (right arrow)', () => step(1)),
        button('+1 tick', 'Advance by one tick (full stop)', () => tick()),
      ),
      info,
    ),
  );
  host.replaceChildren(root);
  fillEntries(pick, entries);

  function fail(e: unknown): void {
    info.replaceChildren(
      el('span', { class: 'avu-error' }, e instanceof Error ? e.message : String(e)),
    );
  }

  async function open(entry: number): Promise<void> {
    const mine = ++load;
    const { url } = entries[entry]!;
    pick.value = String(entry);
    info.textContent = 'Loading...';
    try {
      const next = validateSheet(await loadJson(url));
      const { atlas } = next;
      const file = atlas.indexed ?? atlas.image;
      const bitmap = await loadBitmap(beside(url, file), atlas.width, atlas.height);
      if (mine !== load) return;
      if (atlas.encoding) {
        const indices = redChannel(bitmap);
        const encoding = atlas.encoding;
        colour = (cel, p) =>
          colourCel(indices, atlas.width, encoding, next.cels[cel]!, next.palettes[p]!);
      } else colour = (cel) => cutCel(bitmap.rgba, atlas.width, next.cels[cel]!);
      sheet = next;
      pictures = new Map();
      const fixed = atlas.indexed === undefined;
      setOptions(
        palette,
        next.palettes.map((p) => ({
          label: p.name ?? p.id,
          disabled: fixed && p.id !== atlas.imagePalette,
        })),
        fixed ? next.palettes.findIndex((p) => p.id === atlas.imagePalette) : 0,
      );
      palette.title = fixed
        ? 'This sheet has only a coloured image: other colours need an indexed atlas.'
        : '';
      legend.replaceChildren(
        ...[...new Set((next.boxes ?? []).map((b) => b.kind))].flatMap((k) => [
          el('span', { class: 'avu-swatch', style: `background:${BOX_COLOURS[k]}` }),
          `${k} `,
        ]),
      );
      if (!next.boxes) legend.textContent = 'no boxes decoded';
      search.value = '';
      fillList();
      select(shown[0] ?? null);
    } catch (e) {
      if (mine !== load) return;
      sheet = null;
      clip = null;
      list.replaceChildren();
      canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
      fail(e);
      throw e;
    }
  }

  function fillList(): void {
    if (!sheet) return;
    const terms = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    const drawn = sheet.clips.filter((c) => c.frames.length > 0);
    shown = drawn.filter((c) => {
      const text =
        `${c.id} ${c.name ?? ''} ${c.group ?? ''} ${(c.aliases ?? []).join(' ')}`.toLowerCase();
      return terms.every((t) => text.includes(t));
    });
    count.textContent = `${shown.length} of ${drawn.length} animations`;
    list.replaceChildren(
      ...shown.map((c, i) => new Option(c.name ? `${c.name} (${c.id})` : c.id, String(i))),
    );
    list.value = clip ? String(shown.indexOf(clip)) : '';
  }

  function select(next: Clip | null): void {
    clip = next;
    head = START;
    list.value = clip ? String(shown.indexOf(clip)) : '';
    layout();
  }

  function layout(): void {
    if (!sheet || !clip) return;
    const b = clipBounds(sheet, clip);
    view = {
      left: b.left - MARGIN,
      top: b.top - MARGIN,
      width: b.width + 2 * MARGIN,
      height: b.height + 2 * MARGIN,
    };
    sizeCanvas(
      canvas,
      view.width,
      view.height,
      Number(zoom.value),
      aspect.input.checked ? sheet.pixel.aspect : 1,
    );
    draw();
  }

  function picture(cel: number): HTMLCanvasElement {
    const p = Number(palette.value);
    const key = `${p}:${cel}`;
    let found = pictures.get(key);
    if (!found) {
      const { w, h } = sheet!.cels[cel]!;
      found = el('canvas', { width: w, height: h });
      found.getContext('2d')!.putImageData(new ImageData(colour(cel, p), w, h), 0, 0);
      pictures.set(key, found);
    }
    return found;
  }

  function draw(): void {
    if (!sheet || !clip) return;
    const ctx = canvas.getContext('2d')!;
    const z = Number(zoom.value);
    const frame = clip.frames[head.frame]!;
    const turn = turned.input.checked;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = false;
    ctx.setTransform(z, 0, 0, z, -view.left * z, -view.top * z);
    if (origin.input.checked) {
      ctx.fillStyle = '#ffffff40';
      ctx.fillRect(view.left, 0, view.width, 1 / z);
    }
    if (frame.cel !== null) {
      const p = placeCel(sheet.cels[frame.cel]!, frame, turn);
      ctx.save();
      ctx.translate(p.left + (p.mirrorX ? p.width : 0), p.top + (p.mirrorY ? p.height : 0));
      ctx.scale(p.mirrorX ? -1 : 1, p.mirrorY ? -1 : 1);
      ctx.drawImage(picture(frame.cel), 0, 0);
      ctx.restore();
    }
    const depth: string[] = [];
    if (boxes.input.checked)
      for (const i of frame.boxes ?? []) {
        const b = sheet.boxes![i]!;
        const r = placeBox(b, turn);
        ctx.fillStyle = `${BOX_COLOURS[b.kind]}38`;
        ctx.fillRect(r.left, r.top, r.width, r.height);
        ctx.strokeStyle = BOX_COLOURS[b.kind];
        ctx.lineWidth = 1 / z;
        ctx.strokeRect(r.left + 0.5 / z, r.top + 0.5 / z, r.width - 1 / z, r.height - 1 / z);
        if (b.d !== undefined) depth.push(`${b.kind} depth ${b.z}..${b.z! + b.d}`);
      }
    if (origin.input.checked) {
      ctx.fillStyle = '#ffe14d';
      ctx.fillRect(-4, 0, 9, 1);
      ctx.fillRect(0, -4, 1, 9);
    }
    const parts = [
      `Frame ${head.frame + 1} of ${clip.frames.length}`,
      frame.hold
        ? `hold (count ${frame.ticks}, shown ${holds.input.checked ? 'in full' : `${HOLD_PREVIEW_TICKS} ticks`})`
        : `${frame.ticks} ticks`,
      `cel ${frame.cel ?? 'none'}`,
      ...(frame.dx || frame.dy ? [`moves ${frame.dx ?? 0}, ${frame.dy ?? 0}`] : []),
      ...(frame.events ?? []).map((e) => `event ${e.kind}`),
      ...depth,
      describeEnd(clip),
      `${sheet.tick.hz.toFixed(2)} ticks per second`,
      ...(clip.nameConfidence && clip.name ? [`name ${clip.nameConfidence}`] : []),
    ];
    info.textContent = `${parts.join(' · ')}`;
  }

  function setPlaying(on: boolean): void {
    playing = on;
    play.textContent = on ? 'Pause' : 'Play';
  }
  function step(by: number): void {
    if (!clip) return;
    setPlaying(false);
    head = { frame: stepFrame(clip, head.frame, by), elapsed: 0 };
    draw();
  }
  function tick(): void {
    if (!clip) return;
    setPlaying(false);
    head = advance(
      clip,
      { frame: head.frame, elapsed: Math.floor(head.elapsed) },
      1,
      holds.input.checked,
    );
    draw();
  }
  function run(time: number): void {
    raf = requestAnimationFrame(run);
    const dt = Math.min(250, time - lastTime);
    lastTime = time;
    if (!playing || !sheet || !clip) return;
    const before = head.frame;
    head = advance(
      clip,
      head,
      (dt / 1000) * sheet.tick.hz * Number(speed.value),
      holds.input.checked,
    );
    if (head.frame !== before) draw();
  }

  pick.addEventListener('change', () => void open(Number(pick.value)).catch(() => undefined));
  search.addEventListener('input', fillList);
  list.addEventListener('change', () => select(shown[Number(list.value)] ?? null));
  palette.addEventListener('change', draw);
  zoom.addEventListener('change', layout);
  root.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement && e.target.type === 'search') return;
    if (e.key === 'ArrowLeft' && !(e.target instanceof HTMLSelectElement)) step(-1);
    else if (e.key === 'ArrowRight' && !(e.target instanceof HTMLSelectElement)) step(1);
    else if (e.key === '.') tick();
    else if (
      e.key === ' ' &&
      !(e.target instanceof HTMLButtonElement || e.target instanceof HTMLInputElement)
    )
      setPlaying(!playing);
    else return;
    e.preventDefault();
  });
  raf = requestAnimationFrame(run);

  return {
    open,
    show(id, frame) {
      const next = sheet?.clips.find((c) => c.id === id);
      if (!next || next.frames.length === 0) throw new Error(`no clip with pictures: "${id}"`);
      select(next);
      if (frame === undefined) return;
      setPlaying(false);
      head = { frame: stepFrame(next, frame, 0), elapsed: 0 };
      draw();
    },
    state: () =>
      sheet &&
      clip && {
        sheet: sheet.slug,
        clip: clip.id,
        frame: head.frame,
        palette: sheet.palettes[Number(palette.value)]!.id,
        playing,
        ticks: clip.frames[head.frame]!.ticks,
      },
    canvas,
    dispose() {
      load++;
      cancelAnimationFrame(raf);
      root.remove();
    },
  };
}
