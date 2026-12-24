/** Animation: a clip is a row of steps, each shown for a number of frames. */

/** End codes of a step that are not a jump. A game without one of them passes a number it never uses. */
export interface ClipCodes {
  readonly next: number;
  readonly over: number;
}

/** The animation state of an object. */
export interface ClipPlayer {
  /** Frames left of the current step. */
  stepFrames: number;
  /** What to do when the time is over: a code of the game, see {@link ClipCodes}. */
  readonly stepEnd: number;
  /** Where the clip goes on: the next step, or the place of a jump. */
  clipCursor: number;
}

export type ClipTick = 'same step' | 'new step' | 'over';

/**
 * One frame passes. A clip that is over keeps its last step and says so every frame. `show` puts a step into the object
 * and moves the cursor behind it; `jump` reads where a jump at the cursor goes. Every end code other than the two in
 * `codes` is a jump.
 */
export function tickClip<P extends ClipPlayer>(
  p: P,
  codes: ClipCodes,
  show: (p: P, step: number) => void,
  jump: (at: number) => number,
): ClipTick {
  p.stepFrames -= 1;
  if (p.stepFrames !== 0) return 'same step';
  if (p.stepEnd === codes.over) {
    p.stepFrames = 1;
    return 'over';
  }
  show(p, p.stepEnd === codes.next ? p.clipCursor : jump(p.clipCursor));
  return 'new step';
}
