import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { htmlToMarkdown } from "../../src/web/convert/html.js";
import { isBotCheck, isLoginPage, LOGIN_FORM_MAX_FIELDS, NOT_FOUND_TITLE_MAX_CHARS, isLoginUrl, isNotFoundPage, isSignInRedirect, metaRefresh, needsRender, parsePage, visibleText } from "../../src/web/detect.js";
import { MEMBERS_ONLY_MAX_CHARS, MEMBERS_ONLY_BODY_MAX_CHARS, membersOnlyNotice, renderNeed } from "../../src/web/render-need.js";
import { HIDDEN_ATTR } from "../../src/web/page-snapshot.js";

const long = (n: number) => `<p>${"Plenty of ordinary article words here. ".repeat(n)}</p>`;

describe("metaRefresh", () => {
  const base = "https://example.com/a/b";
  const page = (attrs: string) => `<html><head><meta ${attrs}></head><body>x</body></html>`;
  it("reads the target of a refresh of at most 5 s, made absolute", () => {
    expect(metaRefresh(page('http-equiv="refresh" content="0; url=/next"'), base)).toBe("https://example.com/next");
    expect(metaRefresh(page("content='5;URL=\"c\"' http-equiv=REFRESH"), base)).toBe("https://example.com/a/c");
    expect(metaRefresh(page('http-equiv="refresh" content="2,https://other.example.com/"'), base)).toBe("https://other.example.com/");
  });
  it("ignores longer delays, plain reloads, other schemes and other meta tags", () => {
    expect(metaRefresh(page('http-equiv="refresh" content="6; url=/next"'), base)).toBeUndefined();
    expect(metaRefresh(page('http-equiv="refresh" content="0"'), base)).toBeUndefined();
    expect(metaRefresh(page('http-equiv="refresh" content="0; url=javascript:alert(1)"'), base)).toBeUndefined();
    expect(metaRefresh(page('name="refresh" content="0; url=/next"'), base)).toBeUndefined();
  });
});

describe("visibleText", () => {
  it("a tag before the head, between head and body, or after the body does not lose the page's text", () => {
    expect(visibleText('<!DOCTYPE html><html><meta name="b"><head><title>t</title></head><body><p>The text</p></body></html>')).toBe("The text");
    expect(visibleText("<html><head></head><script>x()</script><body><p>The text</p></body><div>after</div></html>")).toBe("The textafter");
    expect(visibleText("<html><script>x()</script><body><p>The text</p></body></html>")).toBe("The text");
  });

  it("drops scripts, styles, noscript and collapses whitespace", () => {
    expect(visibleText("<html><head><style>a{}</style></head><body><p>one \n two</p><script>bad()</script><noscript>no</noscript><template>tpl</template></body></html>")).toBe("one two");
  });
});

describe("a page that closes itself early", () => {
  it("is read to its end, as a browser does; what a script says and a page's real end change nothing", () => {
    const text = (html: string): string => (parsePage(html).body.textContent ?? "").replace(/\s+/g, " ").trim();
    expect(text("<html><body><p>Rates</p><div><html><body><p>Form</p></body></html></div><table><tr><td>214.6</td></tr></table></body></html>")).toBe("RatesForm214.6");
    expect(text("<html><body><p>Whole</p></body></html>\n<!-- made in 3 ms -->")).toBe("Whole");
    expect(text("<html><body><p>Late</p></body></html><script src=\"a.js\"></script>")).toBe("Late");
  });
});

describe("fragments and shared text", () => {
  it("visibleText keeps a bare fragment", () => { expect(visibleText("<p>one</p><p>two</p>")).toBe("onetwo"); });
  it("needsRender uses the supplied text instead of re-parsing", () => {
    expect(needsRender({ visibleChars: 5000, html: "", text: "Please enable JavaScript", botCheck: false, login: false, loginHost: false }))
      .toMatchObject({ needed: true, reason: "JavaScript placeholder" });
  });
});

describe("isBotCheck", () => {
  const page = (text: string) => `<html><head><title>x</title></head><body><p>${text}</p></body></html>`;
  it.each([
    "Just a moment...", "Performing security verification", "Checking your browser before accessing", "Attention Required! | Cloudflare",
    "Please verify you are human", "Access Denied", "Blocked by network security", "You don't have permission to access this page",
    "Your request was blocked", "Are you a robot?", "We detected unusual traffic", "잠시만 기다리십시오", "접근이 차단되었습니다",
    "Powered and protected by Privacy",   // Akamai Bot Manager's challenge page
  ])("detects %s", (t) => { expect(isBotCheck(page(t))).toBe(true); });
  it("uses the title too and URL marks", () => {
    expect(isBotCheck("<html><body><p>hello</p></body></html>", "Just a moment...")).toBe(true);
    expect(isBotCheck(long(200) + "<p>hello</p>", undefined, "https://example.com/x?__cf_chl_tk=abc")).toBe(true);
    expect(isBotCheck("<html><body><p>hello</p></body></html>", undefined, "https://example.com/cdn-cgi/challenge-platform/h/b")).toBe(true);
  });
  it("broad phrases count only in the title or on a very short page", () => {
    const article = `<html><body><p>The clerk said access denied once, then the story went on. ${"More ordinary words follow here. ".repeat(60)}</p></body></html>`;
    expect(isBotCheck(article)).toBe(false);
    expect(isBotCheck(article, "Access denied")).toBe(true);
    expect(isBotCheck(page("Request blocked."))).toBe(true);
    expect(isBotCheck(page("Just a moment... " + "filler words ".repeat(200)))).toBe(true); // specific phrase stays strong
  });
  it("works on a fragment without <html>", () => {
    expect(isBotCheck("<h1>Access denied</h1>")).toBe(true);
    expect(isBotCheck("<h1>Hello</h1>")).toBe(false);
  });
  it("ignores the phrase on a long page or deep in the text", () => {
    expect(isBotCheck(page("Access denied. " + "word ".repeat(1500)))).toBe(false);
    expect(isBotCheck(page("word ".repeat(600) + " Access denied"))).toBe(false);
    expect(isBotCheck(page("A normal short page about gardening."))).toBe(false);
  });
});

describe("isLoginPage", () => {
  const form = `<html><body><form><input type="text" name="id"><input type="password" name="pw"></form></body></html>`;
  it("detects login paths and hosts", () => {
    expect(isLoginPage("https://example.com/login?next=/a", "<p>x</p>", 5000)).toBe(true);
    expect(isLoginPage("https://example.com/account/signin", "<p>x</p>", 5000)).toBe(true);
    expect(isLoginPage("https://nid.naver.com/nidlogin.login?url=x", "<p>x</p>", 5000)).toBe(true);
    expect(isLoginPage("https://accounts.google.com/v3/signin", "<p>x</p>", 5000)).toBe(true);
    expect(isLoginPage("https://example.com/blog/login-tips", "<p>x</p>", 5000)).toBe(false);
    expect(isLoginPage("https://example.com/blog/login/tips", "<p>x</p>", 5000)).toBe(false);
    expect(isLoginPage("https://example.com/member/login", "<p>x</p>", 5000)).toBe(true);
    expect(isLoginPage("https://example.com/nidlogin.login", "<p>x</p>", 5000)).toBe(true);
  });
  it("isNotFoundPage: a short page whose address, title or first words say the page is not there", () => {
    expect(isNotFoundPage("https://w.example.com/Error/NotFound?404;https://example.com/old.asp", "Error", "x")).toBe(true);
    expect(isNotFoundPage("https://example.com/404.html", undefined, "Oops")).toBe(true);
    expect(isNotFoundPage("https://example.com/a", "페이지 없음", "")).toBe(true);
    // Sent to the site's error address, with its menus around the one sentence.
    const menus = "이용안내 로그인 전체메뉴 ".repeat(80);
    expect(isNotFoundPage("https://example.com/errorPage", "동행복권", `${menus} ERROR 404 페이지를 찾을 수 없습니다. ${menus.slice(0, 400)}`)).toBe(true);
    expect(isNotFoundPage("https://example.com/errorPage", "동행복권", menus)).toBe(false);
    expect(isNotFoundPage("https://example.com/help/errors", "Help", `${menus} 페이지를 찾을 수 없습니다`)).toBe(false);
    expect(isNotFoundPage("https://example.com/a", "Example", "요청하신 페이지를 찾을 수 없습니다.")).toBe(true);
    expect(isNotFoundPage("https://example.com/a", "404 Not Found", "nginx")).toBe(true);
    expect(isNotFoundPage("https://example.com/a", "Quote", "Price 404,000 won")).toBe(false);
    expect(isNotFoundPage("https://example.com/blog/how-to-fix-404-errors", "How to fix 404 errors", "Long guide ".repeat(80))).toBe(false);
    expect(isNotFoundPage("https://example.com/a", "Search", "No results")).toBe(false);
  });

  it("isSignInRedirect: a short sign-in step with a return address, before any password field", () => {
    const at = "https://account.example.com/domain?redirect_uri=https%3A%2F%2Fconsole.example.com%2Fdashboard";
    expect(isSignInRedirect(at, "콘솔 로그인 | Example Cloud", 300)).toBe(true);
    expect(isSignInRedirect("https://id.example.com/start?continue=https://app.example.com/", "Sign in - Example", 500)).toBe(true);
    expect(isSignInRedirect(at, "Example Cloud", 300)).toBe(false);              // no sign-in title
    expect(isSignInRedirect("https://example.com/help?next=page2", "Login help", 300)).toBe(false);   // no return address
    expect(isSignInRedirect(at, "로그인 방법 안내", 5000)).toBe(false);          // a long page about signing in
  });

  it("isLoginUrl: sign-in hosts and a last path segment such as login.jsp", () => {
    expect(isLoginUrl("https://data.example.com/client/view/login.jsp?site=mdc")).toBe(true);
    expect(isLoginUrl("https://accounts.google.com/v3/signin")).toBe(true);
    expect(isLoginUrl("https://example.com/blog/login-tips")).toBe(false);
    expect(isLoginUrl("not a url")).toBe(false);
  });
  it("detects a short page with a password field only", () => {
    expect(isLoginPage("https://example.com/portal", form, 120)).toBe(true);
    expect(isLoginPage("https://example.com/post/1", form + long(80), 4000)).toBe(false); // sidebar login box on a long page
    expect(isLoginPage("https://example.com/portal", form + long(35), 1500)).toBe(true); // 2-field login form, 1500 chars
    expect(isLoginPage("https://example.com/portal", form + long(55), 2000)).toBe(false);
    expect(isLoginPage("https://example.com/portal", form + long(55), 1999)).toBe(true);
    const comment = `<form><input name="a"><input name="b"><input name="c"><input name="d"><input name="e"><input name="f"><input type="password" name="pw"><input type="hidden" name="h"><input type="submit"></form>`;
    expect(isLoginPage("https://example.com/post/1", long(30) + comment, 1200)).toBe(false); // article with a 7-field form
    expect(isLoginPage("https://example.com/post/1", comment, 599)).toBe(true); // little text beats the form size
    expect(isLoginPage("https://example.com/post/1", comment, 600)).toBe(false);
    const three = `<form><input name="a"><input name="b"><input type="password"><input type="hidden"><button>go</button></form>`;
    expect(isLoginPage("https://example.com/post/1", long(30) + three, 1200)).toBe(true); // 3 visible inputs
    const six = `<form>${'<input name="a">'.repeat(5)}<input type="password"></form>`;
    expect(LOGIN_FORM_MAX_FIELDS).toBe(6);
    expect(isLoginPage("https://example.com/post/1", long(30) + six, 1200)).toBe(true);   // exactly 6 visible fields
    expect(isLoginPage("https://example.com/post/1", long(30) + six.replace("<input type=", '<input name="g"><input type='), 1200)).toBe(false);   // 7
    const hiddenOnes = `<form>${'<input name="a">'.repeat(5)}<input name="x" hidden><input name="y" aria-hidden="true"><input type="password"></form>`;
    expect(isLoginPage("https://example.com/post/1", long(30) + hiddenOnes, 1200)).toBe(true);   // hidden fields are not counted
    expect(isLoginPage("https://example.com/post/1", long(30) + `<input type="password">`, 1200)).toBe(false); // outside a form
    expect(isLoginPage("https://example.com/post/1", "<p>no form</p>", 50)).toBe(false);
    // The words in a script or a template are not a field (a large app's home carries its sign-in dialog's markup there).
    expect(isLoginPage("https://example.com/intro", `<html><body><p>Book a train</p><script>var t = '<input type="password">';</script></body></html>`, 300)).toBe(false);
    expect(isLoginPage("https://example.com/intro", `<html><body><p>Book a train</p><template><form><input type="password"></form></template></body></html>`, 300)).toBe(false);
  });
});

describe("needsRender", () => {
  const base = { visibleChars: 5000, html: `<html><body>${long(100)}</body></html>`, botCheck: false, login: false, loginHost: false };
  it("is not needed for a normal page", () => { expect(needsRender(base)).toEqual({ needed: false }); });
  it("rule render always, and never wins over the rest", () => {
    expect(needsRender({ ...base, rule: { render: "always" } })).toEqual({ needed: true, reason: "site rule: render always" });
    expect(needsRender({ ...base, rule: { render: "never" }, visibleChars: 10, botCheck: true })).toEqual({ needed: false });
    expect(needsRender({ ...base, rule: { render: "auto" } }).needed).toBe(false);
  });
  it("login host, login page and bot check", () => {
    // A login host renders only when its direct result is a sign-in page; its public pages read directly.
    expect(needsRender({ ...base, loginHost: true })).toEqual({ needed: false });
    expect(needsRender({ ...base, loginHost: true, login: true })).toMatchObject({ needed: true, reason: expect.stringContaining("login host") });
    expect(needsRender({ ...base, login: true })).toMatchObject({ needed: true, reason: expect.stringContaining("login page") });
    expect(needsRender({ ...base, botCheck: true })).toMatchObject({ needed: true, reason: expect.stringContaining("bot-check") });
  });
  it("a login host's short page with a members-only notice needs the browser; elsewhere, or on a long page, it does not", () => {
    const notice = (p: string) => `<html><body><h1>Board</h1><p>${p}</p>${long(40)}</body></html>`;   // about 1600 chars
    for (const p of ["이 게시판은 회원만 볼 수 있습니다", "회원 전용 게시물입니다", "회원전용 콘텐츠", "멤버만 볼 수 있어요", "로그인 후 이용해 주세요",
      "로그인이 필요합니다", "This page is for members only", "Sign in to view this post", "Log in to view", "Subscribers only"]) {
      expect(needsRender({ ...base, loginHost: true, visibleChars: 1700, html: notice(p) }), p).toEqual({ needed: true, reason: "members-only notice" });
      expect(needsRender({ ...base, loginHost: false, visibleChars: 1700, html: notice(p) }), p).toEqual({ needed: false });
    }
    expect(needsRender({ ...base, loginHost: true, visibleChars: 3000, html: notice("members only") })).toEqual({ needed: false });
    expect(needsRender({ ...base, loginHost: true, visibleChars: 2999, html: notice("members only") }).needed).toBe(true);
    // The notice near the end of a page under 3000 characters still counts.
    expect(needsRender({ ...base, loginHost: true, visibleChars: 2900, text: `${"x ".repeat(1400)}members only` })).toEqual({ needed: true, reason: "members-only notice" });
    // A sign-in page keeps its own reason.
    expect(needsRender({ ...base, loginHost: true, login: true, visibleChars: 1700, html: notice("members only") }).reason).toBe("login host");
  });

  it("little text under 600 chars", () => {
    expect(needsRender({ ...base, visibleChars: 599 })).toMatchObject({ needed: true, reason: "little text (599 chars)" });
    expect(needsRender({ ...base, visibleChars: 600 }).needed).toBe(false);
  });
  it("a page with text only in its menus and footer needs the browser (bodyChars under 400); unknown bodyChars is not judged", () => {
    expect(renderNeed({ ...base, text: "", visibleChars: 1800, bodyChars: 280 })).toEqual({ needed: true, reason: "only menus and a footer (280 chars besides them)" });
    expect(renderNeed({ ...base, text: "", visibleChars: 1800, bodyChars: 400 }).needed).toBe(false);
    expect(renderNeed({ ...base, text: "", visibleChars: 1800 }).needed).toBe(false);
  });
  it("JavaScript placeholder phrases in English and Korean", () => {
    for (const p of ["Please enable JavaScript to continue", "JavaScript is required", "자바스크립트를 활성화해 주세요", "Loading...", "Please enable JS and disable any ad blocker", "데이터를 로딩 중입니다.", "투자자별 매매동향 로딩중"]) {
      const html = `<html><body><p>${p}</p>${long(100)}</body></html>`;
      expect(needsRender({ ...base, html })).toMatchObject({ needed: true, reason: "JavaScript placeholder" });
    }
  });
});

// Task 12 (W6 2.6): members-only notices in the body, wider sign-in forms, soft 404 titles. Anonymized structures.
const anon = (name: string): string => readFileSync(new URL(`../fixtures/web/anon/${name}`, import.meta.url), "utf8");
const bodyOf = (html: string, rendered = false) => htmlToMarkdown(html, { baseUrl: "https://example.com/", mode: "article", ...(rendered ? { hiddenMarks: true } : {}) });
const members = (html: string, rendered = false) => { const r = bodyOf(html, rendered); return membersOnlyNotice({ loginHost: true, visibleChars: r.visibleChars, bodyChars: r.bodyChars, bodyText: r.bodyText.slice(0, MEMBERS_ONLY_MAX_CHARS), text: r.text.slice(0, MEMBERS_ONLY_MAX_CHARS) }); };

describe("members-only notice judged on the body", () => {
  it.each(["stats", "carshare", "society"])("a public page whose menu says sign-in (%s) is not members-only", (name) => {
    const html = anon(`menu-login-public-${name}.html`);
    expect(members(html)).toBe(false);
    // The old judgement (all the text) took it for one.
    expect(membersOnlyNotice({ loginHost: true, visibleChars: bodyOf(html).visibleChars, text: bodyOf(html).text })).toBe(true);
  });
  it("a short body saying so is members-only", () => { expect(members(anon("members-short.html"))).toBe(true); });
  it("a body of 300 or more characters is a notice only when the phrase opens it and the page is short", () => {
    expect(MEMBERS_ONLY_BODY_MAX_CHARS).toBe(300);
    const page = (before: number, after: number) => `<html><body><header><nav>x</nav></header><main><p>${"가".repeat(before)} 회원만 볼 수 있습니다. ${"가".repeat(after)}</p></main></body></html>`;
    expect(members(page(0, 285))).toBe(true);        // 299 characters: whatever it says around the phrase
    expect(members(page(250, 0))).toBe(true);        // short body: a notice wherever it is
    expect(members(page(0, 400))).toBe(true);        // 300+ characters, phrase in the first 500
    expect(members(page(600, 400))).toBe(false);     // 300+ characters, phrase after the first 500
    expect(members(page(0, 3200))).toBe(false);      // a page of 3000+ characters is content
  });
  it("a div-based members-only page (header, sidebar and menus by class) is members-only", () => {
    const r = bodyOf(anon("members-div-layout.html"));
    expect(r.ownText.length).toBeGreaterThan(MEMBERS_ONLY_BODY_MAX_CHARS * 2);   // the whole page: far over 300
    expect(r.bodyChars).toBeGreaterThanOrEqual(MEMBERS_ONLY_BODY_MAX_CHARS);    // and the body alone too: the first rule would not do
    expect(members(anon("members-div-layout.html"))).toBe(true);
  });
  it("a home page's offer for members (회원 전용 혜택, 회원 전용 할인 쿠폰) is not a members-only notice", () => {
    expect(members(anon("members-offer-home.html"))).toBe(false);
  });
  it("a live page's chat prompt (로그인 후 채팅에 참여) is not a members-only notice", () => {
    expect(members(anon("signin-chat-live.html"))).toBe(false);
  });
  it("a phrase is not a notice when an offer or action word follows it in the same sentence, within 20 characters", () => {
    const short = (text: string): boolean => membersOnlyNotice({ loginHost: true, visibleChars: 200, bodyChars: text.length, bodyText: text, text });
    for (const t of ["회원 전용 혜택", "회원전용 특가 상품", "회원만 받는 적립금", "멤버만 쓰는 쿠폰", "로그인 후 댓글을 작성할 수 있습니다", "로그인이 필요한 찜 목록",
      "로그인 후 장바구니에 담으세요", "회원가입·로그인이 필요하지 않습니다", "로그인이 필요 없어요", "구글 로그인 후 이메일 입력", "Members only deals this week", "Subscribers only: 20% discount", "members-only price"]) expect(short(t), t).toBe(false);
    for (const t of ["회원 전용 게시물입니다", "로그인 후 이용해 주세요", "로그인이 필요합니다", "Sign in to view this post", "Log in to view the discount", "Members only. Deals are elsewhere",
      // An offer word after the sentence ends, or past 20 characters, does not count.
      "회원만 볼 수 있습니다. 할인 안내", "회원 전용 공간에 보관된 자료이며 정기 모임의 이벤트", "회원 전용 혜택 안내. 이 글은 회원만 볼 수 있습니다",
      // A Korean sentence ending closes the sentence without a full stop (block texts run together in textContent).
      "로그인 후 이용하실 수 있습니다주문조회장바구니", "회원만 볼 수 있어요할인 쿠폰"]) expect(short(t), t).toBe(true);
    // An action word that holds an ending ("좋아요") is still read whole.
    expect(short("로그인 후 좋아요를 누를 수 있어요")).toBe(false);
  });
  it("block boundaries end a sentence in the body text: a notice followed by a menu of shop words is still a notice", () => {
    expect(members('<html><body><main><p>로그인 후 이용하실 수 있습니다</p><ul><li>주문조회</li><li>장바구니</li></ul></main></body></html>')).toBe(true);
    expect(members('<html><body><main><div>로그인 후</div><div>장바구니</div></main></body></html>')).toBe(true);
    expect(bodyOf("<html><body><main><p>a</p><p>b</p></main></body></html>").bodyText).toBe("a\nb");
    // The page's own line breaks inside a block are spaces: "로그인 후\n 장바구니" in one paragraph is one sentence.
    expect(bodyOf("<html><body><main><p>로그인 후\n   장바구니</p>\n\n<p>x</p></main></body></html>").bodyText).toBe("로그인 후 장바구니\nx");
  });
  it("a members-only phrase only in elements the browser did not render (marked hidden) is not a notice", () => {
    expect(members(anon("hidden-login-modal.html"), true)).toBe(false);
    // The same page without the marks is one: the modal's text is in its body.
    expect(members(anon("hidden-login-modal.html").replaceAll(` ${HIDDEN_ATTR}=""`, ""), true)).toBe(true);
  });
  it("marks in HTML read directly are the page's own attributes: they are not honoured", () => {
    expect(members(anon("hidden-login-modal.html"))).toBe(true);
    expect(bodyOf(anon("hidden-login-modal.html")).bodyText).toContain("주차장은");
  });
  it("the Markdown keeps the text of hidden elements (a closed accordion) and leaves out the marks", () => {
    const r = bodyOf(anon("hidden-login-modal.html"), true);
    expect(r.markdown).toContain("주차장은 공원 북쪽 입구");
    expect(r.markdown).not.toContain(HIDDEN_ATTR);
    expect(r.bodyText).not.toContain("주차장은");   // judged without it
    expect(r.bodyText).toContain("사바나 공원은");
  });
  it("without the body's text it is judged as before", () => {
    expect(membersOnlyNotice({ loginHost: true, visibleChars: 100, text: "회원만 볼 수 있습니다" })).toBe(true);
    expect(membersOnlyNotice({ loginHost: false, visibleChars: 100, bodyChars: 10, bodyText: "회원만", text: "회원만" })).toBe(false);
  });
});

describe("sign-in pages by form and by title", () => {
  const login = (name: string, url = "https://example.com/portal") => {
    const html = anon(name); const r = bodyOf(html);
    return isLoginPage(url, html, r.ownText.length, r.title);
  };
  it("a sign-in form with two password fields and five visible fields is a sign-in page", () => { expect(login("login-two-passwords.html")).toBe(true); });
  it("a sign-in title with a password field is one at any length", () => {
    expect(bodyOf(anon("login-titled-long.html")).ownText.length).toBeGreaterThan(2999);
    expect(login("login-titled-long.html")).toBe(true);
  });
  it("a password field inside an element the browser did not render (a hidden login modal) does not make a sign-in page", () => {
    const html = anon("hidden-login-modal.html");
    const rendered = { hiddenMarks: true };
    expect(isLoginPage("https://example.com/guide", html, bodyOf(html).ownText.length, "사바나 여행 안내", rendered)).toBe(false);
    const unmarked = html.replaceAll(` ${HIDDEN_ATTR}=""`, "");
    expect(isLoginPage("https://example.com/guide", unmarked, bodyOf(unmarked).ownText.length, "사바나 여행 안내", rendered)).toBe(true);
    // Read directly, the page's own attribute is not honoured.
    expect(isLoginPage("https://example.com/guide", html, bodyOf(html).ownText.length, "사바나 여행 안내")).toBe(true);
  });
  it("a long article with a sidebar login box and no sign-in title is not", () => {
    const html = `<html><head><title>Market notes</title></head><body><h1>Market notes</h1>${long(80)}<aside><form><input name="id"><input type="password" name="pw"></form></aside></body></html>`;
    expect(isLoginPage("https://example.com/notes", html, 3200, "Market notes")).toBe(false);
  });
});

describe("guest comment forms are not sign-in forms", () => {
  it("a 1000-character article with a guest comment form (name, password, textarea) is not a sign-in page", () => {
    const form = `<form><input name="author"><input type="password" name="pw"><textarea name="body"></textarea><input type="submit"></form>`;
    expect(isLoginPage("https://example.com/post/1", long(25) + form, 1000, "Post")).toBe(false);
    const named = `<form><input name="author"><input type="password" name="pw"><input name="x" placeholder="댓글을 입력하세요"></form>`;
    expect(isLoginPage("https://example.com/post/1", long(25) + named, 1000, "Post")).toBe(false);
  });
  it("a sign-in form with an id field, two password fields and a remember checkbox still is one", () => {
    const form = `<form><input name="userid"><input type="password" name="pw"><input type="password" name="pw2"><input type="checkbox" name="remember"></form>`;
    expect(isLoginPage("https://example.com/portal", long(25) + form, 1000, "Portal")).toBe(true);
  });
});

describe("sign-in title rule", () => {
  const sidebarBox = `<aside class="sidebar"><form><input name="id"><input type="password" name="pw"></form></aside>`;
  it.each(["Designing APIs", "Blog index", "Assigning tasks"])("a long article titled \"%s\" with a sidebar login box is not a sign-in page", (title) => {
    const html = `<html><head><title>${title}</title></head><body><h1>${title}</h1>${long(80)}${sidebarBox}</body></html>`;
    expect(isLoginPage("https://example.com/notes", html, 3200, title)).toBe(false);
  });
  it("a sign-in phrase in the title only counts first or after a separator, and with the field outside the page's chrome", () => {
    const form = `<form><input name="id"><input type="password" name="pw"></form>`;
    const at = (title: string, box = form) => isLoginPage("https://example.com/p", `<html><body>${long(80)}${box}</body></html>`, 3200, title);
    expect(at("로그인 - Site")).toBe(true);
    expect(at("Log in | Site")).toBe(true);
    expect(at("Site | Sign in")).toBe(true);
    expect(at("Why we log in less often")).toBe(false);
    expect(at("로그인 - Site", `<div id="gnb">${form}</div>`)).toBe(false);
    expect(at("로그인 - Site", `<header>${form}</header>`)).toBe(false);
  });
  it("a hidden comment-like field does not disqualify a real sign-in form", () => {
    const form = `<form><input name="id"><input type="password" name="pw"><input type="hidden" name="returnContent"><input name="rc" hidden><input type="checkbox" name="remember"></form>`;
    expect(isLoginPage("https://example.com/portal", long(25) + form, 1000, "Portal")).toBe(true);
  });
});

describe("soft 404 by title", () => {
  it.each(["ko1", "en1", "ko2", "en2"])("soft404-%s is a not-found page", (k) => {
    const r = bodyOf(anon(`soft404-${k}.html`));
    expect(r.ownText.length).toBeGreaterThanOrEqual(900);
    expect(r.ownText.length).toBeLessThan(NOT_FOUND_TITLE_MAX_CHARS);
    expect(isNotFoundPage("https://example.com/x", r.title, r.ownText)).toBe(true);
  });
  it("a long page about 404 errors is not", () => {
    expect(isNotFoundPage("https://example.com/x", "Error 404 handling in Go", "x".repeat(1600))).toBe(false);
    expect(isNotFoundPage("https://example.com/x", "Error 404 handling in Go", "x".repeat(1000))).toBe(false);
    expect(isNotFoundPage("https://example.com/x", "Page not found errors in Next.js", "x".repeat(1000))).toBe(false);
    expect(isNotFoundPage("https://example.com/x", "Page not found | Example", "x".repeat(1000))).toBe(true);
    expect(isNotFoundPage("https://example.com/x", "페이지를 찾을 수 없습니다.", "x".repeat(1000))).toBe(true);
    expect(isNotFoundPage("https://example.com/blog/404", "Quarterly results", "Revenue grew this year.")).toBe(false);   // the path alone is not enough
    expect(isNotFoundPage("https://example.com/blog/404", "Quarterly results", "Oops, nothing here")).toBe(true);
    expect(isNotFoundPage("https://example.com/x", "Pricing", "x".repeat(1000))).toBe(false);
  });
});

describe("sign-in and not-found titles are anchored (final review)", () => {
  it("a long tutorial titled \"Login form tutorial\" with a demo password field is not a sign-in page", () => {
    const demo = `<form><input name="user"><input type="password" name="pass"><button>Log in</button></form>`;
    const html = `<html><head><title>Login form tutorial: building one step by step</title></head><body><h1>Login form tutorial</h1>${long(125)}${demo}</body></html>`;
    expect(isLoginPage("https://example.com/guides/forms", html, 5000, "Login form tutorial: building one step by step")).toBe(false);
  });
  it("a Korean article titled \"로그인 오류 해결 방법\" with a guest comment form is not a sign-in page", () => {
    const guest = `<form><input name="name" placeholder="이름"><input type="password" name="pw"><textarea name="body"></textarea><button>등록</button></form>`;
    const html = `<html><head><title>로그인 오류 해결 방법</title></head><body><h1>로그인 오류 해결 방법</h1>${long(40)}${guest}</body></html>`;
    expect(isLoginPage("https://example.com/post/7", html, 1600, "로그인 오류 해결 방법")).toBe(false);
    // The title alone (a real sign-in title) does not make a guest comment form a sign-in form either.
    expect(isLoginPage("https://example.com/post/7", html.replace(/로그인 오류 해결 방법/g, "로그인 - Example"), 1600, "로그인 - Example")).toBe(false);
  });
  it.each(["Sign in to your account", "Log in to Example", "로그인하기", "Sign in", "Example | Log in"])(
    "a long page titled \"%s\" with a real sign-in form is a sign-in page", (title) => {
      const form = `<form><input name="user"><input type="password" name="pass"><button>Go</button></form>`;
      const html = `<html><head><title>${title}</title></head><body><h1>${title}</h1>${long(125)}${form}</body></html>`;
      expect(isLoginPage("https://example.com/account", html, 5000, title)).toBe(true);
    });
  it("\"Sign into\" and \"Login toolkit\" are not sign-in titles", () => {
    const form = `<form><input name="user"><input type="password" name="pass"></form>`;
    const html = `<html><head><title>Login toolkit</title></head><body>${long(125)}${form}</body></html>`;
    expect(isLoginPage("https://example.com/kit", html, 5000, "Login toolkit")).toBe(false);
  });
  it("a sidebar id/password box on a 1250-character page is not a sign-in page", () => {
    const box = `<div class="sidebar"><form><input name="id"><input type="password" name="pw"><input type="checkbox" name="keep"></form></div>`;
    expect(isLoginPage("https://example.com/post/3", `<html><body>${long(32)}${box}</body></html>`, 1250, "Weekly notes")).toBe(false);
    expect(isLoginPage("https://example.com/post/3", `<html><body><p>short</p>${box}</body></html>`, 300, "Weekly notes")).toBe(false);   // chrome only: not even when short
    expect(isLoginPage("https://example.com/post/3", `<html><body>${long(32)}${box.replace(' class="sidebar"', "")}</body></html>`, 1250, "Weekly notes")).toBe(true);
  });
  it("a blog post at /posts/404 saying \"…없습니다\" is not a soft 404", () => {
    expect(isNotFoundPage("https://example.com/posts/404", "주간 메모", "오늘은 특별한 일정이 없습니다. 내일 다시 정리합니다.")).toBe(false);
    expect(isNotFoundPage("https://example.com/posts/404", "주간 메모", "요청하신 페이지를 찾을 수 없습니다.")).toBe(true);
    expect(isNotFoundPage("https://example.com/posts/404", "주간 메모", "없는 페이지입니다.")).toBe(true);
  });
  it("an app shell titled \"Peugeot 404 review | Cars\" is not a soft 404; real not-found titles still are", () => {
    expect(isNotFoundPage("https://example.com/reviews/peugeot", "Peugeot 404 review | Cars", "Loading")).toBe(false);
    expect(isNotFoundPage("https://example.com/a", "Not found in stock? Try these", "x")).toBe(false);
    expect(isNotFoundPage("https://example.com/a", "404 | Example", "x")).toBe(true);
    expect(isNotFoundPage("https://example.com/a", "Example - Page not found", "x")).toBe(true);
    expect(isNotFoundPage("https://example.com/a", "페이지를 찾을 수 없습니다 - Example", "x")).toBe(true);
    expect(isNotFoundPage("https://example.com/a", "Error 404 - Example", "x")).toBe(true);
  });
});
