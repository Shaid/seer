/** Placing and colouring cels and boxes. No DOM. */
import { decodePixel, penColour } from '@seer-project/arcade-formats';
import type {
  ArcadeSheet,
  Box,
  Cel,
  Clip,
  Frame,
  Palette,
  PixelEncoding,
} from '@seer-project/arcade-formats';

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface Placement extends Rect {
  mirrorX: boolean;
  mirrorY: boolean;
}

/** Where a frame's picture goes relative to the actor's origin. `turned` = the whole actor faces the other way. */
export function placeCel(cel: Cel, frame: Frame, turned: boolean): Placement {
  const flipX = frame.flipX === true;
  const mirrorX = flipX !== turned;
  const mirrorY = frame.flipY === true;
  const shift = frame.offsetX ?? 0;
  return {
    left: (mirrorX ? cel.originX - cel.w : -cel.originX) + (turned ? -shift : shift),
    top: (mirrorY ? cel.originY - cel.h : -cel.originY) + (frame.offsetY ?? 0),
    width: cel.w,
    height: cel.h,
    mirrorX,
    mirrorY,
  };
}

export const placeBox = (b: Box, turned: boolean): Rect => ({
  left: turned ? -b.x - b.w : b.x,
  top: b.y,
  width: b.w,
  height: b.h,
});

/** Rectangle around the origin and everything the clip shows, for both facings. */
export function clipBounds(sheet: ArcadeSheet, clip: Clip): Rect {
  let left = -8;
  let top = -8;
  let right = 8;
  let bottom = 8;
  for (const f of clip.frames)
    for (const turned of [false, true]) {
      const parts: Rect[] = (f.boxes ?? []).map((i) => placeBox(sheet.boxes![i]!, turned));
      if (f.cel !== null) parts.push(placeCel(sheet.cels[f.cel]!, f, turned));
      for (const r of parts) {
        left = Math.min(left, r.left);
        top = Math.min(top, r.top);
        right = Math.max(right, r.left + r.width);
        bottom = Math.max(bottom, r.top + r.height);
      }
    }
  return { left, top, width: right - left, height: bottom - top };
}

/** RGBA of one cel from the indexed atlas. A pen the source defines no colour for is magenta. */
export function colourCel(
  indices: Uint8Array,
  atlasWidth: number,
  encoding: PixelEncoding,
  cel: Cel,
  palette: Palette,
): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(cel.w * cel.h * 4);
  for (let y = 0; y < cel.h; y++)
    for (let x = 0; x < cel.w; x++) {
      const p = decodePixel(indices[(cel.y + y) * atlasWidth + cel.x + x]!, encoding);
      if (p < 0) continue;
      const slot = Math.floor(p / encoding.pens);
      const rgb = penColour(palette, cel.lines ? (cel.lines[slot] ?? -1) : slot, p % encoding.pens);
      out.set(rgb ?? [255, 0, 255], (y * cel.w + x) * 4);
      out[(y * cel.w + x) * 4 + 3] = 255;
    }
  return out;
}

/** The same rectangle of the already coloured atlas. */
export function cutCel(
  rgba: Uint8Array | Uint8ClampedArray,
  atlasWidth: number,
  cel: Cel,
): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(cel.w * cel.h * 4);
  for (let y = 0; y < cel.h; y++) {
    const from = ((cel.y + y) * atlasWidth + cel.x) * 4;
    out.set(rgba.subarray(from, from + cel.w * 4), y * cel.w * 4);
  }
  return out;
}
