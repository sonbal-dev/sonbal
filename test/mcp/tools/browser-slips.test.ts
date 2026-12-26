// Calls made a little wrong that are taken as they are meant.
import { describe, expect, it } from "vitest";
import { urlOverTab } from "../../../src/mcp/tools/browser/tabs.js";
import { inPage, isPageCode } from "../../../src/web/control/engines/run-code.js";

const FEES = "https://m.example/visit/fees?no=3";

describe("slips the tools take as they are meant", () => {
  it("an address beside a tab: the address is read, the tab is left alone", () => {
    expect(urlOverTab({ url: FEES, tab: 3, mode: "full" })).toEqual({ url: FEES, mode: "full" });
    expect(urlOverTab({ tab: 3 })).toEqual({ tab: 3 });
  });
  it("code for the page alone runs in the page; code that names anything beside it does not", () => {
    for (const c of ["return document.title", "const r = [...document.querySelectorAll('td')]; return r.length", "return window.innerWidth"]) expect(isPageCode(c), c).toBe(true);
    for (const c of ["return page.title()", "return await page.evaluate(() => document.title)", "return document.title + args.x", "return 1"]) expect(isPageCode(c), c).toBe(false);
    expect(inPage("return document.title // t")).toBe("(async () => {\nreturn document.title // t\n})()");
  });
});
