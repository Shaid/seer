/** Clip timing for viewing. Not the kernel's clip player: holds and endings are shortened so that a viewer keeps moving. */
import type { Clip, Frame } from '@seer-project/arcade-formats/sheet';

/** Ticks a hold or a finished clip is shown before the viewer goes on. */
export const HOLD_PREVIEW_TICKS = 60;

export interface Playhead {
  frame: number;
  /** Ticks already spent on `frame`; may be fractional. */
  elapsed: number;
}

export const START: Playhead = { frame: 0, elapsed: 0 };

/** Ticks a frame is shown. With `fullHolds` a hold lasts as long as its source count says. */
export const shownTicks = (f: Frame, fullHolds = false): number =>
  f.hold && !(fullHolds && f.ticks > 0) ? HOLD_PREVIEW_TICKS : f.ticks;

/** Advance by `ticks`. A loop goes back to its frame; every other ending rests on the last frame, then starts again. */
export function advance(clip: Clip, head: Playhead, ticks: number, fullHolds = false): Playhead {
  const { frames, end } = clip;
  if (frames.length === 0) return START;
  let { frame, elapsed } = head;
  elapsed += ticks;
  for (;;) {
    const last = frame === frames.length - 1;
    let length = shownTicks(frames[frame]!, fullHolds);
    if (last && end.kind !== 'loop') length = Math.max(length, HOLD_PREVIEW_TICKS);
    if (elapsed < length) return { frame, elapsed };
    elapsed -= length;
    frame = !last ? frame + 1 : end.kind === 'loop' ? end.to : 0;
  }
}

export function stepFrame(clip: Clip, frame: number, by: number): number {
  const n = clip.frames.length;
  return n ? (((frame + by) % n) + n) % n : 0;
}

/** Ending in words. */
export function describeEnd(clip: Clip): string {
  const e = clip.end;
  if (e.kind === 'loop') return e.to === 0 ? 'loops' : `loops to frame ${e.to + 1}`;
  if (e.kind === 'next') return `goes on in ${e.clip}${e.frame ? ` at frame ${e.frame + 1}` : ''}`;
  return { hold: 'holds the last frame', remove: 'disappears', unknown: 'ending not decoded' }[
    e.kind
  ];
}
