import { describe, expect, it } from "vitest";
import { lawArticle, onlyArticleHtml } from "../../src/web/law-article.js";

const text = ["# 민법 > 법령 > 본문", "", "[시행 2026. 3. 17.] [법률 제21454호]", "", "제749조(수익자의 악의인정) 앞 조문.", "", "        제5장 불법행위", "", "제750조(불법행위의 내용) 고의 또는 과실로 인한 위법행위.", "", "②둘째 항.", "", "제751조(재산 이외의 손해의 배상) 다음.", "", "제839조의2(재산분할청구권) ①협의.", "", "부칙", "", "제750조(다른 것) 부칙."].join("\n");
const at = (p: string): string => `https://www.law.go.kr/${encodeURI(p)}`;

describe("an address that names one article of a law", () => {
  it("answers with that article, the law's name and its date of force", () => {
    const r = lawArticle(at("법령/민법/제750조"), text)!;
    expect(r.markdown).toBe("# 민법\n\n[시행 2026. 3. 17.] [법률 제21454호]\n\n제750조(불법행위의 내용) 고의 또는 과실로 인한 위법행위.\n\n②둘째 항.");
    expect(r.note).toContain("only 제750조");
    expect(lawArticle(at("법령/민법/제839조의2"), text)!.markdown).toContain("재산분할청구권");
  });
  it("anything else stays whole: no article named, one that is not there, another site", () => {
    expect(lawArticle(at("법령/민법"), text)).toBeUndefined();
    expect(lawArticle(at("법령/민법/제9999조"), text)).toBeUndefined();
    expect(lawArticle("https://example.com/%EC%A0%9C750%EC%A1%B0", text)).toBeUndefined();
  });
  it("the page keeps only that article, the next one and what stands around them, before it is converted", () => {
    const art = (n: string): string => `<div class="pgroup" data-x="1"><p><label for="Y"> ${n}(제목) </label> 본문</p></div><a name="x"></a>`;
    const page = `<body><h2>민법</h2><div id="conScroll">${["제749조", "제750조", "제750조의2", "제751조", "제752조"].map(art).join("")}</div><footer>끝</footer></body>`;
    const cut = onlyArticleHtml(at("법령/민법/제750조"), page);
    expect([...cut.matchAll(/제\d+조(?:의\d+)?/g)].map((m) => m[0])).toEqual(["제750조", "제750조의2", "제752조"]);
    expect(cut.startsWith("<body><h2>민법</h2>") && cut.endsWith("</div><footer>끝</footer></body>")).toBe(true);
    for (const a of [at("법령/민법"), at("법령/민법/제9조"), "https://example.com/%EC%A0%9C750%EC%A1%B0"]) expect(onlyArticleHtml(a, page)).toBe(page);
  });
  it("links that only run a script leave their words, and the supplementary rules end the last article", () => {
    const last = ["민법 \\[시행 2026. 3. 17.\\] \\[법률 제21454호\\]", "", "제1118조(준용규정) [제1001조](javascript:; \"팝업으로 이동\"), 제1008조를 준용한다.", "", " [![부칙 접기](https://www.law.go.kr/x.svg)](javascript:void\\(0\\))  [부      칙 <제471호>](javascript:void\\(0\\))", "", "제1조 (구법의 정의)"].join("\n");
    expect(lawArticle(at("법령/민법/제1118조"), last)!.markdown).toBe("# 민법\n\n[시행 2026. 3. 17.] [법률 제21454호]\n\n제1118조(준용규정) 제1001조, 제1008조를 준용한다.");
  });
});
