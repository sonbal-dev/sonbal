import { describe, expect, it } from "vitest";
import { findBrowser, kindOf } from "../../../src/web/browser/find.js";

const only = (...present: string[]) => (p: string): boolean => present.includes(p);
const WIN_ENV = { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" };
const WIN_CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const WIN_CHROME_LOCAL = "C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe";
const WIN_EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

describe("findBrowser", () => {
  it("Windows: Chrome in Program Files comes before Edge", () => {
    expect(findBrowser({ platform: "win32", env: WIN_ENV, exists: only(WIN_EDGE, WIN_CHROME) })).toEqual({ path: WIN_CHROME, kind: "chrome" });
  });

  it("Windows: a per-user Chrome in LocalAppData is found, still before Edge", () => {
    expect(findBrowser({ platform: "win32", env: WIN_ENV, exists: only(WIN_EDGE, WIN_CHROME_LOCAL) })).toEqual({ path: WIN_CHROME_LOCAL, kind: "chrome" });
  });

  it("Windows: Edge when no Chrome is installed", () => {
    expect(findBrowser({ platform: "win32", env: WIN_ENV, exists: only(WIN_EDGE) })).toEqual({ path: WIN_EDGE, kind: "edge" });
  });

  it("kind: only a browser of that kind (the user's own browser of a paired extension)", () => {
    expect(findBrowser({ platform: "win32", env: WIN_ENV, exists: only(WIN_EDGE, WIN_CHROME), kind: "edge" })).toEqual({ path: WIN_EDGE, kind: "edge" });
    expect(findBrowser({ platform: "win32", env: WIN_ENV, exists: only(WIN_EDGE), kind: "chrome" })).toBeUndefined();
    expect(findBrowser({ platform: "linux", env: { PATH: "/usr/bin" }, exists: only("/usr/bin/google-chrome", "/usr/bin/chromium"), kind: "chromium" }))
      .toEqual({ path: "/usr/bin/chromium", kind: "chromium" });
  });

  it("Windows: default folders when the environment lacks them", () => {
    expect(findBrowser({ platform: "win32", env: {}, exists: only(WIN_CHROME) })?.path).toBe(WIN_CHROME);
  });

  it("macOS: Chrome in /Applications, then Edge", () => {
    const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const edge = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
    expect(findBrowser({ platform: "darwin", exists: only(edge, chrome) })).toEqual({ path: chrome, kind: "chrome" });
    expect(findBrowser({ platform: "darwin", exists: only(edge) })).toEqual({ path: edge, kind: "edge" });
  });

  it("Linux: google-chrome, chromium, microsoft-edge on PATH, in that order", () => {
    const env = { PATH: "/usr/local/bin:/usr/bin" };
    expect(findBrowser({ platform: "linux", env, exists: only("/usr/bin/chromium", "/usr/bin/google-chrome") })).toEqual({ path: "/usr/bin/google-chrome", kind: "chrome" });
    expect(findBrowser({ platform: "linux", env, exists: only("/usr/bin/microsoft-edge", "/usr/bin/chromium") })).toEqual({ path: "/usr/bin/chromium", kind: "chromium" });
    expect(findBrowser({ platform: "linux", env, exists: only("/usr/local/bin/microsoft-edge") })).toEqual({ path: "/usr/local/bin/microsoft-edge", kind: "edge" });
    expect(findBrowser({ platform: "linux", env, exists: only("/opt/chrome") })).toBeUndefined();
  });

  it("configPath wins over every installed browser, and a missing one finds nothing", () => {
    const mine = "D:\\Portable\\Chromium\\chrome.exe";
    expect(findBrowser({ platform: "win32", env: WIN_ENV, exists: only(WIN_CHROME, mine), configPath: mine })).toEqual({ path: mine, kind: "chromium" });
    expect(findBrowser({ platform: "win32", env: WIN_ENV, exists: only(WIN_CHROME), configPath: mine })).toBeUndefined();
  });

  it("nothing installed: undefined", () => {
    expect(findBrowser({ platform: "win32", env: WIN_ENV, exists: () => false })).toBeUndefined();
  });

  it("kindOf names the browser from its path", () => {
    expect(kindOf("/usr/bin/microsoft-edge-stable")).toBe("edge");
    expect(kindOf("C:\\Apps\\chromium\\chrome.exe")).toBe("chromium");
    expect(kindOf("/opt/google/chrome/chrome")).toBe("chrome");
  });
});
