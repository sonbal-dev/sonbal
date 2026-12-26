import { describe, expect, it } from "vitest";
import { findText } from "../../src/web/find-text.js";

const long = `${"앞 문장입니다. ".repeat(200)}고객 A의 비중은 21%입니다. ${"뒤 문장입니다. ".repeat(200)}`;
const doc = ["# Annual report", "", "Intro text.", "", "## Concentration", "", "One Direct Customer accounted for 21% of revenue.", "",
  "| Year | Customer A |", "| --- | --- |", "| 2025 | 12% |", "| 2026 | 21% |", "", "## Risk of revenue loss", "", "We may lose customers.", "", long].join("\n");

describe("findText", () => {
  it("gives the paragraph with the phrase, its heading, and an offset that is where it stands", () => {
    const f = findText(doc, "direct  customer", 5000);
    expect(f).toMatchObject({ found: 1, shown: 1, how: "phrase" });
    expect(f.text).toContain("Concentration\nOne Direct Customer accounted for 21% of revenue.");
    const at = Number(/\[offset (\d+)\]/.exec(f.text)![1]);
    expect(doc.slice(at, at + 19)).toBe("One Direct Customer");
  });
  it("a table row comes with its column names", () => {
    expect(findText(doc, "2026", 5000).text).toContain("| Year | Customer A |\n| 2026 | 21% |");
  });
  it("a heading comes with what stands under it", () => {
    expect(findText(doc, "risk of revenue", 5000).text).toContain("We may lose customers.");
  });
  it("words apart: a paragraph with all of them, else the ones with most, and says which", () => {
    expect(findText(doc, "revenue accounted", 5000)).toMatchObject({ how: "words", found: 1 });
    const some = findText(doc, "accounted unicorn customer", 5000);
    expect(some.how).toBe("some");
    expect(some.text.indexOf("accounted")).toBeLessThan(some.text.indexOf("lose"));
    expect(findText(doc, "unicorn", 5000)).toEqual({ text: "", found: 0, shown: 0, how: "none" });
  });
  it("a long paragraph is cut around the words", () => {
    const f = findText(doc, "고객 A의 비중", 5000);
    expect(f.text.length).toBeLessThan(1100);
    expect(f.text).toContain("21%입니다");
    const at = Number(/\[offset (\d+)\]/.exec(f.text)![1]);
    expect(doc.slice(at, at + 1000)).toContain("고객 A의 비중");
  });
  it("lines broken at a page's width are one paragraph, and a phrase over the break is found", () => {
    const book = "Title\n\nAt yearend, we owned 27.8% of Occidental\nPetroleum's common shares and also own\nwarrants.\n\nNext one.";
    const f = findText(book, "Occidental Petroleum", 5000);
    expect(f).toMatchObject({ found: 1, how: "phrase" });
    expect(f.text).toBe("[offset 7]\nAt yearend, we owned 27.8% of Occidental\nPetroleum's common shares and also own\nwarrants.");
    const wide = Array.from({ length: 60 }, (_, i) => `line ${i} of a very long paragraph that goes on ${i === 40 ? "to the\nblue whale" : "and on"}`).join("\n");
    expect(findText(wide, "the blue whale", 5000).text.length).toBeLessThan(1300);
    expect(findText(wide, "the blue whale", 5000).text).toContain("blue whale");
  });
  it("stops at the size asked for, and says how many there are", () => {
    const many = Array.from({ length: 50 }, (_, i) => `row ${i} apple ${"x".repeat(100)}`).join("\n\n");
    const f = findText(many, "apple", 1000);
    expect(f.found).toBe(50);
    expect(f.shown).toBeLessThan(10);
    expect(f.text.length).toBeLessThanOrEqual(1000);
  });

  it("a part asked for by its number comes whole, up to the next of its kind", () => {
    const act = ["제87조(납부) 앞 조문", "제88조(부과ㆍ징수) ① 징수를 위탁한다.", "② 매월 부과한다.", "1. 기여금은 1천분의 50", "제88조의2(고지) ① 고지한다.", "제89조(기한) 제88조에 따라 낸다."].join("\n\n");
    const { text } = findText(act, "제88조", 5000);
    expect(text).toContain("제88조(부과ㆍ징수) ① 징수를 위탁한다.\n② 매월 부과한다.\n1. 기여금은 1천분의 50\n\n[offset");
    expect(text.match(/제88조의2/g)).toHaveLength(1);
    expect(text).not.toContain("앞 조문");
    const long = ["Section 4.2 Fees", ...Array.from({ length: 40 }, (_, i) => `Fee ${"x".repeat(100)} no ${i}`), "Section 4.3 Term"].join("\n\n");
    const cut = findText(long, "section 4.2", 5000).text;
    expect(cut).toMatch(/goes on at offset \d+\)$/);
    expect(long.slice(Number(/offset (\d+)\)$/.exec(cut)![1]))).toMatch(/^Fee x+ no \d+/);
    expect(findText(long, "fees", 5000).text).not.toContain("xxx");
  });
});

it("a table row comes with both rows of a two-row head, and with one row of a plain head", () => {
  const two = "| 순번 | 소득 | 가입기간 | 가입기간 |\n| --- | --- | --- | --- |\n| 순번 | 소득 | 10년 | 20년 |\n| 1 | 3,000,000 | 332,900 | 665,800 |";
  expect(findText(two, "3,000,000", 2000).text).toContain("| 순번 | 소득 | 가입기간 | 가입기간 |\n| 순번 | 소득 | 10년 | 20년 |\n| 1 | 3,000,000");
  const one = "| 이름 | 값 |\n| --- | --- |\n| 가 | 1 |\n| 나 | 2 |";
  expect(findText(one, "나", 2000).text).toContain("| 이름 | 값 |\n| 나 | 2 |");
});

it("a heading that is the one place found brings its section, up to the next heading of its level; among many places only its first line", () => {
  const cal = "# Calendar\n\n## 2027 Meetings\n\n**January**\n\n26-27\n\n### Notes\n\n**March**\n\n16-17\n\n## 2028 Meetings\n\n**January**\n\n25-26";
  const one = findText(cal, "2027 Meetings", 4000).text;
  for (const t of ["January", "26-27", "March", "16-17"]) expect(one).toContain(t);
  expect(one).not.toContain("25-26");
  expect(findText(`## 2027 Meetings\n\n${"A line of the section. ".repeat(20)}\n\n`.repeat(9), "2027 Meetings", 40000).text.length).toBeLessThan(9 * 700);
  expect(findText(`## Long\n\n${"word word word word. \n\n".repeat(500)}`, "Long", 12000).text.length).toBeLessThan(2000);
});
