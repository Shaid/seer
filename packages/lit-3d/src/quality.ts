/**
 * how much work a frame gets, and the governor that chooses it.
 */

export interface LitQuality {
  /** Internal size as a share of the output, each way. */
  scale: number;
  /** Output pixels a shadow-pass texel, each way. */
  div: number;
  /** Rays a shadow-pass texel: sun, ambient, each shadowing light. The filter sums 16 texels. */
  rays: readonly [sun: number, ambient: number, light: number];
}

/** Dearest first. */
export const LIT_LEVELS: readonly LitQuality[] = [
  { scale: 1, div: 1, rays: [4, 4, 2] },
  { scale: 1, div: 1, rays: [2, 2, 1] },
  { scale: 1, div: 2, rays: [3, 3, 1] },
  { scale: 1, div: 2, rays: [1, 2, 1] },
  { scale: 0.7, div: 2, rays: [1, 1, 1] },
  { scale: 0.5, div: 2, rays: [1, 1, 1] },
  { scale: 0.35, div: 2, rays: [1, 1, 0] },
];

/**
 * A picture at an old machine's resolution, shown as large square pixels. It is small enough for the best quality
 * everywhere. `smooth`: four samples a pixel instead of one.
 */
export interface Retro {
  /** Pixels from top to bottom; they are square, so the width follows. */
  lines: number;
  smooth: boolean;
}
/** The Amiga's and the ST's low resolution. */
export const RETRO_LINES = 200;

export type LitQualityChoice = 'auto' | 'high' | 'medium' | 'low';
export const LIT_CHOICES: Record<Exclude<LitQualityChoice, 'auto'>, number> = { high: 0, medium: 2, low: 4 };

/** GPU time a frame may take, in ms: leaves room for the rest of a 60 Hz frame. */
const BUDGET = 11;
/** Without a GPU timer, a frame interval over this in ms counts as too slow. */
const SLOW_INTERVAL = 24;
const WINDOW = 12;

/**
 * Picks a level from measured times. It goes down after a dozen slow frames (at once by several
 * levels if far over) and up only after a longer run with plenty to spare; each time a rise has
 * to be taken back it waits three times as long before the next, so it settles instead of hunting.
 */
export class LitGovernor {
  level: number;
  private times: number[] = [];
  private good = 0;
  private patience = 90;
  private rose = false;

  constructor(level = 2) {
    this.level = level;
  }

  /** One frame's GPU time in ms, when the browser can measure it. */
  gpuTime(ms: number): void {
    this.sample(ms / BUDGET, 0.4);
  }

  /** The time between two draws during playback, for browsers with no GPU timer. */
  interval(ms: number): void {
    // Gaps are a hidden tab or a pause, not a slow frame. A display's own rate says nothing about
    // how much is to spare, so a rise is a trial and the patience rule does the rest.
    if (ms < 1000) this.sample(ms / SLOW_INTERVAL, 0.75);
  }

  private sample(load: number, spare: number): void {
    this.times.push(load);
    this.good = load < spare ? this.good + 1 : 0;
    if (this.times.length < WINDOW) return;
    const median = [...this.times].sort((a, b) => a - b)[WINDOW >> 1]!;
    this.times.shift();
    if (median > 1 && this.level < LIT_LEVELS.length - 1) {
      this.level = Math.min(LIT_LEVELS.length - 1, this.level + (median > 4 ? 3 : median > 2 ? 2 : 1));
      if (this.rose) this.patience = Math.min(this.patience * 3, 7000);
      this.rose = false;
      this.reset();
    } else if (this.good >= this.patience && this.level > 0) {
      this.level--;
      this.rose = true;
      this.reset();
    }
  }

  /** Forget the measurements (the level, the size or the scene changed). */
  reset(): void {
    this.times = [];
    this.good = 0;
  }
}
