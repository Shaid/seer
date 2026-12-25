import { describe, expect, it } from 'vitest';
import { APERTURES, BLUR, LENS_POINTS, lensPoint } from '../lens.js';
import { DEFAULT_SETTINGS, cleanSettings, lookOf } from '../settings.js';

describe('depth of field', () => {
  it('is off unless asked for', () => {
    expect(lookOf(DEFAULT_SETTINGS).blur).toBe(0);
    expect(lookOf({ ...DEFAULT_SETTINGS, blur: 3 }).blur).toBe(0);
    expect(lookOf({ ...DEFAULT_SETTINGS, lens: 'on', blur: 2 }).blur).toBeCloseTo(2 * BLUR);
    expect(cleanSettings({ lens: 'maybe', aperture: 'square', focus: 99 })).toEqual({ ...DEFAULT_SETTINGS, focus: 5 });
  });

  it.each(APERTURES)('spreads the views evenly over the opening: %s', (shape) => {
    const all = Array.from({ length: LENS_POINTS }, (_, i) => lensPoint(i, LENS_POINTS, shape));
    for (const [x, y] of all) expect(Math.hypot(x, y)).toBeLessThanOrEqual(1);
    // The middle stays where it is, or a still picture would jump when it is finished.
    for (const k of [0, 1] as const) expect(Math.abs(all.reduce((n, p) => n + p[k], 0) / all.length)).toBeLessThan(0.02);
    expect(Math.max(...all.map(([x]) => x))).toBeGreaterThan(shape === 'oval' ? 0.5 : 0.8);
  });
});
