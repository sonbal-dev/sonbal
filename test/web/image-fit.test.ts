// Images handed back as image blocks keep their long side within 2000 px: a JPEG or PNG over it is shrunk, a WebP,
// AVIF or GIF over it is refused with a way to see it; anything within it comes back byte for byte.
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { describe, expect, it } from "vitest";
import { fitImage, IMAGE_MAX_SIDE, imageSize } from "../../src/web/image-fit.js";

function png(width: number, height: number): Uint8Array {
  const p = new PNG({ width, height });
  for (let i = 0; i < p.data.length; i += 4) { p.data[i] = 200; p.data[i + 1] = 100; p.data[i + 2] = 50; p.data[i + 3] = 255; }
  return new Uint8Array(PNG.sync.write(p));
}
function jpg(width: number, height: number): Uint8Array {
  const data = Buffer.alloc(width * height * 4, 128);
  return new Uint8Array(jpeg.encode({ data, width, height }, 80).data);
}
/** A WebP header (VP8X) stating a size, enough for the size reader. */
function webpHeader(width: number, height: number): Uint8Array {
  const b = new Uint8Array(40);
  b.set([...Buffer.from("RIFF")], 0); b.set([...Buffer.from("WEBPVP8X")], 8);
  const w = width - 1, h = height - 1;
  b.set([w & 255, (w >> 8) & 255, (w >> 16) & 255, h & 255, (h >> 8) & 255, (h >> 16) & 255], 24);
  return b;
}

describe("image size and fitting", () => {
  it("reads the size of PNG, JPEG, GIF and WebP headers", () => {
    expect(imageSize(png(30, 20), "image/png")).toEqual({ width: 30, height: 20 });
    expect(imageSize(jpg(31, 21), "image/jpeg")).toEqual({ width: 31, height: 21 });
    expect(imageSize(new Uint8Array([...Buffer.from("GIF89a"), 40, 1, 44, 1]), "image/gif")).toEqual({ width: 296, height: 300 });
    expect(imageSize(webpHeader(5000, 3000), "image/webp")).toEqual({ width: 5000, height: 3000 });
  });

  it("leaves an image within the limit as it is", () => {
    const small = png(IMAGE_MAX_SIDE, 10);
    expect(fitImage(small, "image/png")).toEqual({ bytes: small, mime: "image/png" });
  });

  it("shrinks a PNG and a JPEG over the limit to a long side of 2000 px, keeping the aspect and the colors", () => {
    const p = fitImage(png(3000, 1500), "image/png");
    expect(imageSize(p.bytes, p.mime)).toEqual({ width: 2000, height: 1000 });
    expect(p.note).toContain("shrunk from 3000×1500 to 2000×1000");
    expect([...PNG.sync.read(Buffer.from(p.bytes)).data.subarray(0, 4)]).toEqual([200, 100, 50, 255]);
    const j = fitImage(jpg(1200, 4000), "image/jpeg");
    expect(imageSize(j.bytes, j.mime)).toEqual({ width: 600, height: 2000 });
  });

  it("refuses a WebP over the limit, saying its size", () => {
    expect(() => fitImage(webpHeader(5000, 3000), "image/webp")).toThrow(/5000×3000 px, over 2000 px .* WEBP cannot be shrunk/);
  });
});
