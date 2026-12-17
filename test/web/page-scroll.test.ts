import { build } from "esbuild";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scrollThrough } from "../../src/web/page-scroll.js";
import { tmpDir } from "../helpers/tmp-dir.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A window `height` tall over a page `pageHeight` tall, scrolled at `start`. */
function fakeWindow(height: number, pageHeight: number, start = 0) {
  const w = {
    innerHeight: height, scrollX: 0, scrollY: start, moves: [] as number[],
    scrollBy(o: { top: number }) { w.scrollY = Math.min(pageHeight - height, w.scrollY + o.top); w.moves.push(w.scrollY); },
    scrollTo(o: { left: number; top: number }) { w.scrollY = o.top; w.moves.push(o.top); },
  };
  vi.stubGlobal("window", w);
  vi.stubGlobal("document", { scrollingElement: { scrollHeight: pageHeight }, documentElement: {} });
  return w;
}

describe("scrollThrough", () => {
  it("scrolls a tall page down a window at a time to its bottom, then back to where it was", async () => {
    vi.useFakeTimers();
    const w = fakeWindow(800, 3000, 100);
    const done = scrollThrough({ steps: 10, stepMs: 150 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await done).toBe(3);
    expect(w.moves).toEqual([900, 1700, 2200, 100]);
  });

  it("stops after `steps` windows on a page that keeps growing (an endless feed)", async () => {
    vi.useFakeTimers();
    const w = fakeWindow(800, 1_000_000);
    const done = scrollThrough({ steps: 10, stepMs: 150 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await done).toBe(10);
    expect(w.moves.at(-1)).toBe(0);
  });

  it("does nothing on a page that fits its window", async () => {
    const w = fakeWindow(800, 600);
    expect(await scrollThrough({ steps: 10, stepMs: 150 })).toBe(0);
    expect(w.moves).toEqual([]);
  });

  it("bundled as the builds bundle it, runs from its own source alone (Chrome and playwright serialize it)", async () => {
    const out = await build({
      entryPoints: [join(process.cwd(), "src/web/page-scroll.ts")], bundle: true, write: false, platform: "browser", format: "esm",
      target: "chrome125", logLevel: "silent",
    });
    const file = join(tmpDir("page-scroll-"), "page-scroll.mjs");
    writeFileSync(file, out.outputFiles[0]!.text);
    const mod = await import(pathToFileURL(file).href) as typeof import("../../src/web/page-scroll.js");
    const alone = new Function(`return (${String(mod.scrollThrough)});`)() as typeof scrollThrough;
    fakeWindow(800, 1200);
    expect(await alone({ steps: 10, stepMs: 1 })).toBe(1);
  });
});
