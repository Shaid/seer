/** Behaviour in small examples. The proof against original routines is in the game repositories, see README. */
import { describe, expect, it } from 'vitest';
import { boxesOverlap, flatBox, moveAxis, penetrationX, pushApart, tickClip } from '../index.js';
import type { ClipTick } from '../index.js';

describe('tickClip', () => {
  /** Steps of 2, 1 and 3 frames; the last one is over or jumps to step 1. */
  const play = (lastEnd: number, frames: number): [number, ClipTick][] => {
    const length = [2, 1, 3];
    const p = { stepFrames: 2, stepEnd: 0, clipCursor: 1, step: 0 };
    const show = (o: typeof p, step: number): void => {
      Object.assign(o, {
        step,
        stepFrames: length[step],
        stepEnd: step === 2 ? lastEnd : 0,
        clipCursor: step + 1,
      });
    };
    return Array.from({ length: frames }, () => {
      const tick = tickClip(p, { next: 0, over: 1 }, show, (at) => at - 2);
      return [p.step, tick];
    });
  };
  it('goes through the steps, then jumps', () => {
    expect(play(9, 8).map(([step]) => step)).toEqual([0, 1, 2, 2, 2, 1, 2, 2]);
  });
  it('keeps the last step of a clip that is over and says so every frame', () => {
    expect(play(1, 8).slice(4)).toEqual([
      [2, 'same step'],
      [2, 'over'],
      [2, 'over'],
      [2, 'over'],
    ]);
  });
});

describe('moveAxis', () => {
  const axis = { position: 'x', velocity: 'v', acceleration: 'a' } as const;
  it('accelerates before it moves', () => {
    const o = { x: 0x10000, v: 0x100, a: -0x40 };
    expect(moveAxis(o, axis)).toBe(0xc000);
    expect(o).toEqual({ x: 0x1c000, v: 0xc0, a: -0x40 });
  });
  it('keeps the velocity in 16 bits', () => {
    const o = { x: 0, v: 0x7fff, a: 1 };
    moveAxis(o, axis);
    expect(o.v).toBe(-0x8000);
  });
});

describe('boxes', () => {
  const box = flatBox({ x: 2, y: -30, w: 20, h: 10 });
  const at = (x: number, mirrored = false, height = 0) => ({ x, height, depth: 0, mirrored });
  it('reads a rectangle of a sheet', () => {
    expect(box).toEqual({ x: 12, height: 25, depth: 0, halfX: 10, halfHeight: 5, halfDepth: 0 });
    expect(() => flatBox({ x: 0, y: 0, w: 3, h: 2 })).toThrow(/no whole half size/);
  });
  it('counts touching edges, not a gap of one pixel', () => {
    expect(boxesOverlap(at(0), box, at(20), box)).toBe(true);
    expect(boxesOverlap(at(0), box, at(21), box)).toBe(false);
    expect(boxesOverlap(at(0), box, at(0, false, 10), box)).toBe(true);
    expect(boxesOverlap(at(0), box, at(0, false, 11), box)).toBe(false);
  });
  it('mirrors the centre only', () => {
    // centres 12 and 44 - 12
    expect(boxesOverlap(at(0), box, at(44, true), box)).toBe(true);
    expect(boxesOverlap(at(0), box, at(45, true), box)).toBe(false);
  });
  it('compares depth', () => {
    const deep = { ...box, halfDepth: 4 };
    expect(boxesOverlap(at(0), deep, { ...at(0), depth: 4 }, box)).toBe(true);
    expect(boxesOverlap(at(0), deep, { ...at(0), depth: 5 }, box)).toBe(false);
  });

  it('pushes apart until the boxes just touch', () => {
    for (const mirrored of [false, true])
      for (let x = -19; x < 20; x++)
        for (const [ma, mb] of [
          [0, 0],
          [3, 1],
          [1, 3],
        ] as const) {
          const a = at(100, mirrored);
          const b = at(100 + x);
          if (!boxesOverlap(a, box, b, box)) continue;
          const [da, db] = pushApart(penetrationX(a, box, b, box), ma, mb, false);
          expect(Math.abs(penetrationX(at(100 + da, mirrored), box, at(100 + x + db), box))).toBe(
            0,
          );
        }
  });
  it('gives the odd pixel to the one that moved more', () => {
    expect(pushApart(5, 2, 1, false)).toEqual([-3, 2]);
    expect(pushApart(5, 1, 2, false)).toEqual([-2, 3]);
    expect(pushApart(-5, 1, 1, false)).toEqual([2, -3]);
    expect(pushApart(-5, 1, 1, true)).toEqual([2, -2]);
  });
});
