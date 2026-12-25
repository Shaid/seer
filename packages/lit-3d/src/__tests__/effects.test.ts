import { describe, expect, it } from 'vitest';
import { Effects } from '../effects.js';
import { PARTICLE_FLOATS, farthestFirst } from '../particles.js';

const rows = (d: Float32Array): number[][] => Array.from({ length: d.length / PARTICLE_FLOATS }, (_, i) => Array.from(d.subarray(i * PARTICLE_FLOATS, (i + 1) * PARTICLE_FLOATS)));

describe('effects', () => {
  it('are the same for the same calls, and finite', () => {
    const run = () => {
      const fx = new Effects();
      fx.burst([1, 2, 3], 10);
      for (let i = 0; i < 30; i++) {
        fx.smoke('chimney', [0, 0, 0], 2, 0.05);
        fx.burn([{ at: [0, 1, 0], along: [0, 0, 1], width: 1, power: 0.5 }]);
        fx.step(0.05);
      }
      return fx.now();
    };
    const a = run();
    expect(a).toEqual(run());
    expect(a.particles.count).toBeGreaterThan(10);
    expect(a.particles.data.every(Number.isFinite)).toBe(true);
    expect(rows(a.particles.data).every((p) => p[3]! > 0 && p[7]! >= 0 && p[7]! <= 1)).toBe(true);
  });

  it('smoke by the second, however the time is cut up', () => {
    const count = (parts: number) => {
      const fx = new Effects();
      for (let i = 0; i < parts; i++) fx.smoke(1, [0, 0, 0], 1, 1 / parts, { rate: 8 });
      return fx.now().particles.count;
    };
    expect(count(1)).toBe(8);
    expect(Math.abs(count(64) - 8)).toBeLessThanOrEqual(1);
  });

  it('burn out, flash and all, and never grow past their most', () => {
    const fx = new Effects(50);
    for (let i = 0; i < 9; i++) fx.burst([0, 0, 0], 1);
    expect(fx.now().particles.count).toBe(50);
    expect(fx.now().lights.length).toBe(9);
    for (let i = 0; i < 60; i++) fx.step(0.1);
    expect(fx.now()).toEqual({ particles: { data: new Float32Array(0), count: 0 }, lights: [] });
  });

  it('are laid furthest first', () => {
    const data = new Float32Array(3 * PARTICLE_FLOATS);
    [5, 9, 1].forEach((z, i) => (data[i * PARTICLE_FLOATS + 2] = z));
    expect(rows(farthestFirst({ data, count: 3 }, [0, 0, 1])).map((p) => p[2])).toEqual([9, 5, 1]);
    expect(rows(farthestFirst({ data, count: 3 }, [0, 0, -1])).map((p) => p[2])).toEqual([1, 5, 9]);
  });
});
