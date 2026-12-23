import { describe, expect, it } from "vitest";
import { hasScreen, onThisComputer, SCREEN_ENV } from "../../src/core/screen.js";

describe("hasScreen", () => {
  it("Windows and macOS have one; Linux only with a display", () => {
    expect(hasScreen({}, "win32")).toBe(true);
    expect(hasScreen({}, "darwin")).toBe(true);
    expect(hasScreen({}, "linux")).toBe(false);
    expect(hasScreen({ DISPLAY: ":0" }, "linux")).toBe(true);
    expect(hasScreen({ WAYLAND_DISPLAY: "wayland-0" }, "linux")).toBe(true);
  });
  it("none says there is none", () => {
    expect(hasScreen({ [SCREEN_ENV]: "none", DISPLAY: ":0" }, "linux")).toBe(false);
    expect(hasScreen({ [SCREEN_ENV]: "none" }, "win32")).toBe(false);
  });
});

it("onThisComputer: local, cli and the admin page; not an app or an attached PC", () => {
  expect(["local", "cli", "admin", "remote", "attached"].map(onThisComputer)).toEqual([true, true, true, false, false]);
});
