// What an article extraction drops between the parts it keeps goes back to its place; what finds none is told, never silent.
import { expect, it } from "vitest";
import { htmlToMarkdown } from "../../src/web/convert/html.js";
import { heldShare, putBackPassages, putBackSeries } from "../../src/web/convert/lost.js";
import { parsePage } from "../../src/web/detect.js";

const para = (i: number): string => `<p>제${i}조(내용) 이 조항은 ${i}번째로 정한 바에 따라 정하는 절차와 방법을 길게 설명하는 문장이며, 읽는 사람이 이해할 수 있도록 충분히 적는다. 그리고 다음 문장도 이어진다.</p>`;
const page = (middle: string, after = ""): string => `<html><head><title>규정 안내</title></head><body><nav><a href="/a">첫째 메뉴로 가는 길고 긴 이름의 링크입니다</a></nav><div class="wrap"><h1>규정 안내</h1>${[1, 2, 3, 4, 5, 6].map(para).join("")}${middle}${[7, 8, 9, 10, 11, 12].map(para).join("")}</div>${after}<footer><p>회사 주소와 저작권을 알리는 꼬리말 문장입니다.</p></footer></body></html>`;
const read = (html: string) => htmlToMarkdown(html, { baseUrl: "https://rules.example/doc/1", mode: "article" });

it("puts back the passages the extract is without between two it has, once, in their place", () => {
  // The supplementary provisions of a rule on foreign exchange went this way, 47 of them, each with its date of effect.
  const lost = ["부칙 다만 제7조의 개정 규정은 고시한 날로부터 6개월 후에 시행한다.", "제1조(시행일) 이 규정은 2026년 11월 2일부터 시행한다."];
  const document = parsePage(page(`<div class="pgroup">${lost.map((t) => `<p>${t}</p>`).join("")}</div>`));
  const extract = (): never => parsePage(`<html><body>${[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(para).join("")}</body></html>`).body as never;
  const root = extract();
  expect(putBackPassages(document, root)).toEqual({ back: 2, left: 0, first: "" });
  const text = (root as { textContent: string }).textContent, at = ["제6조", ...lost, "제7조(내용)"].map((w) => text.indexOf(w));
  expect(at.every((x, i) => x >= 0 && (i === 0 || x > at[i - 1]!)), JSON.stringify(at)).toBe(true);
  expect(putBackPassages(document, root).back).toBe(0);
  const pointer = parsePage(page('<div class="hatnote navigation-not-searchable">이 부분의 본문은 다른 문서에 자세히 있습니다.</div>'));
  expect(putBackPassages(pointer, extract())).toEqual({ back: 0, left: 0, first: "" });
});

it("a dropped list goes back whole, its short lines too, behind the paragraph before it; a cell without its table is told", () => {
  const list = "<ul><li>숨이 차거나 숨쉬기가 매우 어려운 경우</li><li>가슴 통증</li><li>깨우기 어렵거나 의식이 흐려지는 경우</li></ul>";
  const root = parsePage(`<html><body>${[1, 2, 3, 4, 5, 6, 7, 8].map(para).join("")}</body></html>`).body as never;
  expect(putBackPassages(parsePage(page(`<div class="box">${list}</div>`)), root).back).toBe(3);
  expect((root as { innerHTML: string }).innerHTML).toMatch(/이어진다\.<\/p><ul><li>숨이[^]*가슴 통증[^]*흐려지는 경우<\/li><\/ul><p>제7조/);
  const cell = parsePage(page("<table><tr><td>이 칸에 적힌 기준은 내년 1월 1일부터 달라집니다.</td></tr></table>"));
  expect(putBackPassages(cell, parsePage(`<html><body>${[1, 2, 6, 7, 8].map(para).join("")}</body></html>`).body as never)).toMatchObject({ left: 1, first: "이 칸에 적힌 기준은 내년 1월 1일부터 달라집니다." });
});

const words = (n: number): string => `Passage ${n} tells at some length what the reader has to know about part ${n} of this subject.`;
const extractOf = (...parts: string[]): never => parsePage(`<html><body>${parts.join("")}</body></html>`).body as never;
const order = (root: never, ...parts: string[]): number[] => parts.map((w) => (root as { textContent: string }).textContent.indexOf(w));

it("a name on the page's frame does not make its passages furniture", () => {
  // react.dev: <div class="grid grid-cols-sidebar-content"> around the whole page; the "Note" box in it was gone without a word.
  const root = extractOf(`<p>${words(1)}</p>`, `<p>${words(3)}</p>`);
  const site = (box: string) => parsePage(`<html><body><form class="grid-cols-sidebar-content"><p>${words(1)}</p><div class="${box}"><p>${words(2)}</p></div><p>${words(3)}</p></form></body></html>`);
  expect(putBackPassages(site("promo"), root).back).toBe(0);
  expect(putBackPassages(site("callout"), root).back).toBe(1);
  const at = order(root, words(1), words(2), words(3));
  expect(at[0]! >= 0 && at[0]! < at[1]! && at[1]! < at[2]!, at.join()).toBe(true);
});

it("a text that stands on the page twice does not lead a passage to the wrong place", () => {
  const site = parsePage(`<html><body><div><p>${words(4)}</p><p>${words(9)}</p></div><p>${words(1)}</p><p>${words(2)}</p><p>${words(3)}</p><p>${words(4)}</p></body></html>`);
  const root = extractOf(...[1, 3, 4].map((n) => `<p>${words(n)}</p>`));
  putBackPassages(site, root);
  const at = order(root, words(1), words(2), words(3), words(4));
  expect(at[0]! >= 0 && at.every((x, i) => i === 0 || x > at[i - 1]!), at.join()).toBe(true);
  // Under the copy at the top, it is not the passage behind the fourth.
  expect(order(root, words(9))).toEqual([-1]);
});

it("a heading goes back however short it is, and with its words linked one by one; a heading that is a link does not", () => {
  const root = extractOf(`<p>${words(1)}</p>`, `<p>${words(3)}</p>`);
  const heads = `<h4>pub fn <a href="#len">len</a>(&amp;self)</h4><h4>pub fn <a href="#get">get_the_part</a>(<a href="/i">index</a>: <a href="/u">usize</a>) -&gt; <a href="/o">Option</a></h4><h3><a href="/other">Another article of this site to read next</a></h3>`;
  expect(putBackPassages(parsePage(`<html><body><p>${words(1)}</p>${heads}<p>${words(3)}</p></body></html>`), root).back).toBe(2);
  expect((root as { textContent: string }).textContent).toContain("pub fn len(&self)pub fn get_the_part(index: usize) -> Option");
});

it("what is gone behind the last part kept is told", () => {
  const site = parsePage(`<html><body><main><p>${words(1)}</p><p>${words(2)}</p><p>${words(3)}</p></main><p>${words(4)}</p></body></html>`);
  expect(putBackPassages(site, extractOf(`<p>${words(1)}</p>`, `<p>${words(2)}</p>`))).toEqual({ back: 0, left: 1, first: words(3).slice(0, 60) });
});

it("the main part is shown when the extract holds little of its text, not when only lists of other articles are gone", () => {
  const text = (n: number): string => `<p>${words(n)} ${`It goes on with what follows from it for case ${n}. `.repeat(5)}</p>`;
  const main = parsePage(`<html><body><main>${[1, 2, 3, 4].map(text).join("")}<ul>${[5, 6, 7, 8, 9].map((n) => `<li><a href="/n${n}">${words(n).repeat(3)}</a></li>`).join("")}</ul></main></body></html>`).body as never;
  expect(heldShare(main, extractOf(...[1, 2, 3, 4].map(text)))).toBe(1);
  expect(heldShare(main, extractOf(text(1)))).toBeCloseTo(0.25, 1);
});

it("a part of a run that the extract has but for a line is not given a second time", () => {
  const part = (i: number, more = ""): string => `<div class="part">${para(i)}<p>제${i}조의 규칙은 그 해에만 적용하고 다른 해에는 적용하지 않는다.</p>${more}</div>`;
  const run = (more: string): string => `<html><body><div>${Array.from({ length: 10 }, (_, i) => part(i + 1, i === 4 ? more : "")).join("")}</div></body></html>`;
  const root = parsePage(run("")).body as never;
  expect(putBackSeries(parsePage(run("<p>제5조는 담당 부서에 먼저 물어보시기 바랍니다.</p>")), root)).toBe(0);
  expect((root as { textContent: string }).textContent.match(/제5조의 규칙/g)).toHaveLength(1);
});

it("says nothing when only what stands around the text is gone, or a block of links", () => {
  expect(read(page("")).notes.join(" ")).not.toContain("the parts shown");
  const links = `<div class="related sponsor">${[1, 2, 3].map((i) => `<p><a href="/r${i}">함께 보면 좋은 다른 규정 안내 페이지로 가는 링크 ${i}</a></p>`).join("")}</div>`;
  expect(read(page(links, '<div class="comment-sidebar"><p>글이 끝난 뒤에 있는 광고 문장은 이 글의 일부가 아닙니다.</p></div>')).notes.join(" ")).not.toContain("the parts shown");
});

it("says that closed boxes and hover help were left out, and nothing of a short one", () => {
  const text = "The committee met on Monday and agreed on the plan for the coming year. ".repeat(6), terms = "Yield is the payment of a year over the price of today. ".repeat(12);
  const read = (box: string, mode: "article" | "full" = "article") => htmlToMarkdown(`<html><body><main><h1>Plan</h1><p>${text}</p><p>${text}</p>${box}</main></body></html>`, { baseUrl: "https://a.test/x", mode });
  for (const box of [`<div role="tooltip">${terms}</div>`, `<dialog>${terms}</dialog>`]) {
    const r = read(box);
    expect(r.markdown).not.toContain("Yield is");
    expect(r.notes.join("\n")).toMatch(/boxes the page keeps closed .* left out \(\d+ characters.*mode full has them/);
    expect(read(box, "full").markdown).toContain("Yield is");
  }
  expect(read('<div role="tooltip">Copied</div>').notes.join()).not.toContain("keeps closed");
});
