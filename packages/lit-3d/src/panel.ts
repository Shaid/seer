/**
 * The Lighting panel: the settings (settings.ts) as labelled sliders and lists, remembered between
 * visits, with a short text to copy and load. It brings its own style.
 */
import {
  LIT_SCHEMA, RANGES, cleanSettings, parseSettings, settingsText,
  type ChoiceKey, type LitSettings, type NumberKey, type SettingsSchema,
} from './settings.js';

const percent = (v: number) => `${Math.round(v * 100)}%`;
const signed = (v: number, unit: string) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v)}${unit}`;
const degrees = (v: number) => signed(v, '°');

/** A list for one of a host's own choices (`extendSettings`), put after another setting. */
export interface ExtraRow {
  key: string;
  label: string;
  hint?: string;
  after: keyof LitSettings;
}

type Row =
  | { key: NumberKey; label: string; show: (v: number) => string; hint?: string }
  | { key: ChoiceKey; label: string; hint?: string }
  | ExtraRow
  | { key: 'shadows'; label: string; hint?: string };

const GROUPS: readonly { title: string; rows: readonly Row[] }[] = [
  { title: 'Sun', rows: [
    { key: 'sun', label: 'Brightness', show: percent },
    { key: 'sunTurn', label: 'Turn', show: degrees, hint: 'Moves the sun round the scene, from where the scene puts it' },
    { key: 'sunLift', label: 'Height', show: degrees, hint: 'Moves the sun up or down, from where the scene puts it' },
    { key: 'warmth', label: 'Warmth', show: (v) => signed(Math.round(v * 100), '%'), hint: 'Right is warmer, left is cooler' },
  ] },
  { title: 'Shadows', rows: [
    { key: 'shadows', label: 'Shadows' },
    { key: 'shadowDarkness', label: 'Darkness', show: percent },
    { key: 'softness', label: 'Soft edges', show: percent },
    { key: 'contact', label: 'Contact shading', show: percent, hint: 'Darkening in corners and where things meet' },
    { key: 'contactReach', label: 'Contact reach', show: percent },
  ] },
  { title: 'Other light', rows: [
    { key: 'sky', label: 'Sky', show: percent, hint: 'Fills in shadows from above' },
    { key: 'bounce', label: 'Bounce', show: percent, hint: 'Fills in the sides turned away from the light' },
    { key: 'engines', label: 'Engine light', show: percent, hint: 'The light engines and explosions throw on things near them' },
    { key: 'glow', label: 'Glow', show: percent },
    { key: 'highlights', label: 'Highlights', show: percent },
    { key: 'exposure', label: 'Exposure', show: (v) => (v === 0 ? '0' : signed(Number(v.toFixed(1)), '')), hint: 'In stops: each doubles or halves all light' },
  ] },
  { title: 'Picture', rows: [
    { key: 'planet', label: 'Planet shading' },
    { key: 'floor', label: 'Floor', hint: 'What the model stands on, at its lowest point; it catches the shadows' },
    { key: 'waves', label: 'Waves', show: percent, hint: 'Height of the waves on the water' },
    { key: 'reflections', label: 'Reflections', show: percent, hint: 'How much the water mirrors' },
    { key: 'quality', label: 'Quality', hint: 'Rays and resolution; automatic keeps the picture moving smoothly' },
    { key: 'edges', label: 'Edges', hint: 'Whether the edges of shapes are smoothed (antialiased) at the original resolution' },
  ] },
];

/** For hosts that say what is in focus (`PanelOptions.lens`). */
const LENS: (typeof GROUPS)[number] = { title: 'Depth of field', rows: [
  { key: 'lens', label: 'Depth of field', hint: 'Blurs what is nearer or farther than what the camera looks at; a still picture sharpens itself after a moment' },
  { key: 'blur', label: 'Strength', show: percent },
  { key: 'focus', label: 'Focus', show: (v) => (v === 0 ? 'subject' : `×${(2 ** v).toFixed(2 ** v < 10 ? 2 : 0)}`), hint: 'Right focuses beyond the subject, left in front of it' },
  { key: 'aperture', label: 'Lens shape', hint: 'The shape that bright points out of focus take' },
] };

/** Settings that say nothing about a mesh, which has no planet bodies or engine lights. */
export const NOT_FOR_MESHES: readonly string[] = ['planet', 'engines'];
/** Settings that need water to show. */
export const FOR_WATER: readonly string[] = ['waves', 'reflections'];
/** Settings for retro pictures only, and those that do nothing in one: it is always drawn at the best quality. */
export const FOR_RETRO: readonly string[] = ['edges'];
export const NOT_FOR_RETRO: readonly string[] = ['quality'];

const CSS = `
.lit-panel { box-sizing:border-box; width:320px; flex:none; overflow:auto; overscroll-behavior:contain; padding:10px 12px 14px; background:#181818; color:#ccc; font:12px/1.3 system-ui,sans-serif; border-left:1px solid #333; }
.lit-panel[hidden], .lit-panel [hidden] { display:none !important; }
.lit-panel h2 { margin:0; font-size:13px; color:#eee; flex:1; }
.lit-panel header { display:flex; align-items:center; gap:8px; }
.lit-panel fieldset { border:0; border-top:1px solid #333; margin:10px 0 0; padding:4px 0 0; min-width:0; }
.lit-panel legend { padding:0 8px 0 0; color:#8fb7ff; font-weight:600; }
.lit-panel .row { display:grid; grid-template-columns:100px minmax(0,1fr) 20px; align-items:center; column-gap:7px; min-height:28px; }
.lit-panel .row.slider { grid-template-columns:100px minmax(0,1fr) 40px 20px; }
.lit-panel output { text-align:right; font-variant-numeric:tabular-nums; color:#eee; white-space:nowrap; font-size:11px; }
.lit-panel input[type=range] { box-sizing:border-box; width:100%; height:20px; margin:0; padding:8px 0; background-clip:content-box; cursor:pointer; }
.lit-panel input[type=checkbox] { justify-self:start; width:16px; height:16px; margin:0; }
.lit-panel select { width:100%; }
.lit-panel button, .lit-panel select { font:inherit; color:#eee; background:#2a2a2a; border:1px solid #444; border-radius:4px; padding:4px 8px; }
.lit-panel button { cursor:pointer; }
.lit-panel button:hover { background:#383838; }
.lit-panel button.reset { padding:0; width:20px; height:22px; border-color:transparent; background:none; color:#aaa; font-size:14px; line-height:1; }
.lit-panel button.reset:hover { color:#fff; background:#383838; }
.lit-panel button.reset.same { visibility:hidden; }
.lit-panel .off { opacity:0.45; }
.lit-panel :focus-visible { outline:2px solid #8fb7ff; outline-offset:1px; }
.lit-panel .actions { display:flex; flex-wrap:wrap; gap:6px; margin-top:12px; }
.lit-panel textarea { box-sizing:border-box; width:100%; height:92px; margin-top:8px; background:#111; color:#ddd; border:1px solid #444; border-radius:4px; font:11px/1.35 ui-monospace,monospace; resize:vertical; }
.lit-panel .note { margin:8px 0 0; min-height:1.3em; color:#aaa; }
.narrow .lit-panel { width:100%; flex:1; min-height:0; border-left:0; border-top:1px solid #333; font-size:14px; }
.narrow .lit-panel .row { min-height:36px; grid-template-columns:116px minmax(0,1fr) 32px; }
.narrow .lit-panel .row.slider { grid-template-columns:116px minmax(0,1fr) 44px 32px; }
.narrow .lit-panel button.reset { width:32px; height:32px; }
.narrow .lit-panel button:not(.reset), .narrow .lit-panel select { padding:7px 10px; }
.narrow .lit-panel input[type=range] { height:34px; padding:15px 0; }
.narrow .lit-panel input[type=checkbox] { width:22px; height:22px; }
`;

export interface PanelOptions<T extends LitSettings = LitSettings> {
  /** The settings there are. The package's own by default. */
  schema?: SettingsSchema<T>;
  /** Lists for the host's own choices. */
  rows?: readonly ExtraRow[];
  /** localStorage key the settings are remembered under. */
  store?: string;
  /** With depth of field. */
  lens?: boolean;
}

export const DEFAULT_STORE = 'seer-lit-settings';

/** The remembered settings, or the defaults if there are none, they are damaged, or storage is not allowed. */
export function storedSettings(): LitSettings;
export function storedSettings<T extends LitSettings>(store: string, schema: SettingsSchema<T>): T;
export function storedSettings(store = DEFAULT_STORE, schema: SettingsSchema = LIT_SCHEMA): LitSettings {
  try {
    const text = localStorage.getItem(store);
    return cleanSettings(text === null ? null : JSON.parse(text), schema);
  } catch {
    return cleanSettings(null, schema);
  }
}

export class LightingPanel<T extends LitSettings = LitSettings> {
  readonly element: HTMLElement;
  private settings: T;
  private readonly onChange: (s: T) => void;
  private readonly schema: SettingsSchema<T>;
  private readonly store: string;
  /** Puts each control in step with the settings. */
  private readonly shows: (() => void)[] = [];
  private readonly groups: { el: HTMLElement; rows: { el: HTMLElement; row: Row }[] }[] = [];
  private readonly title: HTMLElement;
  private readonly note: HTMLElement;
  private readonly text: HTMLTextAreaElement;
  private readonly loadButton: HTMLButtonElement;
  private saving = 0;

  constructor(settings: T, onChange: (s: T) => void, onClose: () => void, options: PanelOptions<T> = {}) {
    // Without a schema, T is the package's own settings.
    this.schema = options.schema ?? (LIT_SCHEMA as SettingsSchema<T>);
    this.store = options.store ?? DEFAULT_STORE;
    this.settings = { ...settings };
    this.onChange = onChange;
    this.element = make('section', 'lit-panel');
    this.element.id = 'lit-panel';
    const style = document.createElement('style');
    style.textContent = CSS;
    this.title = make('h2');
    this.title.id = 'lit-panel-title';
    this.element.setAttribute('aria-labelledby', this.title.id);
    const header = make('header');
    const close = button('Close', onClose);
    header.append(this.title, close);
    this.element.append(style, header);
    // Escape closes the panel from anywhere in it; the player gives the focus back to its button.
    this.element.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      onClose();
    });

    for (const g of options.lens ? [...GROUPS, LENS] : GROUPS) {
      const el = make('fieldset');
      const legend = make('legend');
      legend.textContent = g.title;
      el.append(legend);
      const all = g.rows.flatMap((row) => [row, ...(options.rows ?? []).filter((x) => x.after === row.key)]);
      const rows = all.map((row) => ({ row, el: this.row(row) }));
      el.append(...rows.map((r) => r.el));
      this.element.append(el);
      this.groups.push({ el, rows });
    }

    const actions = make('div', 'actions');
    actions.append(
      button('Copy settings', () => void this.copy()),
      button('Load settings', () => this.openText('', 'Paste a settings text above, then Apply.')),
      button('Reset all', () => {
        this.set({ ...this.schema.defaults });
        this.say('All settings are back to the defaults.');
      }),
    );
    this.text = make('textarea');
    this.text.setAttribute('aria-label', 'Settings text');
    this.text.spellcheck = false;
    this.text.hidden = true;
    this.loadButton = button('Apply', () => this.load());
    this.loadButton.hidden = true;
    this.note = make('p', 'note');
    this.note.setAttribute('role', 'status');
    this.element.append(actions, this.text, this.loadButton, this.note);
    this.showAll();
  }

  /** Show only the settings that apply. */
  showOnly(applies: (key: string) => boolean, title = 'Lighting'): void {
    this.title.textContent = title;
    for (const g of this.groups) {
      for (const r of g.rows) r.el.hidden = !applies(r.row.key);
      g.el.hidden = g.rows.every((r) => r.el.hidden);
    }
  }

  private value(key: string, of: Readonly<LitSettings> = this.settings): unknown {
    return (of as unknown as Record<string, unknown>)[key];
  }

  private row(row: Row): HTMLElement {
    const el = make('div', 'row');
    const label = make('label');
    label.textContent = row.label;
    const id = `lit-panel-${row.key}`;
    label.htmlFor = id;
    if (row.hint) el.title = row.hint;
    const reset = button('↺', () => {
      this.change({ [row.key]: this.value(row.key, this.schema.defaults) });
      control.focus();
    });
    reset.className = 'reset';
    reset.title = 'Back to the default';
    reset.setAttribute('aria-label', `Reset ${row.label}`);
    let control: HTMLInputElement | HTMLSelectElement;
    if ('show' in row) {
      el.className = 'row slider';
      const input = make('input');
      control = input;
      input.type = 'range';
      const { min, max, step } = RANGES[row.key];
      input.min = String(min);
      input.max = String(max);
      input.step = String(step);
      const value = make('output');
      value.htmlFor.add(id);
      input.addEventListener('input', () => this.change({ [row.key]: Number(input.value) }));
      this.shows.push(() => {
        const v = this.settings[row.key];
        input.value = String(v);
        value.textContent = row.show(v);
        input.setAttribute('aria-valuetext', row.show(v));
        // The parts of a shadow mean nothing without one.
        const off = (!this.settings.shadows && (row.key === 'shadowDarkness' || row.key === 'softness')) || (this.settings.lens === 'off' && (row.key === 'blur' || row.key === 'focus'));
        el.classList.toggle('off', off);
        input.disabled = off;
      });
      el.append(label, input, value, reset);
    } else if (row.key === 'shadows') {
      const input = make('input');
      control = input;
      input.type = 'checkbox';
      input.addEventListener('change', () => this.change({ shadows: input.checked }));
      this.shows.push(() => (input.checked = this.settings.shadows));
      el.append(label, input, reset);
    } else {
      const { key } = row;
      const select = make('select');
      control = select;
      for (const [value, text] of this.schema.choices[key] ?? []) {
        const o = document.createElement('option');
        o.value = value;
        o.textContent = text;
        select.append(o);
      }
      select.addEventListener('change', () => this.change({ [key]: select.value }));
      this.shows.push(() => (select.value = String(this.value(key))));
      el.append(label, select, reset);
    }
    control.id = id;
    this.shows.push(() => reset.classList.toggle('same', this.value(row.key) === this.value(row.key, this.schema.defaults)));
    return el;
  }

  private change(part: Record<string, unknown>): void {
    this.set(cleanSettings({ ...this.settings, ...part }, this.schema));
    this.say('');
  }

  private set(s: T): void {
    this.settings = s;
    this.showAll();
    // Not on every step of a drag.
    window.clearTimeout(this.saving);
    this.saving = window.setTimeout(() => this.save(), 250);
    this.onChange({ ...s });
  }

  private save(): void {
    window.clearTimeout(this.saving);
    this.saving = 0;
    try {
      localStorage.setItem(this.store, settingsText(this.settings));
    } catch {
      // Storage is full or not allowed: the settings last until the page closes.
    }
  }

  private showAll(): void {
    for (const f of this.shows) f();
  }

  private say(text: string): void {
    this.note.textContent = text;
  }

  private openText(text: string, note: string): void {
    this.text.hidden = this.loadButton.hidden = false;
    this.text.value = text;
    this.text.focus();
    if (text) this.text.select();
    this.say(note);
    this.note.scrollIntoView({ block: 'nearest' });
  }

  private async copy(): Promise<void> {
    const text = settingsText(this.settings);
    try {
      await navigator.clipboard.writeText(text);
      this.say('Copied. Paste it wherever you like.');
    } catch {
      // No clipboard here (an insecure page, or not allowed).
      this.openText(text, 'The clipboard is not available here: copy the text above.');
    }
  }

  private load(): void {
    try {
      this.set(parseSettings(this.text.value, this.schema));
      this.text.hidden = this.loadButton.hidden = true;
      this.say('Settings loaded.');
    } catch (e) {
      this.say(e instanceof Error ? e.message : String(e));
    }
  }

  dispose(): void {
    if (this.saving) this.save();
    this.element.remove();
  }
}

function make<K extends keyof HTMLElementTagNameMap>(tag: K, className = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  return e;
}

function button(text: string, onClick: () => void): HTMLButtonElement {
  const b = make('button');
  b.type = 'button';
  b.textContent = text;
  b.addEventListener('click', onClick);
  return b;
}
