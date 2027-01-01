import { describe, expect, it } from "vitest";
import { parseHTML } from "linkedom";
import { htmlToMarkdown } from "../../src/web/convert/html.js";
import { HIDDEN_ATTR } from "../../src/web/page-snapshot.js";
import { labelsLost } from "../../src/web/convert/lost.js";

const read = (body: string) => htmlToMarkdown(`<!doctype html><html><head><title>T</title></head><body>${body}</body></html>`, { baseUrl: "https://a.test/list?x=1", mode: "article" });

describe("shapes real sites use", () => {
  it("code in a box with a Copy button keeps its lines (Stack Overflow)", () => {
    const { markdown } = read(`<p>In this code, sorting the data makes the loop faster, and here is all of it for you to read:</p>
      <pre class="lang-cpp"><div class="bar"><button type="button"><svg></svg>Copy</button></div><code class="hljs language-cpp"><span>#include</span> &lt;a&gt;\nint main() {\n  return 0;\n}</code></pre>`);
    expect(markdown).toContain("```cpp\n#include <a>\nint main() {\n  return 0;\n}\n```");
    expect(markdown).not.toContain("Copy");
  });

  it("a list inside a layout table keeps its rows and links (Hacker News)", () => {
    const rows = Array.from({ length: 6 }, (_, i) => `<tr><td>${i + 1}.</td><td><a href="/s/${i}">Story number ${i}</a></td></tr>`).join("");
    const { markdown } = read(`<table><tr><td><table><tr><td><a href="/new">new</a></td><td><a href="/login">login</a></td></tr></table></td></tr><tr><td><table>${rows}</table></td></tr></table>`);
    expect(markdown).toContain("[Story number 3](https://a.test/s/3)");
    expect(markdown.split("\n").filter((l) => /Story number/.test(l))).toHaveLength(6);
  });

  it("a table with a small table in a cell stays a table", () => {
    const { markdown } = read(`<table><tr><th>Name</th><th>Sizes</th></tr><tr><td>A</td><td><table><tr><td>1</td><td>2</td></tr></table></td></tr><tr><td>B</td><td>3</td></tr></table>`);
    expect(markdown).toContain("| A | 1 / 2 |");
  });

  it("the part a page names its contents is shown without the menus around it (KIND)", () => {
    const menu = Array.from({ length: 30 }, (_, i) => `<li><a href="/m/${i}">Menu entry ${i}</a></li>`).join("");
    const list = Array.from({ length: 8 }, (_, i) => `<tr><td>14:1${i}</td><td><a href="#c">Company ${i}</a></td><td><a href="#v">Notice of a meeting ${i}</a></td></tr>`).join("");
    const { markdown } = read(`<header class="container"><div class="sitemap-wrapper"><h3>All</h3><ul>${menu}</ul></div></header><section class="wrapper-contents"><section class="contents"><script>${"var a = 1;".repeat(400)}</script><h2>Today</h2><table><tr><th>Time</th><th>Company</th><th>Title</th></tr>${list}</table></section></section>`);
    expect(markdown).toContain("Notice of a meeting 7");
    expect(markdown).not.toContain("Menu entry 3");
  });

  it("a link that opens its page by script leads there when the site rule knows it, and is only words otherwise", () => {
    const html = `<!doctype html><html><head><title>T</title></head><body><h1>Today</h1><p>Filings of today, in the order they came in, with who sent them.</p><p><a href="#viewer" onclick="openDisclsViewer('20261223000343','')">A filing</a> <a href="#" onclick="chart('1')">Chart</a> <a href="#note" onclick="x()">Note</a></p><p id="note">The note.</p></body></html>`;
    const { markdown } = htmlToMarkdown(html, { baseUrl: "https://a.test/", mode: "full", select: { links: [{ onclick: "openDisclsViewer('{acptno}'", href: "https://a.test/v?no={acptno}" }] } });
    expect(markdown).toContain("[A filing](https://a.test/v?no=20261223000343) Chart [Note](#note)");
  });

  it("the attachments of a board program public offices run have the address its script makes, on any host (울산시)", () => {
    const html = `<!doctype html><html><head><title>T</title></head><body><h1>도시정비사업 추진현황</h1><p>울산광역시 도시정비사업 추진현황을 붙임과 같이 알려 드립니다. 자세한 내용은 붙임을 보시기 바랍니다.</p><p><a href="#fileDownload" onclick="HHBbs.EncDownFile('/u','BBS_01','y6uEU+f/uY=','QHy5==');  return false;" title="첨부파일 다운로드">추진현황(26.12.01.기준).xlsx (19.4KByte)</a></p></body></html>`;
    const { markdown } = htmlToMarkdown(html, { baseUrl: "https://city.test/u/metro/bbs/view.do?dataId=1", mode: "full" });
    expect(markdown).toContain("https://city.test/u/enc/media/bbsFileDown.do?bbsId=BBS_01&atchFileId=y6uEU%2Bf%2FuY%3D&fileSn=QHy5%3D%3D");
  });

  it("a link that covers a card, its words for screen readers only, goes to the card's title (the Bundesbank)", () => {
    const card = (t: string, n: number) => `<li><div><div class="h2"><i class="fa"></i> ${t}</div><p>22.12.2026 Press release <a href="/de/${n}">DE</a></p><p>What it says.</p><div><a href="/en/${n}"><span class="sr-only">${t}</span></a></div></div></li>`;
    const { markdown } = read(`<main><h1>Press releases</h1><ul>${card("Announcement of the basic rate of interest", 1)}${card("German economy in an upswing", 2)}</ul></main>`);
    expect(markdown).toContain("[Announcement of the basic rate of interest](https://a.test/en/1)");
    expect(markdown.match(/German economy in an upswing/g)).toHaveLength(1);
  });

  it("a repository's page: no menu named for screen readers, no permalinks, the file names once (GitHub)", () => {
    const row = (n: string) => `<tr><td class="small-screen"><a href="/${n}">${n}</a></td><td class="large-screen"><a href="/${n}">${n}</a></td><td>2 days ago</td></tr>`;
    const html = `<main><h2 class="prc-src-InternalVisuallyHidden-2YaI6">Repository navigation</h2><nav aria-label="Repository"><ul><li><a href="/i">Issues</a></li><li><a href="/p">Pulls</a></li></ul></nav>
      <table><thead><tr><th>Name</th><th>Name</th><th>Last commit</th></tr></thead><tbody>${["src", "docs", "README.md"].map(row).join("")}</tbody></table>
      <div><h2>Install</h2><a class="anchor" aria-label="Permalink: Install" href="#install"><svg></svg></a></div><p>${"Run the installer. ".repeat(20)}</p></main>`;
    const { markdown } = read(html);
    expect(markdown).not.toMatch(/Repository navigation|Issues|Permalink/);
    expect(markdown).toMatch(/\| Name \| Last commit \|/);
    expect(markdown.match(/README\.md\]/g)).toHaveLength(1);
    expect(markdown).toContain("## Install");
  });
  it("two columns that only happen to be alike stay, each under its own heading", () => {
    const { markdown } = read(`<main><h1>Scores</h1><table><tr><th>Home</th><th>Away</th></tr><tr><td>1</td><td>1</td></tr><tr><td>2</td><td>2</td></tr></table></main>`);
    expect(markdown).toContain("| 2 | 2 |");
  });

  it("a title that opens by a script with the address in it keeps the address (public boards)", () => {
    const li = (attrs: string, t: string) => `<li><a ${attrs}>${t}</a> 2026-12-23</li>`;
    const { markdown } = read(`<main><h1>Board</h1><ul>
      ${li(`href="javascript:addSearchParam('/board.es?mid=a1&amp;act=view&amp;list_no=448439');"`, "Crop survey results")}
      ${li(`href="#" onclick="location.href='view.do?no=7'; return false;"`, "Population statistics")}
      ${li(`href="javascript:fnView('448439')"`, "Only a number")}
      ${li(`href="javascript:go('/a/1', '/b/2')"`, "Two addresses")}
      ${li(`href="/plain" onclick="log('/track?x=1')"`, "Plain")}</ul></main>`);
    expect(markdown).toContain("[Crop survey results](https://a.test/board.es?mid=a1&act=view&list_no=448439)");
    expect(markdown).toContain("[Population statistics](https://a.test/view.do?no=7)");
    expect(markdown).toContain("[Plain](https://a.test/plain)");
    expect(markdown).not.toMatch(/\[Only a number\]|\[Two addresses\]|javascript/);
  });

  it("figures are counted as nameless when the extract lost their names (TradingView)", () => {
    const names = ["Market value", "Dividend yield", "Net income", "Shares float", "Employees", "Beta"];
    const { document } = parseHTML(`<html><body><main>${names.map((n, i) => `<div><div>${n}</div><div>${i + 10}.5 B</div></div>`).join("")}</main></body></html>`);
    const figures = names.map((_, i) => `${i + 10}.5 B`).join("\n");
    expect(labelsLost(document as never, figures)).toBe(6);
    expect(labelsLost(document as never, names.join("\n"))).toBe(6);   // iShares: the names without their figures
    expect(labelsLost(document as never, names.map((n, i) => `${n}\n${i + 10}.5 B`).join("\n"))).toBe(0);
  });

  it("a page whose data or parts come by script is still to be filled in (Nasdaq, CME)", () => {
    const text = "<p>This page gives the history of the dividends paid, and how each of them is worked out.</p>";
    expect(read(`<h1>History</h1>${text}<span>Data is currently not available</span><script src="/a.js"></script>`).toFill).toBeDefined();
    expect(read(`<h1>History</h1>${text}<span>Data is currently not available</span>`).toFill).toBeUndefined();
    // The film council's box office: as sent "no data" or numbered empty rows, in the browser 1,183 films.
    const heads = "<tr><th>순위</th><th>제목</th><th>매출액</th><th>관객수</th></tr>", ask = "<script>$(function(){ $.ajax({url:'/a'}); })</script>";
    const none = `<h1>일별</h1>${text}<table>${heads}<tr><td colspan="4">검색된 데이터가 존재하지 않습니다.</td></tr></table>`;
    const blank = (cell: string): string => `<h1>일별</h1>${text}<table>${heads}${[1, 2, 3, 4, 5].map((i) => `<tr><td>${i}</td><td>${cell}</td><td></td><td>-</td></tr>`).join("")}</table>`;
    const at = (html: string, url: string) => htmlToMarkdown(`<html><body>${html}</body></html>`, { baseUrl: url, mode: "article" }).toFill;
    expect(at(none + ask, "https://film.test/list.do")).toBeDefined();
    expect(at(none, "https://film.test/list.do")).toBeUndefined();
    expect(at(none + ask, "https://film.test/list.do?q=abc")).toBeUndefined();   // a search that found nothing
    expect(read(blank("") + ask).toFill).toBeDefined();
    expect(read(blank("영화") + ask).toFill).toBeUndefined();
    // Waiting times of an airport's six halls, two sides: the script fills them in.
    const halls = (cell: string) => `<h1>Waiting times</h1>${text}<table><tr><th>Hall</th>${[1, 2, 3, 4, 5, 6].map((n) => `<th>${n}</th>`).join("")}</tr>${["East", "West"].map((s) => `<tr><td>${s}</td>${`<td>${cell}</td>`.repeat(6)}</tr>`).join("")}</table>`;
    expect(read(`${halls("-")}<script src="/a.js"></script>`).toFill).toBeDefined();
    expect(read(`${halls("")}<script src="/a.js"></script>`).toFill).toBeDefined();
    expect(read(`${halls("<img src=x.png>")}<script src="/a.js"></script>`).toFill).toBeUndefined();
    expect(read(halls("-")).toFill).toBeUndefined();
    expect(read(`${halls("5")}<script src="/a.js"></script>`).toFill).toBeUndefined();
    expect(read(`<h1>Yields</h1>${text}<p>10 years: -.---%, spread ---.-- bp, bank rate ----%</p><script>x()</script>`).toFill).toBeDefined();
    expect(read(`<h1>Yields</h1>${text}<p>10 years: 2.5%, spread - bp, code A-----B, a line ---------- and -- so on</p><script>x()</script>`).toFill).toBeUndefined();
    // The ECB's lists: a box with settings and nothing in it is all the page has under its title.
    const box = `<main><h1>All news</h1><div class="plugin" data-sort="desc" data-template="list" data-database-prefix="publications">\n</div>`, js = '<script src="/a.js"></script>';
    expect(read(`${box}</main>${js}`).toFill).toBeDefined();
    expect(read(`${box}${text.repeat(6)}</main>${js}`).toFill).toBeUndefined();
    const aem = (status: string) => read(`<h1>Tool</h1>${text}${status}<script src="/aemedge/scripts/aem.js"></script>`).toFill;
    expect(aem("")).toBeDefined();
    expect(aem(`<div data-section-status="loaded"><div data-block-status="loaded"></div></div><div data-section-status="initialized"></div>`)).toBeDefined();
    expect(aem(`<div data-section-status="loaded"><div data-block-status="loaded"></div></div>`)).toBeUndefined();
  });

  it("the grey box shown until a picture loads is not a picture (BBC)", () => {
    const { markdown } = read(`<h1>News</h1><p>A story with a picture, told at enough length to be read as a story by itself.</p><img src="/web/grey-placeholder.png" alt="x"><img src="/real.jpg" alt="A game">`);
    expect(markdown).toContain("https://a.test/real.jpg");
    expect(markdown).not.toContain("placeholder");
  });

  it("a table drawn with divs comes out as a table (Nasdaq)", () => {
    const row = (role: string, ...cells: string[]) => `<div role="row">${cells.map((c) => `<div role="${role}">${c}</div>`).join("")}</div>`;
    const { markdown } = read(`<h1>History</h1><p>The dividends paid by the company since it was listed, newest first.</p><div role="table"><div role="rowgroup">${row("columnheader", "Date", "Type", "Amount")}</div><div role="rowgroup">${row("cell", "11/12/2026", "Cash", "$0.27")}${row("cell", "08/10/2026", "Cash", "$0.27")}</div></div>`);
    expect(markdown).toContain("| Date | Type | Amount |\n| --- | --- | --- |\n| 11/12/2026 | Cash | $0.27 |\n| 08/10/2026 | Cash | $0.27 |");
  });

  it("a grid that names groups over its columns has one name for each column (AG Grid)", () => {
    const head = (i: number, name: string, span = 1) => `<div role="columnheader" aria-colindex="${i}"${span > 1 ? ` aria-colspan="${span}"` : ""}>${name}</div>`;
    const grid = (names: string[]) => `<h1>Subsidies</h1><p>How many cars each city still has a subsidy for this year.</p><div role="grid"><div role="row" aria-rowindex="1">${head(2, "Cars", 2)}${head(4, "Trucks", 2)}</div>`
      + `<div role="row" aria-rowindex="2">${head(1, "City")}${names.map((n, i) => head(i + 2, n)).join("")}</div><div role="row" aria-rowindex="3">${["Seoul", "10", "2", "5", "1"].map((c, i) => `<div role="gridcell" aria-colindex="${i + 1}">${c}</div>`).join("")}</div></div>`;
    expect(read(grid(["announced", "left", "sold", "waiting"])).markdown).toContain("| City | announced | left | sold | waiting |\n| --- | --- | --- | --- | --- |\n| Seoul | 10 | 2 | 5 | 1 |");
    expect(read(grid(["all", "left", "all", "left"])).markdown).toContain("| City | Cars all | Cars left | Trucks all | Trucks left |");
  });

  it("a grid in separate boxes and out of order is put together by its indexes, and says how many rows it has", () => {
    const row = (i: number, ...cells: string[]) => `<div role="row" aria-rowindex="${i}">${cells.map((c) => `<div role="gridcell">${c}</div>`).join("")}</div>`;
    const { markdown, notes } = read(`<h1>Grid</h1><p>A list of the shares held by the fund, with the weight of each one.</p><div role="grid" aria-rowcount="500"><div>${row(1, "Name")}${row(3, "Beta")}${row(2, "Alpha")}</div><div>${row(1, "Weight")}${row(3, "2%")}${row(2, "5%")}</div></div>`);
    expect(markdown).toContain("| Alpha | 5% |\n| Beta | 2% |");
    expect(notes.join(" ")).toContain("500 rows");
  });

  it("a frame that could not be read leaves its address, an advertisement's does not (CME)", () => {
    const { markdown } = read(`<h1>Tool</h1><p>What the market expects of the next meeting, as the prices of futures say.</p><iframe title="FedWatch Tool" height="1000px" src="https://tool.example.net/view?x=1"></iframe><iframe title="3rd party ad content" height="600" src="https://ads.example/x"></iframe><iframe width="1" height="1" src="https://t.example/p"></iframe><iframe src="https://www.youtube.com/embed/abc" title="How it works"></iframe>`);
    expect(markdown).toContain("[Embedded page: FedWatch Tool](https://tool.example.net/view?x=1)");
    expect(markdown).toContain("[Video: How it works](https://www.youtube.com/embed/abc)");
    expect(markdown).not.toMatch(/ads\.example|t\.example/);
  });

  it("a footer named only for the site's own tests is not the article (Investing.com)", () => {
    const cards = Array.from({ length: 40 }, (_, i) => `<article><a href="/a/${i}">Stocks that could move ${i}</a><p>A short word on them.</p></article>`).join("");
    const legal = "<p>Trading in financial instruments involves high risks, including the risk of losing some or all of the amount invested, and may not be suitable for all investors, who should be informed of the risks.</p>".repeat(6);
    const menu = Array.from({ length: 45 }, (_, i) => `<li><a href="/m/${i}">Dow Jones Futures ${i}</a></li>`).join("");
    const { markdown } = read(`<header><nav><ul>${menu}</ul></nav></header><div><h1>Analysis</h1>${cards}</div><div data-test="footer" class="flex"><div>${legal}</div></div>`);
    expect(markdown).toContain("[Stocks that could move 7](https://a.test/a/7)");
    expect(markdown).not.toMatch(/Trading in financial instruments|Dow Jones Futures/);
  });

  it("hidden boxes above the heading go, a closed section below it stays (Barchart)", () => {
    const html = `<!doctype html><html><head><title>T</title></head><body><div ${HIDDEN_ATTR}="1"><p>${"What industry are you in? Tell us what you are looking for. ".repeat(8)}</p></div><h1>SPY</h1><p>${"The fund holds the shares of the index by their weight. ".repeat(12)}</p><div ${HIDDEN_ATTR}="1"><p>The closed section's own answer.</p></div></body></html>`;
    const { markdown } = htmlToMarkdown(html, { baseUrl: "https://a.test/q", mode: "article", hiddenMarks: true });
    expect(markdown).not.toContain("What industry");
    expect(markdown).toContain("The closed section's own answer.");
  });

  it("read as the tab shows it, a form's other steps are left out; content panels stay", () => {
    const step = (hidden: boolean, inner: string) => `<div class="step"${hidden ? ` ${HIDDEN_ATTR}=""` : ""}>${inner}<button>Next</button></div>`;
    const page = (body: string) => `<!doctype html><html><head><title>T</title></head><body><h1>Booking</h1>${body}</body></html>`;
    const form = page(step(true, "<label>Your name <input></label>") + step(true, "<p>Pick a day</p>") + step(false, "<p>Check: Kim, 9 January</p>"));
    const o = { baseUrl: "https://a.test/q", mode: "article", hiddenMarks: true } as const;
    const now = htmlToMarkdown(form, { ...o, asShown: true });
    expect(now.markdown).toContain("Check: Kim, 9 January");
    expect(now.markdown).not.toMatch(/Your name|Pick a day/);
    expect(now.notes.join()).toContain("2 other steps of this form");
    expect(htmlToMarkdown(form, o).markdown).toContain("Pick a day");
    const tabs = page(`<div class="panel">First panel's text</div><div class="panel" ${HIDDEN_ATTR}="">Second panel's text</div>`);
    expect(htmlToMarkdown(tabs, { ...o, asShown: true }).markdown).toContain("Second panel's text");
  });

  it("a shop's page is shown from its headline on, not its longest review (Yes24)", () => {
    const review = `<div class="review">${"<p>I read this book thirty years ago, and it still tells me more about the sky than any other one I have had since then.</p>".repeat(12)}</div>`;
    const html = `<!doctype html><html><head><title>Cosmos | Sagan - Shop</title><meta property="og:type" content="book"></head><body><div class="top"><a href="/login">Sign in</a> Free gifts today</div>
      <div id="wrap"><div class="banner">Join the club</div><div class="goods"><div><img src="/c.jpg" alt="cover"></div><div><h2>Cosmos</h2><table><tr><th>Price</th><td>19,800</td></tr></table></div></div>${review}</div><div id="footerWrap">Company number 1</div></body></html>`;
    const { markdown } = htmlToMarkdown(html, { baseUrl: "https://a.test/q", mode: "article" });
    expect(markdown).toContain("19,800");
    expect(markdown).toContain("thirty years ago");
    expect(markdown).not.toMatch(/Free gifts|Join the club|Company number/);
  });

  it("a product in a page with a main part, or named in no heading, is shown whole (Steam, Aladin)", () => {
    const long = "<p>The game draws from the award-winning formula of its first part, with new characters, new puzzles and a larger set of rooms to walk through than before.</p>".repeat(12);
    const steam = read(`<div role="main"><div itemscope itemtype="http://schema.org/Product"><div class="name">Portal 2</div><div>Released</div><div>18 Apr, 2011</div></div><div class="about"><h2>About</h2>${long}</div></div>`).markdown;
    expect(steam).toContain("18 Apr, 2011");
    const html = `<!doctype html><html><head><title>Best Of Opera, Vol. 4 | Shop</title><script type="application/ld+json">{"@type":"Product","brand":{"@type":"Brand"}}</script></head><body><div class="top"><ul><li>Sign in</li><li>Japanese keyboard</li></ul></div><div class="goods"><span>Best Of Opera, Vol. 4</span><div>Price 12,000</div>${long}</div></body></html>`;
    const { markdown } = htmlToMarkdown(html, { baseUrl: "https://a.test/q", mode: "article" });
    expect(markdown).toContain("Price 12,000");
    expect(markdown).not.toContain("Japanese keyboard");
  });

  it("a law's opening sentence cut up by links is not lost (Cornell)", () => {
    const link = (w: string) => `<a href="/def/${w}">${w}</a>`;
    const notes = "<p>The judicial doctrine of fair use has been one of the most important and well-established limitations on the exclusive right of copyright owners for years.</p>".repeat(14);
    const { markdown } = read(`<div role="main"><h1>107 Fair use</h1><div class="pane"><div class="text"><div class="section"><span>The fair use of a work, ${link("including")} such use by ${link("copies")} or by any other means specified by that section, for purposes ${link("such")} as criticism, comment, news reporting, teaching, scholarship or research, is not an infringement of the right of its owner.</span><div class="paragraph"><span>(1)</span><div>the purpose of the ${link("use")};</div></div></div></div></div><div class="notes">${notes}</div></div>`);
    expect(markdown).toContain("is not an infringement of the right of its owner");
    expect(markdown).toContain("the purpose of the");
  });

  it("an icon in a heading is no part of it, and a closed site map outside the main part goes (FRED, the weather office)", () => {
    expect(read('<h2><a href="#" title="Add to Favorites"></a>Unemployment Rate</h2><h3>What is a Pod?<a href="#pod" aria-label="Heading self-link"></a></h3><p>Text of the page.</p>').markdown).toMatch(/## Unemployment Rate\n[\s\S]*### What is a Pod\?\n/);
    const map = `<div ${HIDDEN_ATTR}=""><ul>${Array.from({ length: 12 }, (_, i) => `<li><a href="/m/${i}">Forecast ${i}</a></li>`).join("")}</ul></div>`;
    const { markdown } = htmlToMarkdown(`<!doctype html><html><body>${map}<main><h1>Today</h1><p>Cold in the morning, rain on the west coast from the afternoon of the day after tomorrow.</p></main></body></html>`, { baseUrl: "https://a.test/", mode: "article", hiddenMarks: true });
    expect(markdown).toContain("Cold in the morning");
    expect(markdown).not.toContain("Forecast 3");
  });

  it("a table row of sort buttons only is left out (e-Nara)", () => {
    const sort = '<td><img src="/down.png" alt="down"><img src="/up.png" alt="up"></td>';
    const { markdown } = read(`<h1>GDP</h1><p>The gross domestic product of the country, by quarter, in billions of won.</p><table><tr><th></th><th>2024</th><th>2025</th><th>2026</th></tr><tr><td></td>${sort.repeat(3)}</tr><tr><td>GDP</td><td>1</td><td>2</td><td>3</td></tr></table>`);
    expect(markdown).toContain("|  | 2024 | 2025 | 2026 |\n| --- | --- | --- | --- |\n| GDP | 1 | 2 | 3 |");
  });

  it("an empty place named for a list that a script mounts there is still to be filled in (NBER)", () => {
    const page = (place: string, head = ""): string => `<html><body><header>${head}</header><main><h1>Working Papers</h1><p>${"New research by our affiliates, circulated prior to peer review. ".repeat(12)}</p>${place}</main><script src="/js/index.js"></script></body></html>`;
    const place = '<div id="listing-77041" class="js-search-mountnode" data-id="listing-77041"></div>';
    expect(htmlToMarkdown(page(place), { baseUrl: "https://papers.example/papers", mode: "article" }).toFill).toBe("an empty place for a list");
    // Filled already, in the page's head (its search box), hidden, or named for no list: nothing is missing.
    for (const html of [page(place.replace("></div>", "><p>36,646 papers</p></div>")), page("", place), page(`<div hidden>${place}</div>`), page('<div class="js-share-mountnode"></div>'), page('<div class="search-results"></div>'), page('<div id="amount-list"></div>')]) expect(htmlToMarkdown(html, { baseUrl: "https://papers.example/papers", mode: "article" }).toFill).toBeUndefined();
  });

  it("a search page that counts nothing before anything was asked is still to be filled in (Bank of England, St. Louis Fed, Brookings)", () => {
    const at = (body: string, url = "https://bank.example/news") => htmlToMarkdown(`<html><body><header><div id="search-results"></div></header><main><h1>News</h1><p>Latest news, minutes and letters from the Bank.</p>${body}</main><script src="/js/index.js"></script></body></html>`, { baseUrl: url, mode: "article" }).toFill;
    for (const none of ["<p id=c>0 results</p>", "<p aria-hidden=true>0 results</p>", "<div>{count} results</div>", "<p>총 0건</p>", '<label>Sort by</label><div id="standard-search-results" class="mt-4"><div id="hits"></div></div>']) {
      expect(at(none), none).toBe("a list that counts nothing before anything was asked");
    }
    expect(at("<p>0 results</p>", "https://bank.example/news?q=abc")).toBeUndefined();   // a search that found nothing
    expect(at("<p>3,923 results</p><p>The team had 0 results to show for it.</p>")).toBeUndefined();
    expect(at(`<p>${"An article of its own, with the site's search beside it. ".repeat(40)}</p><div id="search-results"></div>`)).toBeUndefined();
  });

  it("a search whose every kind counts none is still to be asked (정부24); one with a hit, or two kinds, is not", () => {
    const at = (...n: string[]) => htmlToMarkdown(`<html><body><nav>${"메뉴 이름 ".repeat(900)}</nav><main><h1>통합검색</h1>${n.map((x, i) => `<div><input type="checkbox"><label>분류${i} (${x})</label></div>`).join("")}</main><script src="/a.js"></script></body></html>`, { mode: "article", baseUrl: "https://portal.example/search/?q=a" }).toFill;
    expect(at("0", "0", "0", "0", "0")).toBe("a search that counts nothing of any kind yet");
    expect(at("0", "0", "3", "0", "0")).toBeUndefined();
    expect(at("0", "0")).toBeUndefined();
    expect(htmlToMarkdown(`<html><body>${'<div>Goods <a href="/r">리뷰 (0)</a></div>'.repeat(6)}<script src="/a.js"></script></body></html>`, { mode: "article", baseUrl: "https://shop.example/list?c=1" }).toFill).toBeUndefined();
  });

  it("a whole page in a hidden text box reads as its text where the frame beside it stands (Q-net), once; a shown box is left", () => {
    const inner = "&lt;!DOCTYPE html&gt;&lt;html&gt;&lt;head&gt;&lt;style&gt;P { MARGIN: 0px }&lt;/style&gt;&lt;/head&gt;&lt;body&gt;&lt;p&gt;Two parts: written and practical. &lt;a href='/fee'&gt;Fees&lt;/a&gt;&lt;/p&gt;&lt;/body&gt;&lt;/html&gt;";
    const page = (style: string) => `<html><body><h1>Exam</h1><h2>How to pass</h2><iframe id="f0" title="How to pass" frameborder="0"></iframe><textarea id="t0" style="${style}">${inner}</textarea><h2>After it</h2><p>Work.</p></body></html>`;
    const got = htmlToMarkdown(page("width:100%;display:none;"), { mode: "article", baseUrl: "https://exam.example/a" });
    expect(got.toFill).toBeUndefined();
    expect(got.markdown).toMatch(/How to pass[\s\S]*Two parts: written and practical\. \[Fees\]\(https:\/\/exam\.example\/fee\)[\s\S]*After it/);
    expect(got.markdown).not.toContain("DOCTYPE");
    expect(got.markdown).not.toContain("MARGIN");
    const twice = htmlToMarkdown(page("display:none"), { mode: "article", baseUrl: "https://exam.example/a", frames: [{ url: "https://exam.example/a#f", html: "<p>Two parts: written and practical. <a href='/fee'>Fees</a></p>" }] }).markdown;
    expect(twice.split("Two parts").length - 1).toBeLessThanOrEqual(1);
  });

  it("a list of identical pattern rows is still to be filled in by scripts (Bank of Korea)", () => {
    const item = "<li><span>조회수0</span> <span>등록일1999.01.01</span></li>";
    expect(read(`<h1>News</h1><form><div id="skeleton" style="display:none"><ul>${item.repeat(10)}</ul></div></form>`).toFill).toContain("same pattern");
    expect(read(`<h1>News</h1><ul>${Array.from({ length: 10 }, (_, i) => `<li>등록일 1999.01.0${i}</li>`).join("")}</ul>`).toFill).toBeUndefined();
  });
});
