import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MAX_TEMPLATE_CHARS, parseRule, WebRuleError, WebRules } from "../../src/web/rules.js";
import { tmpHome } from "../helpers/tmp-home.js";

const load = () => { const paths = tmpHome(); return { paths, rules: WebRules.load(paths) }; };
const m = (rules: WebRules, url: string) => rules.match(new URL(url));
const MINE = (id: string, extra = "") => `id: ${id}\nmatch:\n  hosts: [example.com]\n${extra}`;

describe("built-in rules", () => {
  it("rewrites a blog address and a PostView address to the mobile form", () => {
    const { rules } = load();
    expect(m(rules, "https://blog.naver.com/abc/123456789")?.url).toBe("https://m.blog.naver.com/abc/123456789");
    expect(m(rules, "https://blog.naver.com/PostView.naver?blogId=abc&logNo=123456789")?.url).toBe("https://m.blog.naver.com/abc/123456789");
    expect(m(rules, "https://blog.naver.com/PostView.naver?blogId=abc&logNo=123456789")?.rule.id).toBe("naver_blog");
  });

  it("does not apply when a placeholder cannot be filled, and a blog home page matches nothing", () => {
    const { rules } = load();
    expect(m(rules, "https://blog.naver.com/PostView.naver?blogId=abc")).toBeUndefined();
    expect(m(rules, "https://blog.naver.com/abc")).toBeUndefined();
  });

  it("reads a filing itself instead of EDGAR's viewer around it", () => {
    const { rules } = load();
    for (const doc of ["/Archives/edgar/data/1/2/a-2026.htm", "%2FArchives%2Fedgar%2Fdata%2F1%2F2%2Fa-2026.htm"]) expect(m(rules, `https://www.sec.gov/ix?doc=${doc}`)?.url).toBe("https://www.sec.gov/Archives/edgar/data/1/2/a-2026.htm");
    // Only a path may follow the host: anything else could name another one.
    for (const u of ["https://www.sec.gov/ix", "https://www.sec.gov/ix?doc=.evil.test/a", "https://www.sec.gov/ix?doc=@evil.test/a", "https://www.sec.gov/ix?doc=//evil.test/a", "https://www.sec.gov/ix?doc=/\\\\evil.test"]) expect(m(rules, u), u).toBeUndefined();
  });

  it("reads a statute in the browser (its page is sent without its text), and a court decision directly", () => {
    const { rules } = load();
    for (const u of ["https://www.law.go.kr/법령/소득세법", "https://www.law.go.kr/법령/소득세법/제89조", "https://www.law.go.kr/행정규칙/외국환거래규정", "https://www.law.go.kr/LSW/lsInfoP.do?lsId=001565"]) expect(m(rules, u)?.rule, u).toMatchObject({ id: "law_go_kr", render: "always" });
    expect(m(rules, "https://www.law.go.kr/판례/(2016다212524)")).toBeUndefined();
  });

  it("reads Kakao Map and Megabox's movie lists in the browser only, with the list as the main part", () => {
    const { rules } = load();
    expect(m(rules, "https://map.kakao.com/?q=x")?.rule).toMatchObject({ id: "kakao_map", direct: false, render: "always" });
    for (const u of ["https://www.megabox.co.kr/movie", "https://www.megabox.co.kr/movie/comingsoon"]) {
      expect(m(rules, u)?.rule, u).toMatchObject({ id: "megabox_movies", direct: false, render: "always", extract: { main: "#movieList" } });
    }
    expect(m(rules, "https://www.megabox.co.kr/movie-detail?rpstMovieNo=1")).toBeUndefined();
  });

  it("forces render always on finance and KRX hosts and pdf on arxiv /pdf/", () => {
    const { rules } = load();
    for (const u of ["https://finance.naver.com/item/main.naver", "https://stock.naver.com/x", "https://data.krx.co.kr/contents/MDC/x"]) {
      expect(m(rules, u)?.rule.render, u).toBe("always");
    }
    expect(m(rules, "https://arxiv.org/pdf/2401.00001")?.rule).toMatchObject({ id: "arxiv_pdf", format: "pdf" });
    expect(m(rules, "https://arxiv.org/abs/2401.00001")).toBeUndefined();
    expect(m(rules, "https://n.news.naver.com/mnews/article/001/0001")?.rule.id).toBe("naver_news");
  });

  it("naver_news applies to article pages only, not to section or home pages", () => {
    const { rules } = load();
    for (const u of [
      "https://n.news.naver.com/mnews/article/001/0014000001", "https://n.news.naver.com/article/015/0005000001?sid=101",
      "https://news.naver.com/article/015/0005000001", "https://news.naver.com/main/read.naver?oid=001&aid=0014000001",
      "https://n.news.naver.com/mnews/ranking/article/001/0014000001", "https://news.naver.com/main/ranking/read.naver?oid=001&aid=1",
    ]) expect(m(rules, u)?.rule.id, u).toBe("naver_news");
    for (const u of ["https://news.naver.com/section/101", "https://news.naver.com/", "https://n.news.naver.com/mnews/article/comment/001/0014000001"]) {
      expect(m(rules, u), u).toBeUndefined();
    }
  });
});

describe("user rules", () => {
  it("add takes effect at once, overrides the built-in rule and remove restores it", () => {
    const { paths, rules } = load();
    expect(rules.add("naver_finance", MINE("naver_finance").replace("example.com", "finance.naver.com") + "render: never\n").builtinReplaced).toBe(true);
    expect(m(rules, "https://finance.naver.com/x")?.rule.render).toBe("never");
    expect(readFileSync(join(paths.web, "naver_finance.yaml"), "utf8")).toContain("render: never");
    expect(rules.remove("naver_finance")).toBe(true);
    expect(m(rules, "https://finance.naver.com/x")?.rule.render).toBe("always");
    expect(rules.remove("naver_finance")).toBe(false);
    expect(rules.remove("nope")).toBe(false);
  });

  it("user rules come before built-ins and the first matching host and path wins", () => {
    const { rules } = load();
    rules.add("blog_all", "id: blog_all\nmatch:\n  hosts: [blog.naver.com]\nrender: always\n");
    expect(m(rules, "https://blog.naver.com/abc/123456789")?.rule.id).toBe("blog_all");
    rules.add("a_first", "id: a_first\nmatch:\n  hosts: [blog.naver.com]\n  paths: [\"/zzz\"]\n");
    expect(m(rules, "https://blog.naver.com/abc/123456789")?.rule.id).toBe("blog_all");
    expect(m(rules, "https://blog.naver.com/zzz")?.rule.id).toBe("a_first");
  });

  it("accepts an object definition and fills placeholders from captured segments, then query parameters", () => {
    const { rules } = load();
    rules.add("shop", {
      id: "shop", match: { hosts: ["example.com"], paths: ["/item/{sku}", "/view"] },
      rewrite: "https://m.example.com/p/{sku}?lang={lang}",
    });
    expect(m(rules, "https://example.com/item/42?lang=ko")?.url).toBe("https://m.example.com/p/42?lang=ko");
    expect(m(rules, "https://example.com/view?sku=7&lang=en")?.url).toBe("https://m.example.com/p/7?lang=en");
    expect(m(rules, "https://example.com/item/42")).toBeUndefined();   // lang cannot be filled: rule does not apply
    expect(m(rules, "https://example.com/view?lang=en")).toBeUndefined();
  });

  it("a rule for one query value: Naver's old blog search goes to the page that has the posts, with its other parameters", () => {
    const { rules } = load();
    expect(m(rules, "https://search.naver.com/search.naver?where=blog&query=%EC%A0%9C%EC%A3%BC&start=31")?.url).toBe("https://search.naver.com/search.naver?ssc=tab.blog.all&query=%EC%A0%9C%EC%A3%BC&start=31");
    expect(m(rules, "https://search.naver.com/search.naver?where=article&query=a")?.url).toContain("ssc=tab.cafe.all");
    expect(m(rules, "https://search.naver.com/search.naver?where=news&query=a")).toBeUndefined();
    expect(m(rules, "https://search.naver.com/search.naver?query=blog")).toBeUndefined();
  });

  it("encodes filled values", () => {
    const { rules } = load();
    rules.add("q", { id: "q", match: { hosts: ["example.com"] }, rewrite: "https://example.com/s/{term}" });
    expect(m(rules, "https://example.com/?term=a%2Fb%20c")?.url).toBe("https://example.com/s/a%2Fb%20c");
  });

  it("picks up a file edited by hand through match() and userDefinitions() without reload(), and ignores a broken file", () => {
    const { paths, rules } = load();
    const real = Date.now();
    const clock = vi.spyOn(Date, "now");
    try {
      mkdirSync(paths.web, { recursive: true });
      writeFileSync(join(paths.web, "hand.yaml"), MINE("hand", "render: always\n"));
      writeFileSync(join(paths.web, "broken.yaml"), "id: broken\nmatch: [\n");
      clock.mockReturnValue(real + 5000);
      expect(m(rules, "https://example.com/")?.rule.id).toBe("hand");
      writeFileSync(join(paths.web, "second.yaml"), MINE("second").replace("example.com", "second.example.com"));
      clock.mockReturnValue(real + 10_000);
      expect(rules.userDefinitions().map((d) => d.id)).toEqual(["hand", "second"]);
    } finally { clock.mockRestore(); }
  });

  it("tells the notifier about a broken rule file once per change, and that a built-in stays active", () => {
    const paths = tmpHome();
    mkdirSync(paths.web, { recursive: true });
    writeFileSync(join(paths.web, "naver_blog.yaml"), "id: naver_blog\nmatch: [\n");
    const told: string[] = [];
    const rules = WebRules.load(paths, undefined, (x) => told.push(x));
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/naver_blog\.yaml was not loaded.*built-in rule "naver_blog" stays active/);
    rules.reload();
    expect(told).toHaveLength(1);
    writeFileSync(join(paths.web, "naver_blog.yaml"), "id: naver_blog\nmatch: { hosts: [] }\n");
    rules.reload();
    expect(told).toHaveLength(2);
    expect(m(rules, "https://blog.naver.com/abc/123")?.rule.id).toBe("naver_blog");
  });

  it("emits changed when the user rules change", () => {
    const { rules } = load();
    let n = 0;
    rules.on("changed", () => { n++; });
    rules.add("x1", MINE("x1"));
    rules.remove("x1");
    expect(n).toBe(2);
  });
});

describe("rule validation", () => {
  const err = (text: string, id?: string): string => {
    try { parseRule(text, id); } catch (e) { expect(e).toBeInstanceOf(WebRuleError); return (e as Error).message; }
    throw new Error("expected a refusal");
  };

  it("names the field path and line of a schema problem", () => {
    expect(err("id: x\nmatch:\n  hosts: [example.com]\nrender: sometimes\n")).toMatch(/line 4: render:/);
    expect(err("id: x\nmatch: { hosts: [] }\n")).toMatch(/match\.hosts/);
    expect(err("id: x\nmatch: { hosts: [example.com] }\nbogus: 1\n")).toMatch(/bogus: unknown key/);
    expect(err("id: x\nmatch: { hosts: [\"https://example.com\"] }\n")).toMatch(/match\.hosts\.0/);
    expect(err("id: x\nmatch: { hosts: [example.com] }\nformat: exe\n")).toMatch(/format:/);
  });

  it("refuses bad path templates with their zod path and an example", () => {
    const at = (p: string): string => err(`id: x\nmatch:\n  hosts: [example.com]\n  paths: [${JSON.stringify(p)}]\n`);
    expect(at("no-slash")).toMatch(/match\.paths\.0: a path template starts with "\/".*for example/);
    expect(at("/a/**/b")).toMatch(/match\.paths\.0: "\*\*" is only allowed as the last segment/);
    expect(at("/a*b")).toMatch(/must be a whole segment/);
    expect(at("/{a}{b}")).toMatch(/only one \{name\} per segment/);
    expect(at("/{a}/{a}")).toMatch(/used twice/);
    expect(at("/{1x}")).toMatch(/not a valid \{name\}/);
    expect(at("/a/{b")).toMatch(/unbalanced/);
    expect(at("/" + "a".repeat(MAX_TEMPLATE_CHARS))).toMatch(/longer than 200/);
  });

  it("treats regex characters in a template as literals", () => {
    const { rules } = load();
    rules.add("lit", "id: lit\nmatch:\n  hosts: [example.com]\n  paths: [\"/(a+)+$\"]\n");
    expect(m(rules, "https://example.com/(a+)+$")?.rule.id).toBe("lit");
    expect(m(rules, "https://example.com/aaaa")).toBeUndefined();
  });

  it("matches template forms: {name} with literal text, *, ** last, and decodes captures", () => {
    const { rules } = load();
    rules.add("t", { id: "t", match: { hosts: ["example.com"], paths: ["/item-{id}.html", "/s/*/x", "/docs/**"] }, rewrite: "https://example.com/n/{id}" });
    expect(m(rules, "https://example.com/item-a%20b.html")?.url).toBe("https://example.com/n/a%20b");
    expect(m(rules, "https://example.com/s/q/x")).toBeUndefined();   // {id} cannot be filled
    rules.add("u", { id: "u", match: { hosts: ["example.com"], paths: ["/s/*/x", "/docs/**"] } });
    expect(m(rules, "https://example.com/s/q/x")?.rule.id).toBe("u");
    expect(m(rules, "https://example.com/s/q/y")).toBeUndefined();
    expect(m(rules, "https://example.com/docs/a/b/c")?.rule.id).toBe("u");
    expect(m(rules, "https://example.com/docs")?.rule.id).toBe("u");
  });

  it("a hostile long URL matches fast", () => {
    const { rules } = load();
    rules.add("h", { id: "h", match: { hosts: ["example.com"], paths: ["/{a}/{b}/*/x-{c}-end", "/p/**"] } });
    const t = Date.now();
    expect(m(rules, "https://example.com/" + "a/".repeat(20_000) + "!")).toBeUndefined();
    expect(m(rules, "https://example.com/" + "a".repeat(100_000) + "/b/c/x-" + "-".repeat(50_000))).toBeUndefined();
    expect(Date.now() - t).toBeLessThan(500);
  });

  it("refuses bad YAML, an id that differs from the file name, and a rewrite that is not http(s)", () => {
    expect(err("id: x\nmatch: [\n")).toMatch(/line/);
    expect(err(MINE("other"), "x")).toMatch(/must equal the rule id "x"/);
    expect(err(MINE("x", "rewrite: \"javascript:alert(1)\"\n"))).toMatch(/rewrite: must be an http\(s\) address/);
  });

  it("add refuses a bad rule without writing it", () => {
    const { paths, rules } = load();
    expect(() => rules.add("bad", "id: bad\nmatch:\n  hosts: [example.com]\n  paths: [\"no-slash\"]\n")).toThrow(/match\.paths\.0/);
    expect(() => rules.add("Bad", MINE("Bad"))).toThrow(/lowercase/);
    expect(rules.userDefinitions()).toEqual([]);
    expect(() => readFileSync(join(paths.web, "bad.yaml"))).toThrow();
  });

  it("never fills a placeholder from Object.prototype", () => {
    const { rules } = load();
    rules.add("p", { id: "p", match: { hosts: ["example.com"], paths: ["/a"] }, rewrite: "https://example.com/x/{constructor}/{toString}" });
    expect(m(rules, "https://example.com/a")).toBeUndefined();
    expect(m(rules, "https://example.com/a?constructor=1&toString=2")?.url).toBe("https://example.com/x/1/2");
  });

  it("matches non-ASCII literal segments against the percent-encoded pathname", () => {
    const { rules } = load();
    rules.add("ko", { id: "ko", match: { hosts: ["example.com"], paths: ["/블로그/{id}"] }, rewrite: "https://example.com/n/{id}" });
    expect(m(rules, "https://example.com/블로그/5")?.url).toBe("https://example.com/n/5");
    expect(m(rules, "https://example.com/%EB%B8%94%EB%A1%9C%EA%B7%B8/6")?.url).toBe("https://example.com/n/6");
    expect(m(rules, "https://example.com/%eb%b8%94%eb%a1%9c%ea%b7%b8/7")?.url).toBe("https://example.com/n/7");   // lower-case escapes
    rules.add("lo", { id: "lo", match: { hosts: ["example.org"], paths: ["/%eb%b8%94/{id}"] } });                 // a lower-case literal
    expect(m(rules, "https://example.org/블/1")?.rule.id).toBe("lo");
    rules.add("sp", { id: "sp", match: { hosts: ["example.com"], paths: ["/a b^/{x}"] } });
    expect(m(rules, "https://example.com/a b^/1")?.rule.id).toBe("sp");
  });

  it("a pathname longer than the matched cap is no match, not a match on its first part", () => {
    const { rules } = load();
    rules.add("long", { id: "long", match: { hosts: ["example.com"], paths: ["/a/**"] } });
    rules.add("host", { id: "host", match: { hosts: ["example.org"] } });
    expect(m(rules, "https://example.com/a/" + "b".repeat(1990))?.rule.id).toBe("long");
    expect(m(rules, "https://example.com/a/" + "b".repeat(2000))).toBeUndefined();
    expect(m(rules, "https://example.org/a/" + "b".repeat(5000))?.rule.id).toBe("host");   // host-only rules still apply
  });

  it("matches templates on the pathname only; the query feeds rewrite placeholders", () => {
    const { rules } = load();
    rules.add("s", "id: s\nmatch:\n  hosts: [example.com]\n  paths: [\"/a\"]\nrewrite: \"https://example.com/b/{id}\"\n");
    expect(m(rules, "https://example.com/a?id=5")?.url).toBe("https://example.com/b/5");
    expect(m(rules, "https://example.com/a")).toBeUndefined();
  });
});

describe("the browser field (Task 22)", () => {
  const err = (text: string): string => {
    try { parseRule(text); } catch (e) { expect(e).toBeInstanceOf(WebRuleError); return (e as Error).message; }
    throw new Error("expected a refusal");
  };

  it("a rule with browser parses and keeps recipes, login, dialogs and quiet", () => {
    const r = parseRule(MINE("b", [
      "browser:", "  recipes: Use the export link.", '  login: { submit: "#go", success_url: "/home", success_text: Welcome }',
      "  dialogs: { confirm: dismiss, prompt: { text: abc } }", "  quiet: true", "",
    ].join("\n")));
    expect(r.browser).toEqual({
      recipes: "Use the export link.", login: { submit: "#go", success_url: "/home", success_text: "Welcome" },
      dialogs: { confirm: "dismiss", prompt: { text: "abc" } }, quiet: true,
    });
  });

  it("browser.login takes url, site and otp (B3), and refuses a bad url, a bad site name and unknown keys", () => {
    const r = parseRule(MINE("b", 'browser:\n  login: { url: "https://example.com/login", site: demo, otp: "#code", submit: "#go" }\n'));
    expect(r.browser?.login).toEqual({ url: "https://example.com/login", site: "demo", otp: "#code", submit: "#go" });
    expect(err(MINE("b", "browser:\n  login: { url: not-a-url }\n"))).toMatch(/browser\.login\.url/);
    expect(err(MINE("b", "browser:\n  login: { url: \"ftp://example.com/\" }\n"))).toMatch(/browser\.login\.url/);
    expect(err(MINE("b", "browser:\n  login: { site: \"a.b\" }\n"))).toMatch(/browser\.login\.site/);
    expect(err(MINE("b", "browser:\n  login: { password: x }\n"))).toMatch(/browser\.login\.password: unknown key/);
  });

  it("loginRuleForSite: the first rule whose browser.login names the site", () => {
    const { rules } = load();
    rules.add("s1", "id: s1\nmatch:\n  hosts: [example.com]\nbrowser:\n  login: { site: demo, url: \"https://example.com/in\" }\n");
    expect(rules.loginRuleForSite("demo")?.id).toBe("s1");
    expect(rules.loginRuleForSite("other")).toBeUndefined();
  });

  it("an unknown key inside browser, login or dialogs fails with its path; so do recipes over 4000 characters and a bad policy", () => {
    expect(err(MINE("b", "browser:\n  bogus: 1\n"))).toMatch(/browser\.bogus: unknown key/);
    expect(err(MINE("b", "browser:\n  login: { nope: x }\n"))).toMatch(/browser\.login\.nope: unknown key/);
    expect(err(MINE("b", "browser:\n  dialogs: { nope: accept }\n"))).toMatch(/browser\.dialogs\.nope: unknown key/);
    expect(err(MINE("b", "browser:\n  dialogs: { alert: maybe }\n"))).toMatch(/browser\.dialogs\.alert/);
    expect(err(MINE("b", `browser:\n  recipes: ${"x".repeat(4001)}\n`))).toMatch(/browser\.recipes/);
    expect(() => parseRule(MINE("b", `browser:\n  recipes: ${"x".repeat(4000)}\n`))).not.toThrow();
  });

  it("the built-in Sheets rule carries the CSV export tip and the Naver blog rule the mainFrame tip", () => {
    const { rules } = load();
    const sheets = rules.matchBrowser(new URL("https://docs.google.com/spreadsheets/d/abc/edit#gid=0"));
    expect(sheets?.rule.browser?.recipes).toMatch(/sonbal\.fetchFile\(".*export\?format=csv&gid=<gid>.*not the gviz/);
    expect(rules.matchBrowser(new URL("https://blog.naver.com/abc/123456789"))?.rule.browser?.recipes).toMatch(/#mainFrame/);
    expect(rules.matchBrowser(new URL("https://example.com/"))).toBeUndefined();
  });

  it("a rule that only has browser changes nothing in the reader's match, and does not shadow a reader rule", () => {
    const { rules } = load();
    expect(m(rules, "https://docs.google.com/spreadsheets/d/abc/edit")).toBeUndefined();
    expect(rules.matchBrowser(new URL("https://finance.naver.com/item/main.naver"))).toBeUndefined();
    rules.add("only_tip", MINE("only_tip").replace("example.com", "finance.naver.com") + "browser: { quiet: true }\n");
    expect(m(rules, "https://finance.naver.com/item/main.naver")?.rule.id).toBe("naver_finance");
    expect(rules.matchBrowser(new URL("https://finance.naver.com/x"))?.rule.id).toBe("only_tip");
  });
});
