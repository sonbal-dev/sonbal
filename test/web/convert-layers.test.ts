import { describe, expect, it } from "vitest";
import { htmlToMarkdown } from "../../src/web/convert/html.js";

const read = (body: string) => htmlToMarkdown(`<!doctype html><html><head><title>Economy</title></head><body>${body}</body></html>`, { baseUrl: "https://news.test/economy/", mode: "article" });
const headlines = Array.from({ length: 12 }, (_, i) => `<li><a href="/news/${i}">Headline number ${i} about the economy today</a></li>`).join("");

describe("layers over a page", () => {
  it("a page with a main part is shown without its closed search panel, voice prompt and layer menu", () => {
    const menu = Array.from({ length: 12 }, (_, i) => `<a href="/s/${i}">Part ${i}</a>`).join(" ");
    const { markdown } = read(`<div style="display: none;"><h2>Voice search</h2><p>Listening.</p></div>
      <div role="dialog" aria-modal="true"><h3>Suggested questions</h3><ul><li>What is next?</li></ul></div>
      <div class="layer_menu">${menu}</div><main id="container"><h1>Economy</h1><ul>${headlines}</ul></main>`);
    expect(markdown).toContain("Headline number 11");
    for (const gone of ["Listening", "Suggested questions", "Part 3"]) expect(markdown).not.toContain(gone);
  });

  it("a hidden layer that holds the main part, or stands inside it, stays", () => {
    const { markdown } = read(`<div style="display:none"><main><h1>Economy</h1><ul>${headlines}</ul><p style="display:none">Shown by a script</p></main></div>`);
    expect(markdown).toContain("Headline number 0");
    expect(markdown).toContain("Shown by a script");
  });
});

it("bold inside bold is written once", () => {
  expect(read("<p><strong><b>Main</b> page</strong> and <em>a <i>b</i></em></p>").markdown).toContain("**Main page** and _a b_");
});
