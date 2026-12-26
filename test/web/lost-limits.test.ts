// What extraction dropped goes back whole: a limit that ends in silence is a loss of its own.
import { expect, it } from "vitest";
import { parsePage } from "../../src/web/detect.js";
import { htmlToMarkdown } from "../../src/web/convert/html.js";
import { putBack } from "../../src/web/convert/lost.js";

it("every lost table goes back, not only the first twenty", () => {
  const table = (n: number): string => `<h2>Part ${n}</h2><table>${Array.from({ length: 6 }, (_, i) => `<tr><td>row ${n} number ${i} of the part</td><td>${n * 1000 + i} units sold</td></tr>`).join("")}</table>`;
  const document = parsePage(`<html><body><main>${Array.from({ length: 45 }, (_, i) => table(i + 1)).join("")}</main></body></html>`);
  const root = parsePage(`<html><body><div>${Array.from({ length: 45 }, (_, i) => `<h2>Part ${i + 1}</h2>`).join("")}</div></body></html>`).body as never;
  expect(putBack(document, root)).toEqual({ tables: 45, code: 0 });
});

it("more files than are listed are told by their number", () => {
  const prose = `<p>${"The ministry announced the results of the yearly survey of small shops today. ".repeat(12)}</p>`;
  const page = `<html><head><title>Notice</title></head><body><article><h1>Notice</h1>${prose}${prose}</article><div class="files">${Array.from({ length: 27 }, (_, i) => `<div><a href="/f/${i}.pdf">annex ${i}.pdf</a></div>`).join("")}</div></body></html>`;
  const r = htmlToMarkdown(page, { baseUrl: "https://example.com/", mode: "article" });
  expect(r.markdown.includes("annex 26.pdf") || r.notes.some((n) => /27 files/.test(n))).toBe(true);
});

const read = (body: string, mode: "article" | "full" = "article"): string =>
  htmlToMarkdown(`<html><head><title>Estate tax</title></head><body>${body}</body></html>`, { baseUrl: "https://example.com/a/b", mode }).markdown;
const prose = (n: number): string => `<p>Paragraph ${n} says how the tax is worked out, what is left out of it, and who has to pay it, with the dates and sums. ${`Sentence ${n} goes on. `.repeat(12)}</p>`;

it("a table's caption stands over the table; one that repeats the heading above does not", () => {
  const table = (caption: string): string => `<table><caption>${caption}</caption><tr><th>Name</th><th>Value</th></tr><tr><td>Samsung</td><td>21 trillion</td></tr><tr><td>Hynix</td><td>9 trillion</td></tr></table>`;
  for (const mode of ["article", "full"] as const) {
    const md = read(`<article><h1>Estate tax</h1>${prose(1)}${prose(2)}${table("Shares held by the fund, by value")}${prose(3)}<h2>Rates by year</h2>${table("Rates by year")}${prose(4)}</article>`, mode);
    expect(md).toMatch(/Shares held by the fund, by value\n\n\| Name \| Value \|/);
    expect(md.match(/Rates by year/g)).toHaveLength(1);
  }
});

it("a heading whose text is given is not dropped for its name", () => {
  const md = read(`<article><h1>Estate tax</h1>${prose(1)}${prose(2)}<h2 id="Death_tax">The term death tax</h2>${prose(3)}<h2 id="Related_taxes">Related taxes</h2>${prose(4)}${prose(5)}
    <h2 class="sidebar-title" id="sidebar_two">Loopholes</h2><h3 id="Trusts">Trusts</h3>${prose(6)}</article>
    <aside><h2 id="related">Related articles</h2><p>Another article about something else, that nobody asked for here at all.</p></aside>`);
  expect(md).toMatch(/## Related taxes\n\nParagraph 4/);
  expect(md).toMatch(/## Loopholes\n\n### Trusts\n\nParagraph 6/);
  expect(md).not.toContain("Related articles");
});

it("an example given in two forms behind a switch keeps both, each a block of its own", () => {
  const both = `<pre><input class="js-flavor-toggle" type="checkbox"><code class="language-mjs shiki"><span class="line">import { unlink } from 'node:fs/promises';</span>\n<span class="line">await unlink('/tmp/hello');</span></code><code class="language-cjs shiki">const { unlink } = require('node:fs/promises');\nunlink('/tmp/hello');</code><div class="code-toolbar">javascript<button>copy</button></div></pre>`;
  for (const mode of ["article", "full"] as const) {
    const md = read(`<main><h1>Estate tax</h1>${prose(1)}${prose(2)}${both}${prose(3)}</main>`, mode);
    expect(md).toMatch(/```\w*\nimport \{ unlink \} from 'node:fs\/promises';\nawait unlink\('\/tmp\/hello'\);\n```/);
    expect(md).toMatch(/```\w*\nconst \{ unlink \} = require\('node:fs\/promises'\);\nunlink\('\/tmp\/hello'\);\n```/);
  }
});

it("the first paragraph beside the headline stays when it stands outside the page's <article>", () => {
  const lede = "ETFs are a popular choice for beginners and seasoned investors: they are low-cost and spread the risk. Here is how to start.";
  const md = read(`<main><div class="hero"><h1>Estate tax</h1><p class="sub">${lede}</p></div><article>${prose(1)}${prose(2)}<div class="box related"><p>${"A part the extraction takes for a box of links but which the article has. ".repeat(9)}</p></div>${prose(3)}${prose(4)}</article></main>`);
  expect(md.split(lede)).toHaveLength(2);
  expect(md).toContain("Paragraph 1 says");
});

it("a table of divs longer than is rebuilt says how many rows it has", () => {
  const row = (n: number): string => `<div role="row"><div role="cell">name ${n}</div><div role="cell">${n}</div></div>`;
  const r = htmlToMarkdown(`<html><head><title>List</title></head><body><main><div role="table">${Array.from({ length: 5300 }, (_, n) => row(n)).join("")}</div></main></body></html>`, { baseUrl: "https://example.com/a", mode: "full" });
  expect(r.markdown.includes("| name 5299 | 5299 |") || r.notes.some((n) => /5,?300/.test(n))).toBe(true);
});

it("a small page whose one box opens with a government banner keeps its text", () => {
  const md = read(`<div class="page"><div>An official website of the United States government</div><h2>Office hours</h2><p>The office is open from nine to five on weekdays and closed on federal holidays.</p></div>`);
  expect(md).toContain("open from nine to five");
});

it("code whose lines stand in boxes of their own keeps its indentation and empty lines", () => {
  const line = (s: string): string => `<div class="cm-line ">${s.replace(/\S+/g, (w) => `<span class="tok">${w}</span>`)}<br/></div>`;
  const code = (n: number): string => `<div class="sandpack"><div class="editor"><pre class="sp-cm"><code class="grow">${[`def total${n}(xs):`, "    n = 0", "", "    for x in xs:", "        n += x", "    return n"].map(line).join("")}</code></pre></div></div>`;
  for (const mode of ["article", "full"] as const) {
    const md = read(`<div><h1>Estate tax</h1>${prose(1)}${code(1)}${prose(2)}${code(2)}${prose(3)}${prose(4)}</div>`, mode);
    expect(md).toContain("def total1(xs):\n    n = 0\n\n    for x in xs:\n        n += x\n    return n");
    expect(md.match(/def total1/g)).toHaveLength(1);
  }
});

it("a passage dropped from between two that were kept goes back to its place, a list of them as a list", () => {
  const md = read(`<main><article><h1>Estate tax</h1>${prose(1)}<div class="sidebar-note promo-box note-widget"><p>The bands are different for people who live in Scotland.</p></div>${prose(2)}<div class="tool-widget sidebar"><ul><li>Trouble breathing or shortness of breath.</li><li>Chest pain.</li><li>Trouble waking up or confusion.</li></ul></div>${prose(3)}${prose(4)}</article><div class="other">${"<p>Something else on the page that is long enough to count. </p>".repeat(30)}</div></main>`);
  const at = ["Paragraph 1 says", "live in Scotland", "Paragraph 2 says", "Trouble breathing", "Chest pain", "Trouble waking", "Paragraph 3 says"].map((w) => md.indexOf(w));
  expect(at.every((x, i) => x >= 0 && (i === 0 || x > at[i - 1]!)), JSON.stringify(at)).toBe(true);
  expect(md.match(/Chest pain/g)).toHaveLength(1);
});

it("a part of a run that the extract has almost whole is not given twice", () => {
  const part = (n: number): string => `<div class="part">${prose(n)}<p>Rule ${n} of the run holds for the year and for nobody else.</p>${n === 4 ? `<p class="share-widget sidebar">Ask your office about part ${n}.</p>` : ""}</div>`;
  const md = read(`<main><article><h1>Estate tax</h1>${Array.from({ length: 10 }, (_, i) => part(i + 1)).join("")}</article></main>`);
  for (let n = 1; n <= 10; n++) expect(md.match(new RegExp(`Rule ${n} of`, "g")), String(n)).toHaveLength(1);
});
