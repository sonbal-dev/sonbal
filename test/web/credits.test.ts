import { htmlTime } from "../../src/web/convert/index.js";
import { describe, expect, it } from "vitest";
import { creditLine, dayOf, saysDay } from "../../src/web/convert/credits.js";
import { htmlToMarkdown } from "../../src/web/convert/html.js";

const P = "<p>" + "The committee met on Tuesday and agreed on the plan that was put before it, with two members against. ".repeat(4) + "</p>";
const page = (body: string, head = ""): string => `<html><head><title>Plan agreed</title>${head}</head><body><nav><a href="/">Home</a></nav>${body}<footer>Company</footer></body></html>`;
const read = (html: string) => htmlToMarkdown(html, { baseUrl: "https://news.example/a/1", mode: "article" });

describe("what article extraction takes out of a page", () => {
  it("the author and the day come from the page's own metadata when the text does not say them", () => {
    const r = read(page(`<article><h1>Plan agreed</h1>${P.repeat(4)}</article>`,
      `<meta name="author" content="Kim Reporter"><meta property="article:published_time" content="2026-12-22T09:00:00+09:00">`));
    expect(r.markdown).toMatch(/^# Plan agreed\n\nBy Kim Reporter · published 2026-12-22T09:00:00\+09:00\n\nThe committee/);
    const ld = read(page(`<article><h1>Plan agreed</h1>${P.repeat(4)}</article>`,
      `<script type="application/ld+json">{"@graph":[{"@type":"WebSite"},{"@type":"NewsArticle","author":[{"name":"Kim Writer"},{"name":"Lee Editor"}],"datePublished":"2026-12-22"}]}</script>`));
    expect(ld.markdown).toContain("By Kim Writer; Lee Editor · published 2026-12-22");
  });

  it("a recipe's times and amount come back from its own data, unless the text has them", () => {
    const data = `<script type="application/ld+json">[{"@type":["Recipe","NewsArticle"],"author":{"name":"Kim Cook"},"prepTime":"PT20M","cookTime":"PT1H10M","totalTime":"PT90M","recipeYield":["48","4 dozen cookies"]}]</script>`;
    expect(read(page(`<article><h1>Plan agreed</h1>${P.repeat(4)}</article>`, data)).markdown).toContain("By Kim Cook · prep 20 min · cook 1 h 10 min · total 1 h 30 min · yields 48, 4 dozen cookies");
    const has = read(page(`<article><h1>Plan agreed</h1><p>Prep time: 20 mins. Servings: 48.</p>${P.repeat(4)}</article>`, data)).markdown;
    expect(has).not.toContain("prep 20 min");
    expect(has).not.toContain("yields 48");
  });

  it("a recipe's ingredients and steps come back from its own data when extraction dropped them", () => {
    const data = `<script type="application/ld+json">{"@graph":[{"@type":"Recipe","recipeIngredient":["1 cup butter, softened","0.5 teaspoon salt","3 cups all-purpose flour"],"recipeInstructions":[{"@type":"HowToStep","text":"Beat the butter until light."},{"@type":"HowToSection","itemListElement":[{"@type":"HowToStep","text":"Bake for ten &amp; a half minutes."}]}]}]}</script>`;
    const lost = read(page(`<article><h1>Plan agreed</h1>${P.repeat(4)}<h2>Directions</h2><ol><li>Beat the butter until light.</li><li>Bake for ten &amp; a half minutes.</li></ol></article>`, data));
    expect(lost.markdown).toContain("## Ingredients\n\n- 1 cup butter, softened\n- 0.5 teaspoon salt\n- 3 cups all-purpose flour\n\n## Directions");
    expect(lost.markdown.match(/Beat the butter/g)).toHaveLength(1);
    expect(lost.notes.join()).toContain("ingredients");
    const both = read(page(`<article><h1>Plan agreed</h1>${P.repeat(4)}</article>`, data)).markdown;
    expect(both).toContain("1. Beat the butter until light.\n2. Bake for ten & a half minutes.");
    // The page writes the half as a fraction: the same line.
    const said = read(page(`<article><h1>Plan agreed</h1>${P.repeat(4)}<ul><li>1 cup butter, softened</li><li>½ teaspoon salt</li><li>3 cups all-purpose flour</li></ul></article>`, data)).markdown;
    expect(said.match(/teaspoon salt/g)).toHaveLength(1);
  });

  it("a recipe's long step and its lines past a hundred come back too", () => {
    const long = `Knead ${"and fold ".repeat(300)}until smooth.`, many = Array.from({ length: 130 }, (_, i) => `${i + 1} g thing${i + 1}x`);
    const data = `<script type="application/ld+json">${JSON.stringify({ "@type": "Recipe", recipeIngredient: many, recipeInstructions: [{ "@type": "HowToStep", text: long }, { "@type": "HowToStep", text: "Bake it." }] })}</script>`;
    const r = read(page(`<article><h1>Plan agreed</h1>${P.repeat(4)}</article>`, data)).markdown;
    expect(r).toContain("until smooth.");
    expect(r).toContain("thing130x");
  });

  it("a date that starts a table's cell is not escaped as a list's number", () => {
    const r = read(page(`<article><h1>Plan agreed</h1>${P.repeat(4)}<table><tr><th>Law</th><th>Day</th></tr><tr><td>Act</td><td>2026. 9. 8.</td></tr></table></article>`)).markdown;
    expect(r).toContain("| Act | 2026. 9. 8. |");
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

  it("what a site puts around its headline does not come: a logo as the headline, a language list's label", () => {
    const logo = read(`<html><head><title>FUND 200 | Fund</title></head><body><header><h1><a href="/">Fund</a></h1><nav><a href="/a">Products</a></nav></header><p>Popular words</p><p>Search</p><div><h2>FUND 200 (069500)</h2>${P.repeat(5)}</div></body></html>`);
    expect(logo.markdown).not.toMatch(/Popular words|Search/);
    const wiki = read(page(`<div class="wrap"><h1>Plan agreed</h1><div class="x-dropdown"><span>25 languages</span></div><div class="sub">In force since 2024</div><div class="body">${P.repeat(4)}</div></div>`));
    expect(wiki.markdown).not.toContain("25 languages");
    expect(wiki.markdown).toContain("In force since 2024");
  });

  it("a table of links that is the page's data is put back under its heading; a navigation box is not", () => {
    const rows = Array.from({ length: 8 }, (_, i) => `<tr><td>${i + 1}</td><td><a href="/p${i}">President Number ${i}</a></td><td><span style="display:none">00019${i}</span>19${50 + i}</td></tr>`).join("");
    const r = read(page(`<div class="wrap"><h1>Plan agreed</h1><div class="lead">${P.repeat(3)}</div><h2>List of presidents</h2><table class="menu sponsor">${rows}</table><h2>Notes</h2><div>${P.repeat(3)}</div><table class="navbox">${rows.replaceAll("President", "Navigation")}</table></div>`));
    expect(r.markdown).toMatch(/## List of presidents\n\n\|[^#]*President Number 7/);
    expect(r.notes.join()).toContain("had dropped 1 table;");
    expect(r.markdown).not.toContain("00019");
  });

  it("a lost list whose items have the same cells comes back as the table it is; a list of related articles does not", () => {
    const items = Array.from({ length: 9 }, (_, i) => `<li><span><a href="/r${i}">Tool 3.15.${i}</a></span> <span>Dec. ${i + 1}, 2026</span> <span><a href="/d${i}">Download</a></span></li>`).join("");
    const news = Array.from({ length: 9 }, (_, i) => `<li><span><a href="/n${i}">Another story</a></span> <span>Dec. ${i + 1}, 2026</span> <span><a href="/s">Politics</a></span></li>`).join("");
    const r = read(page(`<div class="wrap"><h1>Plan agreed</h1><div class="lead">${P.repeat(3)}</div><h2>All releases</h2><div class="menu"><span>Release</span><span>Date</span><span>&nbsp;</span></div><ol class="menu sponsor">${items}</ol><h2>Notes</h2><div>${P.repeat(3)}</div><ul class="menu sponsor">${news}</ul></div>`));
    expect(r.markdown).toMatch(/## All releases\n\n\| Release \| Date \|[^#]*\| \[?Tool 3\.15\.8/);
    expect(r.notes.join()).toContain("had dropped 1 table;");
    expect(r.markdown).not.toContain("Another story");
  });

  it("a page of very many elements is shown whole, without looking for an article in it", () => {
    const many = Array.from({ length: 21_000 }, (_, i) => `<li><b>Event ${i}</b><i>D-${i % 30}</i></li>`).join("");
    const r = read(page(`<nav><a href="/m">Menu</a></nav><div class="wrap"><h1>All events</h1><div>${P.repeat(4)}</div><ul>${many}</ul></div>`));
    expect(r.markdown).toContain("Event 20999");
    expect(r.notes.join()).toContain("whole page shown");
    expect([1e6, 9_946_560].map(htmlTime)).toEqual([20_000, 44_000]);
  });

  it("the help that shows over a button is no text of the page", () => {
    const r = htmlToMarkdown(`<html><head><title>Q</title></head><body><main><h1>Why is it fast?</h1><div class="vote"><button>Up</button><div role="tooltip">This question shows research effort; it is useful and clear</div><span>27550</span></div>${"<p>The branch predictor guesses which way the branch goes, and a sorted array makes it right.</p>".repeat(8)}</main></body></html>`, { baseUrl: "https://a.example/q", mode: "article" });
    expect(r.markdown).toContain("27550");
    expect(r.markdown).not.toContain("research effort");
  });
  it("the headline is the page's own, without the site's name its title adds", () => {
    const page = (h1: string) => htmlToMarkdown(`<html><head><title>Vaccine safety - PubMed</title></head><body><header><h1>${h1}</h1></header><article>${"<p>A total of 43,548 participants underwent randomization, of whom 43,448 received injections, and the vaccine was found to be safe.</p>".repeat(8)}</article></body></html>`, { baseUrl: "https://a.example/1", mode: "article" });
    expect(page("Vaccine safety").markdown).toMatch(/^# Vaccine safety\n/);
    expect(page("Vaccine").markdown).toMatch(/^# Vaccine safety - PubMed\n/);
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

  it("a filter panel and an error text the page does not show go, and so does what a link says about its window", () => {
    const folded = '<div class="answer" style="display:none"><p>The folded answer stays.</p></div>';
    const list = `<ul>${[1, 2, 3].map((i) => `<li><a href="https://x.example/${i}">Story ${i} of the day<span class="blind">새 창 열림</span></a> <p>${P}</p>${i === 2 ? folded : ""}</li>`).join("")}</ul>`;
    const panel = '<div class="opts" style="display: none;"><div role="listbox"><a role="option" href="#">Newest first</a><a role="option" href="#">Oldest first</a></div></div>';
    const filters = '<div role="listbox"><ul role="tablist"><li>1 day</li><li>1 week</li></ul><ul role="tablist"><li>Papers</li><li>Photos</li></ul></div>';
    const broken = '<div class="_infinite_error" style="height:300px; display:none"><p>Something went wrong, try again.</p></div>';
    const html = page(`<div class="wrap"><h1>News of today</h1>${panel}${filters}${list}${broken}</div>`);
    for (const mode of ["article", "full"] as const) {
      const md = htmlToMarkdown(html, { baseUrl: "https://x.example/", mode }).markdown;
      expect(md, mode).toContain("[Story 2 of the day](https://x.example/2)");
      expect(md, mode).not.toMatch(/새 창 열림|Something went wrong/);
      if (mode === "full") expect(md).toContain("The folded answer stays.");
      if (mode === "article") expect(md).not.toMatch(/Oldest first|Papers/);
    }
  });

  it("lines that part nothing are one line, or none at the start and the end", () => {
    const md = read(page(`<main><hr><h1>Plan agreed</h1>${P}<hr><div><hr></div><hr>${P.replace("Tuesday", "Friday")}<hr><p><code>* * *</code></p><hr></main>`)).markdown;
    expect(md.match(/^\* \* \*$/gm)).toHaveLength(2);
    expect(md).not.toMatch(/^\* \* \*|\n\* \* \*$/);
  });

  it("a page whose table or frame its scripts are still to fill is told; hidden, lazy and nameless ones are not", async () => {
    const { renderNeed } = await import("../../src/web/render-need.js");
    const at = (extra: string): string | undefined => read(page(`<div class="wrap"><h1>Plan agreed</h1>${P.repeat(4)}${extra}</div>`)).toFill;
    const table = "<table><thead><tr><th>Date</th><th>Company</th><th>Title</th></tr></thead><tbody></tbody></table>";
    expect(at(table)).toBe("a table with no rows");
    // One column head is enough where the body is named for the scripts (Air Korea); figures' places too (TradingView).
    expect(at('<table><thead><tr><th></th><th>All</th></tr></thead><tbody id="rows"> </tbody></table>')).toBe("a table with no rows");
    const quote = (last: string): string => `<div><span class="js-symbol-last">${last}</span><span class="js-symbol-change"></span><span class="js-symbol-ext-hrs-close"></span></div>`;
    expect(at(quote(""))).toBe("places for figures with none in them");
    expect(at(quote("213.4"))).toBeUndefined();
    // A fund page's holdings: the heading stands, its box comes from a script.
    const part = (box: string, attr = ""): string => `<div class="sheet"${attr}><h2>Holdings</h2><div class="tab"><div id="divPdfView">${box}</div></div></div><script src="a.js"></script>`;
    expect(at(part(""))).toBe("a heading with an empty place under it");
    for (const other of [part("AAPL 7.5"), part("", " hidden"), '<div><h2>Chart</h2><div id="c"></div><canvas></canvas></div>', '<h2>Notes</h2><div id="ad"></div><p>Said below.</p>']) expect(at(other), other).toBeUndefined();
    expect(at('<iframe title="Statistics" id="stbl" class="frame"></iframe>')).toBe("a frame with no address");
    for (const none of [`<div style="display: none">${table}</div>`, table.replace("<tbody>", "<tbody><tr><td>1</td></tr>"), '<iframe name="down"></iframe>', '<iframe title="Video" src="" data-src="https://v.example/1"></iframe>', '<iframe title="x" width="0" height="0"></iframe>']) expect(at(none), none).toBeUndefined();
    // WHO's news: a box named for a list with nothing in it, and the pattern of a row for the scripts.
    const row = '<script type="text/x-kendo-tmpl"><a href="#: Url #"><p>#: Title #</p></a></script>', box = (inside: string): string => `<div><div id="listView-1" class="list-view">${inside}</div></div>`;
    expect(at(box("") + row)).toBe("a list its scripts draw from a pattern");
    for (const other of [box(""), row, box('<a href="/n/1">A story of the day</a>') + row, `<div hidden>${box("")}</div>${row}`]) expect(at(other), other.slice(0, 80)).toBeUndefined();
    const none = (shown = ' style="display: none;"'): string => `<div id="hub-notfound"${shown}>Unfortunately we don&#39;t have any results matching your criteria.</div>`;
    expect(read(page(`<div class="wrap"><h1>Plan agreed</h1>${P.repeat(4)}${none()}<p>Beside it.</p></div>`)).markdown).not.toContain("matching your criteria");
    expect(read(page(`<div class="wrap"><h1>Plan agreed</h1>${P.repeat(4)}${none("")}<p>Beside it.</p></div>`)).markdown).toContain("matching your criteria");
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
