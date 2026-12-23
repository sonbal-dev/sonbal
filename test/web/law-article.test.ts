import { describe, expect, it } from "vitest";
import { lawArticle } from "../../src/web/law-article.js";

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
});
