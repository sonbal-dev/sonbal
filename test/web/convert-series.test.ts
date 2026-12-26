// Boxes that look alike and carry the text (the articles of a law): none may be missing, however many links one holds.
import { expect, it } from "vitest";
import { BUILTIN_RULES } from "../../src/web/builtin-rules.js";
import { htmlToMarkdown } from "../../src/web/convert/html.js";

const law = (n: number, extra = 0): string => {
  const plain = (i: number): string => `<p>Article ${i} (Duty ${i}) The employer shall keep the record of case ${i}, and shall show it when the inspector asks for it, within ${i} days of the request.</p>${"<p>The same applies to a person who acts for the employer, in this case and in others.</p>".repeat(1 + extra)}`;
  const linked = (i: number): string => `<p>Article ${i} (Inspection) <a href="/a">The Act on Inspectors</a> and <a href="/b">the Decree on Inspectors</a> apply to <a href="/c">the office named in Article 3</a>.</p>`;
  return `<html><head><title>Labour Act</title></head><body><div class="menu"><a href="/1">Laws</a><a href="/2">Rules</a></div><div id="scroll">${Array.from({ length: n }, (_, i) => `<div class="article">${i === 6 || i === 11 ? linked(i + 1) : plain(i + 1)}</div>`).join("")}</div></body></html>`;
};
const read = (html: string) => htmlToMarkdown(html, { baseUrl: "https://law.example.org/act/1", mode: "article" });

it("an article made mostly of links stays in its place among the others", () => {
  const { markdown, notes } = read(law(20));
  const order = [...markdown.matchAll(/Article (\d+) \((?:Duty|Inspection)/g)].map((m) => Number(m[1]));
  expect(order).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  expect(notes.join(" ")).toMatch(/dropped 2 of a run of parts that look alike/);
});

it("a run of link boxes the article leaves out stays out", () => {
  const cards = Array.from({ length: 12 }, (_, i) => `<div class="card"><a href="/s/${i}">Another story of the day, number ${i}, that is not this one</a></div>`).join("");
  const html = `<html><head><title>Story</title></head><body><article><h1>Story</h1>${"<p>The council met on Tuesday, and after a long debate, with many speakers, it agreed on the plan for the bridge.</p>".repeat(12)}</article><div class="more">${cards}</div></body></html>`;
  expect(read(html).markdown).not.toContain("Another story of the day");
});

it("a text of a book's length is taken whole from the box that holds it, without the extraction", () => {
  const { markdown, notes } = read(law(900, 9));
  expect(markdown.match(/Article \d+ \((?:Duty|Inspection)/g)).toHaveLength(900);
  expect(markdown).not.toContain("[Rules]");
  expect(notes.join(" ")).not.toContain("look alike");
}, 60_000);

it("the law site's rule names the box of the text", () => {
  expect(BUILTIN_RULES.law_go_kr).toContain('main: "#bodyContent, #contentBody"');
});
