import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TurndownService, extractText, getDocumentProxy, gfm, mammoth, parseHTML, Readability, strFromU8, unzipSync } from "../../src/web/deps.js";
import { zipSync, strToU8 } from "fflate";

describe("web reading dependencies", () => {
  it("parses HTML with linkedom and runs Readability", () => {
    const { document } = parseHTML("<p>a</p>");
    expect(document.querySelector("p")?.textContent).toBe("a");
    const page = parseHTML("<html><body><article><h1>T</h1><p>" + "word ".repeat(200) + "</p></article></body></html>").document;
    const article = new Readability(page as unknown as Document).parse();
    expect(article?.textContent).toContain("word");
  });

  it("turns HTML into Markdown with turndown and the gfm plugin", () => {
    const td = new TurndownService({ headingStyle: "atx" });
    td.use(gfm);
    expect(td.turndown("<h1>x</h1>")).toBe("# x");
    expect(td.turndown("<table><tr><th>a</th></tr><tr><td>b</td></tr></table>")).toContain("| a |");
  });

  it("round-trips a zip with fflate", () => {
    const zip = zipSync({ "a.txt": strToU8("hello") });
    expect(strFromU8(unzipSync(zip)["a.txt"]!)).toBe("hello");
  });

  it("extracts text from a one-page PDF with unpdf", async () => {
    const bytes = new Uint8Array(readFileSync(new URL("../fixtures/web/one-page.pdf", import.meta.url)));
    const pdf = await getDocumentProxy(bytes);
    const { totalPages, text } = await extractText(pdf, { mergePages: true });
    expect(totalPages).toBe(1);
    expect(text).toContain("Sonbal PDF fixture");
  });

  it("exposes mammoth", () => {
    expect(typeof mammoth.extractRawText).toBe("function");
  });
});
