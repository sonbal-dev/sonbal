import { describe, expect, it, vi } from "vitest";
import { htmlToMarkdown } from "../../src/web/convert/html.js";
import { TurndownService } from "../../src/web/deps.js";

const BASE = "https://example.com/news/2026/story.html";
const para = (n: number) => `<p>${"This is a sentence of the story with enough words to count as article text. ".repeat(n)}</p>`;

const ARTICLE = `<!doctype html><html><head><title>Story headline - Example News</title>
<style>body{color:red}</style><script>var tracking = "SCRIPTCONTENT";</script></head>
<body>
<nav><ul><li><a href="/home">NAVHOME</a></li><li><a href="/world">NAVWORLD</a></li></ul></nav>
<article>
<h1>Story headline</h1>
<h2>Background</h2>
${para(6)}
<ul><li>first point</li><li>second point</li></ul>
<table><thead><tr><th>Year</th><th>Value</th></tr></thead><tbody><tr><td>2025</td><td>10</td></tr><tr><td>2026</td><td>12</td></tr></tbody></table>
${para(6)}
<p>Read <a href="/related/other">the related story</a> and <a href="../archive/old.html">the archive</a>.</p>
<p><img src="/img/chart.png" alt="chart"></p>
${para(4)}
<noscript>NOSCRIPTCONTENT</noscript>
</article>
<footer>FOOTERTEXT</footer>
</body></html>`;

describe("htmlToMarkdown", () => {
  it("article mode keeps headings, lists and GFM tables, and drops chrome and scripts", () => {
    const r = htmlToMarkdown(ARTICLE, { baseUrl: BASE, mode: "article" });
    expect(r.title).toContain("Story headline");
    expect(r.markdown).toMatch(/^#{2,3} Background/m);
    expect(r.markdown).toMatch(/^-\s+first point/m);
    expect(r.markdown).toContain("| Year | Value |");
    expect(r.markdown).toMatch(/\| --- \| --- \|/);
    expect(r.markdown).toContain("| 2026 | 12 |");
    expect(r.markdown).not.toContain("NAVHOME");
    expect(r.markdown).not.toContain("SCRIPTCONTENT");
    expect(r.markdown).not.toContain("NOSCRIPTCONTENT");
    expect(r.markdown).not.toContain("color:red");
    expect(r.notes).toEqual([]);
    expect(r.markdown).not.toMatch(/\n{3,}/);
  });

  it("article mode puts the headline back on top, once", () => {
    const r = htmlToMarkdown(ARTICLE, { baseUrl: BASE, mode: "article" });
    expect(r.markdown.split("\n")[0]).toMatch(/^# Story headline/);
    expect(r.markdown.match(/Story headline/g)).toHaveLength(1);
    // A headline outside the extracted block (as on arXiv): the title is put on top.
    const outside = `<html><head><title>Paper title</title></head><body><div class="head"><h1 class="title">Paper title</h1></div>
<div id="abs"><blockquote>${para(8)}</blockquote></div></body></html>`;
    const p = htmlToMarkdown(outside, { baseUrl: BASE, mode: "article" });
    expect(p.markdown.startsWith("# Paper title\n\n")).toBe(true);
  });

  it("keeps a documentation page's heading and lead kept above its sections, through a <main> that holds little else", () => {
    const sections = Array.from({ length: 6 }, (_, i) => `<section><h2>Part ${i}</h2>${para(3)}</section>`).join("");
    const html = `<html><head><title>Fetch API - Docs</title></head><body><nav>${"<a href='/x'>Menu entry</a> ".repeat(40)}</nav>
<main><div class="layout__header"><h1>Fetch API</h1></div><div class="section-content"><p>The Fetch API provides an interface for fetching resources.</p></div>
<div class="body">${sections}</div></main><aside>${"<a href='/y'>Sidebar link</a> ".repeat(40)}</aside></body></html>`;
    const r = htmlToMarkdown(html, { baseUrl: BASE, mode: "article" });
    expect(r.markdown.startsWith("# Fetch API\n\nThe Fetch API provides an interface for fetching resources.")).toBe(true);
    expect(r.markdown).toContain("## Part 5");
    expect(r.markdown).not.toContain("Menu entry");
    expect(r.markdown).not.toContain("Sidebar link");
  });

  it("makes links and images absolute against baseUrl", () => {
    const r = htmlToMarkdown(ARTICLE, { baseUrl: BASE, mode: "article" });
    expect(r.markdown).toContain("(https://example.com/related/other)");
    expect(r.markdown).toContain("(https://example.com/news/archive/old.html)");
    expect(r.markdown).toContain("![chart](https://example.com/img/chart.png)");
    expect(r.images).toContain("https://example.com/img/chart.png");
  });

  it("full mode keeps navigation text that article mode drops", () => {
    const full = htmlToMarkdown(ARTICLE, { baseUrl: BASE, mode: "full" });
    expect(full.markdown).toContain("NAVHOME");
    expect(full.markdown).toContain("FOOTERTEXT");
    expect(full.markdown).not.toContain("SCRIPTCONTENT");
    expect(full.visibleChars).toBeGreaterThan(300);
  });

  it("visibleChars excludes script, style and noscript text", () => {
    const r = htmlToMarkdown("<html><body><p>abc  def</p><script>xxxxxxxxxxxxxxxx</script><style>yyyyyyyyyy</style><noscript>zzzzzzzzzz</noscript></body></html>", { baseUrl: BASE, mode: "full" });
    expect(r.visibleChars).toBe("abc def".length);
  });

  it("falls back to the whole page with a note when Readability finds nothing", () => {
    const r = htmlToMarkdown('<html><body><img src="/only.png" alt="only"></body></html>', { baseUrl: BASE, mode: "article" });
    expect(r.markdown).toContain("![only](https://example.com/only.png)");
    expect(r.notes).toContain("article extraction found nothing; whole page shown");
  });

  it("select.main restricts to one element and imageAttr picks the lazy source", () => {
    const html = `<html><head><title>Shop</title></head><body><header>HEADERTEXT</header>
<div id="content"><h2>Items</h2>
<img src="data:image/gif;base64,R0lGOD" data-lazy-src="/p/a.jpg" alt="a">
<img data-src="https://cdn.example.net/b.jpg" alt="b">
<img src="/p/logo.png" alt="logo" class="logo">
</div><div class="ad">ADTEXT</div></body></html>`;
    const r = htmlToMarkdown(html, {
      baseUrl: "https://example.com/shop/", mode: "article",
      select: { main: "#content", imageAttr: ["data-lazy-src", "data-src"], drop: [".ad"], last: [".logo"] },
    });
    expect(r.markdown).toContain("Items");
    expect(r.markdown).not.toContain("HEADERTEXT");
    expect(r.images).toEqual(["https://example.com/p/a.jpg", "https://cdn.example.net/b.jpg", "https://example.com/p/logo.png"]);
    expect(r.markdown.indexOf("a.jpg")).toBeLessThan(r.markdown.indexOf("logo.png"));
    expect(r.markdown.trim().endsWith("![logo](https://example.com/p/logo.png)")).toBe(true);
  });

  it("drop removes elements in full mode", () => {
    const r = htmlToMarkdown("<html><body><div class='ad'>ADTEXT</div><p>keep</p></body></html>", { baseUrl: BASE, mode: "full", select: { drop: [".ad"] } });
    expect(r.markdown).toBe("keep");
  });

  it("select.title uses css@attr and plain css", () => {
    const html = `<html><head><title>Page title</title><meta property="og:title" content="OG title"></head><body><h1 class="t">Heading text</h1><p>x</p></body></html>`;
    expect(htmlToMarkdown(html, { baseUrl: BASE, mode: "full", select: { title: "meta[property='og:title']@content" } }).title).toBe("OG title");
    expect(htmlToMarkdown(html, { baseUrl: BASE, mode: "full", select: { title: "h1.t" } }).title).toBe("Heading text");
    expect(htmlToMarkdown(html, { baseUrl: BASE, mode: "full" }).title).toBe("Page title");
  });

  it("notes a main selector that matches nothing", () => {
    const r = htmlToMarkdown("<html><body><p>hello page</p></body></html>", { baseUrl: BASE, mode: "full", select: { main: "#nope" } });
    expect(r.markdown).toContain("hello page");
    expect(r.notes.some((n) => n.includes("#nope"))).toBe(true);
  });

  it("keeps the whole page when article extraction would lose most of it", () => {
    const story = `<article><p>${"A short featured story, with a few commas, and some words. ".repeat(5)}</p></article>`;
    const list = (i: number) => `<section><h2>Topic ${i}</h2><ul>${Array.from({ length: 12 }, (_, j) => `<li><a href="/t${i}/${j}">Headline number ${j} of topic ${i} with several words in it</a></li>`).join("")}</ul></section>`;
    const html = `<html><body>${story}${Array.from({ length: 6 }, (_, i) => list(i)).join("")}</body></html>`;
    const r = htmlToMarkdown(html, { baseUrl: "https://example.com/", mode: "article" });
    expect(r.notes.some((n) => /^article extraction kept \d+ of \d+ characters; whole page shown$/.test(n))).toBe(true);
    expect(r.markdown).toContain("Topic 5");
    expect(r.markdown).toContain("A short featured story");
  });

  it("shows the whole page when article extraction picks the page footer (a shop's home has no article)", () => {
    // Banners and product tiles are images and short labels; the footer's company details are the only prose.
    const tiles = Array.from({ length: 30 }, (_, i) => `<li><a href="/p/${i}"><img src="/i/${i}.jpg" alt="Deal ${i}"></a><span>Deal ${i}</span></li>`).join("");
    const footer = `<div id="footer"><div class="l_footer" role="contentinfo"><p>Company name: Example Shop Ltd., CEO: A. Person, address: 1 Example Road, Example City, Tel: 0000-0000.</p><p>Business registration number: 000-00-00000, mail-order business report: 2026-Example-0000.</p><p>Example Shop is an intermediary and is not a party to the sales between the sellers and the buyers, so it bears no responsibility for the products.</p><p>Copyright 2026 Example Shop. All rights reserved.</p></div></div>`;
    const html = `<html><head><title>Example Shop</title></head><body><header><a href="/best">Best</a> <a href="/deal">Deals</a></header><div role="main"><div class="banners"><ul>${tiles}</ul></div></div>${footer}</body></html>`;
    const r = htmlToMarkdown(html, { baseUrl: "https://shop.example/", mode: "article" });
    expect(r.notes).toContain("article extraction picked the page footer; whole page shown");
    expect(r.markdown).toContain("Deal 29");
    expect(r.markdown).toContain("Business registration number");
  });

  it("reads a list page again when article extraction dropped its items' titles (a board, a shop's search results)", () => {
    // Each title sits alone in a block of links, which Readability's conditional cleaning removes; the rest of the item stays.
    const item = (i: number) => `<div class="list_item"><div class="list_symph"><span>${i % 3}</span></div><div class="list_title"><a class="list_subject" href="/board/${i}">Post title number ${i} about the market</a></div><div class="list_author"><span class="nickname">writer${i}</span></div><div class="list_hit"><span>${100 + i}</span></div><div class="list_time"><span>2026-11-24 08:${String(10 + i).padStart(2, "0")}:00</span></div></div>`;
    const html = `<html><head><title>Board</title></head><body><header><a href="/">Home</a></header><div class="list_content">${Array.from({ length: 30 }, (_, i) => item(i)).join("")}</div></body></html>`;
    const r = htmlToMarkdown(html, { baseUrl: "https://board.example/", mode: "article" });
    expect(r.notes).toContain("article extraction dropped the titles of a list; read again with them");
    expect(r.markdown).toContain("[Post title number 29 about the market](https://board.example/board/29)");
    expect(r.markdown).toContain("writer29");
  });

  it("keeps an article as it is when the list it leaves out is a list of links of its own (related stories)", () => {
    const related = `<ul class="related">${Array.from({ length: 8 }, (_, i) => `<li class="rel"><a href="/r/${i}">Related story number ${i} with a headline</a></li>`).join("")}</ul>`;
    const html = `<html><head><title>Story</title></head><body><article><h1>Story</h1>${para(8)}${para(8)}</article><aside>${related}</aside></body></html>`;
    const r = htmlToMarkdown(html, { baseUrl: BASE, mode: "article" });
    expect(r.notes).toEqual([]);
    expect(r.markdown).not.toContain("Related story number");
  });

  it("keeps a real article that ends with a copyright line in a footer of its own page", () => {
    const html = `<html><head><title>Story</title></head><body><article><h1>Story</h1>${para(8)}${para(8)}</article><footer><p>${"Company details and the copyright notice of the newspaper, with commas. ".repeat(3)}</p></footer></body></html>`;
    const r = htmlToMarkdown(html, { baseUrl: BASE, mode: "article" });
    expect(r.notes.some((n) => n.includes("footer"))).toBe(false);
    expect(r.markdown).not.toContain("Company details");
  });

  it("keeps a real article surrounded by link-heavy navigation (the guard compares visible text, not Markdown)", () => {
    // Like a documentation page: a long sidebar of links (whose Markdown is inflated by the URLs) around a ~3,000-character article.
    const sidebar = (side: string) => `<nav class="${side}"><ul>${Array.from({ length: 150 }, (_, j) => `<li><a href="/en-US/docs/Web/API/Some_Interface_${side}_${j}/some_method_name">Interface ${j} method</a></li>`).join("")}</ul></nav>`;
    const prose = Array.from({ length: 10 }, (_, i) => `<p>Paragraph ${i} of the article explains how the request and the response work, with commas, examples and details.</p>`).join("");
    const article = `<main><article><h1>Fetch API</h1>${prose}${prose.replace(/Paragraph/g, "Section")}<pre><code>fetch(url).then((r) =&gt; r.json())</code></pre></article></main>`;
    const html = `<html><head><title>Fetch API</title></head><body><header>${sidebar("top")}</header>${sidebar("left")}${article}<footer>${sidebar("foot")}</footer></body></html>`;
    const turndown = vi.spyOn(TurndownService.prototype, "turndown");
    const r = htmlToMarkdown(html, { baseUrl: "https://example.com/", mode: "article" });
    expect(turndown).toHaveBeenCalledTimes(1);   // the article only; the whole page is converted only when it is shown
    turndown.mockRestore();
    expect(r.notes).toEqual([]);
    expect(r.markdown).toContain("Section 9 of the article");
    expect(r.markdown).not.toContain("Interface 3 method");
    expect(r.contentChars).toBeGreaterThan(1500);
    expect(r.contentChars).toBeLessThan(0.25 * r.visibleChars);   // under the share, but long enough to be the article
  });

  it("does not trigger the guard on a short page", () => {
    const r = htmlToMarkdown(`<html><body><article><p>${"Prose, with commas, again. ".repeat(20)}</p></article><ul><li><a href="/a">link a</a></li></ul></body></html>`, { baseUrl: BASE, mode: "article" });
    expect(r.notes).toEqual([]);
  });

  it("expands colspan and rowspan so every row has the same columns", () => {
    const html = `<html><body><table><tr><th colspan="2">Group</th><th>Total</th></tr>
<tr><td rowspan="2">North</td><td>Q1</td><td>5</td></tr><tr><td>Q2</td><td>7</td></tr></table></body></html>`;
    const r = htmlToMarkdown(html, { baseUrl: BASE, mode: "full" });
    const lines = r.markdown.split("\n").filter((l) => l.startsWith("|"));
    expect(lines).toHaveLength(4);
    expect(new Set(lines.map((l) => l.split("|").length)).size).toBe(1);
    expect(lines[0]).toBe("| Group | Group | Total |");
    expect(lines.slice(2)).toEqual(["| North | Q1 | 5 |", "| North | Q2 | 7 |"]);
    for (const w of ["Group", "Total", "North", "Q1", "Q2", "5", "7"]) expect(r.markdown).toContain(w);
  });

  it("a colspan reaches no further than the widest row's cells (\"100%\" on a bar that spans the table)", () => {
    const bar = htmlToMarkdown(`<html><body><table><tr><td colspan="100%">More notices (3)</td></tr></table></body></html>`, { baseUrl: BASE, mode: "full" });
    expect(bar.markdown.match(/More notices/g)).toHaveLength(1);
    const wide = htmlToMarkdown(`<html><body><table><tr><th>A</th><th>B</th><th>C</th></tr><tr><td colspan="100">all</td></tr></table></body></html>`, { baseUrl: BASE, mode: "full" });
    expect(wide.markdown.split(/\r?\n/).filter((l) => l.startsWith("|"))).toEqual(["| A | B | C |", "| --- | --- | --- |", "| all |  |  |"]);
  });

  it("shows the part holding the sections a table of contents lists when the article extraction missed them", () => {
    // namu.wiki's shape: each paragraph six divs deep, few commas; the footnotes are one flat block full of commas.
    const deep = (s: string): string => "<div>".repeat(6) + s + "</div>".repeat(6);
    const names = ["Overview", "History", "Geography", "Economy"];
    const sections = names.map((n, i) => deep(`<h2><a id="s-${i + 1}" href="#toc">${i + 1}.</a> ${n}</h2>`)
      + deep(`<div>${`The ${n.toLowerCase()} section body sentence number one goes here and is long enough to count. `.repeat(3)}</div>`)).join("");
    const toc = `<div id="toc">${names.map((n, i) => `<span><a href="#s-${i + 1}">${i + 1}</a>. ${n}</span>`).join("")}</div>`;
    const notes = `<div class="notes"><div>${Array.from({ length: 40 }, (_, i) => `<span><a href="#r${i}">[${i}]</a> Source, page ${i}, year, place, publisher, editor, note.</span>`).join(" ")}</div></div>`;
    const html = `<html><head><title>Seoul</title></head><body><div class="article">${toc}${sections}${notes}</div></body></html>`;
    const r = htmlToMarkdown(html, { baseUrl: BASE, mode: "article" });
    for (const n of names) expect(r.markdown).toContain(n);
    expect(r.markdown).toContain("geography section body");
    expect(r.notes).toContain("article extraction missed the sections the table of contents lists; the part holding them is shown");
  });

  it("keeps the article extraction when it holds the sections its table of contents lists", () => {
    const names = ["Intro", "Method", "Results"];
    const toc = `<nav><ul>${names.map((n) => `<li><a href="#${n}">${n}</a></li>`).join("")}</ul></nav>`;
    const body = names.map((n) => `<h2 id="${n}">${n}</h2><p>${`Paragraph for ${n}, with commas, clauses, and enough words to score well. `.repeat(4)}</p>`).join("");
    const html = `<html><body>${toc}<article>${body}</article><footer>Copyright</footer></body></html>`;
    const r = htmlToMarkdown(html, { baseUrl: BASE, mode: "article" });
    expect(r.notes.join(" ")).not.toContain("table of contents");
    expect(r.markdown).toContain("Results");
  });

  it("leaves out a map's tile images and keeps its markers' text", () => {
    const tiles = [0, 1, 2, 3, 4].map((i) => `<img src="https://tiles.example.net/styles/basic/1/18/22478${i}/103937@2x.png">`).join("")
      + `<img src="https://map.example.net/map_2d/L3/1234/567.png"><img src="https://maps.example.net/vt?x=1&y=2&z=3">`;
    const html = `<html><body><div class="map">${tiles}<div class="marker">27평 6.5천 매물 1</div></div><img src="https://example.com/logo.png"></body></html>`;
    const r = htmlToMarkdown(html, { baseUrl: BASE, mode: "full" });
    expect(r.markdown).not.toContain("tiles.example.net");
    expect(r.markdown).not.toContain("map_2d");
    expect(r.markdown).not.toContain("vt?x=");
    expect(r.markdown).toContain("27평 6.5천 매물 1");
    expect(r.images).toEqual(["https://example.com/logo.png"]);
    expect(r.notes).toContain("7 map tile images left out");
    // A few numbered-folder images are not a map.
    const photos = htmlToMarkdown(`<html><body><p>Trip</p><img src="https://cdn.example.com/img/12/3456/7890.jpg"><img src="https://cdn.example.com/img/12/3456/7891.jpg"></body></html>`, { baseUrl: BASE, mode: "full" });
    expect(photos.images).toHaveLength(2);
  });

  it("repeats a header's colspan, but not a data cell's or one across the whole table", () => {
    const html = `<html><body><table><tr><td colspan="4">Seoul</td></tr>
<tr><th colspan="2">2024</th><th colspan="2">2025</th></tr>
<tr><td colspan="2"><b>Area</b></td><td colspan="2">605 km²</td></tr></table></body></html>`;
    const lines = htmlToMarkdown(html, { baseUrl: BASE, mode: "full" }).markdown.split(/\r?\n/).filter((l) => l.startsWith("|"));
    expect(lines[0]).toBe("| Seoul |  |  |  |");
    expect(lines[2]).toBe("| 2024 | 2024 | 2025 | 2025 |");
    expect(lines[3]).toBe("| **Area** |  | 605 km² |  |");
  });

  it("flattens a nested table to text in full and article mode", () => {
    const inner = `<table><tr><td>inner-a</td><td>inner-b</td></tr></table>`;
    const html = `<html><head><title>T</title></head><body><article><p>${"Some prose, with commas, to read. ".repeat(20)}</p>
<table><tr><th>Name</th><th>Detail</th></tr><tr><td>Row</td><td>${inner}</td></tr></table></article></body></html>`;
    for (const mode of ["full", "article"] as const) {
      const r = htmlToMarkdown(html, { baseUrl: BASE, mode });
      expect(r.markdown).not.toContain("<table");
      expect(r.markdown).toContain("| Row | inner-a / inner-b |");
      expect(r.markdown).toContain("| Name | Detail |");
    }
  });

  it("promotes the first row of a headerless table", () => {
    const r = htmlToMarkdown("<html><body><table><tr><td>A</td><td>B</td></tr><tr><td>1</td><td>2</td></tr></table></body></html>", { baseUrl: BASE, mode: "full" });
    expect(r.markdown).toBe("| A | B |\n| --- | --- |\n| 1 | 2 |");
  });

  it("keeps the text of a table without rows instead of failing (layout tables on dart.fss.or.kr, data.krx.co.kr)", () => {
    const html = `<html><head><title>T</title></head><body><article><p>${"Some prose, with commas, to read. ".repeat(20)}</p>
<table><caption>Only a caption</caption><tbody></tbody></table><table></table><table><tr></tr></table></article></body></html>`;
    for (const mode of ["full", "article"] as const) {
      const r = htmlToMarkdown(html, { baseUrl: BASE, mode });
      expect(r.markdown).toContain("Some prose, with commas");
      expect(r.markdown).toContain("Only a caption");
      expect(r.markdown).not.toContain("<table");
    }
  });

  it("falls back to the largest srcset or picture source candidate", () => {
    const html = `<html><body><img srcset="/s.jpg 480w, /l.jpg 960w, /m.jpg 640w" alt="one">
<picture><source srcset="/p-small.webp 1x, /p-big.webp 2x"><img alt="two"></picture></body></html>`;
    const r = htmlToMarkdown(html, { baseUrl: "https://example.com/", mode: "full" });
    expect(r.images).toEqual(["https://example.com/l.jpg", "https://example.com/p-big.webp"]);
  });

  it("returns the visible text and parses bare fragments", () => {
    const r = htmlToMarkdown("<h2>Hi</h2><p>there  you</p><script>x()</script>", { baseUrl: BASE, mode: "full" });
    expect(r.text).toBe("Hithere you");
    expect(r.visibleChars).toBe(r.text.length);
    expect(r.markdown).toContain("## Hi");
  });
});
