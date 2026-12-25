/**
 * Smoke, flame and sparks as they come and go: what a host says is burning or has burst, as particles (particles.ts)
 * and lights. No clock and no chance of its own: the same calls give the same picture.
 */
import { PARTICLE_FLOATS, type ParticleCloud } from './particles.js';
import type { PointLight, Vec3 } from './types.js';

type Colour = readonly [r: number, g: number, b: number];

/** A particle from its start to its end; pairs are eased from one to the other over its life. */
export interface Puff {
  at: Vec3;
  velocity: Vec3;
  /** Seconds. */
  life: number;
  /** Radii. */
  size: readonly [from: number, to: number];
  /** Linear light; what glows may be over 1. */
  colour: readonly [from: Colour, to: Colour];
  /** 0 to 1. It fades in at once and out over the last half. */
  cover: number;
  /** 0: smoke, lit by the scene; 1: a light of its own. */
  glow?: readonly [from: number, to: number];
  /** Share of its speed lost a second, and how fast it is taken up, or down, in units a second squared. */
  drag?: number;
  lift?: number;
  /** Seconds of its way that show as a tail behind it. */
  tail?: number;
  /** 0: a smooth ball; 1: a rag. */
  ragged?: number;
}

/** An engine, as it is now. */
export interface Jet {
  at: Vec3;
  /** Where its flame goes; its length is 1. */
  along: Vec3;
  /** Radius of the nozzle. */
  width: number;
  /** 0 to 1. */
  power: number;
  colour?: Colour;
  /** The flame's length at full power, in widths. */
  length?: number;
}

export const FLAME: Colour = [1, 0.46, 0.09];
export const PLASMA: Colour = [0.25, 0.6, 1];
const SMOKE: Colour = [0.16, 0.155, 0.15], ASH: Colour = [0.34, 0.33, 0.32];

interface Live extends Puff { age: number; seed: number }

const mix = (a: number, b: number, k: number): number => a + (b - a) * k;
const scale = (c: Colour, k: number): Colour => [c[0] * k, c[1] * k, c[2] * k];

export class Effects {
  private readonly puffs: Live[] = [];
  private readonly flashes: { at: Vec3; radius: number; colour: Colour; life: number; age: number }[] = [];
  private jets: { jet: Jet; seed: number }[] = [];
  /** What each source of smoke still owes, by its name. */
  private readonly owed = new Map<string | number, number>();
  private readonly most: number;
  private seed: number;
  private time = 0;

  constructor(most = 3000, seed = 1) {
    this.most = most;
    this.seed = seed;
  }

  private random(): number {
    this.seed = (Math.imul(this.seed, 48271) >>> 0) % 0x7fffffff || 1;
    return this.seed / 0x7fffffff;
  }
  /** Some way in a ball of radius 1. */
  private anywhere(): [number, number, number] {
    for (;;) {
      const v: [number, number, number] = [2 * this.random() - 1, 2 * this.random() - 1, 2 * this.random() - 1];
      if (v[0] ** 2 + v[1] ** 2 + v[2] ** 2 <= 1) return v;
    }
  }

  clear(): void {
    this.puffs.length = this.flashes.length = this.jets.length = 0;
    this.owed.clear();
  }

  add(p: Puff): void {
    // The oldest make room
    if (this.puffs.length >= this.most) this.puffs.shift();
    this.puffs.push({ ...p, age: 0, seed: this.random() });
  }

  /** The engines burning now, instead of those of the last call. */
  burn(jets: readonly Jet[]): void {
    this.jets = jets.map((jet, i) => ({ jet, seed: (i * 0.618) % 1 }));
  }

  /** Something bursts: a flash, fire that turns to smoke, and sparks. `size` is about how far the fire goes. */
  burst(at: Vec3, size: number, colour: Colour = FLAME): void {
    this.flashes.push({ at, radius: size * 0.5, colour: scale(colour, 1), life: 0.55, age: 0 });
    this.add({ at, velocity: [0, 0, 0], life: 0.16, size: [size * 0.5, size * 1.1], colour: [[4, 3, 1.6], scale(colour, 2.4)], cover: 0.9, glow: [1, 1] });
    for (let i = 0; i < 16; i++) {
      const v = this.anywhere(), far = size * 1.5;
      this.add({
        at: [at[0] + v[0] * size * 0.25, at[1] + v[1] * size * 0.25, at[2] + v[2] * size * 0.25], velocity: [v[0] * far, Math.abs(v[1]) * far, v[2] * far],
        life: 0.7 + 0.9 * this.random(), size: [size * 0.22, size * (0.45 + 0.35 * this.random())],
        colour: [scale(colour, 2.3), i % 2 ? SMOKE : ASH], cover: 0.85, glow: [1, 0], drag: 2.6, lift: size * 0.5, ragged: 0.75,
      });
    }
    for (let i = 0; i < 22; i++) {
      const v = this.anywhere(), far = size * (2.5 + 3 * this.random());
      this.add({
        at, velocity: [v[0] * far, (v[1] * 0.7 + 0.5) * far, v[2] * far], life: 0.5 + 0.7 * this.random(), size: [size * 0.012, size * 0.006],
        colour: [[5, 3, 0.9], scale(colour, 2.2)], cover: 1, glow: [1, 1], drag: 0.7, lift: -size * 3, tail: 0.1,
      });
    }
  }

  /** Smoke from something for so long; `name` keeps the count between calls. `size`: of the source. */
  smoke(name: string | number, at: Vec3, size: number, seconds: number, options: { rate?: number; velocity?: Vec3; colour?: Colour; fire?: number; life?: number } = {}): void {
    const { rate = 9, velocity: [x, y, z] = [0, 0, 0], colour = SMOKE, fire = 0, life = 2.4 } = options;
    let due = (this.owed.get(name) ?? 0) + rate * seconds;
    for (; due >= 1; due--) {
      const v = this.anywhere();
      this.add({
        at: [at[0] + v[0] * size * 0.3, at[1] + v[1] * size * 0.3, at[2] + v[2] * size * 0.3], velocity: [x + v[0] * size * 0.3, y + size * 0.8 + v[1] * size * 0.2, z + v[2] * size * 0.3],
        life: life * (0.7 + 0.6 * this.random()), size: [size * 0.35, size * 1.5], colour: [fire ? scale(FLAME, 2.2) : colour, colour],
        cover: 0.55, glow: [fire, 0], drag: 0.6, lift: size * 0.35, ragged: 0.8,
      });
    }
    this.owed.set(name, due);
  }

  /** Bits thrown up from a surface: dust, snow, spray. */
  kick(at: Vec3, size: number, count: number, colour: Colour): void {
    for (let i = 0; i < count; i++) {
      const v = this.anywhere();
      this.add({ at, velocity: [v[0] * size, Math.abs(v[1]) * size * 1.2, v[2] * size], life: 0.5 + 0.5 * this.random(), size: [size * 0.12, size * 0.4], colour: [colour, colour], cover: 0.4, drag: 2, lift: -size * 0.6, ragged: 0.6 });
    }
  }

  step(seconds: number): void {
    if (!(seconds > 0)) return;
    this.time += seconds;
    for (const list of [this.puffs, this.flashes] as { age: number; life: number }[][]) {
      let kept = 0;
      for (const p of list) if ((p.age += seconds) < p.life) list[kept++] = p;
      list.length = kept;
    }
    for (const p of this.puffs) {
      const slow = Math.exp(-(p.drag ?? 0) * seconds), [x, y, z] = p.velocity;
      p.at = [p.at[0] + x * seconds, p.at[1] + y * seconds, p.at[2] + z * seconds];
      p.velocity = [x * slow, y * slow + (p.lift ?? 0) * seconds, z * slow];
    }
  }

  /** Everything there is now. */
  now(): { particles: ParticleCloud; lights: PointLight[] } {
    const lit = this.jets.filter(({ jet }) => jet.power > 0.01), count = this.puffs.length + 3 * lit.length, data = new Float32Array(count * PARTICLE_FLOATS);
    const lights: PointLight[] = [];
    let o = 0;
    const put = (at: Vec3, size: number, colour: Colour, cover: number, tail: Vec3, glow: number, seed: number, ragged: number): void => {
      data.set([...at, size, ...colour, cover, ...tail, glow, seed, ragged, 0, 0], o);
      o += PARTICLE_FLOATS;
    };
    for (const p of this.puffs) {
      const k = p.age / p.life, soon = 1 - (1 - k) ** 2, [from, to] = p.colour, [g0, g1] = p.glow ?? [0, 0], tail = -(p.tail ?? 0);
      // Fire is out well before its smoke is gone
      const cool = g0 > g1 ? Math.min(1, k * 2.4) : k;
      put(p.at, mix(p.size[0], p.size[1], soon), [0, 1, 2].map((i) => mix(from[i]!, to[i]!, cool)) as unknown as Colour,
        p.cover * Math.min(1, k * 12 + 0.2) * Math.min(1, 2 * (1 - k)), [p.velocity[0] * tail, p.velocity[1] * tail, p.velocity[2] * tail], mix(g0, g1, cool), p.seed, p.ragged ?? 0);
    }
    for (const { jet, seed } of lit) {
      const { at, along, width, power, colour = FLAME, length = 9 } = jet;
      // The flicker is the sum of a few beats, so that it neither repeats nor jumps
      const t = this.time * 2 * Math.PI + seed * 40, flicker = 1 + 0.07 * Math.sin(t * 7.3) + 0.05 * Math.sin(t * 13.1 + 1) + 0.04 * Math.sin(t * 23.7 + 2);
      const reach = width * length * (0.25 + 0.75 * power) * flicker, tail = (k: number): Vec3 => [along[0] * reach * k, along[1] * reach * k, along[2] * reach * k];
      put(at, width * 1.35, scale(colour, 1.6 * (0.4 + power)), 0.55, tail(1), 1, seed, 0);
      put(at, width * 0.75, scale([0.5 + colour[0] * 0.5, 0.5 + colour[1] * 0.5, 0.5 + colour[2] * 0.5], 4 * (0.4 + power)), 0.9, tail(0.42), 1, seed, 0);
      put(at, width * 2.6 * flicker, scale(colour, 0.5 * power), 0.35, [0, 0, 0], 1, seed, 0);
      lights.push({ position: [at[0] + along[0] * width * 2, at[1] + along[1] * width * 2, at[2] + along[2] * width * 2], radius: width * (0.6 + 0.6 * power), colour: twelve(colour) });
    }
    for (const f of this.flashes) lights.push({ position: f.at, radius: f.radius * (1 - f.age / f.life), colour: twelve(f.colour) });
    return { particles: { data, count }, lights };
  }
}

/** As the passes take a light's colour. */
function twelve(c: Colour): number {
  const most = Math.max(...c, 1e-6);
  return c.reduce((all, v) => (all << 4) | Math.round(Math.min(1, (v / most) ** (1 / 2.2)) * 15), 0);
}
