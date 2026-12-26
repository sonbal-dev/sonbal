// Titles that open by a function of the page: the address is read out of the function's text, or the words stay as they are.
import { describe, expect, it } from "vitest";
import { htmlToMarkdown } from "../../src/web/convert/html.js";

const read = (body: string, script: string): string => htmlToMarkdown(`<html><head><title>Notices</title></head><body><h1>Notices</h1>${body}<script>${script}</script></body></html>`, { baseUrl: "https://m.test/board/list.do?id=1", mode: "full" }).markdown;
const link = (call: string, words = "First notice of the year"): string => `<p><a href="#" onclick="${call}">${words}</a></p>`;

describe("links that open by a function of the page", () => {
  it("arguments, a variable and a field of the page make the address (the education ministry's board)", () => {
    const md = read(`<input type="hidden" id="menuVal" value="020402">${link("javascript:goView('294', '108161', '0', null, 'W', '1');")}`,
      `// it's the list's own
       function goView(id, seq, lev, sec, st, page){ var url = "/boardCnts/view.do?boardID="+id+"&boardSeq="+seq+"&lev="+lev+"&type=null&st="+st+"&page="+page+"&m="+$("#menuVal").val(); location.href = url; }`);
    expect(md).toContain("[First notice of the year](https://m.test/boardCnts/view.do?boardID=294&boardSeq=108161&lev=0&type=null&st=W&page=1&m=020402)");
  });

  it("a row that opens as a whole gets the link on the words that name it (the ministry of small businesses)", () => {
    const row = (n: number, t: string): string => `<tr onclick="doView('86','${n}');" title="${t}"><td>${n}</td><td><div>${n % 2 ? `<strong>${t}</strong>` : `<a href="#view">${t}</a>`}</div></td><td>2026.12.24</td><td>A long name of the division in charge of the matter</td><td><a href="#"></a>${t} Division of finance 2026.12.24</td></tr>`;
    const md = read(`<table><tr><th>No</th><th>Title</th><th>Date</th><th>Division</th><th>All</th></tr>${row(71, "Prize of finance")}${row(72, "Gift certificates")}</table>`,
      `function doView(a, b) { /* files */ if (event.target.className == "file") { return; } location.href = "View.do?cbIdx=" + a + "&bcIdx=" + b; }`);
    expect(md).toMatch(/\| 71 \| (?:\*\*)?\[(?:\*\*)?Prize of finance(?:\*\*)?\]\(https:\/\/m\.test\/board\/View\.do\?cbIdx=86&bcIdx=71\)/);
    expect(md).toContain("View.do?cbIdx=86&bcIdx=72)");
    expect(md).toContain("[Gift certificates](https");
    expect(md).not.toMatch(/\[A long name|\[71\]|#view/);
  });

  it("other ways to write it: window.open, encodeURIComponent, a variable built step by step, a method, javascript: in the address", () => {
    const at = (call: string, script: string): string | undefined => /\]\(<?([^)>]*)/.exec(read(link(call), script))?.[1];
    expect(at("pop('a b')", "function pop(q) { window.open('/s.jsp?q=' + encodeURIComponent(q), 'w', 'width=3'); }")).toBe("https://m.test/s.jsp?q=a%20b");
    expect(at("go(7)", "const go = function (n) {\n let u = '/v.do?n='\n u += n\n location.assign(u)\n}")).toBe("https://m.test/v.do?n=7");
    expect(at("return board.view('3', this)", "var board = { view: function (n, me) { document.location.href = 'read.php?no=' + n; } };")).toBe("https://m.test/board/read.php?no=3");
    expect(/\]\(([^)]*)/.exec(read("<p><a href=\"javascript:v('9')\">The ninth of them</a></p>", "function v(n){location.href='/x.do?n='+n}"))?.[1]).toBe("https://m.test/x.do?n=9");
  });

  it("where the address does not follow for certain there is no link, and nothing is run", () => {
    (globalThis as { ran?: boolean }).ran = undefined;
    for (const [call, script] of [
      ["f(1)", "function f(n){ if (n > 3) { location.href = '/a.do?n=' + n; } else { location.href = '/b.do?n=' + n; } }"],
      ["f(1)", "function f(n){ if (confirm('Delete?')) location.href = '/del.do?n=' + n; }"],
      ["f(1)", "function f(n){ var u = '/a.do?n=' + n; if (x) { u = '/b.do'; } location.href = u; }"],
      ["f(1)", "function f(n){ location.href = base + '/a.do?n=' + n; }"],
      ["f(id)", "function f(n){ location.href = '/a.do?n=' + n; }"],
      ["f(1)", "function f(n){ document.frm.action = '/a.do'; document.frm.submit(); }"],
      ["f(1)", "function f(n){ location.href = '/a.do?n=1'; } var o = { f: function (n) { location.href = '/b.do?n=2'; } };"],
      ["f(1)", "function f(n){ globalThis.ran = true; location.href = 'javascript:alert(1)'; }"],
      ["f(1)", "function f(n){ location.href = '#top'; }"],
      ["f(1)", ""],
    ] as const) {
      const md = read(link(call), script);
      expect(md, script).toContain("First notice of the year");
      expect(md, script).not.toContain("](");
    }
    expect((globalThis as { ran?: boolean }).ran).toBeUndefined();
  });

  it("a real address beside a script keeps it, and a row with links of its own is left alone", () => {
    const script = "function f(n){ location.href = '/a.do?n=' + n; }";
    expect(read('<p><a href="/real/1" onclick="f(1)">The first of them</a></p>', script)).toContain("https://m.test/real/1");
    const md = read('<table><tr><th>A</th><th>B</th></tr><tr onclick="f(1)"><td><a href="/real/2">The second of them</a></td><td>x</td></tr></table>', script);
    expect(md).toContain("https://m.test/real/2");
    expect(md).not.toContain("a.do");
  });
});
