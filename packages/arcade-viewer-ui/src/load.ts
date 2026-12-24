/** Browser loading of shared-format files and their images. */
export interface FileEntry {
  /** Address of the `arcade.*` file. */
  url: string;
  label: string;
  group?: string;
}

export interface Bitmap {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
}

const absolute = (url: string): string => new URL(url, document.baseURI).href;
/** Address of a path that stands inside the file at `url`. */
export const beside = (url: string, path: string): string => new URL(path, absolute(url)).href;

export async function loadJson(url: string): Promise<unknown> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const text = await res.text();
  if (/^\s*</.test(text))
    throw new Error(
      `${url} is missing (the server answered with a page). Run the format converter first.`,
    );
  return JSON.parse(text) as unknown;
}

export async function loadBitmap(url: string, width: number, height: number): Promise<Bitmap> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  // No colour management and no premultiplying: the red channel is an index, not a colour.
  const image = await createImageBitmap(await res.blob(), {
    colorSpaceConversion: 'none',
    premultiplyAlpha: 'none',
  });
  if (image.width !== width || image.height !== height)
    throw new Error(`${url} is ${image.width}x${image.height}, the file says ${width}x${height}`);
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(image, 0, 0);
  return { width, height, rgba: ctx.getImageData(0, 0, width, height).data };
}

export function redChannel(b: Bitmap): Uint8Array {
  const out = new Uint8Array(b.width * b.height);
  for (let i = 0; i < out.length; i++) out[i] = b.rgba[i * 4]!;
  return out;
}
