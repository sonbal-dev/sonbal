// A search page's results, each once (src/web/convert/search-page.ts).
import { describe, expect, it } from "vitest";
import { isSearchPage, tidySearch } from "../../src/web/convert/search-page.js";

const AD = "https://ader.naver.com/v1/abcdefghijklmnop?c=1", BLOG = "https://blog.naver.com/writer_a", IMG = "[![](https://search.pstatic.net/common/?src=x&type=f54_54)]";

describe("a search page as a list of results", () => {
  it("knows the search pages", () => {
    for (const u of ["https://search.naver.com/search.naver?query=x", "https://search.naver.com/search.naver?ssc=tab.blog.all&query=x", "https://html.duckduckgo.com/html/?q=x"]) expect(isSearchPage(u), u).toBe(true);
    for (const u of ["https://search.naver.com/", "https://duckduckgo.com/about", "https://example.test/search?q=x", "not an address"]) expect(isSearchPage(u), u).toBe(false);
  });

  it("Naver: advertisements, pictures and buttons go; a result's links become one entry; boxes and tables stay as they are", () => {
    const md = [
      "[버드 다운로드](https://aibird.test/x)", "", "# 보험료율 검색 결과", "", "## 보험료율 관련 광고", "", `-   ${IMG}(${AD}) [**보험**비교](${AD})`, "", `    [가입 상담](${AD})`, "", "이 광고는 사이트검색광고입니다.", "",
      "## 출국장", "", "3번 출국장", "", "서편", "", "혼잡 _30분_", "", "4번 출국장", "", "서편", "", "| 출국장 | 서편 |", "| --- | --- |", "| 3번 | 30분 |", "",
      "## 뉴스", "", `${IMG}(${BLOG})`, "", `[생활 경제](${BLOG})`, "", `[2시간 전](${BLOG}/224)`, "", `[2027년 요율 **동결**](${BLOG}/224)[요율은 7.19%로 정해졌습니다.](${BLOG}/224)`, "", `[](${BLOG}/224)`, "",
      "[www.office.test›board](https://www.office.test/board?no=1)", "", "**출처 정보**AI 생성", "", "이 기관은 여러 일을 합니다.", "", "네이버가 AI를 활용해 제공하는 설명으로 정확하지 않을 수 있어요. [자세히 보기](https://help.naver.com/a)", "",
      "[보도자료](https://www.office.test/board?no=1)", "", "[카페 글](https://cafe.naver.com/some/6555?art=ZXh0ZXJuYWw.eyJ)", "", "[더보기](https://search.naver.com/search.naver?query=x&page=2)",
    ].join("\n");
    expect(tidySearch(md)).toBe([
      "# 보험료율 검색 결과", "", "", "## 출국장", "", "3번 출국장", "서편", "혼잡 30분", "4번 출국장", "서편", "", "| 출국장 | 서편 |", "| --- | --- |", "| 3번 | 30분 |", "", "## 뉴스", "",
      `- [2027년 요율 동결](${BLOG}/224) · 생활 경제 · 2시간 전`, "  요율은 7.19%로 정해졌습니다.",
      "- [보도자료](https://www.office.test/board?no=1)", "- [카페 글](https://cafe.naver.com/some/6555)", "",
    ].join("\n"));
  });

  it("DuckDuckGo: the result's own address, not the one that counts the click", () => {
    const to = (u: string): string => `https://duckduckgo.com/l/?uddg=${encodeURIComponent(u)}&rut=abc`;
    const one = (n: number): string[] => [`## [Title ${n}](${to(`https://a${n}.test/p?x=1&y=2`)})`, "", `[a${n}.test/p](${to(`https://a${n}.test/p?x=1&y=2`)})`, "", `[Text **${n}** of it.](${to(`https://a${n}.test/p?x=1&y=2`)})`, ""];
    const r = tidySearch([...one(1), ...one(2), ...one(3)].join("\n"))!;
    expect(r).toContain("- [Title 1](https://a1.test/p?x=1&y=2)\n  Text 1 of it.\n- [Title 2]");
    expect(r).not.toContain("uddg");
  });

  it("a result keeps every text it has, whole", () => {
    const long = `Long review ${"word ".repeat(120)}end.`, texts = ["Title", "one one", "two two", "three three", "four four", "five five", long];
    const r = tidySearch([1, 2, 3].flatMap((n) => texts.map((t) => `[${t}](https://a${n}.test/p)`)).join("\n\n"))!;
    expect(r).toContain("five five");
    expect(r).toContain("end.");
  });

  it("a page with hardly a result is left as it is", () => {
    expect(tidySearch("# x 검색 결과\n\n검색결과가 없습니다.\n")).toBeUndefined();
  });
});
