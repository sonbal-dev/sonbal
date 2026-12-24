// Images handed back as image blocks (read_image, read_url images: attach) are kept within IMAGE_MAX_SIDE px on their
// long side, as screenshots are (SHOT_MAX_SIDE). Claude refuses an image over 2000 px once a conversation holds many
// images, and that stops the whole conversation, not only this answer. A JPEG or PNG over the limit is shrunk here
// (pure JavaScript: the bundle has no native code); a WebP, AVIF or GIF over it cannot be, and is refused with a
// way to see it (a screenshot of it in the browser).
import jpeg from "jpeg-js";
import { PNG } from "pngjs";

export const IMAGE_MAX_SIDE = 2000;
const JPEG_QUALITY = 85;

export interface Size { width: number; height: number }

const u16be = (b: Uint8Array, i: number): number => (b[i]! << 8) | b[i + 1]!;
const u32be = (b: Uint8Array, i: number): number => ((b[i]! << 24) >>> 0) + (b[i + 1]! << 16) + (b[i + 2]! << 8) + b[i + 3]!;
const u16le = (b: Uint8Array, i: number): number => b[i]! | (b[i + 1]! << 8);
const u24le = (b: Uint8Array, i: number): number => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);

/** The pixel size an image's header states; undefined when it cannot be read. */
export function imageSize(bytes: Uint8Array, mime: string): Size | undefined {
  try {
    if (mime === "image/png" && bytes.length >= 24) return { width: u32be(bytes, 16), height: u32be(bytes, 20) };
    if (mime === "image/gif" && bytes.length >= 10) return { width: u16le(bytes, 6), height: u16le(bytes, 8) };
    if (mime === "image/jpeg") {
      let i = 2;
      while (i + 9 < bytes.length) {
        if (bytes[i] !== 0xff) { i++; continue; }
        const marker = bytes[i + 1]!;
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
        const len = u16be(bytes, i + 2);
        // SOF0-SOF15 except DHT (C4), JPG (C8) and DAC (CC) carry the frame size.
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: u16be(bytes, i + 5), width: u16be(bytes, i + 7) };
        i += 2 + len;
      }
      return undefined;
    }
    if (mime === "image/webp" && bytes.length >= 30) {
      const chunk = String.fromCharCode(...bytes.slice(12, 16));
      if (chunk === "VP8 ") return { width: u16le(bytes, 26) & 0x3fff, height: u16le(bytes, 28) & 0x3fff };
      if (chunk === "VP8L") { const v = u32be(Uint8Array.from(bytes.slice(21, 25)).reverse(), 0); return { width: (v & 0x3fff) + 1, height: ((v >>> 14) & 0x3fff) + 1 }; }
      if (chunk === "VP8X") return { width: u24le(bytes, 24) + 1, height: u24le(bytes, 27) + 1 };
      return undefined;
    }
    if (mime === "image/avif") {
      for (let i = 0; i + 16 < bytes.length; i++) {
        if (bytes[i] === 0x69 && bytes[i + 1] === 0x73 && bytes[i + 2] === 0x70 && bytes[i + 3] === 0x65) return { width: u32be(bytes, i + 8), height: u32be(bytes, i + 12) };
      }
    }
  } catch { /* an image too short for its header */ }
  return undefined;
}

/** RGBA pixels shrunk by area averaging (each target pixel is the mean of the source pixels it covers). */
function shrink(src: Uint8Array, sw: number, sh: number, tw: number, th: number): Uint8Array {
  const out = new Uint8Array(tw * th * 4);
  const fx = sw / tw, fy = sh / th;
  for (let y = 0; y < th; y++) {
    const y0 = Math.floor(y * fy), y1 = Math.max(y0 + 1, Math.min(sh, Math.floor((y + 1) * fy)));
    for (let x = 0; x < tw; x++) {
      const x0 = Math.floor(x * fx), x1 = Math.max(x0 + 1, Math.min(sw, Math.floor((x + 1) * fx)));
      let r = 0, g = 0, b = 0, a = 0;
      for (let yy = y0; yy < y1; yy++) {
        let p = (yy * sw + x0) * 4;
        for (let xx = x0; xx < x1; xx++, p += 4) { r += src[p]!; g += src[p + 1]!; b += src[p + 2]!; a += src[p + 3]!; }
      }
      const n = (y1 - y0) * (x1 - x0), o = (y * tw + x) * 4;
      out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = a / n;
    }
  }
  return out;
}

export interface Fitted { bytes: Uint8Array; mime: string; note?: string }

/** The image within IMAGE_MAX_SIDE: as it is, or shrunk (JPEG, PNG). Throws for a WebP, AVIF or GIF over the limit. */
export function fitImage(bytes: Uint8Array, mime: string): Fitted {
  const size = imageSize(bytes, mime);
  if (!size || Math.max(size.width, size.height) <= IMAGE_MAX_SIDE) return { bytes, mime };
  const k = IMAGE_MAX_SIDE / Math.max(size.width, size.height);
  const tw = Math.max(1, Math.round(size.width * k)), th = Math.max(1, Math.round(size.height * k));
  const was = `${size.width}×${size.height}`;
  try { return shrinkTo(bytes, mime, tw, th, was); } catch (e) {
    if (e instanceof CannotShrink) throw e;
    throw new Error(`the image says it is ${was} px, over ${IMAGE_MAX_SIDE} px on its long side, and it could not be decoded to shrink it (${e instanceof Error ? e.message : String(e)})`);
  }
}

/** A PNG drawn at `by` (below 1) of its size, every pixel counted (a browser's own scaled capture drops thin lines), as a PNG or a JPEG. */
export function shrinkPng(bytes: Uint8Array, by: number, jpegQuality?: number): Fitted {
  const d = PNG.sync.read(Buffer.from(bytes));
  const tw = Math.max(1, Math.round(d.width * by)), th = Math.max(1, Math.round(d.height * by));
  const data = Buffer.from(shrink(d.data, d.width, d.height, tw, th));
  if (jpegQuality !== undefined) return { bytes: new Uint8Array(jpeg.encode({ data, width: tw, height: th }, jpegQuality).data), mime: "image/jpeg" };
  const png = new PNG({ width: tw, height: th });
  png.data = data;
  return { bytes: new Uint8Array(PNG.sync.write(png, { deflateLevel: 3 })), mime: "image/png" };
}

export interface Rect { left: number; top: number; right: number; bottom: number }

/** The picture (base64) of a `size` screen with these areas painted over. Throws for one that cannot be decoded here. */
export function blackOut(base64: string, mime: string, size: Size, areas: readonly Rect[]): string {
  if (size.width <= 0 || size.height <= 0) throw new Error("the screen's size is not known");
  const bytes = Buffer.from(base64, "base64");
  const png = mime === "image/png" ? PNG.sync.read(bytes) : undefined;
  if (png === undefined && mime !== "image/jpeg") throw new Error(`a ${mime} cannot be painted here`);
  const d = png ?? jpeg.decode(bytes, { useTArray: true, maxMemoryUsageInMB: 1024 });
  const kx = d.width / size.width, ky = d.height / size.height;
  for (const a of areas) {
    const x0 = Math.max(0, Math.floor(a.left * kx) - 1), x1 = Math.min(d.width, Math.ceil(a.right * kx) + 1);
    const y0 = Math.max(0, Math.floor(a.top * ky) - 1), y1 = Math.min(d.height, Math.ceil(a.bottom * ky) + 1);
    for (let y = y0; y < y1; y++) for (let x = x0, p = (y * d.width + x0) * 4; x < x1; x++, p += 4) { d.data[p] = d.data[p + 1] = d.data[p + 2] = 128; d.data[p + 3] = 255; }
  }
  return (png !== undefined ? PNG.sync.write(png) : jpeg.encode({ data: Buffer.from(d.data), width: d.width, height: d.height }, JPEG_QUALITY).data).toString("base64");
}

class CannotShrink extends Error {}

function shrinkTo(bytes: Uint8Array, mime: string, tw: number, th: number, was: string): Fitted {
  if (mime === "image/jpeg") {
    const d = jpeg.decode(Buffer.from(bytes), { useTArray: true, maxMemoryUsageInMB: 1024 });
    const data = shrink(d.data, d.width, d.height, tw, th);
    const out = jpeg.encode({ data, width: tw, height: th }, JPEG_QUALITY).data;
    return { bytes: new Uint8Array(out), mime, note: `shrunk from ${was} to ${tw}×${th} px (long side at most ${IMAGE_MAX_SIDE})` };
  }
  if (mime === "image/png") {
    const d = PNG.sync.read(Buffer.from(bytes));
    const data = shrink(d.data, d.width, d.height, tw, th);
    const png = new PNG({ width: tw, height: th });
    png.data = Buffer.from(data);
    return { bytes: new Uint8Array(PNG.sync.write(png)), mime, note: `shrunk from ${was} to ${tw}×${th} px (long side at most ${IMAGE_MAX_SIDE})` };
  }
  throw new CannotShrink(`the image is ${was} px, over ${IMAGE_MAX_SIDE} px on its long side, and a ${mime.slice(6).toUpperCase()} cannot be shrunk here`);
}
