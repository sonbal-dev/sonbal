// The admin pages as pure functions: what the lock page says about browser control and the admin page (B2 Task 10, 9.4).
import { describe, expect, it } from "vitest";
import { locksPage } from "../../src/admin/pages.js";

const LINE = "Browser control tools can open this page; turn on browser.block_admin to stop them.";

describe("admin: the locks page and browser.block_admin", () => {
  it("shows the line while browser.block_admin is off, and not when it is on", () => {
    const off = locksPage("en", [], "n", { blockAdmin: false });
    expect(off).toContain(LINE);
    // It sits in the panel that says the config tool and the chat cannot change locks.
    expect(off.indexOf("cannot be changed through the config tool or the chat")).toBeLessThan(off.indexOf(LINE));
    expect(off.indexOf(LINE)).toBeLessThan(off.indexOf('<div id="lk"'));
    expect(locksPage("en", [], "n", { blockAdmin: true })).not.toContain(LINE);
  });

  it("says it in Korean too", () => {
    const ko = locksPage("ko", [], "n", { blockAdmin: false });
    expect(ko).toContain("browser.block_admin");
    expect(ko).not.toContain(LINE);
    expect(locksPage("ko", [], "n", { blockAdmin: true })).not.toContain("browser.block_admin");
  });
});
