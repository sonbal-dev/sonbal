import { expect, it } from "vitest";
import { rowsInText, tablesAsked } from "../../src/core/text-rows.js";

it("the largest table of a page becomes rows, and the others are named", () => {
  const md = [
    "# Tallest", "", "| Rank | Name | Height | Height |", "| --- | --- | --- | --- |",
    "| 1 | [Burj Khalifa](https://a.test/wiki/Burj_(tower) \"Burj\") | 828\\.0 m | **2,717** ft |", "| 2 | A \\| B ![flag](https://a.test/f.png) |  | 1 |",
    "", "| Key | Meaning |", "| --- | --- |", "| x | y |", "", "```", "| not | this |", "| --- | --- |", "| 1 | 2 |", "| 1 | 2 |", "| 1 | 2 |", "| 1 | 2 |", "| 1 | 2 |", "```",
  ].join("\n");
  const r = rowsInText(md)!;
  expect(r.rows).toEqual([
    { Rank: "1", Name: "Burj Khalifa", Height: "828.0 m", "Height 2": "2,717 ft" },
    { Rank: "2", Name: "A | B flag", Height: "", "Height 2": "1" },
  ]);
  expect(r.from).toMatch(/^the largest table of the text; not written: 1 other table, "Key, Meaning" \(1 rows\)/);
});
it("a heading of two lines becomes one, and footnote signs go", () => {
  const md = "| Name | Height[14][15] | Height[14][15] | City | Ref |\n| --- | --- | --- | --- | --- |\n| Name | m | ft | City | Ref |\n| Burj | 828 | 2,717 | Dubai [3] | [16] |\n| B | 1 | 2 | C | [17] |";
  expect(rowsInText(md)!.rows[0]).toEqual({ Name: "Burj", "Height m": "828", "Height ft": "2,717", City: "Dubai", Ref: "[16]" });
});
it("a provider's CSV becomes rows; text with neither does not", () => {
  expect(rowsInText('KEY,"NAME, FULL",V\r\nA,"x ""y""",1\r\nB,"two\nlines",2\r\n')).toEqual({
    rows: [{ KEY: "A", "NAME, FULL": 'x "y"', V: "1" }, { KEY: "B", "NAME, FULL": "two\nlines", V: "2" }], from: "the answer's own CSV",
  });
  expect(rowsInText("Hello, world.\n\nNo table here, only words, and commas.")).toBeUndefined();
  expect(rowsInText("one line, only")).toBeUndefined();
});

it("a numbered list laid out as a table keeps its first entry, and an entry's second line stays with it", () => {
  const md = "| 1. | A story (a.com) |\n| --- | --- |\n|  | 307 points | 66 comments |\n| 2. | Another |\n|  | 12 points | discuss |\n|  | More |";
  expect(rowsInText(md)!.rows).toEqual([
    { no: "1", "column 2": "A story (a.com)", "column 3": "307 points", "column 4": "66 comments" },
    { no: "2", "column 2": "Another", "column 3": "12 points", "column 4": "discuss" },
  ]);
  expect(rowsInText("| 2024 | 2025 |\n| --- | --- |\n| 1 | 2 |")!.rows).toEqual([{ 2024: "1", 2025: "2" }]);
});
it("a last line of one word goes with its entry; only the page's own \"More\" is left out", () => {
  const list = (last: string): string => `| 1. | Apple |\n| --- | --- |\n| 2. | Pear |\n|  | ${last} |`;
  expect(rowsInText(list("Conference"))!.rows.at(-1)).toEqual({ no: "2", "column 2": "Pear", "column 3": "Conference" });
  for (const w of ["More", "[More](/news?p=2)", "더보기"]) expect(rowsInText(list(w))!.rows.at(-1)).toEqual({ no: "2", "column 2": "Pear" });
});
it("a footnote's sign behind the words goes, the index of a path or of code stays", () => {
  const cell = (v: string): string => rowsInText(`| Name | Value |\n| --- | --- |\n| ${v} | 1 |`)!.rows[0]!.Name!;
  expect(cell("Seoul\\[12\\]")).toBe("Seoul");
  expect(cell("`items[1]`")).toBe("items[1]");
  expect(cell("data.items\\[0\\]")).toBe("data.items[0]");
});
it("one table of a page by the words of its heading or columns, or by number; else the list", () => {
  const t = (h: string, ...rows: string[]): string => [`| ${h} |`, `| ${h.split(" | ").map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r} |`)].join("\n");
  const md = `# People\n\n## 연도별 인구\n\n${t("연도 | 인구", "2024 | 51,751", "2025 | 51,684")}\n\n## 가구\n\n${t("나이 | 가구 수 | 비율", "20대 | 1 | 2", "30대 | 3 | 4", "40대 | 5 | 6")}`;
  expect(tablesAsked(md, "연도별 인구")).toEqual({ found: 1, of: 2, text: `## 연도별 인구\n\n${t("연도 | 인구", "2024 | 51,751", "2025 | 51,684")}` });
  expect(tablesAsked(md, "2").text).toContain("가구 수");
  expect(tablesAsked(md, "40대").text).toContain("가구 수");      // in the first column
  expect(tablesAsked(md, "나이 가구 총계").text).toContain("가구 수");      // two words of three, and only that table
  expect(tablesAsked(md, "수출")).toEqual({ found: 0, of: 2, text: '1. 연도별 인구: "연도, 인구" (2 rows: 2024 to 2025)\n2. 가구: "나이, 가구 수, 비율" (3 rows: 20대 to 40대)' });
  expect(rowsInText(tablesAsked(md, "연도별 인구").text)!.rows).toEqual([{ 연도: "2024", 인구: "51,751" }, { 연도: "2025", 인구: "51,684" }]);
});
