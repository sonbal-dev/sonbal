import { rmSync } from "node:fs";
import { join } from "node:path";
import { buildSync } from "esbuild";
import jpeg from "jpeg-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fitImageInWorker } from "../../src/web/convert/index.js";
import { imageSize, IMAGE_MAX_SIDE } from "../../src/web/image-fit.js";
import { tmpDir } from "../helpers/tmp-dir.js";

const photo = (w: number, h: number): Uint8Array => {
  const d = Buffer.alloc(w * h * 4);
  for (let i = 0; i < d.length; i += 4) { d[i] = i & 255; d[i + 1] = (i >> 8) & 255; d[i + 2] = 90; d[i + 3] = 255; }
  return new Uint8Array(jpeg.encode({ data: d, width: w, height: h }, 80).data);
};

describe("image shrinking in the converter worker", () => {
  let dir: string;
  let workerFile: string;
  beforeAll(() => {
    dir = tmpDir("sonbal-fit-");
    workerFile = join(dir, "worker.mjs");
    buildSync({ entryPoints: ["src/web/convert/worker.ts"], outfile: workerFile, bundle: true, platform: "node", format: "esm", target: "node22", logLevel: "silent",
      banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" } });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("shrinks a large JPEG off the daemon thread, which stays free meanwhile", async () => {
    const big = photo(3000, 2000);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    const r = await fitImageInWorker(big, "image/jpeg", { workerFile });
    clearInterval(timer);
    const size = imageSize(r.bytes, r.mime)!;
    expect(Math.max(size.width, size.height)).toBeLessThanOrEqual(IMAGE_MAX_SIDE);
    expect(r.note).toBeTruthy();
    expect(ticks).toBeGreaterThan(5);   // the event loop ran while the picture was being shrunk
  }, 60_000);

  it("a small image comes back as it was", async () => {
    const small = photo(400, 300);
    expect((await fitImageInWorker(small, "image/jpeg", { workerFile })).bytes.length).toBe(small.length);
  }, 60_000);
});
