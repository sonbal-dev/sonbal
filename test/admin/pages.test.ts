// The admin pages as pure functions: what the lock page says about browser control and the admin page (B2 Task 10, 9.4).
import { describe, expect, it } from "vitest";
import { single } from "../../src/admin/pages.js";
import { locksPage } from "../../src/admin/ui/settings.js";
import { frameOf, shell } from "../helpers/frame.js";

const LINE = "The AI can open this page in the browser and undo a lock.";

describe("admin: the locks page and browser.block_admin", () => {
  it("shows the line while browser.block_admin is off, and not when it is on", () => {
    const off = locksPage(frameOf("en"), shell, [], { blockAdmin: false });
    expect(off).toContain(LINE);
    // It follows the words that only this page can undo a lock.
    expect(off.indexOf("only here")).toBeLessThan(off.indexOf(LINE));
    expect(off.indexOf(LINE)).toBeLessThan(off.indexOf('<div id="lk"'));
    expect(locksPage(frameOf("en"), shell, [], { blockAdmin: true })).not.toContain(LINE);
  });

  it("says it in Korean too", () => {
    const ko = locksPage(frameOf("ko"), shell, [], { blockAdmin: false });
    expect(ko).toContain("AI가 브라우저로 이 화면을 열어 잠금을 풀 수도 있습니다");
    expect(ko).toMatch(/<a href="\/allow">AI에게 허용할 일 열기<\/a>/);
    expect(ko).not.toContain("browser.block_admin");   // where to change it, not the setting's name
    expect(locksPage(frameOf("ko"), shell, [], { blockAdmin: true })).not.toContain('href="/allow">AI에게 허용할 일 열기');
  });
});

it("a count of one is singular in English", () => {
  expect(single("the hub's own browser · 1 tabs")).toBe("the hub's own browser · 1 tab");
  expect(single("11 tabs, 1 calls a minute, 규칙 1개")).toBe("11 tabs, 1 call a minute, 규칙 1개");
});
