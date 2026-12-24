/** Adding later findings (boxes, names) to a finished sheet. The input is not changed; everything it had stays. */
import type { Confidence } from './common.js';
import type { ArcadeSheet, Box, Clip } from './sheet.js';
import { validateSheet } from './sheet.js';

/**
 * Appends `boxes` to the sheet's table. `pick` returns, per frame, indices into THIS call's `boxes`; they are added to
 * what the frame already has, so hurt boxes today and push boxes later is two calls.
 */
export function addBoxes(
  sheet: ArcadeSheet,
  boxes: readonly Box[],
  pick: (clip: Clip, frameIndex: number) => readonly number[] | undefined,
): ArcadeSheet {
  const first = sheet.boxes?.length ?? 0;
  return validateSheet({
    ...sheet,
    boxes: [...(sheet.boxes ?? []), ...boxes],
    clips: sheet.clips.map((clip) => ({
      ...clip,
      frames: clip.frames.map((f, i) => {
        const add = pick(clip, i);
        return add?.length
          ? { ...f, boxes: [...(f.boxes ?? []), ...add.map((b) => first + b)] }
          : f;
      }),
    })),
  });
}

/** Names clips by id. An id the sheet does not have is an error. */
export function nameClips(
  sheet: ArcadeSheet,
  names: Record<string, { name: string; confidence: Confidence }>,
): ArcadeSheet {
  const known = new Set(sheet.clips.map((c) => c.id));
  for (const id in names) if (!known.has(id)) throw new Error(`nameClips: no clip "${id}"`);
  return validateSheet({
    ...sheet,
    clips: sheet.clips.map((c) =>
      names[c.id] ? { ...c, name: names[c.id]!.name, nameConfidence: names[c.id]!.confidence } : c,
    ),
  });
}
