// Tables of numbers in a PDF keep their columns, with the empty cells; everything else stays lines of text.
import { describe, expect, it } from "vitest";
import { pageText, shortLeaders, type PdfItem } from "../../src/web/convert/pdf-layout.js";

const H = 8;
/** One line: [text, x] pairs, each character 4 wide. */
const line = (y: number, ...cells: [string, number][]): PdfItem[] => cells.map(([str, x], i) => ({ str, transform: [H, 0, 0, H, x, y], width: str.length * 4, height: H, hasEOL: i === cells.length - 1 }));
/** The same page turned by 90 degrees. */
const turned = (items: PdfItem[]): PdfItem[] => items.map((it) => ({ ...it, transform: [0, H, -H, 0, 800 - it.transform[5]!, it.transform[4]!] }));

const PAGE = [
  ...line(700, ["Projections of the committee", 50]),
  ...line(680, ["2026", 204], ["2027", 254], ["Longer run", 290]),
  ...line(670, ["Real GDP", 50], ["2.9", 206], ["2.5", 256], ["2.2", 306]),
  ...line(660, ["Core inflation", 50], ["3.3", 206], ["2.7", 256]),
  ...line(650, ["Memo:", 50]),
  ...line(640, ["Funds rate | mid", 50], ["4.1", 206], ["4.6", 256], ["3.4", 306]),
  ...line(630, ["Unemployment", 50], ["4.1", 206], ["4.2", 256], ["4.2", 306]),
  ...line(600, ["Note: these are the medians.", 50]),
];
const TABLE = [
  "Projections of the committee", "",
  "|  | 2026 | 2027 | Longer run |", "| --- | --- | --- | --- |",
  "| Real GDP | 2.9 | 2.5 | 2.2 |", "| Core inflation | 3.3 | 2.7 |  |", "| Memo: |  |  |  |", "| Funds rate \\| mid | 4.1 | 4.6 | 3.4 |", "| Unemployment | 4.1 | 4.2 | 4.2 |",
  "", "Note: these are the medians.",
].join("\n");

describe("pageText", () => {
  it("an empty cell stays empty: the numbers after it do not slide into its column", () => {
    expect(pageText(PAGE)).toBe(TABLE);
  });
  it("a Korean name spread over its cell is one name", () => {
    const row = (y: number, name: [string, number][], a: string, b: string): PdfItem[] => line(y, ...name, [a, 206], [b, 256]);
    const md = pageText([...row(670, [["반", 50], ["도", 80], ["체", 110]], "39,279", "237.3"), ...row(660, [["컴퓨터주변기기", 50]], "5,805", "382.2"), ...row(650, [["선", 50], ["박", 110]], "1,604", "9.8"), ...row(640, [["가 전 제 품", 50]], "349", "12.7")]);
    expect(md).toContain("| 반도체 | 39,279 | 237.3 |");
    expect(md).toContain("| 선박 | 1,604 | 9.8 |");
    expect(md).toContain("| 가전제품 | 349 | 12.7 |");
  });
  it("a page of turned text reads the same", () => {
    expect(pageText(turned(PAGE))).toBe(TABLE);
  });
  it("a currency sign at its column's edge goes with the number; leader dots go", () => {
    const items = [
      ...line(700, ["Cash . . . . . . . .", 50], ["$", 200], ["36,034", 226], ["$", 280], ["47,719", 306]),
      ...line(690, ["Bills", 50], ["336,735", 222], ["321,434", 302]),
      ...line(680, ["Losses", 50], ["(57", 234], [")", 247], ["12.5", 306], ["%", 323]),
    ];
    expect(pageText(items).trim()).toBe(["| Cash | $36,034 | $47,719 |", "| --- | --- | --- |", "| Bills | 336,735 | 321,434 |", "| Losses | (57) | 12.5% |"].join("\n"));
  });
  it("a row written cell by cell, a two-line heading between, is one row", () => {
    const items = [
      ...line(700, ["2026", 204], ["2027", 254]), ...line(692, ["(est.)", 250]), ...line(700, ["2028", 304], ["2029", 354]),
      ...[680, 670, 660].flatMap((y) => line(y, ["Rate", 50], ["1.0", 206], ["2.0", 256], ["3.0", 306], ["4.0", 356])),
    ];
    expect(pageText(items)).toContain("|  | 2026 | 2027 | 2028 | 2029 |");
  });
  it("prose, a list with numbers and two rows of numbers stay lines", () => {
    const items = [
      ...line(700, ["In 2026 the rate was", 50], ["4.1", 133], ["and rose to", 148], ["4.6", 195]),
      ...line(690, ["1", 50], ["Scope", 70], ["3", 300]),
      ...line(680, ["2", 50], ["Terms", 70], ["5", 300]),
      ...line(660, ["End.", 50]),
    ];
    expect(pageText(items)).not.toContain("|");
    expect(pageText(items).split("\n")).toHaveLength(4);
  });
  it("numbers whose columns are not clear stay lines", () => {
    const rows = [0, 1, 2, 3].flatMap((k) => line(700 - k * 10, ["x", 50], ["1,000", 100 + k * 13], ["2,000", 140 + k * 13], ["3,000", 180 + k * 13]));
    expect(pageText(rows)).not.toContain("| --- |");
  });
  it("leader dots become one mark, an ellipsis stays", () => {
    expect(shortLeaders("Total private. . . . . . . . 72 21")).toBe("Total private … 72 21");
    expect(shortLeaders("and so on... then")).toBe("and so on... then");
  });
});
