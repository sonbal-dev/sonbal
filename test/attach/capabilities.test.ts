import { describe, expect, it } from "vitest";
import { pcCapabilities, PC_CAPABILITIES } from "../../src/attach/attach.js";

// A config of its own per call: the disk lookup is kept per config (browserAvailable), and each test finds differently.
const fresh = (browserControl = true) => ({ get: () => ({ web: { browser: { path: "" } }, hub: { browser_control: browserControl } }) }) as never;
const clock = { now: () => 0 } as never;
const none = () => undefined;
const found = () => ({ path: "/opt/chrome", kind: "chrome" as const });
const gate = {} as never;

describe("pcCapabilities: browser.control", () => {
  it("is absent without a gate, even with a paired extension or a browser", () => {
    const core = { config: fresh(), clock, extension: { paired: () => true } };
    expect(pcCapabilities(core, found)).not.toContain("browser.control");
  });
  it("is present with a gate and a paired extension, with browser.own", () => {
    const core = { config: fresh(), clock, control: gate, extension: { paired: () => true } };
    const list = pcCapabilities(core, none);
    expect(list).toContain("browser.control");
    expect(list).toContain("browser.own");
  });
  it("is present with a gate and a found browser, without browser.own", () => {
    const core = { config: fresh(), clock, control: gate, extension: { paired: () => false } };
    const list = pcCapabilities(core, found);
    expect(list).toContain("browser.control");
    expect(list).not.toContain("browser.own");
    expect(list).toEqual(expect.arrayContaining([...PC_CAPABILITIES, "web.fetch", "browser.read", "browser.open"]));
  });
  it("is absent when the PC's hub.browser_control is false, with a gate and a browser (M9)", () => {
    const core = { config: fresh(false), clock, control: gate, extension: { paired: () => true } };
    const list = pcCapabilities(core, found);
    expect(list).not.toContain("browser.control");
    // Reading pages for the hub is another job: it stays.
    expect(list).toEqual(expect.arrayContaining(["browser.read", "browser.open"]));
  });
  it("is absent with a gate but no extension and no browser", () => {
    const core = { config: fresh(), clock, control: gate, extension: { paired: () => false } };
    expect(pcCapabilities(core, none)).not.toContain("browser.control");
  });
});
