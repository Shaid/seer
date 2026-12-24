/** One screen of a stage as RGBA. No DOM. */
import { decodePixel, penColour, tileIndex, unpackCell } from '@seer-project/arcade-formats';
import type {
  ArcadeStage,
  ArcadeTileset,
  GridLayer,
  Point,
  StageLayer,
} from '@seer-project/arcade-formats';

export interface TilesetPixels {
  tileset: ArcadeTileset;
  /** One byte per pixel. */
  indices: Uint8Array;
}

export interface StagePixels {
  tilesets: ReadonlyMap<string, TilesetPixels>;
  /** RGBA of image layers by layer id. */
  images: ReadonlyMap<string, Uint8Array | Uint8ClampedArray>;
}

export interface StageView {
  camera: Point;
  palette: number;
  hidden: ReadonlySet<string>;
}

/** Top-left corner of the screen in the layer's own pixels. */
export function layerPosition(stage: ArcadeStage, layer: StageLayer, camera: Point): Point {
  const { start, ratioX, ratioY } = layer.scroll;
  return {
    x: start.x + Math.floor((camera.x - stage.camera.start.x) * ratioX),
    y: start.y + Math.floor((camera.y - stage.camera.start.y) * ratioY),
  };
}

export function layerSize(
  layer: StageLayer,
  tile: (id: string) => number,
): { width: number; height: number } {
  if (layer.kind === 'image') return { width: layer.width, height: layer.height };
  const t = tile(layer.tileset);
  return { width: layer.cols * t, height: layer.rows * t };
}

export interface CameraRange {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/** Where a viewer may move the camera: the stage's clamp, but not off the layer. Always contains the start. */
export function cameraRange(stage: ArcadeStage, tile: (id: string) => number): CameraRange {
  const layer = stage.layers.find((l) => l.id === stage.camera.layer)!;
  const size = layerSize(layer, tile);
  const { start, clamp } = stage.camera;
  const endX = Math.max(0, size.width - (layer.wrapX ? 1 : stage.screen.width));
  const endY = Math.max(0, size.height - (layer.wrapY ? 1 : stage.screen.height));
  return {
    minX: Math.min(start.x, clamp?.minX ?? 0),
    maxX: Math.max(start.x, Math.min(clamp?.maxX ?? endX, endX)),
    minY: Math.min(start.y, clamp?.minY ?? 0),
    maxY: Math.max(start.y, Math.min(clamp?.maxY ?? endY, endY)),
  };
}

const wrap = (v: number, size: number): number => ((v % size) + size) % size;

export function renderStage(
  stage: ArcadeStage,
  pixels: StagePixels,
  view: StageView,
): Uint8ClampedArray<ArrayBuffer> {
  const { width, height } = stage.screen;
  const out = new Uint8ClampedArray(width * height * 4);
  const back = stage.backdrop ?? [0, 0, 0];
  for (let i = 0; i < out.length; i += 4) out.set([back[0], back[1], back[2], 255], i);
  for (const layer of stage.layers) {
    if (view.hidden.has(layer.id)) continue;
    const at = layerPosition(stage, layer, view.camera);
    if (layer.kind === 'grid') drawGrid(out, stage, layer, at, pixels, view.palette);
    else drawImage(out, stage, layer.width, layer.height, layer, at, pixels.images.get(layer.id));
  }
  return out;
}

function drawImage(
  out: Uint8ClampedArray,
  stage: ArcadeStage,
  w: number,
  h: number,
  layer: StageLayer,
  at: Point,
  rgba: Uint8Array | Uint8ClampedArray | undefined,
): void {
  if (!rgba) return;
  const { width, height } = stage.screen;
  for (let y = 0; y < height; y++) {
    const wy = layer.wrapY ? wrap(at.y + y, h) : at.y + y;
    if (wy < 0 || wy >= h) continue;
    for (let x = 0; x < width; x++) {
      const wx = layer.wrapX ? wrap(at.x + x, w) : at.x + x;
      if (wx < 0 || wx >= w) continue;
      const from = (wy * w + wx) * 4;
      if (rgba[from + 3]! < 128) continue;
      const to = (y * width + x) * 4;
      for (let k = 0; k < 3; k++) out[to + k] = rgba[from + k]!;
    }
  }
}

function drawGrid(
  out: Uint8ClampedArray,
  stage: ArcadeStage,
  layer: GridLayer,
  at: Point,
  pixels: StagePixels,
  paletteIndex: number,
): void {
  const source = pixels.tilesets.get(layer.tileset);
  if (!source) return;
  const { tileset, indices } = source;
  const { width, height } = stage.screen;
  const { tile, encoding, columns } = tileset;
  const find = tileIndex(tileset);
  const palette = stage.palettes[paletteIndex]!;
  for (let row = Math.floor(at.y / tile); row * tile < at.y + height; row++) {
    const r = layer.wrapY ? wrap(row, layer.rows) : row;
    if (r < 0 || r >= layer.rows) continue;
    for (let col = Math.floor(at.x / tile); col * tile < at.x + width; col++) {
      const c = layer.wrapX ? wrap(col, layer.cols) : col;
      if (c < 0 || c >= layer.cols) continue;
      const code = layer.codes[r * layer.cols + c]!;
      if (code < 0) continue;
      const n = find(code);
      const { line, flipX, flipY } = unpackCell(layer.attrs[r * layer.cols + c]!);
      const tx = n === undefined ? 0 : (n % columns) * tile;
      const ty = n === undefined ? 0 : Math.floor(n / columns) * tile;
      const colours = Array.from(
        { length: encoding.pens },
        (_, pen) => penColour(palette, line, pen) ?? ([255, 0, 255] as const),
      );
      for (let y = 0; y < tile; y++) {
        const sy = row * tile + y - at.y;
        if (sy < 0 || sy >= height) continue;
        for (let x = 0; x < tile; x++) {
          const sx = col * tile + x - at.x;
          if (sx < 0 || sx >= width) continue;
          // A code the tileset does not have is shown in magenta, never dropped.
          let rgb: readonly [number, number, number] = [255, 0, 255];
          if (n !== undefined) {
            const v =
              indices[
                (ty + (flipY ? tile - 1 - y : y)) * tileset.width + tx + (flipX ? tile - 1 - x : x)
              ]!;
            const p = decodePixel(v, encoding);
            if (p < 0) continue;
            rgb = colours[p % encoding.pens]!;
          }
          const to = (sy * width + sx) * 4;
          out[to] = rgb[0];
          out[to + 1] = rgb[1];
          out[to + 2] = rgb[2];
        }
      }
    }
  }
}
