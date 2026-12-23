import { describe, expect, it } from 'vitest';
import { DEFAULT_LOOK } from '../passes.js';
import { DEFAULT_SETTINGS, RANGES, cleanSettings, lookOf, parseSettings, settingsText, type NumberKey } from '../settings.js';

describe('lit mode settings', () => {
  it('give exactly the designed look at the defaults', () => {
    expect(lookOf(DEFAULT_SETTINGS)).toEqual(DEFAULT_LOOK);
  });

  it('survive a trip through their text', () => {
    const s = { ...DEFAULT_SETTINGS, sun: 1.35, sunTurn: -70, shadows: false, planet: 'hard' as const, floor: 'water' as const, quality: 'low' as const };
    expect(parseSettings(settingsText(s))).toEqual(s);
  });

  it('take the default for what is missing, unknown or of the wrong type, and hold numbers to their range', () => {
    for (const bad of [undefined, null, 7, 'x', [], { sun: '2', shadows: 1, planet: 'toString', quality: null, other: 3 }, { sun: Number.NaN }, Object.create({ sun: 2 })]) {
      expect(cleanSettings(bad)).toEqual(DEFAULT_SETTINGS);
    }
    expect(cleanSettings({ sun: 99, sunTurn: -999, glow: -1 })).toEqual({ ...DEFAULT_SETTINGS, sun: RANGES.sun.max, sunTurn: -180, glow: 0 });
  });

  it('refuse a text with no settings in it', () => {
    for (const bad of ['', 'hello', '[]', '{}', '{"a":1}', 'null', '3']) expect(() => parseSettings(bad)).toThrow(/settings/);
  });

  it('have each default within its range and on a step of its slider', () => {
    for (const [k, r] of Object.entries(RANGES)) {
      const steps = (DEFAULT_SETTINGS[k as NumberKey] - r.min) / r.step;
      expect(steps).toBeGreaterThanOrEqual(0);
      expect(Math.abs(steps - Math.round(steps))).toBeLessThan(1e-6);
    }
  });
});
