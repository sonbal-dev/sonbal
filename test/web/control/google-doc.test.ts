// The export address of an open Google file, and what scrolls: the plain functions behind browser_read, scroll until and
// the engine's wait after a command.
import { describe, expect, it } from "vitest";
import { scrollWaitIn, scrollWaitMs } from "../../../src/web/control/engines/agent-browser.js";
import { googleFile } from "../../../src/web/control/google-doc.js";
import { scrollUntilOf } from "../../../src/web/control/scroll-until.js";

const ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz_-0123";
const D = "https://docs.google.com";

describe("googleFile", () => {
  it("names the export of a document (its open tab), a sheet (its open sheet) and a presentation", () => {
    expect(googleFile(`${D}/document/d/${ID}/edit?tab=t.0`)).toMatchObject({ kind: "document", url: `${D}/document/d/${ID}/export?format=md&tab=t.0` });
    expect(googleFile(`${D}/document/u/1/d/${ID}/edit`)).toMatchObject({ url: `${D}/document/u/1/d/${ID}/export?format=md` });
    expect(googleFile(`${D}/spreadsheets/d/${ID}/edit?gid=7#gid=42`)).toMatchObject({ kind: "sheet", url: `${D}/spreadsheets/d/${ID}/export?format=csv&gid=42` });
    expect(googleFile(`${D}/spreadsheets/d/${ID}/edit`)?.url).toContain("gid=0");
    expect(googleFile(`${D}/presentation/d/${ID}/edit`)).toMatchObject({ kind: "presentation", url: `${D}/presentation/d/${ID}/export/txt` });
  });
  it("leaves every other page alone", () => {
    for (const u of [`${D}/spreadsheets/create`, `${D}/document/d/e/2PACX-${ID}/pub`, `${D}/forms/d/${ID}/edit`, `https://docs.google.com.evil.example/document/d/${ID}/edit`, `http://docs.google.com/document/d/${ID}/edit`, "about:blank", ""]) {
      expect(googleFile(u)).toBeUndefined();
    }
  });
});

describe("scroll until", () => {
  it("takes the text, quoted or not, and a scroll box; the engine keeps its own scroll", () => {
    expect(scrollUntilOf(["until", "Order 73"])).toEqual({ text: "Order 73" });
    expect(scrollUntilOf(["until", "Order", "73", "--selector", "#feed"])).toEqual({ text: "Order 73", selector: "#feed" });
    expect(scrollUntilOf(["down", "300"])).toBeUndefined();
    expect(scrollUntilOf(["until"])).toContain("needs the text");
    expect(scrollUntilOf(["until", "x", "--selector"])).toContain("needs a CSS selector");
  });
});

describe("the engine's wait for scrolling", () => {
  it("is nothing for typing, and a second for what may scroll", () => {
    for (const a of [["keyboard", "type", "a"], ["press", "Enter"], ["press", "Control+b"], ["press", "a"]]) expect(scrollWaitMs(a)).toBe(0);
    for (const a of [["press", "PageDown"], ["press", "Shift+Space"], ["press", "Control+End"], ["click", "@e1"], ["scroll", "down"]]) expect(scrollWaitMs(a)).toBe(1_000);
  });
  it("runs the engine's own function in a frame that can be seen only", () => {
    const own = "async function (capMs, quietMs) { return capMs + quietMs; }";
    const inFrame = (o: { top: boolean; w: number }): unknown => {
      const win: Record<string, unknown> = {};
      win.top = o.top ? win : {};
      return new Function("window", "innerWidth", "innerHeight", `return (${scrollWaitIn(own, 1_000)})(1000, 150)`)(win, o.w, 600);
    };
    expect(inFrame({ top: false, w: 0 })).toBe("idle");
    expect(inFrame({ top: true, w: 0 })).toBeInstanceOf(Promise);
    expect(inFrame({ top: false, w: 300 })).toBeInstanceOf(Promise);
    expect(new Function(`return (${scrollWaitIn(own, 0)})(0, 150)`)()).toBe("idle");
  });
});
