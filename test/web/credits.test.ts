import { describe, expect, it } from "vitest";
import { creditLine, dayOf, saysDay } from "../../src/web/convert/credits.js";
import { htmlToMarkdown } from "../../src/web/convert/html.js";

const P = "<p>" + "The committee met on Tuesday and agreed on the plan that was put before it, with two members against. ".repeat(4) + "</p>";
const page = (body: string, head = ""): string => `<html><head><title>Plan agreed</title>${head}</head><body><nav><a href="/">Home</a></nav>${body}<footer>Company</footer></body></html>`;
const read = (html: string) => htmlToMarkdown(html, { baseUrl: "https://news.example/", mode: "article" });

describe("what article extraction takes out of a page", () => {
  it("the author and the day come from the page's own metadata when the text does not say them", () => {
    const r = read(page(`<article><h1>Plan agreed</h1>${P.repeat(4)}</article>`,
      `<meta name="author" content="Kim Reporter"><meta property="article:published_time" content="2026-12-22T09:00:00+09:00">`));
    expect(r.markdown).toMatch(/^# Plan agreed\n\nBy Kim Reporter · published 2026-12-22T09:00:00\+09:00\n\nThe committee/);
    const ld = read(page(`<article><h1>Plan agreed</h1>${P.repeat(4)}</article>`,
      `<script type="application/ld+json">{"@graph":[{"@type":"WebSite"},{"@type":"NewsArticle","author":[{"name":"Kim Writer"},{"name":"Lee Editor"}],"datePublished":"2026-12-22"}]}</script>`));
    expect(ld.markdown).toContain("By Kim Writer; Lee Editor · published 2026-12-22");
  });

  it("nothing is added that the text says already", () => {
    expect(creditLine({ authors: ["Kim Reporter"], published: "2026-12-22T09:00:00Z" }, undefined, "Kim Reporter, 2026년 12월 22일")).toBe("");
    expect(creditLine({ authors: ["Doe, Jane"] }, undefined, "by Jane Doe")).toBe("");
    expect(creditLine({ authors: [] }, "by Jane Doe", "text")).toBe("By Jane Doe");
    expect(saysDay("Published Dec 22, 2026", [2026, 12, 22])).toBe(true);
    expect(saysDay("22nd December 2026", [2026, 12, 22])).toBe(true);
    expect(saysDay("2026.12.2", [2026, 12, 22])).toBe(false);
    expect(dayOf("20261222")).toEqual([2026, 12, 22]);
    expect(dayOf("yesterday")).toBeUndefined();
  });

  it("the short lines under the headline come back (a law's date of force); a menu there does not", () => {
    const law = read(page(`<div class="wrap"><h1>Plan agreed</h1><div class="sub"><span>[In force 2026. 3. 17.] [Act No. 21454]</span></div><div class="share"><button>Share</button></div><div class="body">${P.repeat(4)}</div></div>`));
    expect(law.markdown.replaceAll("\\", "")).toContain("[In force 2026. 3. 17.] [Act No. 21454]");
    expect(law.markdown).not.toContain("Share");
    const menu = read(page(`<div class="wrap"><h1>Plan agreed</h1><div>${Array.from({ length: 30 }, (_, i) => `<div><a href="/l${i}">Language ${i}</a></div>`).join("")}</div><div class="body">${P.repeat(4)}</div></div>`));
    expect(menu.markdown).not.toContain("Language 7");
  });

  it("a table of links that is the page's data is put back under its heading; a navigation box is not", () => {
    const rows = Array.from({ length: 8 }, (_, i) => `<tr><td>${i + 1}</td><td><a href="/p${i}">President Number ${i}</a></td><td><span style="display:none">00019${i}</span>19${50 + i}</td></tr>`).join("");
    const r = read(page(`<div class="wrap"><h1>Plan agreed</h1><div class="lead">${P.repeat(3)}</div><h2>List of presidents</h2><table class="menu sponsor">${rows}</table><h2>Notes</h2><div>${P.repeat(3)}</div><table class="navbox">${rows.replaceAll("President", "Navigation")}</table></div>`));
    expect(r.markdown).toMatch(/## List of presidents\n\n\|[^#]*President Number 7/);
    expect(r.notes.join()).toContain("had dropped 1 table;");
    expect(r.markdown).not.toContain("00019");
  });

  it("a link's tooltip goes when it repeats the link or is a text of its own", () => {
    const r = read(page(`<article><h1>Plan agreed</h1><p><a href="/a" title="Plan">Plan</a> <a href="/b" title="5 comments">5</a> <a href="/c" title="${"long ".repeat(60)}">commit</a></p>${P.repeat(4)}</article>`));
    expect(r.markdown).toContain('[Plan](https://news.example/a) [5](https://news.example/b "5 comments") [commit](https://news.example/c)');
  });

  it("a section dropped from among its like is put back between them", async () => {
    const { putBackSections } = await import("../../src/web/convert/lost.js");
    const { parseHTML } = await import("linkedom");
    const sect = (n: string): string => `<div class="refsect2"><h3>${n} clause</h3>${P}</div>`;
    const whole = parseHTML(`<html><body><div>${["Where", "Limit", "Locking", "Table"].map(sect).join("")}<div class="refsect2"><h3>Links</h3><a href="/">${"menu ".repeat(60)}</a></div></div></body></html>`).document;
    const part = parseHTML(`<html><body><div>${["Where", "Limit", "Table"].map(sect).join("")}</div></body></html>`).document;
    expect(putBackSections(whole, part.body as never)).toBe(1);
    expect(Array.from(part.querySelectorAll("h3")).map((h) => h.textContent)).toEqual(["Where clause", "Limit clause", "Locking clause", "Table clause"]);
  });

  it("code without a code element, or with its lines in elements of their own, is a fenced block as it stands", () => {
    const r = read(page(`<article><h1>Plan agreed</h1>${P.repeat(3)}<pre class="synopsis">SELECT <em>x</em> [ WHERE <i>c_d</i> ]\nLIMIT 1</pre>${P}<pre class="language-js"><code><div class="line">let a = 1;</div><div class="line">a * 2 * 3;</div></code></pre>${P}</article>`));
    expect(r.markdown).toContain("```\nSELECT x [ WHERE c_d ]\nLIMIT 1\n```");
    expect(r.markdown).toContain("```js\nlet a = 1;\na * 2 * 3;\n```");
  });

  it("a dated news picture is not taken for a map tile; a tile is", () => {
    const imgs = (f: (i: number) => string): string => Array.from({ length: 6 }, (_, i) => `<p>Row ${i} of pictures <img src="${f(i)}" alt="p${i}"></p>`).join("");
    expect(read(page(`<article><h1>Plan agreed</h1>${P.repeat(3)}${imgs((i) => `https://img.example/009/2026/12/22/57815${i}.jpg`)}</article>`)).markdown).toContain("578153.jpg");
    expect(read(page(`<article><h1>Plan agreed</h1>${P.repeat(3)}${imgs((i) => `https://map.example/18/224785/10393${i}.png`)}</article>`)).markdown).not.toContain("103933.png");
  });

  it("comments left out are named; a message the page does not show goes, other hidden text stays; a heading is one line", () => {
    const r = read(page(`<div class="wrap"><h1><div>Plan</div><div>agreed</div></h1><div class="flash" hidden>You signed out in another tab.</div><div class="body">${P.repeat(5)}<div hidden><p>${"The answer to this question is folded away. ".repeat(3)}</p></div></div><div id="comments">${Array.from({ length: 9 }, (_, i) => `<div><a href="/u${i}">user${i}</a> I think number ${i} is quite right</div>`).join("")}</div></div>`));
    expect(r.notes.join()).toMatch(/the page's comments \(\d+ characters\) are left out; mode full has them/);
    const full = htmlToMarkdown(page(`<h1><div>Plan</div><div>agreed</div></h1><div class="flash" hidden>You signed out in another tab.</div><div hidden>Folded answer</div>${P}`), { baseUrl: "https://news.example/", mode: "full" }).markdown;
    expect(full).toContain("# Plan agreed");
    expect(full).toContain("Folded answer");
    expect(full).not.toContain("signed out");
  });

  it("a page whose table or frame its scripts are still to fill is told; hidden, lazy and nameless ones are not", async () => {
    const { renderNeed } = await import("../../src/web/render-need.js");
    const at = (extra: string): string | undefined => read(page(`<div class="wrap"><h1>Plan agreed</h1>${P.repeat(4)}${extra}</div>`)).toFill;
    const table = "<table><thead><tr><th>Date</th><th>Company</th><th>Title</th></tr></thead><tbody></tbody></table>";
    expect(at(table)).toBe("a table with no rows");
    expect(at('<iframe title="Statistics" id="stbl" class="frame"></iframe>')).toBe("a frame with no address");
    for (const none of [`<div style="display: none">${table}</div>`, table.replace("<tbody>", "<tbody><tr><td>1</td></tr>"), '<iframe name="down"></iframe>', '<iframe title="Video" src="" data-src="https://v.example/1"></iframe>', '<iframe title="x" width="0" height="0"></iframe>']) expect(at(none), none).toBeUndefined();
    const base = { visibleChars: 5000, text: "", botCheck: false, login: false, loginHost: false };
    expect(renderNeed({ ...base, toFill: "a table with no rows" })).toEqual({ needed: true, reason: "a table with no rows: the page's scripts fill it in" });
    expect(renderNeed({ ...base, rule: { render: "never" }, toFill: "x" }).needed).toBe(false);
  });

  it("a table of rates is put back though its cells are short; a table taken without its frame keeps its cells apart", () => {
    const rates = `<table class="menu sponsor"><tr><th>Date</th><th>Deposit</th><th>Main</th></tr>${Array.from({ length: 40 }, (_, i) => `<tr><td>${i % 28 + 1} Dec</td><td>${(i / 4).toFixed(2)}</td><td>${(i / 4 + 0.15).toFixed(2)}</td></tr>`).join("")}</table>`;
    const r = read(page(`<div class="wrap"><h1>Plan agreed</h1><div class="lead">${P.repeat(4)}</div><h2>Rates</h2><div class="sponsor">${rates}</div></div>`));
    expect(r.markdown).toContain("| 10 Dec | 2.25 | 2.40 |");
    const filings = `<div id="s"><table><tr><th>Filings</th><th>Description</th><th>Date</th></tr>${Array.from({ length: 30 }, (_, i) => `<tr><td>10-K</td><td>Annual report, section 13, of the year, with the figures ${i}<br>Acc-no: 0000${i}, and more, and more</td><td>20${10 + (i % 15)}-11-03</td></tr>`).join("")}</table></div>`;
    expect(read(page(filings)).markdown).toMatch(/\| Filings \| Description \| Date \|\n\| --- \| --- \| --- \|\n\| 10-K \|/);
  });

  it("a page without <main> is shown from where its skip link leads, without the menus around", () => {
    const menu = Array.from({ length: 60 }, (_, i) => `<li><a href="/m${i}">Menu entry ${i}</a></li>`).join("");
    const rows = Array.from({ length: 10 }, (_, i) => `<tr><td>${i}</td><td><a href="/n${i}">Notice ${i}</a></td><td>2026-12-${10 + i}</td></tr>`).join("");
    const r = htmlToMarkdown(`<html><head><title>Notices</title></head><body><a href="#gnb">주메뉴 바로가기</a><a href="#container">본문으로 바로가기</a><div id="gnb"><ul>${menu}</ul></div><div id="container"><h2>Notices</h2><table><tr><th>No</th><th>Title</th><th>Date</th></tr>${rows}</table></div></body></html>`, { baseUrl: "https://nts.example/", mode: "article" });
    expect(r.markdown).toContain("[Notice 7](https://nts.example/n7)");
    expect(r.markdown).not.toContain("Menu entry");
    expect(r.notes.join()).toContain("mode full keeps them");
  });

  it("of a page of many parts the main part is shown, or what the extract leaves out is said", () => {
    const answer = (n: number): string => `<div class="answer"><p>${`Answer ${n} explains the matter at length, in several sentences that go on. `.repeat(6)}</p></div>`;
    const goods = Array.from({ length: 200 }, (_, i) => `<div class="tile"><b>Model ${i}</b> <span>${1000 + i} USD</span> <button>Buy ${i}</button></div>`).join("");
    const shop = read(page(`<main><h1>Buy one</h1><div class="menu sponsor">${goods}</div><div class="faq">${P.repeat(4)}</div></main>`));
    expect(shop.markdown.includes("Model 7") || shop.notes.join().includes("of the text in the page's main part")).toBe(true);
    const asked = read(page(`<main><h1>Why so?</h1><div class="sponsor"><p>${"The question itself, which the reader wants to see first. ".repeat(8)}</p></div>${Array.from({ length: 12 }, (_, i) => `<div class="${i === 5 ? "article-body" : "sponsor comment"}">${answer(i).repeat(i === 5 ? 3 : 2)}</div>`).join("")}</main>`));
    expect(asked.markdown).toContain("The question itself");
  });

  it("skip links and a cookie notice go in article mode and stay in full; a link to a section stays", () => {
    const html = page(`<a href="#gnb">주메뉴 바로가기</a><a href="#main">Skip to main content</a><div><div>An official website of the United States Government <button>How you know</button></div><div>Official websites use .gov. A .gov website belongs to an official organization.</div></div><div class="site-cookie-banner">We use cookies. <button>Accept</button></div><main id="main"><p><a href="#s1">본문 비평</a></p><ul>${"<li><a href='/x'>Item</a></li>".repeat(20)}</ul></main>`);
    const short = read(html).markdown, full = htmlToMarkdown(html, { baseUrl: "https://news.example/", mode: "full" }).markdown;
    expect(short).not.toMatch(/바로가기|Skip to|cookies|official/i);
    expect(short).toContain("본문 비평");
    expect(full).toMatch(/바로가기[^]*Skip to[^]*cookies/);
  });
});
