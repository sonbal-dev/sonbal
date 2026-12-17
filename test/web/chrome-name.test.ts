import { describe, expect, it } from "vitest";
import { htmlToMarkdown } from "../../src/web/convert/html.js";
import { isChromeName } from "../../src/web/chrome-name.js";
import { isLoginPage } from "../../src/web/detect.js";
import { renderNeed } from "../../src/web/render-need.js";

const para = (n: number): string => Array.from({ length: n }, (_, i) => `<p>The body of this page has ordinary sentences in it, number ${i}, long enough to count as text.</p>`).join("");
const read = (html: string) => htmlToMarkdown(html, { baseUrl: "https://example.com/", mode: "article" });

describe("isChromeName", () => {
  it.each(["header", "gnb", "lnb", "snb", "sidebar", "side-bar", "header-wrap", "gnb_area", "sidebar-left", "site-header", "left_sidebar", "Header", "content sidebar"])("%s is chrome", (n) => {
    expect(isChromeName(n)).toBe(true);
  });
  it.each(["with_lnb", "has-sidebar", "no-sidebar", "fixed-header-layout", "sticky-header", "show-gnb", "headline", "inside", "side", "content", "page-header-image", ""])("%s is not", (n) => {
    expect(isChromeName(n)).toBe(false);
  });
});

describe("body text outside the page's chrome", () => {
  it("an article in a div named with_lnb or has-sidebar (no main, article or h1) is not menus only", () => {
    for (const cls of ["with_lnb", "has-sidebar", "fixed-header-layout"]) {
      const r = read(`<html><body><div class="${cls}">${para(8)}</div></body></html>`);
      expect(r.bodyChars).toBeGreaterThan(500);
      expect(renderNeed({ visibleChars: r.visibleChars, bodyChars: r.bodyChars, text: r.text, botCheck: false, login: false, loginHost: false }).needed).toBe(false);
    }
  });
  it("a real sidebar and header by class are still left out", () => {
    const r = read(`<html><body><div class="site-header">${"menu ".repeat(40)}</div><div class="content">${para(8)}</div><div id="sidebar">${"links ".repeat(40)}</div></body></html>`);
    expect(r.bodyText).not.toContain("menu");
    expect(r.bodyText).not.toContain("links");
    expect(r.bodyText).toContain("ordinary sentences");
  });
  it("a named container holding more than half of the page's text is never stripped", () => {
    const r = read(`<html><body><div class="sidebar-wrap">${para(8)}</div><div class="content"><p>short footer line</p></div></body></html>`);
    expect(r.bodyText).toContain("ordinary sentences");
    expect(r.bodyChars).toBeGreaterThan(500);
  });
});

describe("a sign-in login box under a body class", () => {
  it("a body class like no-sidebar does not disable the title rule", () => {
    const html = `<html><body class="no-sidebar has-header-image"><div class="page">${para(60)}<form><input name="id"><input type="password" name="pw"></form></div></body></html>`;
    expect(isLoginPage("https://example.com/p", html, 5000, "로그인 - Site")).toBe(true);
  });
  it("a login box in a div named header-wrap still does not count", () => {
    const html = `<html><body class="no-sidebar"><div class="header-wrap"><form><input name="id"><input type="password" name="pw"></form></div>${para(60)}</body></html>`;
    expect(isLoginPage("https://example.com/p", html, 5000, "로그인 - Site")).toBe(false);
  });
});
