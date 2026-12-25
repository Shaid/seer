/**
 * The settings a person can change (panel.ts).
 *
 * Amounts are shares of `DEFAULT_LOOK` (passes.ts), so 1 is always "as designed" and a settings file
 * keeps its meaning if the design moves. `lookOf` turns settings into a look.
 */
import type { LitQualityChoice } from './quality.js';
import { DEFAULT_LOOK, type LitLook, type PlanetShading } from './passes.js';
import { BLUR, type Aperture } from './lens.js';

export interface LitSettings {
  /** Brightness of the sun. */
  sun: number;
  /** Degrees added to where the scene puts the sun: round the upright axis, and up. */
  sunTurn: number;
  sunLift: number;
  /** Width of the edges of the sun's shadows. */
  softness: number;
  /** −1 cool to 1 warm sunlight. */
  warmth: number;
  shadows: boolean;
  /** 1: a shadow takes all of a light away. */
  shadowDarkness: number;
  /** Contact shading (ambient occlusion): strength, and how far it reaches. */
  contact: number;
  contactReach: number;
  sky: number;
  bounce: number;
  /** Light that engines and explosions throw on things. */
  engines: number;
  glow: number;
  highlights: number;
  /** Stops, on the whole view. */
  exposure: number;
  planet: PlanetShading;
  /** Mesh front end: what a model stands on. */
  floor: 'off' | 'ground' | 'water';
  /** Water, a scene's sea too: height of its waves, and how much it mirrors. */
  waves: number;
  reflections: number;
  quality: LitQualityChoice;
  /** Retro pictures: whether the edges of shapes are smoothed. */
  edges: 'smooth' | 'hard';
  /** Depth of field: whether, how strong, how far beyond (or before) the subject it is focused, in doublings of the distance, and the shape of the lens's opening. */
  lens: 'off' | 'on';
  blur: number;
  focus: number;
  aperture: Aperture;
}

export const DEFAULT_SETTINGS: Readonly<LitSettings> = {
  sun: 1, sunTurn: 0, sunLift: 0, softness: 1, warmth: 0,
  shadows: true, shadowDarkness: 1, contact: 1, contactReach: 1,
  sky: 1, bounce: 1, engines: 1, glow: 1, highlights: 1, exposure: 0,
  planet: 'bands', floor: 'ground', waves: 1, reflections: 1, quality: 'auto', edges: 'smooth',
  lens: 'off', blur: 0.4, focus: 0, aperture: 'round',
};

type Key<T> = { [K in keyof LitSettings]: LitSettings[K] extends T ? K : never }[keyof LitSettings];
export type NumberKey = Key<number>;
export type ChoiceKey = Exclude<Key<string>, NumberKey>;

export interface Range {
  min: number;
  max: number;
  step: number;
}

export const RANGES: Readonly<Record<NumberKey, Range>> = {
  sun: { min: 0, max: 3, step: 0.05 },
  sunTurn: { min: -180, max: 180, step: 1 },
  sunLift: { min: -90, max: 90, step: 1 },
  softness: { min: 0, max: 8, step: 0.1 },
  warmth: { min: -1, max: 1, step: 0.05 },
  shadowDarkness: { min: 0, max: 1, step: 0.05 },
  contact: { min: 0, max: 3, step: 0.05 },
  contactReach: { min: 0.1, max: 4, step: 0.1 },
  sky: { min: 0, max: 4, step: 0.05 },
  bounce: { min: 0, max: 6, step: 0.05 },
  engines: { min: 0, max: 4, step: 0.05 },
  glow: { min: 0, max: 3, step: 0.05 },
  highlights: { min: 0, max: 5, step: 0.05 },
  exposure: { min: -2, max: 2, step: 0.1 },
  waves: { min: 0, max: 3, step: 0.05 },
  reflections: { min: 0, max: 2, step: 0.05 },
  blur: { min: 0.1, max: 4, step: 0.1 },
  focus: { min: -3, max: 5, step: 0.05 },
};

export const CHOICES: { readonly [K in ChoiceKey]: readonly (readonly [LitSettings[K], string])[] } = {
  planet: [['bands', 'Hard bands'], ['hard', 'Single hard edge'], ['smooth', 'Smooth']],
  floor: [['ground', 'Ground'], ['water', 'Water'], ['off', 'None']],
  quality: [['auto', 'Automatic'], ['high', 'High'], ['medium', 'Medium'], ['low', 'Low']],
  edges: [['smooth', 'Smooth'], ['hard', 'Hard']],
  lens: [['off', 'Off'], ['on', 'On']],
  aperture: [['round', 'Round'], ['blades', 'Six blades'], ['oval', 'Oval']],
};

/** Choices a host adds to the settings, for things only it can draw. */
export type ExtraChoices = Readonly<Record<string, string>>;

/** Which settings there are: the package's own, and a host's extra choices. */
export interface SettingsSchema<T extends LitSettings = LitSettings> {
  readonly defaults: Readonly<T>;
  readonly choices: Readonly<Record<string, readonly (readonly [value: string, label: string])[]>>;
}

export const LIT_SCHEMA: SettingsSchema = { defaults: DEFAULT_SETTINGS, choices: CHOICES };

/** The settings with a host's choices added. */
export function extendSettings<X extends ExtraChoices>(
  defaults: X, choices: { readonly [K in keyof X]: readonly (readonly [X[K], string])[] },
): SettingsSchema<LitSettings & X> {
  return { defaults: { ...DEFAULT_SETTINGS, ...defaults }, choices: { ...CHOICES, ...choices } };
}

/** Settings from anything: what is missing, of the wrong type or unknown becomes the default; numbers are held to their range. */
export function cleanSettings(data: unknown): LitSettings;
export function cleanSettings<T extends LitSettings>(data: unknown, schema: SettingsSchema<T>): T;
export function cleanSettings(data: unknown, schema: SettingsSchema = LIT_SCHEMA): LitSettings {
  const out: Record<string, unknown> = { ...schema.defaults };
  if (typeof data !== 'object' || data === null) return out as unknown as LitSettings;
  const from = data as Record<string, unknown>;
  const has = (k: string) => Object.hasOwn(from, k);
  for (const k of Object.keys(RANGES) as NumberKey[]) {
    const v = from[k];
    if (has(k) && typeof v === 'number' && Number.isFinite(v)) out[k] = Math.min(RANGES[k].max, Math.max(RANGES[k].min, v));
  }
  if (has('shadows') && typeof from.shadows === 'boolean') out.shadows = from.shadows;
  for (const [k, all] of Object.entries(schema.choices)) if (has(k) && all.some(([v]) => v === from[k])) out[k] = from[k];
  return out as unknown as LitSettings;
}

/** The settings in a pasted text or file. Throws with a reason fit to show if there are none. */
export function parseSettings(text: string): LitSettings;
export function parseSettings<T extends LitSettings>(text: string, schema: SettingsSchema<T>): T;
export function parseSettings(text: string, schema: SettingsSchema = LIT_SCHEMA): LitSettings {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('That is not a settings text: it should start with { and end with }.');
  }
  const known = typeof data === 'object' && data !== null && Object.keys(schema.defaults).some((k) => Object.hasOwn(data, k));
  if (!known) throw new Error('That text has no lighting settings in it.');
  return cleanSettings(data, schema);
}

export const settingsText = (s: LitSettings): string => JSON.stringify(s);

const scaled = (c: readonly [number, number, number], k: number): [number, number, number] => [c[0] * k, c[1] * k, c[2] * k];

export function lookOf(s: LitSettings): LitLook {
  const d = DEFAULT_LOOK;
  // Warm takes blue away and cool takes red away, the way a gel does, with green in between.
  const warm = Math.max(0, s.warmth), cool = Math.max(0, -s.warmth);
  const [r, g, b] = scaled(d.sun, s.sun);
  return {
    sun: [r * (1 - 0.5 * cool), g * (1 - 0.2 * warm - 0.15 * cool), b * (1 - 0.65 * warm)],
    sky: scaled(d.sky, s.sky),
    bounce: scaled(d.bounce, s.bounce),
    sunSize: d.sunSize * s.softness,
    reach: d.reach * s.contactReach,
    lights: d.lights * s.engines,
    glow: d.glow * s.glow,
    spread: d.spread * s.glow,
    halo: d.halo * s.glow,
    haloSize: d.haloSize,
    shadow: s.shadows ? s.shadowDarkness : 0,
    occlusion: s.contact,
    highlight: s.highlights,
    waves: d.waves * s.waves,
    mirror: d.mirror * s.reflections,
    exposure: 2 ** s.exposure,
    planet: s.planet,
    blur: s.lens === 'on' ? BLUR * s.blur : 0,
    aperture: s.aperture,
  };
}
