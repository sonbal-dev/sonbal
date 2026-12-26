import { parseHTML } from "linkedom";
import { elementsById } from "../../src/web/convert/html/dom.js";
import { describe, expect, it, vi } from "vitest";
import { HIDDEN_ATTR } from "../../src/web/page-snapshot.js";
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

  describe("formulas", () => {
    const full = (body: string): string => htmlToMarkdown(`<html><body>${body}</body></html>`, { baseUrl: "https://x.test/f", mode: "full" }).markdown.trim();
    const half = '<mfrac><mn>1</mn><mn>2</mn></mfrac>';
    it("are their TeX, from the annotation or the alternative text, once", () => {
      expect(full(`<p>So <span class="mwe-math-element"><span style="display: none;"><math alttext="{\\displaystyle {\\frac {1}{2}}\\sigma ^{2}}"><semantics>${half}<annotation encoding="application/x-tex">{\\displaystyle {\\frac {1}{2}}\\sigma ^{2}}</annotation></semantics></math></span><img src="/m.svg" alt="{\\displaystyle x}"></span> holds.</p>`)).toBe("So ${\\frac {1}{2}}\\sigma ^{2}$ holds.");
      expect(full(`<p><math alttext="d_{k}">${half}</math> and <span class="katex"><span class="katex-mathml"><math><semantics>${half}<annotation encoding="application/x-tex">a_b*c</annotation></semantics></math></span><span class="katex-html">ab*c</span></span></p>`)).toBe("$d_{k}$ and $a_b*c$");
      expect(full(`<p>Text <span class="math-container">$\\mu_1 [x](y)$</span> more</p>`)).toBe("Text $\\mu_1 [x](y)$ more");
    });
    it("a formula on its own line is a block; in a table its bars do not break the row; one without TeX gets it from its structure", () => {
      expect(full(`<p>A</p><math display="block" alttext="x=1">${half}</math><p>B</p>`)).toBe("A\n\n$$x=1$$\n\nB");
      expect(full(`<table><tr><th>n</th></tr><tr><td><math alttext="|x|">${half}</math></td></tr></table>`)).toBe("| n |\n| --- |\n| $\\vert x\\vert $ |");
      expect(full(`<p><math><mi>q</mi><mo>=</mo>${half}<msup><mi>σ</mi><mn>2</mn></msup><msqrt><msub><mi>S</mi><mi>t</mi></msub></msqrt><mi>exp</mi></math></p>`)).toBe("$q=\\frac{1}{2}σ^{2}\\sqrt{S_{t}}\\mathrm{exp}$");
      expect(full(`<p><math data-mw='{"name":"math","body":{"extsrc":"S_a = 1"}}'>${half}</math></p>`)).toBe("$S_a = 1$");
    });
  });

  describe("small things in the way of the text", () => {
    const text = "<p>" + "The ratio measures the return of an investment against its risk, and is named after its author. ".repeat(6) + "</p>";
    const art = (body: string) => htmlToMarkdown(`<html><head><title>T</title></head><body><main>${body}</main></body></html>`, { baseUrl: "https://x.test/f/list", mode: "article" });
    it("an encyclopedia's edit links and links without words go; one with a label keeps it", () => {
      const r = art(`<h1>Ratio</h1><h2>Use<span class="mw-editsection">[<a href="/edit">edit</a>]</span></h2>${text}<p><a href="/t/1"></a><a href="/d/2" aria-label="Download"><svg></svg></a></p>${text}`).markdown;
      expect(r).not.toMatch(/edit|\/t\/1/);
      expect(r).toContain("[Download](https://x.test/d/2)");
    });
    it("a dialog that is closed is left out; an open one stays", () => {
      const r = art(`<h1>Q</h1>${text}<aside role="dialog" aria-hidden="true"><p>Join us, by signing up you agree to our terms.</p></aside><dialog><p>Pick a plan to go on.</p></dialog><dialog open><p>The site closes on Friday.</p></dialog>${text}`).markdown;
      expect(r).not.toMatch(/Join us|Pick a plan/);
      expect(r).toContain("closes on Friday");
    });
    it("a pop-up that is closed is never the article: by its framework's class, or marked as not shown by the browser", () => {
      const terms = `<p>${"These terms govern the use of the statistics that this site gives to its visitors. ".repeat(12)}</p>`;
      const page = (attrs: string, hiddenMarks: boolean) => htmlToMarkdown(`<html><head><title>Stats</title></head><body><div id="root"><div class="content"><h2>Indicators</h2><p>Growth 1.1%</p><p>Won per dollar 1,337.60</p></div><div class="modal ${attrs}"><div class="modal-body">${terms}</div></div></div></body></html>`, { baseUrl: "https://x.test/stats", mode: "article", hiddenMarks }).markdown;
      expect(page('fade"', false).replace(/"/g, "")).not.toContain("These terms");
      expect(page(`off" ${HIDDEN_ATTR}="`, true)).not.toContain("These terms");
      expect(page('fade show', false)).toContain("These terms");
    });
    it("the sign that links to a heading's own place is no part of the heading", () => {
      const r = art(`<h1>Lib<a class="headerlink" href="#lib">¶</a></h1>${text}<h2>Use C#<a href="#use">#</a></h2>${text}`).markdown;
      expect(r).toContain("## Use C#\n");
      expect(r).not.toMatch(/¶|#use/);
    });
    it("a search form's long list of boxes to tick is left out and said; a short one, or a list with links, stays", () => {
      const box = (n: number, w: string): string => `<ul>${Array.from({ length: n }, (_, i) => `<li><input type="checkbox" id="${w}${i}"><label for="${w}${i}">${w} ${i}</label></li>`).join("")}</ul>`;
      const rows = `<ul>${Array.from({ length: 12 }, (_, i) => `<li><input type="checkbox"><a href="/n/${i}">Release number ${i} of the ministry</a></li>`).join("")}</ul>`;
      const r = art(`<h1>Releases</h1><form>${box(20, "Office")}${box(3, "Period")}</form>${rows}`);
      expect(r.markdown).not.toContain("Office 7");
      expect(r.markdown).toContain("Period 2");
      expect(r.markdown).toContain("Release number 11");
      expect(r.notes.join()).toContain("20 choices of a form");
    });
  });

  describe("tables of figures", () => {
    const td = (...c: string[]): string => `<tr>${c.map((x) => (x.startsWith("2:") ? `<td colspan="2">${x.slice(2)}</td>` : `<td>${x}</td>`)).join("")}</tr>`;
    const md = (rows: string): string => htmlToMarkdown(`<html><body><table>${rows}</table></body></html>`, { baseUrl: "https://x.test/f", mode: "full" }).markdown.trim();

    it("a filing's signs and spacing cells: each number whole, all of a year in one column", () => {
      const rows = td("", "", "", "", "", "", "", "") + td("", "2:2026", "", "2:Change", "", "2:2025") + td("Americas", "$", "198,083", "", "11", "%", "", "$", "178,353")
        + td("Europe", "2:127,604", "", "(4", ")%", "", "2:111,032") + td("Other", "$", "—", "", "2:n/a", "", "$", "(5)");
      expect(md(rows)).toBe(["|  | 2026 | Change | 2025 |", "| --- | --- | --- | --- |", "| Americas | $198,083 | 11% | $178,353 |", "| Europe | 127,604 | (4)% | 111,032 |", "| Other | $— | n/a | $(5) |"].join("\n"));
    });
    it("a column with a heading, a picture or a field is no spacing; an empty table goes", () => {
      expect(md(`<tr><th>Name</th><th>Note</th><th>Icon</th></tr>${td("a", "", '<img src="/i.png" alt="">')}`)).toContain("| Name | Note | Icon |");
      expect(md(td("", "") + td(" ", "&nbsp;"))).toBe("");
    });
    it("a sign beside words stays where it is", () => {
      expect(md(td("Unit", "$", "Dollars") + td("Rate", "%", "of all"))).toBe(["| Unit | $ | Dollars |", "| --- | --- | --- |", "| Rate | % | of all |"].join("\n"));
    });
  });

  describe("what a page that is no article leaves out", () => {
    const menu = (n: number, prefix = "Menu"): string => Array.from({ length: n }, (_, i) => `<li><a href="/m/${i}">${prefix} ${i}</a></li>`).join("");
    const rows = Array.from({ length: 12 }, (_, i) => `<tr><td>${i}</td><td><a href="/view/${i}">Notice number ${i}</a></td><td>2026-12-${10 + i}</td></tr>`).join("");
    const board = (around: string): string => `<html><body>${around}<main><table><tr><th>No</th><th>Title</th><th>Date</th></tr>${rows}</table></main></body></html>`;

    it("a public site's whole menu, in the header, for phones and as a site map: the board is what is left", () => {
      const r = htmlToMarkdown(board(`<div class="gnb-wrap"><ul>${menu(150)}</ul></div><div id="mobile-nav"><ul>${menu(150)}</ul></div><div class="modal all-menu"><ul>${menu(150)}</ul></div>`), { baseUrl: "https://x.test/board/list", mode: "article" });
      expect(r.markdown).toContain("Notice number 11");
      expect(r.markdown).not.toContain("Menu 7");
      expect(r.notes.join()).toContain("left out: 3 menus (mode full keeps them)");
      expect(htmlToMarkdown(board(`<div class="gnb-wrap"><ul>${menu(150)}</ul></div>`), { baseUrl: "https://x.test/board/list", mode: "full" }).markdown).toContain("Menu 7");
    });

    it("an app's page keeps its rating, downloads and reviews beside the long description", () => {
      const app = `<html><head><title>Talk - Apps on Play</title><script type="application/ld+json">{"@type":"SoftwareApplication","name":"Talk"}</script></head><body><div><a href="/games">Games</a></div><div class="top"><h1>Talk</h1><div>Kakao Corp.</div><div>4.4 star</div><div>3.25M reviews</div><div>100M+ Downloads</div></div><div class="d">${"<p>Talk is a messenger for friends, family and work, with calls, groups and files, free of charge.</p>".repeat(12)}</div><div class="r"><h2>Ratings and reviews</h2><div>Jane</div><div>Too many ads since the update.</div></div></body></html>`;
      const md = htmlToMarkdown(app, { baseUrl: "https://apps.test/details?id=talk", mode: "article" }).markdown;
      for (const s of ["4.4 star", "100M+ Downloads", "Too many ads"]) expect(md).toContain(s);
    });

    it("a public notice: its files are listed, its headline found, its one long line broken at its marks", () => {
      const text = `보도참고자료 보도 시점 2026. 12. 23. ${Array.from({ length: 14 }, (_, i) => `□제${i}조 청년 근로자가 꼭 알아야 할 취업·주거·혼인 관련 공제와 감면을 안내한다. ○또한, 제도를 알지 못해 혜택을 받지 못하는 일이 없도록 가이드를 발간하고 누리집에 올린다. 필요한 서류를 회사에 내면 된다.`).join(" ")}`;
      const r = htmlToMarkdown(`<html><head><title>국세청</title></head><body><nav><a href="/f/brochure.pdf">안내.pdf</a></nav><div class="view"><h3>청년이 받는 알짜 세금 혜택 안내</h3><ul><li>담당부서 원천세과</li></ul><div class="cont"><div>${text}</div></div><div class="files"><dl><dt>첨부파일</dt><dd><ul><li><a href="/down.do?key=1">261223 세금 혜택.hwpx&nbsp;</a></li><li><a href="/down.do?key=2">261223 세금 혜택.pdf [2 MB]</a></li></ul></dd></dl></div></div></body></html>`, { baseUrl: "https://tax.test/view.do?id=1", mode: "article" });
      expect(r.markdown).toContain("[261223 세금 혜택.hwpx](https://tax.test/down.do?key=1)");
      expect(r.markdown).toContain("down.do?key=2");
      expect(r.markdown).not.toContain("brochure");
      expect(`${r.title}\n${r.markdown}`).toContain("알짜 세금 혜택 안내");
      expect(r.markdown).toContain("\n\n□제3조");
    });

    it("files whose links say only 다운로드 are listed by the name beside them, once, under their heading", () => {
      const file = (n: number, ext: string): string => `<li><img src="/i/${ext}.png" alt="${ext} 첨부파일"/> [배포 즉시] 제9차 위원회 개최.${ext} <span>( 123KB / 다운로드 186회 )</span> <span><a href="/boardDownload.es?seq=${n}" title="[배포 즉시] 제9차 위원회 개최.${ext}">다운로드<i></i></a> <a href="/attachPreview.es?seq=${n}" title="[배포 즉시] 제9차 위원회 개최.${ext} 새창으로 열림">미리보기/음성듣기</a></span></li>`;
      const text = "국민연금기금운용위원회는 12월 24일 오후 4시 정부서울청사에서 회의를 개최해 전략적자산배분의 허용범위를 논의하고 의결하였다. ".repeat(8);
      const r = htmlToMarkdown(`<html><head><title>제9차 위원회 개최 - 보건복지부</title></head><body><nav><a href="/">홈</a></nav><div class="view"><h2>제9차 위원회 개최</h2><div class="cont"><p>${text}</p><p>${text}</p></div><div class="file"><strong class="title">첨부파일</strong><ul class="list">${file(1, "hwpx")}${file(2, "pdf")}<li><a href="/all.do">다운로드</a> 모두</li></ul></div><p>본 저작물은 출처표시 조건에 따라 이용할 수 있습니다.</p></div></body></html>`, { baseUrl: "https://m.test/board.es?act=view", mode: "article" });
      expect(r.markdown).toMatch(/\[\\\[배포 즉시\\\] 제9차 위원회 개최\.hwpx\]\(https:\/\/m\.test\/boardDownload\.es\?seq=1\)[^]*개최\.pdf\]\(https:\/\/m\.test\/boardDownload\.es\?seq=2\)/);
      expect(r.markdown.match(/boardDownload/g)).toHaveLength(2);
      expect(r.markdown).not.toContain("all.do");
    });

    it("a post shown as a table: its text and the tables in it stand on their own", () => {
      const inner = `<table><tr><td>구분</td><td>2025년</td><td>2026년</td></tr>${["수출", "수입", "무역수지"].map((n, i) => `<tr><td>${n}</td><td>42,97${i}</td><td>78,85${i}</td></tr>`).join("")}</table>`;
      const md = htmlToMarkdown(`<html><body><h1>수출입 현황</h1><table><tr><th>작성자</th><td>이준</td><th>등록일</th><td>2026.12.21</td></tr><tr><td colspan="4"><p>${"수출은 789억 달러로 늘었다. ".repeat(10)}</p>${inner}<p>끝.</p></td></tr><tr><th>첨부파일</th><td colspan="3"><a href="/a.hwpx">현황.hwpx</a></td></tr></table></body></html>`, { baseUrl: "https://c.test/view.do?id=1", mode: "article" }).markdown;
      expect(md).toMatch(/\| 작성자 \| 이준 \| 등록일 \| 2026\.12\.21 \|/);
      expect(md).toMatch(/\| 구분 \| 2025년 \| 2026년 \|\n\| --- \| --- \| --- \|\n\| 수출 \| 42,970 \| 78,850 \|/);
      expect(md).toContain("현황.hwpx");
    });

    it("a slide show's own copies of its slides are read once", () => {
      const slide = (n: string, c = ""): string => `<div class="item ${c}"><h2>${n}</h2><p>${n} is the slide that shows ten films with their sales and the number of people who saw them.</p></div>`;
      const md = htmlToMarkdown(`<html><body><h1>Films</h1><div class="slider">${slide("Abroad", "bx-clone")}${slide("Daily")}${slide("Abroad")}${slide("Daily", "bx-clone")}</div><p>${"More about the films of this week. ".repeat(12)}</p></body></html>`, { baseUrl: "https://film.test/", mode: "article" }).markdown;
      expect(md.match(/## Daily/g)).toHaveLength(1);
      expect(md.match(/## Abroad/g)).toHaveLength(1);
    });

    it("a template's unfilled places are left out, code that shows them is not", () => {
      const md = htmlToMarkdown(`<html><body><h1>News</h1><div><img src="/i.svg" alt="mark"> {{ articles[0].section }}<h3>{{ articles[0].title }}</h3></div>${"<p>The first story of the day, told in some words so that it is a page. </p>".repeat(8)}<p>Write <code>{{ name }}</code> in the text {{ here }} to fill it.</p></body></html>`, { baseUrl: "https://n.test/", mode: "article" }).markdown;
      expect(md).not.toContain("articles");
      expect(md).toContain("`{{ name }}`");
      expect(md).toContain("{{ here }}");
    });

    it("an older site's <div id=header> goes with its menu though the logo in it is an <h1>", () => {
      const menu = Array.from({ length: 20 }, (_, i) => `<li><a href="/m${i}.do">메뉴 항목${i}</a></li>`).join("");
      const rows = Array.from({ length: 40 }, (_, i) => `<tr><td>${i + 1}</td><td>영화 제목 ${i + 1}</td><td>관객 ${1000 - i}명, 스크린 ${900 - i}개</td></tr>`).join("");
      const logo = htmlToMarkdown(`<html><head><title>박스오피스</title></head><body><div id="header"><h1><a href="/film/main/main.do"><img src="/logo.png" alt="KOBIS"></a></h1><ul>${menu}</ul></div><div class="wrap"><h2>일별 박스오피스</h2><table><tr><th>순위</th><th>영화</th><th>관객</th></tr>${rows}</table></div></body></html>`, { baseUrl: "https://film.test/stat/daily.do", mode: "article" }).markdown;
      expect(logo).not.toContain("메뉴 항목3");
      expect(logo).toContain("영화 제목 5");
    });

    it("a menu with no telling name is given once, not three times", () => {
      const r = htmlToMarkdown(board(`<div class="a"><ul>${menu(150)}</ul></div><div class="b"><ul>${menu(150)}</ul></div><div class="c"><ul>${menu(150)}</ul></div>`), { baseUrl: "https://x.test/board/list", mode: "article" });
      expect(r.markdown.match(/Menu 7\]/g)).toHaveLength(1);
      expect(r.notes.join()).toContain("300 links given before");
    });

    it("a section's own header in the main part, and a list of headlines, are no menus", () => {
      const heads = Array.from({ length: 9 }, (_, i) => `<li><a href="/n/${i}">A headline of some length, number ${i}, on the news of the day</a></li>`).join("");
      const html = `<html><body><main><div class="teaser-header"><h2>Winter</h2><ul>${menu(9, "Idea")}</ul></div><div class="gnb"><ul>${heads}</ul></div><p>${"Text of the page. ".repeat(30)}</p></main></body></html>`;
      const r = htmlToMarkdown(html, { baseUrl: "https://x.test/", mode: "article" });
      for (const t of ["Winter", "Idea 3", "number 8, on the news"]) expect(r.markdown).toContain(t);
    });

    it("the same icon over and over (a rating's stars) is shown once; its words stay", () => {
      const reviews = Array.from({ length: 30 }, (_, i) => `<li>Review ${i} was good ${'<img src="/star.png">'.repeat(5)}<img src="/new.png" alt="new"></li>`).join("");
      const r = htmlToMarkdown(`<html><body><div><ul>${reviews}</ul></div></body></html>`, { baseUrl: "https://x.test/r", mode: "article" });
      expect(r.markdown.match(/star\.png/g)).toHaveLength(1);
      expect(r.markdown).toMatch(/Review 29 was good\s+new/);
      expect(r.notes.join()).toContain("178 repeats of the same icons");
    });

    it("a link that runs the page's script keeps its words, not the script", () => {
      const html = `<html><body><div><p>${"Some words of the page. ".repeat(20)}</p><a href="javascript:openMap(1,2)">Open the map</a></div></body></html>`;
      const r = htmlToMarkdown(html, { baseUrl: "https://x.test/a", mode: "article" });
      expect(r.markdown).toContain("Open the map");
      expect(r.markdown).not.toContain("openMap");
    });

    it("a front page whose skip link leads to its first block only is shown whole", () => {
      const block = (k: number): string => `<div id="s${k}"><h2>Block ${k}</h2><ul>${Array.from({ length: 8 }, (_, i) => `<li><a href="/b${k}/${i}">Service ${k}-${i}</a> what it is for, in a few words</li>`).join("")}</ul></div>`;
      const html = `<html><body><a href="#s1">본문 바로가기</a>${[1, 2, 3, 4, 5].map(block).join("")}</body></html>`;
      const r = htmlToMarkdown(html, { baseUrl: "https://agency.test/home/main.do", mode: "article" });
      for (const k of [1, 3, 5]) expect(r.markdown).toContain(`Service ${k}-7`);
    });

    it("a skip link that leads to the first box of a page is not taken for all of it", () => {
      const rows = Array.from({ length: 90 }, (_, i) => `<tr><td>영업이익 ${i}</td><td>${363_954 + i}.5</td><td>${376_102 + i}.8 억원, 전분기 대비</td></tr>`).join("");
      const html = `<html><body><a href="#top">본문 바로가기</a><div id="wrap"><div id="top"><table><tr><td>어느회사 000660, 대표전화와 주소, PER 19.98, PBR 6.86, 현금배당수익률 0.25%</td></tr></table></div><div><h5>어닝서프라이즈</h5><table>${rows}</table></div><svg><desc>Created with Highcharts 3.0.9</desc><text>0501,0001,500</text></svg></div></body></html>`;
      const r = htmlToMarkdown(html, { baseUrl: "https://comp.test/company/c1.aspx?cmp_cd=000660", mode: "article" });
      expect(r.markdown).toContain("어느회사 000660");
      expect(r.markdown).toContain("영업이익 89");
      expect(r.markdown).not.toContain("Highcharts");
    });

    it("a news site's front page keeps every headline", () => {
      const story = (i: number): string => `<li><a href="/a/${i}"><strong>Headline ${i} of the front page</strong></a>${i < 6 ? `<p>${`The story ${i} goes on, with commas, and more words. `.repeat(6)}</p>` : ""}</li>`;
      const html = `<html><body><div class="top"><ul>${[0, 1, 2, 3, 4, 5].map(story).join("")}</ul></div>${[1, 2, 3, 4].map((k) => `<section><h2>Part ${k}</h2><ul>${Array.from({ length: 10 }, (_, i) => story(k * 10 + i)).join("")}</ul></section>`).join("")}</body></html>`;
      const r = htmlToMarkdown(html, { baseUrl: "https://news.test/", mode: "article" });
      for (const n of [0, 5, 10, 25, 49]) expect(r.markdown).toContain(`Headline ${n} of the front page`);
    });
  });

  it("keeps the whole page when article extraction would lose most of it", () => {
    const story = `<article><p>${"A short featured story, with a few commas, and some words. ".repeat(5)}</p></article>`;
    const list = (i: number) => `<section><h2>Topic ${i}</h2><ul>${Array.from({ length: 12 }, (_, j) => `<li><a href="/t${i}/${j}">Headline number ${j} of topic ${i} with several words in it</a></li>`).join("")}</ul></section>`;
    const html = `<html><body>${story}${Array.from({ length: 6 }, (_, i) => list(i)).join("")}</body></html>`;
    const r = htmlToMarkdown(html, { baseUrl: "https://example.com/topics", mode: "article" });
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

  it("joins a table drawn as two: a fixed first column (ESPN), heads over a scrolled body", () => {
    const rows = (t: string) => htmlToMarkdown(`<html><body><h1>Standings</h1><p>East</p>${t}</body></html>`, { baseUrl: BASE, mode: "full" }).markdown.split(/\r?\n/).filter((l) => l.startsWith("|"));
    const teams = ["BOS", "MIA", "PHI", "ATL"];
    const fixed = `<table><thead><tr><th></th></tr></thead><tbody>${teams.map((t) => `<tr><td>${t}</td></tr>`).join("")}</tbody></table>`;
    const scores = (n: number, first = ""): string => `<table><thead><tr>${first && "<th></th>"}<th>W</th><th>L</th><th>PCT</th></tr></thead><tbody>${teams.slice(0, n).map((t, i) => `<tr>${first && `<td>${t}</td>`}<td>2${i}</td><td>${i}</td><td>.7${i}</td></tr>`).join("")}</tbody></table>`;
    const joined = ["|  | W | L | PCT |", "| --- | --- | --- | --- |", "| BOS | 20 | 0 | .70 |", "| MIA | 21 | 1 | .71 |", "| PHI | 22 | 2 | .72 |", "| ATL | 23 | 3 | .73 |"];
    expect(rows(`<div class="flex">${fixed}<div class="scroll">${scores(4)}</div></div>`)).toEqual(joined);
    // The copy of a column the wide table has as well (DataTables' FixedColumns) goes.
    expect(rows(`<div>${fixed}<div>${scores(4, "x")}</div></div>`)).toEqual(joined);
    // Heads in a table of their own over the rows.
    expect(rows(`<div><div><table><tr><th>Name</th><th>W</th><th>L</th></tr></table></div><div><table><tr><td>BOS</td><td>21</td><td>8</td></tr><tr><td>MIA</td><td>20</td><td>9</td></tr></table></div></div>`))
      .toEqual(["| Name | W | L |", "| --- | --- | --- |", "| BOS | 21 | 8 |", "| MIA | 20 | 9 |"]);
    // Other numbers of rows, or words between them: two tables.
    expect(rows(`<div>${fixed}${scores(3)}</div>`)[0]).not.toContain("W");
    expect(rows(`<div>${fixed}<p>West</p>${scores(4)}</div>`)[0]).not.toContain("W");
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

  it("the summary in one of a list's closed pop-ups is not taken for the page (KDI's reports)", () => {
    const n = [101, 102, 103, 104];
    const list = n.map((i) => `<li><a href="/view?no=${i}">Report ${i} on the economy of the regions</a><span>2026.12.${i - 90}</span></li>`).join("");
    const summary = (i: number) => `<div class="popup_slide summary_view${i}"><button>Close</button><div class="conts"><div>${`<p>Summary ${i} says at length, with commas, what the report found, how it was measured, and what follows from it for policy.</p>`.repeat(8)}</div></div></div>`;
    const html = `<html><head><title>Reports</title></head><body><div id="content"><h2>Reports</h2><ul>${list}</ul></div>${n.map(summary).join("")}</body></html>`;
    const r = htmlToMarkdown(html, { baseUrl: "https://kdi.example/research/reportList", mode: "article" });
    for (const i of n) expect(r.markdown).toContain(`Report ${i} on the economy`);
    expect(r.markdown).not.toContain("Summary 101 says");
    expect(r.notes.join()).toContain("4 pop-ups");
  });

  it("a hidden loading sign and the hidden pattern of a list are left out, a hidden tab stays (Bank of Korea)", () => {
    const row = "<li><span>조회수0</span> <span>등록일1999.01.01</span></li>";
    const html = `<html><head><title>News</title></head><body><main><h1>News</h1><ul>${[1, 2, 3].map((n) => `<li><a href="/v/${n}">Price index of month ${n}</a></li>`).join("")}</ul>`
      + `<div id="skeletonDiv" style="display:none"><p>총 0건</p><ul>${row.repeat(10)}</ul></div><div class="loading" id="loading" style="display:none;"><p>Loading<span>.</span><span>.</span></p></div>`
      + `<div class="tab lazy-loading" style="display:none"><p>The second tab says more.</p></div></main></body></html>`;
    const r = htmlToMarkdown(html, { baseUrl: BASE, mode: "article" });
    expect(r.markdown).toContain("Price index of month 2");
    expect(r.markdown).not.toMatch(/1999|총 0건|Loading/);
    expect(r.markdown).toContain("The second tab says more.");
    expect(r.toFill).toBeDefined();   // the page as sent is still read in a browser
  });

  it("a logo's stand-in letter and a heading's short form are not read as part of the name", async () => {
    const cell = (t: string) => `<td><a href="/q?t=${t}"><span aria-hidden="true"><img alt="" src="/l/${t}.svg"><span>${t[0]}</span></span><span>${t}</span></a></td>`;
    const head = (long: string, short: string) => `<th><span class="tb_label">${long}</span><span class="tb_label-short">${short}</span></th>`;
    const md = (await htmlToMarkdown(`<html><body><table><tr><th>Ticker</th>${head("Perf Week", "Perf W")}</tr><tr>${cell("TER")}<td>-13.66%</td></tr><tr>${cell("CDNS")}<td>-13.20%</td></tr></table>
      <p><span aria-hidden="true">A</span> plan <b class="note-short">in short</b></p>${para(4)}</body></html>`, { baseUrl: BASE, mode: "full" })).markdown;
    expect(md).toContain("| Ticker | Perf Week |");
    expect(md).toMatch(/\[(?:!\[[^\]]*\]\([^)]*\))?TER\]/);
    expect(md).not.toMatch(/TTER|CCDNS|Perf W\b/);
    expect(md).toContain("A plan **in short**");
  });

  it("a minus sign before a figure is not escaped; one that would start a list, and one in code, stay as they were", async () => {
    const md = htmlToMarkdown(`<html><body><table><tr><th>Name</th><th>Change</th><th>10Y</th></tr><tr><td>TER</td><td>-13.66%</td><td>-</td></tr><tr><td>MU</td><td><span>-$1.20</span></td><td>3%</td></tr></table>
      <p>-5 degrees</p><p>- not a list</p><pre><code>[\\-0-9]</code></pre>${para(4)}</body></html>`, { baseUrl: BASE, mode: "full" }).markdown;
    expect(md).toContain("| TER | -13.66% | - |");
    expect(md).toContain("| MU | -$1.20 | 3% |");
    expect(md).toMatch(/^-5 degrees$/m);
    expect(md).toMatch(/^\\- not a list$/m);
    expect(md).toContain("[\\-0-9]");
  });

  it("a hidden notice of a refusal that did not happen is left out; one that is shown, and an answer about one, stay", () => {
    const page = (style: string) => htmlToMarkdown(`<html><head><title>Results</title></head><body><div id="isRejectPage" style="${style}"><button>x</button><h3>서비스 접속이 차단 되었습니다. </h3><p>현재 접속하신 아이피에서는<br>접속이 불가능합니다.</p></div>`
      + `<div style="display: none"><h3>Access denied</h3></div><main><h1>Results</h1><p>The numbers of draw 12 are 1, 2 and 3.</p><dl><dt>Why can I not get in?</dt><dd style="display:none">Too many requests: wait a minute.</dd></dl></main></body></html>`, { baseUrl: BASE, mode: "article" }).markdown;
    const hidden = page("display:none");
    expect(hidden).not.toMatch(/차단|불가능|Access denied/);
    expect(hidden).toContain("draw 12");
    expect(hidden).toContain("Too many requests: wait a minute.");
    expect(page("")).toContain("접속이 차단 되었습니다");
  });

  it("the dates of comments that link to themselves are no table of contents: the issue above them stays (GitHub)", () => {
    const url = "https://github.example/o/r/issues/1";
    const deep = (x: string): string => "<div>".repeat(6) + x + "</div>".repeat(6);
    const comment = (n: number) => `<div id="c-${n}">${deep(`<h3>user${n} commented</h3><a href="${url}#c-${n}">on Oct ${n}, 2024</a>`)}${deep(`<div>${`Reply ${n} says what happened here in words. `.repeat(12)}</div>`)}</div>`;
    const steps = `<div><h2>Description</h2>${"<p>Run it and press the key, wait a second, then look at the window, which stays open, as before.</p>".repeat(4)}</div>`;
    const html = `<html><head><title>It hangs</title></head><body><main><h1>It hangs</h1>${steps}<div>${[1, 2, 3, 4].map(comment).join("")}</div></main></body></html>`;
    const r = htmlToMarkdown(html, { baseUrl: url, mode: "article" });
    expect(r.markdown).toContain("Run it and press the key");
    expect(r.markdown).toContain("Reply 4 says");
    expect(r.notes.join()).not.toContain("table of contents");
  });

  it("knows a table of contents by links that spell out the page's own address and lead to sections (ClinicalTrials.gov)", () => {
    const names = ["Overview", "Contacts", "Criteria", "Design"];
    const toc = `<div>${names.map((n) => `<div><a href="/a/b#${n.toLowerCase()}">${n}</a></div>`).join("")}</div>`;
    const card = (n: string, inner: string): string => `<div id="${n.toLowerCase()}"><h2>${n}</h2><section-body><div><div>${inner}</div></div></section-body></div>`;
    const cards = names.map((n) => card(n, n === "Design"
      ? Array.from({ length: 12 }, (_, i) => `<p>Arm ${i}, a dose, a placebo, a time frame, and what is measured, with commas, and more words to score well, ${"again, ".repeat(20)}</p>`).join("")
      : `<div>${n} words of the study</div><div>short</div>`)).join("");
    const r = htmlToMarkdown(`<html><head><title>Study</title></head><body>${toc}<div class="panel">${cards}</div></body></html>`, { baseUrl: "https://example.com/a/b", mode: "article" });
    for (const n of names) expect(r.markdown).toContain(`## ${n}`);
    expect(r.markdown).toContain("Overview words of the study");
    // The same links to another page are no table of contents of this one.
    const other = htmlToMarkdown(`<html><head><title>Study</title></head><body>${toc.replaceAll("/a/b#", "/c#")}<div class="panel">${cards}</div></body></html>`, { baseUrl: "https://example.com/a/b", mode: "article" });
    expect(other.notes.join(" ")).not.toContain("table of contents");
  });

  it("does not take the table of contents itself for the sections, and follows a link to an empty mark before one (Rotten Tomatoes)", () => {
    const names = ["Where to Watch", "Cast and Crew", "Photos", "Reviews"];
    const id = (n: string): string => n.toLowerCase().replaceAll(" ", "-");
    const toc = `<p>${names.map((n) => `<a href="#${id(n)}">${n}</a>`).join(", ")}, and more words, with commas, so that this line stays in the text</p>`;
    const reviews = toc + Array.from({ length: 12 }, (_, i) => `<p>Review ${i}: a fine film, well made, well acted, and long, with commas, ${"more words, ".repeat(15)}</p>`).join("");
    const part = (n: string): string => `<div id="${id(n)}"></div><div class="${id(n)}"><h2>${n}</h2><part-body><div><div>${n === "Reviews" ? reviews : `<div>${n} words of the film</div><div>short</div>`}</div></div></part-body></div>`;
    // The site's own menu links to a heading of its own (FRED): not a section.
    const menu = `<header><a href="#apps">Apps</a><div id="apps"><h2>Explore our apps</h2></div></header>`;
    const r = htmlToMarkdown(`<html><head><title>Film</title></head><body>${menu}<div class="panel">${names.map(part).join("")}</div></body></html>`, { baseUrl: BASE, mode: "article" });
    expect(r.markdown).not.toContain("Explore our apps");
    expect(r.markdown).toContain("Cast and Crew words of the film");
    expect(r.markdown).toContain("Review 4");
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

  it("a table inside the one-row frame of a page keeps its rows, also when it is the smaller part of the text", () => {
    const row = (a: string, b: string): string => `<tr><td>${a}</td><td>${b}</td></tr>`;
    const inner = `<table><thead><tr><th>Reference Month</th><th>Release Date</th></tr></thead><tbody>${row("October 2026", "Nov. 10, 2026")}${row("November 2026", "Dec. 10, 2026")}${row("December 2026", "Jan. 13, 2027")}</tbody></table>`;
    const frame = `<table><tr><td><ul><li><a href="/m">BY MONTH</a></li></ul></td><td><h2>Schedule of Releases</h2>${inner}<p>${"How to subscribe to the calendar with a recent program. ".repeat(12)}</p></td></tr></table>`;
    const { markdown } = htmlToMarkdown(`<html><head><title>Schedule</title></head><body>${frame}</body></html>`, { baseUrl: "https://a.test/", mode: "article" });
    expect(markdown).toContain("| October 2026 | Nov. 10, 2026 |");
    expect(markdown).not.toContain("October 2026 / Nov.");
    expect(markdown).not.toMatch(/BY MONTH[^]*December 2026/);   // the frame's menu comes last
  });
  it("a short page that is a list of links keeps them, whatever sentence stands under it", () => {
    const years = Array.from({ length: 30 }, (_, i) => `<a href="${1995 + i}ltr.pdf">${1995 + i}</a><br>`).join("\n");
    const { markdown } = htmlToMarkdown(`<html><head><title>Letters</title></head><body><div class="WordSection1"><p align="center"><b>BERK</b></p><div align="center"><table class="MsoNormalTable" border="1"><tr><td><p align="center">${years}</p></td></tr></table></div><table><tr><td><p><b>For shareholders and others who are interested, a book that compiles the full unedited versions of each of the letters is available for sale at <a href="https://shop.test/">this link</a>.</b></p></td></tr></table></div></body></html>`, { baseUrl: "https://a.test/letters/", mode: "article" });
    for (const y of [1995, 2010, 2024]) expect(markdown).toContain(`[${y}](https://a.test/letters/${y}ltr.pdf)`);
    expect(markdown).toContain("a book that compiles");
  });
  it("a page whose table has neither heads nor rows and that says it is loading is read in a browser", () => {
    const page = (status: string): string => `<html><head><title>Rates</title><script src="/a.js"></script></head><body><main><h1>Daily Rates</h1><div role="status">${status}</div><div hidden><table><caption>Rates</caption><thead></thead><tbody></tbody></table></div><p>${"These rates are read from the yield curve at fixed maturities. ".repeat(20)}</p></main></body></html>`;
    const o = { baseUrl: "https://a.test/rates", mode: "article" } as const;
    expect(htmlToMarkdown(page("Loading selected rates."), o).toFill).toBeTruthy();
    expect(htmlToMarkdown(page("3 rows"), o).toFill).toBeUndefined();
  });
  it("a table opened inside another outside a cell stands on its own, as a browser has it", () => {
    const rows = Array.from({ length: 12 }, (_, i) => `<tr><td>${1986 + i}</td><td>${(22.93 + i).toFixed(2)}</td><td>${(15.46 + i).toFixed(2)}</td></tr>`).join("");
    const html = `<html><head><title>Spot Price</title></head><body><table><tr><td>View History</td></tr></table>`
      + `<table summary="x" width="600"><table width="675"><table class="FloatTitle"><thead><tr><th>Year</th><th>Jan</th><th>Feb</th></tr></thead><tbody>${rows}</tbody></table><br><table><tr><td>Release Date: 12/16/2026</td></tr></table></body></html>`;
    for (const mode of ["article", "full"] as const) {
      const { markdown } = htmlToMarkdown(html, { baseUrl: "https://a.test/x?f=M", mode });
      expect(markdown).toContain("| 1986 | 22.93 | 15.46 |");
      expect(markdown).toContain("| 1997 | 33.93 | 26.46 |");
      expect(markdown).toContain("Release Date: 12/16/2026");
    }
  });
  it("the table a page keeps for readers without scripts takes the place of the empty one the scripts fill", () => {
    const rows = Array.from({ length: 6 }, (_, i) => `<tr><td>2026 ${i + 1}</td><td>${3 + i / 10}</td></tr>`).join("");
    const head = "<thead><tr><th>Period</th><th>Value</th></tr></thead>";
    const page = (drawn: string): string => `<html><head><title>CPI</title></head><body><form id="global-cookie-message" class="cookies-banner"><h3>Cookies on a.test</h3><p>Cookies are small files stored on your device.</p></form><h1>CPI annual rate</h1>`
      + `<div><h2>Chart</h2><table>${head}<tbody>${drawn}</tbody></table></div><noscript><div><h2>Table</h2><table>${head}<tbody>${rows}</tbody></table></div></noscript><p>Release date: 16 December 2026</p></body></html>`;
    const o = { baseUrl: "https://a.test/cpi", mode: "article" } as const;
    const { markdown } = htmlToMarkdown(page(""), o);
    expect(markdown).toContain("| 2026 6 | 3.5 |");
    expect(markdown.match(/Period/g)).toHaveLength(1);
    expect(markdown).not.toContain("Cookies are small");
    // Drawn by the scripts already: once.
    expect(htmlToMarkdown(page(rows), o).markdown.match(/2026 6/g)).toHaveLength(1);
  });
  it("a public board's titles that open by a script get their address from the number they carry", () => {
    const list = (attrs: string): string => `<html><body><table>${[1, 2, 3].map((i) => `<tr><td>${i}</td><td><a href="javascript:;" data-id="135686${i}" ${attrs} class="nttInfoBtn">보도자료 제목 ${i}</a></td></tr>`).join("")}</table></body></html>`;
    const url = "https://www.tax.test/nts/na/ntt/selectNttList.do?mi=2201&bbsId=1028";
    expect(htmlToMarkdown(list(""), { baseUrl: url, mode: "article" }).markdown).toContain("[보도자료 제목 2](https://www.tax.test/nts/na/ntt/selectNttInfo.do?mi=2201&bbsId=1028&nttSn=1356862)");
    expect(htmlToMarkdown(list('data-mi="9" data-bbs="8" data-url="ab12"'), { baseUrl: url, mode: "article" }).markdown).toContain("selectNttInfo.do?mi=9&bbsId=8&nttSn=1356861&nttSnUrl=ab12)");
    expect(htmlToMarkdown(list(""), { baseUrl: "https://www.tax.test/other.do?mi=1", mode: "article" }).markdown).not.toContain("selectNttInfo");
  });
  it("a short page with a table nothing was put in says so", () => {
    const page = `<html><head><title>휴장일</title></head><body><h1>휴장일</h1><p>연도를 고르고 조회를 누르세요.</p><button>조회</button><table id="grid1"></table></body></html>`;
    const o = { baseUrl: "https://a.test/days", mode: "article" } as const;
    expect(htmlToMarkdown(page, { ...o, hiddenMarks: true }).notes.join(" ")).toContain("a table on the page is empty");
    expect(htmlToMarkdown(page.replace('<table id="grid1"></table>', "<table><tr><td>1월 1일</td></tr></table>"), { ...o, hiddenMarks: true }).notes.join(" ")).not.toContain("is empty");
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

  it("two counts side by side, set apart only by the page's style, do not run together", () => {
    const read = (inner: string): string => htmlToMarkdown(`<html><body><h1>The Hobbit</h1><p>${inner}</p><p>${"A hobbit goes on a journey. ".repeat(20)}</p></body></html>`, { baseUrl: "https://books.test/1", mode: "full" }).markdown;
    expect(read('<span>4,693,327<!-- -->&nbsp;<!-- -->ratings</span><span class="dot">97,241<!-- -->&nbsp;<!-- -->reviews</span>')).toMatch(/ratings 97,241/);
    expect(read("<span>조회 1,204</span><span>댓글 31</span>")).toContain("조회 1,204 댓글 31");
    expect(read("<b>2시간</b><b>30분</b>")).not.toContain("시간30");
    // Parts of one word or number stay one.
    expect(read("<span>1,2</span><span>34</span>")).toContain("1,234");
    expect(read("<span>Hel</span><span>lo</span> <span>H</span><span>2</span><span>O</span>")).toMatch(/Hello H2O/);
  });

  it("a thread drawn as a table with spacer cells keeps its paragraphs, who wrote what and what answers what", () => {
    const row = (depth: number, who: string, paragraphs: string[]): string =>
      `<tr class="athing comtr"><td><table border="0"><tr><td class="ind" indent="${depth}"><img src="s.gif" height="1" width="${depth * 40}"></td><td class="votelinks"><a href="vote?id=1"><div title="upvote"></div></a></td>`
      + `<td class="default"><div><span class="comhead"><a href="user?id=${who}">${who}</a> <span class="age"><a href="item?id=9">on April 5, 2007</a></span> <span class="navs"> | <a href="#1" aria-hidden="true">parent</a> <a class="togg" href="javascript:void(0)">[–]</a></span></span></div><br>`
      + `<div class="comment"><div class="commtext">${paragraphs.join("<p>")}</div><div class="reply"><p><font size="1"></font></div></div></td></tr></table></td></tr>`;
    const long = "Many people want something that they can plug in and then simply use at once. ".repeat(4);
    const html = `<html><head><title>My app</title></head><body><center><table id="hnmain"><tr><td><table class="fatitem"><tr class="athing"><td>My app (example.com)</td></tr><tr><td class="subtext">104 points by dhouston on April 4, 2007 | 71 comments</td></tr></table>`
      + `<table class="comment-tree">${row(0, "brandon", ["I have a few qualms with this app:", `1. ${long}`, `2. ${long}`])}${row(1, "dhouston", [`Re the first part: ${long}`, "Second paragraph."])}${row(0, "brett", [long])}</table></td></tr></table></center></body></html>`;
    for (const mode of ["article", "full"] as const) {
      const md = htmlToMarkdown(html, { baseUrl: "https://news.test/item?id=1", mode }).markdown;
      expect(md).toContain("qualms with this app:\n\n1\\. Many");
      expect(md).toMatch(/dhouston.*on April 5, 2007.*reply, level 1\n\nRe the first part/);
      expect(md).toMatch(/brett.*on April 5, 2007\S*\n\nMany/);
      expect(md).toContain("104 points by dhouston");
      expect(md).not.toMatch(/\[–\]|parent|^\|/m);
    }
  });

  it("a document's own section about comments is not called left out", () => {
    const text = (n: number): string => `<p>Rule ${n}: write what the <a href="#c${n}">code</a> does not say by itself, in <em>whole</em> sentences, and keep it true when the code changes.</p>`;
    const r = htmlToMarkdown(`<html><body><article><h1>Style guide</h1>${[1, 2, 3, 4, 5].map(text).join("")}<section id="comments"><h2>Comments</h2>${[6, 7, 8, 9, 10].map(text).join("")}</section></article></body></html>`, { baseUrl: "https://docs.test/style", mode: "article" });
    expect(r.markdown).toContain("Rule 8");
    expect(r.notes.join(" ")).not.toContain("comments");
  });

  it("a price, its name and its change, set apart only by the page's style, do not run together", () => {
    const li = (...parts: string[]): string => `<li><a href="/q"><span>${parts[0]}</span><span>${parts[1]}</span><span class="icon"><svg><path d="M0 0"/></svg></span><span>${parts[2]}</span></a></li>`;
    const md = htmlToMarkdown(`<html><body><h1>Markets</h1><ul>${li("日経平均", "60,196.63", "-816.97")}${li("ドル円", "161.71-73", "+0.19円安")}${li("長期金利", "2.725", "+0.015")}</ul><p><span>2024</span><span>-12</span> and <span>v</span><span>2.0</span></p></body></html>`, { baseUrl: "https://m.test/", mode: "full" }).markdown;
    expect(md).toMatch(/日経平均 60,196\.63 \\?-816\.97/);
    expect(md).toContain("ドル円 161.71-73 +0.19円安");
    expect(md).toContain("長期金利 2.725 +0.015");
    expect(md.replaceAll("\\", "")).toContain("2024-12 and v2.0");
  });

  it("a wiki page starts with its text, not with the list of its other languages", () => {
    const langs = Array.from({ length: 40 }, (_, i) => `<li class="interlanguage-link"><a href="https://l${i}.wiki.test/x">Language ${i}</a></li>`).join("");
    const html = `<html><head><meta name="generator" content="MediaWiki 1.45"><title>12.3 - Wiki</title></head><body><a class="mw-jump-link" href="#bodyContent">Skip</a><main><header><h1 id="firstHeading">12.3</h1><div id="p-lang-btn" class="vector-dropdown mw-portlet mw-portlet-lang"><input type="checkbox"><label>40 languages</label><div><ul>${langs}</ul></div></div></header>`
      + `<div id="mw-content-text"><table class="infobox"><tr><th>Date</th><td>December 3</td></tr></table><p>What happened.</p><ul>${Array.from({ length: 30 }, (_, i) => `<li><a href="/w/${i}">Entry number ${i} of the list</a></li>`).join("")}</ul></div></main></body></html>`;
    const md = htmlToMarkdown(html, { baseUrl: "https://ko.wiki.test/x", mode: "article" }).markdown;
    expect(md).toContain("What happened.");
    expect(md).toContain("December 3");
    expect(md).not.toMatch(/Language 7|40 languages|Skip/);
    expect(htmlToMarkdown(html, { baseUrl: "https://ko.wiki.test/x", mode: "full" }).markdown).toContain("Language 7");
  });
});

describe("a list that goes on loading as it is scrolled", () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => `<div class="it">Cup ${i} 3,000</div>`).join("");
  const notes = (body: string) => htmlToMarkdown(`<html><body><h1>Shop</h1>${body}</body></html>`, { baseUrl: BASE, mode: "article" }).notes.filter((n) => n.includes("NOT whole"));
  it("is said to be a part, with the call that gets all of it", () => {
    for (const said of ["불러오는 중…", "상품을 불러오는 중입니다", "Loading more...", "로딩 중"]) {
      const [n] = notes(`<div id="l">${rows(40)}</div><div class="foot"><span>${said}</span></div>`);
      expect(n, said).toContain("40 rows were loaded");
      expect(n).toContain('sonbal.collectScroll("div.it")');
    }
  });
  it("a finished list, a loading word with no list before it and prose that has the words say nothing", () => {
    expect(notes(`<div>${rows(40)}</div><div>마지막 상품입니다</div>`)).toEqual([]);
    expect(notes(`<p>One line.</p><div>Loading...</div><div>${rows(40)}</div>`)).toEqual([]);
    expect(notes(`<div>${rows(40)}</div><p>Loading cargo onto a ship takes days.</p>`)).toEqual([]);
  });
});

it("a drop-down list's choices are told apart, a long list by its ends and its length", () => {
  const opts = (t: string[]) => t.map((x) => `<option>${x}</option>`).join("\n");
  const months = Array.from({ length: 360 }, (_, i) => `${1995 + Math.floor(i / 12)}/${String((i % 12) + 1).padStart(2, "0")}`);
  const html = `<html><body><h1>Exports</h1><div>Period <select>${opts(["Year", "Quarter", "Month"])}</select> from <select>${opts(months)}</select></div><p>${"Exports rose in the month. ".repeat(20)}</p></body></html>`;
  const md = htmlToMarkdown(html, { baseUrl: BASE, mode: "article" }).markdown;
  expect(md).not.toContain("1995/02");
  expect(md).not.toContain("YearQuarter");
  expect(htmlToMarkdown(html, { baseUrl: BASE, mode: "full" }).markdown).toContain("1995/02");
});

it("elements by id are the ones getElementById gives: the first of two, none for an unknown or empty one", () => {
  const { document } = parseHTML('<html><body><h2 id="역사">a</h2><p id="역사">b</p><p id="">c</p><i id="x y">d</i></body></html>');
  const byId = elementsById(document);
  for (const id of ["역사", "x y", "none", "constructor"]) expect(byId(id), id).toBe(document.getElementById(id));
  expect(byId("역사")?.textContent).toBe("a");
});
