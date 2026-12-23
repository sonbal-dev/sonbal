import { describe, expect, it } from "vitest";
import { shortenLinks, withoutImages } from "../../src/web/links.js";

describe("shortenLinks", () => {
  it("short: encoded addresses are decoded and stay absolute; tracking parameters and link titles go", () => {
    const md = [
      "[서울](https://ko.wikipedia.org/wiki/%EC%84%9C%EC%9A%B8 \"서울\")",
      "[BBC](https://www.bbc.com/news?utm_source=x&id=7)",
      "![지도](https://upload.wikimedia.org/a.png?utm_campaign=parser)",
      "[![서울](https://upload.wikimedia.org/b.png)](https://ko.wikipedia.org/wiki/%ED%8C%8C%EC%9D%BC:B.png \"파일\")",
      "[공백](https://ex.test/a%20b)",
    ].join("\n");
    const r = shortenLinks(md, "short");
    expect(r.markdown.split("\n")).toEqual([
      "[서울](https://ko.wikipedia.org/wiki/서울)",
      "[BBC](https://www.bbc.com/news?id=7)",
      "![지도](https://upload.wikimedia.org/a.png)",
      "[![서울](https://upload.wikimedia.org/b.png)](https://ko.wikipedia.org/wiki/파일:B.png)",
      "[공백](<https://ex.test/a b>)",
    ]);
    expect(r.changed).toBe(true);
    expect(r.markdown.length).toBeLessThan(md.length);
  });

  it("none: links keep only their text; images stay (the images option decides those)", () => {
    const md = "See [서울](https://ko.wikipedia.org/wiki/x) and [![a](https://i.test/a.png)](https://ko.wikipedia.org/wiki/y).\n![b](https://i.test/b.png)";
    expect(shortenLinks(md, "none").markdown).toBe("See 서울 and ![a](https://i.test/a.png).\n![b](https://i.test/b.png)");
  });

  it("full and code: nothing changes; text inside code spans and fences is left alone", () => {
    const md = "[a](https://ko.wikipedia.org/wiki/%EC%84%9C)";
    expect(shortenLinks(md, "full")).toEqual({ markdown: md, changed: false });
    const code = "```\n[a](https://ko.wikipedia.org/wiki/%EC%84%9C)\n```\n`[b](https://ko.wikipedia.org/wiki/%EC%84%9C)`";
    expect(shortenLinks(code, "short").markdown).toBe(code);
  });

  it("short: a link that leads nowhere is its text; one that says what it opens, or a place in the page, stays", () => {
    const md = '-   [공유하기](javascript:void\\(0\\); "새창열기")\n[1개월](#none) [위로](#) [끝](javascript:;)\n[보기](javascript:fnView\\(123\\)) [절](#s1) ![그림](#)';
    expect(shortenLinks(md, "short").markdown).toBe("-   공유하기\n1개월 위로 끝\n[보기](javascript:fnView\\(123\\)) [절](#s1) ![그림](#)");
  });

  it("short: an address that only passes a visitor on is where it goes", () => {
    const md = "[a](https://www.youtube.com/redirect?event=v&redir_token=QVB&q=https%3A%2F%2Fex.test%2Fa%3Fb%3D1&v=x) [b](https://www.google.com/url?q=https://ex.test/b&sa=D) [c](https://www.youtube.com/redirect?q=nothing) [d](https://ex.test/redirect?q=https%3A%2F%2Fother.test)";
    expect(shortenLinks(md, "short").markdown).toBe("[a](https://ex.test/a?b=1) [b](https://ex.test/b) [c](https://www.youtube.com/redirect?q=nothing) [d](https://ex.test/redirect?q=https%3A%2F%2Fother.test)");
  });

  it("short and none: an address with brackets in it is whole (an encyclopedia's Security_(finance))", () => {
    const md = '[security](https://x.test/wiki/Security_\\(finance\\) "Security (finance)") and ![i](https://x.test/a_\\(b\\).png) and [raw](https://x.test/Foo_(bar)_baz) end';
    expect(shortenLinks(md, "short").markdown).toBe("[security](<https://x.test/wiki/Security_(finance)>) and ![i](<https://x.test/a_(b).png>) and [raw](<https://x.test/Foo_(bar)_baz>) end");
    expect(shortenLinks(md, "none").markdown).toBe("security and ![i](https://x.test/a_\\(b\\).png) and raw end");
  });

  it("an address that does not decode cleanly, or a non-http link, is kept as written", () => {
    const md = "[x](https://ex.test/%E0%A4%A) [m](mailto:a@b.test) [h](#section)";
    expect(shortenLinks(md, "short").markdown).toBe(md);
  });

  it("a title in square brackets, or a picture beside the words, is a link like any other", () => {
    const none = (md: string): string => shortenLinks(md, "none").markdown;
    expect(none("[\\[경제현안분석 제111호\\] 생성형 AI](https://nabo.example/v?idx=1)")).toBe("\\[경제현안분석 제111호\\] 생성형 AI");
    expect(none("[![첨부](https://nabo.example/i.svg)2](https://nabo.example/d?idx=1)")).toBe("![첨부](https://nabo.example/i.svg)2");
    expect(none("\\[참고\\] [본문](https://nabo.example/a) 그리고 \\[끝")).toBe("\\[참고\\] 본문 그리고 \\[끝");
    expect(none("\\[열린 말 [본문](https://nabo.example/a)")).toBe("\\[열린 말 본문");
    expect(withoutImages("앞 ![\\[그림 1\\] 추이](https://nabo.example/a\\(1\\).png) 뒤")).toBe("앞  뒤");
    expect(withoutImages("[![\\[표지\\]](https://nabo.example/c.png)](https://nabo.example/b) 글")).toBe("글");
  });
});
