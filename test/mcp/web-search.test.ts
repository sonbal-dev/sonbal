// The advice for an address that was guessed (src/mcp/web-search.ts).
import { describe, expect, it } from "vitest";
import { sentElsewhere, webSearch } from "../../src/mcp/web-search.js";

describe("finding a page whose address is not known", () => {
  it("the search page for Korean and other words", () => {
    expect(webSearch(" 인천공항  대기시간 ")).toBe("https://search.naver.com/search.naver?query=인천공항+대기시간");
    expect(webSearch("R&D tax 100%")).toBe("https://html.duckduckgo.com/html/?q=R%26D+tax+100%25");
  });

  it("knows an address the site did not know from one that was moved", () => {
    const S = "https://www.airport.test";
    for (const [a, f] of [["/ap/ko/service/congestion/list.do", "/main/1037/subview.do"], ["/guide/hours", "/"], ["/a/deep/page.html", "/error"]] as const) expect(sentElsewhere(S + a, S + f), a).toBe(true);
    for (const [a, f] of [["/", "/ko/index.do"], ["/news", "/"], ["/article/123", "/article/123-the-title"], ["/wiki/Old_name", "/wiki/New_name"], ["/view/story-12345", "/n/story-12345"], ["/a/b/item77", "/view?id=item77"], ["/a/b", "/a/b"]] as const) expect(sentElsewhere(S + a, S + f), a).toBe(false);
    expect(sentElsewhere(`${S}/guide/hours/x`, "https://login.other.test/")).toBe(false);   // a sign-in, a new site
    expect(sentElsewhere("https://airport.test/guide/hours", `${S}/`)).toBe(true);
  });
});
