// What a screenshot shows while the context filter paints over it, in the installed Chrome on a temporary profile.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PiecesAnswer } from "../../src/filter/filter.js";
import { plainDoc } from "../../src/filter/segment.js";
import { findBrowser } from "../../src/web/browser/find.js";
import { maskTab } from "../../src/web/control/shot-mask.js";
import type { ToolSession } from "../../src/web/control/tool-session.js";
import { tmpDir } from "../helpers/tmp-dir.js";

const chrome = findBrowser();
const PIC = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='60' height='30'%3E%3Crect width='60' height='30' fill='red'/%3E%3C/svg%3E";
const HTML = `<!doctype html><meta charset=utf-8><style>*{transition:all 1s}body{margin:0;background:#fff;font:20px sans-serif}div,p,article{margin:0;height:40px}</style>
<article id=card><a href="#x"><img src="${PIC}" width=60 height=30> <b>총선</b> 후보 <u>토론회</u></a></article>
<article id=stay><img src="${PIC}" width=60 height=30> 김치찌개 끓이는 법</article>
<p id=mixed><span id=a>비가 온다. </span><span id=b>총선 이야기다. </span><span id=c>해가 뜬다.</span></p>
<div id=host></div>
<iframe id=frame style="border:0;width:300px;height:40px" srcdoc="<style>body{margin:0;font:20px sans-serif}</style><span id=in>총선 광고판</span>"></iframe>
<p id=below style="margin-top:3000px">총선 아래쪽 글이다.</p>
<script>document.getElementById("host").attachShadow({mode:"open"}).innerHTML = "<span id=deep>총선 그림자 글</span><img alt='총선 포스터' width=60 height=30 src=\\"${PIC}\\">";</script>`;

describe.skipIf(!chrome)("a screenshot under the context filter (installed Chrome, temporary profile)", () => {
  let context: import("playwright-core").BrowserContext;
  let page: import("playwright-core").Page;
  let ts: ToolSession;
  const asked: string[][] = [];
  let failed: string | undefined;
  beforeAll(async () => {
    const { chromium } = await import("playwright-core");
    context = await chromium.launchPersistentContext(tmpDir("mask-"), { executablePath: chrome!.path, headless: true, viewport: { width: 600, height: 400 } });
    page = context.pages()[0] ?? await context.newPage();
    await page.setContent(HTML);
    await page.frameLocator("#frame").locator("#in").waitFor();
    const cdp = await context.newCDPSession(page);
    ts = { session: {
      frames: () => [{}], filterHides: false,
      command: (_tab: number, method: string, params: object) => cdp.send(method as "Runtime.evaluate", params as { expression: string }),
      textFilter: () => async (texts: string[]): Promise<PiecesAnswer> => {
        asked.push(texts);
        const doc = plainDoc(texts);
        return { cuts: doc.blocks.map((b) => b.units.map((id) => doc.units[id]!).filter((u) => u.text.includes("총선")).map((u) => ({ start: u.start - b.start, end: u.end - b.start, rule: "정치" }))), ...(failed !== undefined ? { failed } : {}) };
      },
    } } as unknown as ToolSession;
  }, 60_000);
  afterAll(async () => { await context?.close(); }, 60_000);   // slow to close while the whole suite runs

  const VIEW = { x: 0, y: 0, width: 600, height: 400 };
  /** How many pixels of the element are not white on a picture of the page. */
  const ink = async (selector: string, frame?: string): Promise<number> => {
    const b = (await (frame ? page.frameLocator(frame).locator(selector) : page.locator(selector)).boundingBox())!;
    const shot = (await page.screenshot({ clip: b })).toString("base64");
    return page.evaluate(async (data) => {
      const i = new Image();
      i.src = `data:image/png;base64,${data}`;
      await i.decode();
      const c = new OffscreenCanvas(i.width, i.height).getContext("2d")!;
      c.drawImage(i, 0, 0);
      const d = c.getImageData(0, 0, i.width, i.height).data;
      let n = 0;
      for (let k = 0; k < d.length; k += 4) if (d[k]! < 245 || d[k + 1]! < 245 || d[k + 2]! < 245) n++;
      return n;
    }, shot);
  };
  const all = async (): Promise<Record<string, number>> => ({
    card: await ink("#card"), stay: await ink("#stay"), a: await ink("#a"), b: await ink("#b"), c: await ink("#c"), deep: await ink("#deep"), poster: await ink("#host img"), frame: await ink("#in", "#frame"),
  });

  it("paints over words and their picture, in a shadow root and a frame too, and gives everything back", async () => {
    const [before, html] = [await all(), await page.content()];
    expect(Object.values(before).every((n) => n > 20)).toBe(true);
    const mask = (await maskTab(ts, 1, VIEW))!;
    const during = await all();
    expect(during).toEqual({ ...before, card: 0, b: 0, deep: 0, poster: 0, frame: 0 });
    expect(await page.content()).toBe(html);   // no element was touched
    await mask.restore();
    expect(await all()).toEqual(before);
    expect(asked.flat()).toContain("비가 온다. 총선 이야기다. 해가 뜬다.");
    expect(asked.flat().join()).not.toContain("아래쪽");   // what the picture does not show is not asked about
    expect(mask.notes).toEqual([]);
  });

  it("the part a clip shows is judged where it is, scrolled or not", async () => {
    asked.length = 0;
    const y = await page.evaluate(() => document.getElementById("below")!.getBoundingClientRect().top + scrollY);
    const mask = (await maskTab(ts, 1, { x: 0, y: y - 5, width: 600, height: 60 }))!;
    expect(asked[0]).toEqual(expect.arrayContaining(["총선 아래쪽 글이다."]));
    expect(asked[0]!.join()).not.toContain("김치찌개");
    await mask.restore();
  });

  it("judges anew for each picture: the rules may have changed", async () => {
    asked.length = 0;
    for (let i = 0; i < 2; i++) await (await maskTab(ts, 1, VIEW))!.restore();
    expect(asked).toHaveLength(2);
    expect(asked[1]).toEqual(asked[0]);
  });

  it("says when a text could not be judged", async () => {
    failed = "the context filter could not judge 1 of the 2 texts here";
    const mask = (await maskTab(ts, 1, VIEW))!;
    expect(mask.notes).toEqual([failed]);
    await mask.restore();
  });
});
