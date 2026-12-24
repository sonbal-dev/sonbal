// The page itself without what the context filter takes out, in the installed Chrome on a temporary profile. 총선 fits the rule.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PiecesAnswer } from "../../src/filter/filter.js";
import { plainDoc } from "../../src/filter/segment.js";
import { findBrowser } from "../../src/web/browser/find.js";
import { Eraser } from "../../src/web/control/erase.js";
import { tmpDir } from "../helpers/tmp-dir.js";

const chrome = findBrowser();
const PIC = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='60' height='30'/%3E";
const HTML = `<!doctype html><meta charset=utf-8><article id=card><img id=pic src="${PIC}"> <b>총선</b> 후보 <u>토론회</u></article><article><img id=keep src="${PIC}" alt="김치 사진"> 김치찌개 끓이는 법</article>
<p id=mixed><span id=a>비가 온다. </span><span>이번 총</span><b>선 이야기다. </b><span id=c>해가 뜬다.</span></p><p id=hidden style="display:none">숨은 총선 글이다.</p>
<button id=btn title="총선 기사 열기">열기</button><div id=host></div><iframe id=frame srcdoc="<span id=in>총선 광고판</span>"></iframe><p id=below style="margin-top:3000px">총선 아래쪽 글이다.</p>
<div id=edit contenteditable>내 총선 메모</div><textarea id=area>내 총선 메모</textarea><input id=inp value="총선 검색어">
<script>document.getElementById("host").attachShadow({mode:"open"}).innerHTML = "<span id=deep>총선 그림자 글</span>";</script>`;

describe.skipIf(!chrome)("the page under the context filter (installed Chrome, temporary profile)", () => {
  let context: import("playwright-core").BrowserContext;
  let page: import("playwright-core").Page;
  let e: Eraser;
  const asked: string[][] = [];
  const judge = async (texts: string[]): Promise<PiecesAnswer> => {
    asked.push(texts);
    const doc = plainDoc(texts);
    return { cuts: doc.blocks.map((b) => b.units.map((id) => doc.units[id]!).filter((u) => u.text.includes("총선")).map((u) => ({ start: u.start - b.start, end: u.end - b.start, rule: "정치" }))) };
  };
  const ready = (): Promise<void> => e.ready(1, judge, { pictures: true });
  const len = (): Promise<number> => page.evaluate(() => document.body.innerText.length);
  beforeAll(async () => {
    const { chromium } = await import("playwright-core");
    context = await chromium.launchPersistentContext(tmpDir("erase-"), { executablePath: chrome!.path, headless: true });
    page = context.pages()[0] ?? await context.newPage();
    const cdp = await context.newCDPSession(page);
    e = new Eraser({ frames: () => [{}], command: (_t: number, m: string, p: object) => cdp.send(m as "Runtime.evaluate", p as { expression: string }) } as unknown as ConstructorParameters<typeof Eraser>[0]);
  }, 60_000);
  afterAll(async () => { await context?.close(); }, 60_000);
  beforeEach(async () => { await page.setContent(HTML); await page.frameLocator("#frame").locator("#in").waitFor(); asked.length = 0; });

  it("holds none of the words: shown or not, below the window, in a shadow, a frame, a title; what the user writes stays", async () => {
    await ready();
    const got = await page.evaluate(() => {
      const t = (s: string): string => document.querySelector(s)!.textContent!;
      return { card: t("#card").trim(), mixed: t("#mixed").replace(/\s+/g, " ").trim(), hidden: t("#hidden"), below: t("#below"), title: document.querySelector("#btn")!.getAttribute("title"), btn: t("#btn"),
        deep: document.querySelector("#host")!.shadowRoot!.querySelector("#deep")!.textContent, edit: t("#edit"), area: (document.querySelector("#area") as HTMLTextAreaElement).value, inp: (document.querySelector("#inp") as HTMLInputElement).value,
        pic: getComputedStyle(document.querySelector("#pic")!).visibility, keep: getComputedStyle(document.querySelector("#keep")!).visibility };
    });
    expect(got).toEqual({ card: "", mixed: "비가 온다. 해가 뜬다.", hidden: "", below: "", title: "", btn: "열기", deep: "", edit: "내 총선 메모", area: "내 총선 메모", inp: "총선 검색어", pic: "hidden", keep: "visible" });
    expect(await page.frameLocator("#frame").locator("#in").textContent()).toBe("");
  });

  it("asks about each text once; a page that did not change is not looked at again", async () => {
    await ready();
    const n = asked.length, before = await len();
    await ready(); await ready();
    expect([asked.length, await len()]).toEqual([n, before]);
    expect(asked.flat().filter((t) => t === "비가 온다. 해가 뜬다.")).toEqual([]);
  });

  it("empties what comes later, and the page's own scripts go on with the same elements", async () => {
    await ready();
    const before = await len();
    await page.evaluate(() => { const p = document.createElement("p"); p.textContent = "총선 속보가 나왔다."; document.body.prepend(p); document.querySelector("#a")!.textContent = "바람이 분다. "; });
    await ready();
    expect(await page.evaluate(() => document.body.textContent!.replace(/내 총선 메모/g, "").includes("총선"))).toBe(true);   // the page's own script text
    expect(await page.evaluate(() => document.body.innerText.replace(/내 총선 메모/g, "").includes("총선"))).toBe(false);
    expect(await page.locator("#mixed").innerText()).toContain("바람이 분다. 해가 뜬다.");
    expect(Math.abs(await len() - before)).toBeLessThan(6);
    // A new page in the same tab is looked at anew.
    await page.setContent("<p id=n>총선 새 페이지다. 눈이 온다.</p>");
    await ready();
    expect(await page.locator("#n").innerText()).toBe("눈이 온다.");
  });

  it("a command that comes while the page is looked at ahead sees what came meanwhile emptied too", async () => {
    let go!: () => void;
    const held = new Promise<void>((r) => { go = r; });
    let first = true;
    const slow = async (texts: string[]): Promise<PiecesAnswer> => { if (first) { first = false; await held; } return judge(texts); };
    const ahead = e.ready(1, slow, { pictures: true });
    const command = e.ready(1, slow, { pictures: true });
    go();
    await ahead;
    await page.evaluate(() => { const p = document.createElement("p"); p.id = "late"; p.textContent = "총선 속보가 나왔다."; document.body.prepend(p); });
    await command;
    await ready();
    expect(await page.locator("#late").textContent()).toBe("");
  });

  it("a judge or a page that fails never fails the command", async () => {
    await page.setContent("<p id=new>총선 처음 보는 글이다.</p>");
    await expect(e.ready(1, async () => { throw new Error("no model"); }, { pictures: true })).resolves.toBeUndefined();
    expect(await page.locator("#new").innerText()).toContain("총선");
    await expect(new Eraser({ frames: () => [{}], command: async () => { throw new Error("gone"); } } as never).ready(2, judge, { pictures: true })).resolves.toBeUndefined();
  });
});
