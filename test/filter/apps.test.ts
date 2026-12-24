import { describe, expect, it } from "vitest";
import { appOf, onApp, plainApps } from "../../src/filter/apps.js";

describe("which app a call came from", () => {
  it("a connected app by its registered name, without the id that changes", () => {
    const remote = (client: string): string => appOf({ client, route: "remote" });
    expect(remote("Muse (Meta AI) (7FxsAbc_12)")).toBe("Muse (Meta AI)");
    expect(remote("Claude (https://claude.ai/oauth/mcp-oauth-client-metadata)")).toBe("Claude");
    expect(remote("Claude (https://claude.ai/oauth/mcp-oa")).toBe("Claude");   // a label cut short
    expect(remote("Pickle (personal)")).toBe("Pickle");
    expect(remote("7FxsAbc_12")).toBe("7FxsAbc_12");
  });
  it("every program of an attached PC is that PC", () => {
    expect(appOf({ client: "claude-code via Main", route: "attached", pc: "Main" })).toBe("Main");
    expect(appOf({ client: "local|claude-code", route: "attached", pc: "Main (home)" })).toBe("Main (home)");
    expect(appOf({ client: "claude-code via Main", route: "attached" })).toBe("Main");
  });
  it("an app that drives a PC's browser through the hub is that app, not the PC", () => {
    expect(appOf({ client: "hub:Muse (Meta AI) (7Fxs)", route: "attached", pc: "Main" })).toBe("Muse (Meta AI)");
    expect(appOf({ client: "hub:claude-code via Laptop", route: "attached", pc: "Main" })).toBe("Laptop");
    // What a hub really sends for its app's browser calls: the app's key, with its route.
    expect(appOf({ client: "hub:remote|Claude (https://claude.ai/oauth/x)", route: "local" })).toBe("Claude");
    expect(appOf({ client: "hub:remote|Pickle (personal)", route: "attached", pc: "Main" })).toBe("Pickle");
    expect(appOf({ client: "hub:attached|claude-code via Laptop", route: "local" })).toBe("Laptop");
  });
  it("on a PC without a hub a program is itself", () => {
    expect([appOf({ client: "claude-code", route: "local" }), appOf({ client: "local|claude-code", route: "local" })]).toEqual(["claude-code", "claude-code"]);
  });
  it("a list: names only for those, !name all but that one, none for all", () => {
    expect([onApp(undefined, "Main"), onApp([], "Main"), onApp(["*"], "Main")]).toEqual([true, true, true]);
    expect([onApp(["main"], "Main"), onApp(["Main"], "Muse")]).toEqual([true, false]);
    expect([onApp(["!Muse"], "Muse"), onApp(["!Muse"], "Main"), onApp(["!*"], "Main")]).toEqual([false, true, false]);
  });
});

describe("a list from before 0.1.21", () => {
  it("means the same app by its name with a route before it, and shows it once", () => {
    expect([onApp(["remote|Claude"], "Claude"), onApp(["!remote|Claude"], "Claude"), onApp(["remote|Claude"], "Pickle")]).toEqual([true, false, false]);
    expect(plainApps(["Claude", "remote|Claude", "!remote|Pickle", "*"])).toEqual(["Claude", "!Pickle", "*"]);
  });
});
