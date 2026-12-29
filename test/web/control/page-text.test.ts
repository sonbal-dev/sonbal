// The text checks on a page with web components, in a real headless browser (skipped without Chrome or Edge).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findBrowser } from "../../../src/web/browser/find.js";
import { PAGE_TEXTS, showsText } from "../../../src/web/control/page-text.js";

const browserPath = findBrowser()?.path;
const PAGE = `<!doctype html><title>t</title><p>Plain words</p><search-box></search-box><hidden-box style="display:none"></hidden-box>
<script>
  const put = (sel, html) => { const r = document.querySelector(sel).attachShadow({ mode: "open" }); r.innerHTML = html; return r; };
  const box = put("search-box", "<style>p{color:red}</style><div style='display:contents'><p>First result</p></div><p style='display:none'>Not yet</p><inner-box></inner-box>");
  box.querySelector("inner-box").attachShadow({ mode: "open" }).innerHTML = "<b>Deep result</b>";
  put("hidden-box", "<p>Closed dialog</p>");
</script>`;

describe.skipIf(browserPath === undefined)("the text a page shows", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let browser: any, page: any;
  beforeAll(async () => {
    const { chromium } = await import("playwright-core");
    browser = await chromium.launch({ executablePath: browserPath!, headless: true });
    page = await browser.newPage();
    await page.setContent(PAGE);
  }, 60_000);
  afterAll(async () => { await browser?.close(); }, 60_000);   // a busy PC closes Chrome slowly

  it("holds what stands in components, also nested ones, and nothing that is hidden", async () => {
    const shows = (t: string): Promise<boolean> => page.evaluate(showsText(t));
    for (const t of ["Plain words", "First result", "Deep result"]) expect(await shows(t), t).toBe(true);
    for (const t of ["Not yet", "Closed dialog", "color:red", "nowhere"]) expect(await shows(t), t).toBe(false);
    expect((await page.evaluate(PAGE_TEXTS)).slice(1)).toEqual(["First result", "Deep result"]);
  });
});
