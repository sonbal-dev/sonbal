// The context filter on what the browser tools read: snapshots, texts, HTML, a script's JSON.
import { describe, expect, it } from "vitest";
import type { PiecesAnswer } from "../../src/filter/filter.js";
import { filterValue } from "../../src/filter/value.js";
import { plainDoc } from "../../src/filter/segment.js";

const asked: string[] = [];
/** Takes out each sentence with 총선. */
const run = async (texts: string[]): Promise<PiecesAnswer> => {
  asked.push(...texts);
  const doc = plainDoc(texts);
  return { cuts: doc.blocks.map((b) => b.units.map((id) => doc.units[id]!).filter((u) => u.text.includes("총선")).map((u) => ({ start: u.start - b.start, end: u.end - b.start, rule: "정치" }))) };
};
const of = async (v: unknown): Promise<unknown> => (await filterValue(v, run)).value;

describe("a browser tool's value without what fits a rule", () => {
  it("a snapshot loses the line and what is in it; other lines and refs stay as they were", async () => {
    const snapshot = [
      '- navigation "메뉴" [ref=e1]',
      '  - link "총선 후보 토론회 열려" [ref=e2] [cursor=pointer]:',
      '    - heading "토론회 열려" [level=3, ref=e3]',
      '    - /url: https://news.example/1',
      '  - link "김치찌개 끓이는 법" [ref=e4]',
      "- paragraph [ref=e5]: 비가 온다. 총선 이야기가 많다. 내일은 맑다.",
      '- region "총선 특집" [ref=e6]:',
      '  - button "검색" [ref=e7]',
    ].join("\n");
    const out = await of({ snapshot, refs: { e2: { role: "link", name: "총선 후보 토론회 열려" }, e4: { role: "link", name: "김치찌개 끓이는 법" } }, origin: "https://news.example/" });
    expect(out).toEqual({
      snapshot: ['- navigation "메뉴" [ref=e1]', '  - link "김치찌개 끓이는 법" [ref=e4]', "- paragraph [ref=e5]: 비가 온다. 내일은 맑다.", "- region [ref=e6]:", '  - button "검색" [ref=e7]'].join("\n"),
      refs: { e2: { role: "link", name: "" }, e4: { role: "link", name: "김치찌개 끓이는 법" } }, origin: "https://news.example/",
    });
  });

  it("a script's JSON keeps its shape: rows and columns still line up", async () => {
    expect(await of([["총선 판세 분석", "2026-12-22", 3], ["요리 교실", "2026-12-21", 1]])).toEqual([["", "2026-12-22", 3], ["요리 교실", "2026-12-21", 1]]);
    expect(await of('{"title":"총선 판세","n":1}')).toBe('{"title":"","n":1}');
    const same = { a: "요리", n: 1 };
    expect(await of(same)).toBe(same);
  });

  it("a text loses whole lines or single sentences, HTML its words and not its tags", async () => {
    expect(await of("첫 줄이다.\n총선 줄이다.\n\n비가 온다. 총선이 온다. 해가 뜬다.")).toBe("첫 줄이다.\n\n비가 온다. 해가 뜬다.");
    expect(await of('<ul><li title="총선 안내">총선 소식</li><li>요리</li></ul><script>var a = "총선";</script>')).toBe('<ul><li title=""></li><li>요리</li></ul><script>var a = "총선";</script>');
  });

  it("addresses, names for programs and numbers are not asked about", async () => {
    asked.length = 0;
    await of({ cmd: "get text 총선", selector: "text=총선", url: "https://x.example/총선", id: "nav-main", role: "link", n: 1, text: "요리" });
    expect(asked).toEqual(["요리"]);
  });
});
