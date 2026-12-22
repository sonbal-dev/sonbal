// What the action filter sees of a press, run in the installed Chrome on a temporary profile (never the user's own).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeExpression, pressOf, type Press } from "../../src/filter/actions.js";
import { findBrowser } from "../../src/web/browser/find.js";
import { tmpDir } from "../helpers/tmp-dir.js";

const chrome = findBrowser();
const HTML = `<!doctype html><title>주문서</title><body style="margin:0">
<section><h2>결제 정보</h2><p>합계 48,000원, 배송비 무료</p><button id=pay><span id=inner>결제하기</span></button></section>
<p id=text>그냥 설명하는 글이다.</p>
<form><h3>멤버십 해지</h3><input id=field name=q><input type=checkbox id=agree><button type=button>취소</button><button id=go>해지 확인</button></form>
<div id=card style="cursor:pointer">카드형 버튼 구매</div>
<a id=link href="https://example.test/buy"><img alt="바로 구매" width=20 height=20></a>
<textarea id=area></textarea>
<div id=host></div>
<iframe id=frame srcdoc="<button id=in style='margin:20px'>프레임 안 주문</button>"></iframe>
<script>document.getElementById("host").attachShadow({mode:"open"}).innerHTML = "<button id=deep>그림자 구독</button>";</script>`;

describe.skipIf(!chrome)("the button under a press (installed Chrome, temporary profile)", () => {
  let context: import("playwright-core").BrowserContext;
  let page: import("playwright-core").Page;
  beforeAll(async () => {
    const { chromium } = await import("playwright-core");
    context = await chromium.launchPersistentContext(tmpDir("press-"), { executablePath: chrome!.path, headless: true });
    page = context.pages()[0] ?? await context.newPage();
    await page.setContent(HTML);
    await page.frameLocator("#frame").locator("#in").waitFor();
  }, 60_000);
  afterAll(async () => { await context?.close(); }, 60_000);   // slow to close while the whole suite runs

  const at = async (selector: string, frame?: string): Promise<Press | undefined> => {
    const b = (await (frame ? page.frameLocator(frame).locator(selector) : page.locator(selector)).boundingBox())!;
    return pressOf(await page.evaluate(describeExpression({ x: b.x + b.width / 2, y: b.y + b.height / 2 })));
  };
  const focused = async (selector: string): Promise<Press | undefined> => {
    await page.locator(selector).focus();
    return pressOf(await page.evaluate(describeExpression("focus")));
  };

  it("a button by its words, with the heading and price around it, also when a part of it is hit", async () => {
    expect(await at("#inner")).toMatchObject({ title: "주문서", name: "결제하기", kind: "button", around: expect.stringMatching(/결제 정보.*48,000원/) });
  });
  it("a clickable card, a picture link, a button in a shadow root and in a frame", async () => {
    expect((await at("#card"))?.name).toBe("카드형 버튼 구매");
    expect(await at("#link img")).toMatchObject({ name: "바로 구매", around: expect.stringContaining("https://example.test/buy") });
    expect((await at("#deep"))?.name).toBe("그림자 구독");
    expect((await at("#in", "#frame"))?.name).toBe("프레임 안 주문");
  });
  it("text, a text field and a checkbox are no presses", async () => {
    expect(await at("#text")).toBeUndefined();
    expect(await at("#field")).toBeUndefined();
    expect(await at("#agree")).toBeUndefined();
  });
  it("Enter in a field counts as its form's button, on a button as that button, in a text area as typing", async () => {
    expect(await focused("#field")).toMatchObject({ name: "해지 확인", around: expect.stringContaining("멤버십 해지") });
    expect((await focused("#pay"))?.name).toBe("결제하기");
    expect(await focused("#area")).toBeUndefined();
  });
});
