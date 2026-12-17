import { beforeEach, describe, expect, it } from "vitest";
import { CdpError, METHOD_NOT_FOUND, type ClientState } from "../../../src/web/control/cdp.js";
import { SonbalError } from "../../../src/core/types.js";
import { browserLevel, DEFAULT_CONTEXT_ID, tabAppeared, type BrowserScope, type PermissionGrant } from "../../../src/web/control/emulate.js";
import type { AttachResult } from "../../../src/web/extension/protocol.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import type { TabInfo } from "../../../src/web/extension/protocol.js";

class FakeClient implements ClientState {
  id = "c1";
  discover = false;
  autoAttach = false;
  roots = new Map<number, string>();
  /** Everything sent to the client, in order: events as their method, replies are added by `call`. */
  log: string[] = [];
  messages: { method: string; params: Record<string, unknown> }[] = [];
  send(m: unknown): void {
    const e = m as { method: string; params: Record<string, unknown> };
    this.messages.push(e);
    this.log.push(e.method);
  }
}

let backend: FakeBackend;
let ownedTabs: TabInfo[];
let client: FakeClient;
let scope: BrowserScope;
let unemulated: Map<string, number>;
let reports: [string, unknown][];
let grantList: PermissionGrant[];

beforeEach(() => {
  backend = new FakeBackend();
  // 1 and 2 are the session's; 3 is the user's own tab; 4 is a session tab that cannot be attached (chrome://).
  ownedTabs = [tabOf(1, { url: "https://a.test/" }), tabOf(2), tabOf(4, { url: "chrome://settings", attachable: false })];
  backend.tabList = [...ownedTabs, tabOf(3, { url: "https://user.test/" })];
  backend.tabList = [...ownedTabs, tabOf(3, { url: "https://user.test/", windowId: 2 })];
  backend.windows.set(1, { windowId: 1, left: 10, top: 20, width: 800, height: 600, state: "normal", focused: false });
  backend.windows.set(2, { windowId: 2, left: 0, top: 0, width: 1000, height: 700, state: "normal", focused: true });
  reports = [];
  grantList = [];
  client = new FakeClient();
  unemulated = new Map();
  scope = {
    backend,
    owned: () => ownedTabs.map((t) => ({ ...t })),
    owns: (id) => ownedTabs.some((t) => t.tabId === id),
    openTab: async (url) => {
      const t = await backend.createTab({ url });
      ownedTabs.push(t);
      return t;
    },
    tabSession: (clientId, tabId) => `S-${clientId}-${tabId}`,
    unemulated,
    report: (kind, detail) => { reports.push([kind, detail]); },
    grants: { record: (g) => { grantList.push(g); }, list: () => [...grantList], clear: () => { grantList.length = 0; } },
    sessionWindows: () => [1],
  };
});

const call = (method: string, params: Record<string, unknown> = {}) => browserLevel(scope, client, method, params);
const rejection = async (p: Promise<unknown>): Promise<CdpError> => {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(CdpError); return e as CdpError; }
  throw new Error("expected a CdpError");
};

describe("browser-level emulation", () => {
  it("getTargets lists only the session's attachable tabs", async () => {
    const r = await call("Target.getTargets") as { targetInfos: { targetId: string; type: string }[] };
    expect(r.targetInfos.map((t) => t.targetId)).toEqual(["T1", "T2"]);
    expect(r.targetInfos.every((t) => t.type === "page")).toBe(true);
  });

  it("setDiscoverTargets replays targetCreated for the owned attachable tabs", async () => {
    await call("Target.setDiscoverTargets", { discover: true });
    expect(client.discover).toBe(true);
    expect(client.log).toEqual(["Target.targetCreated", "Target.targetCreated"]);
  });

  it("getTargetInfo answers the browser target without an id and a tab's info with one", async () => {
    const b = await call("Target.getTargetInfo") as { targetInfo: { type: string } };
    expect(b.targetInfo.type).toBe("browser");
    const t = await call("Target.getTargetInfo", { targetId: "T1" }) as { targetInfo: { targetId: string; url: string; attached: boolean } };
    expect(t.targetInfo).toMatchObject({ targetId: "T1", url: "https://a.test/", attached: false });
    expect((await rejection(call("Target.getTargetInfo", { targetId: "T3" }))).code).toBe(-32602);
  });

  it("attachToTarget sends attachedToTarget before its reply", async () => {
    const order: string[] = [];
    client.send = (m) => { order.push((m as { method: string }).method); };
    const p = call("Target.attachToTarget", { targetId: "T1", flatten: true });
    const r = await p as { sessionId: string };
    order.push("reply");
    expect(order).toEqual(["Target.attachedToTarget", "reply"]);
    expect(r.sessionId).toBe("S-c1-1");
    expect(client.roots.get(1)).toBe("S-c1-1");
    expect(backend.calls).toContain("attach(1)");
  });

  it("attachToTarget refuses a non-flatten session", async () => {
    expect((await rejection(call("Target.attachToTarget", { targetId: "T1", flatten: false }))).code).toBe(-32602);
  });

  it("attachToTarget refuses an owned tab that cannot be attached", async () => {
    const e = await rejection(call("Target.attachToTarget", { targetId: "T4" }));
    expect(e.code).toBe(-32000);
    expect(e.data?.cause).toBe("unattachable");
    expect(backend.calls).toEqual([]);
  });

  it("setAutoAttach attaches the owned tabs now", async () => {
    await call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    expect(client.autoAttach).toBe(true);
    expect(client.messages.filter((m) => m.method === "Target.attachedToTarget").map((m) => m.params.sessionId)).toEqual(["S-c1-1", "S-c1-2"]);
    expect([...client.roots.keys()]).toEqual([1, 2]);
  });

  it("every TargetInfo names the browser context (Playwright's connectOverCDP asserts it on attachedToTarget)", async () => {
    client.discover = true;
    await call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    await call("Target.createTarget", { url: "https://new.test/" });
    const infos = client.messages.filter((m) => m.method === "Target.attachedToTarget" || m.method === "Target.targetCreated").map((m) => m.params.targetInfo);
    expect(infos.length).toBeGreaterThanOrEqual(3);
    for (const i of infos) expect(i).toMatchObject({ type: "page", browserContextId: DEFAULT_CONTEXT_ID });
    const listed = await call("Target.getTargets") as { targetInfos: { browserContextId?: string }[] };
    expect(listed.targetInfos.length).toBeGreaterThan(0);
    for (const i of listed.targetInfos) expect(i.browserContextId).toBe(DEFAULT_CONTEXT_ID);
    expect(await call("Target.getBrowserContexts")).toEqual({ browserContextIds: [] });
  });

  it("createTarget answers after attachedToTarget when browser-level auto-attach is on", async () => {
    client.discover = true;
    client.autoAttach = true;
    const order: string[] = [];
    client.send = (m) => { order.push((m as { method: string }).method); };
    const r = await call("Target.createTarget", { url: "https://new.test/" }) as { targetId: string };
    order.push("reply");
    expect(order).toEqual(["Target.targetCreated", "Target.attachedToTarget", "reply"]);
    expect(r.targetId).toBe("T100");
    expect(backend.calls).toEqual(['createTab({"url":"https://new.test/"})']);
  });

  it("createTarget without auto-attach only announces the target (when discovering) and answers", async () => {
    const r = await call("Target.createTarget", { url: "" }) as { targetId: string };
    expect(r.targetId).toBe("T100");
    expect(client.log).toEqual([]);
    expect(backend.calls[0]).toBe('createTab({"url":"about:blank"})');
  });

  it("detachFromTarget drops the root and tells the client", async () => {
    await call("Target.attachToTarget", { targetId: "T1" });
    client.messages.length = 0;
    expect(await call("Target.detachFromTarget", { sessionId: "S-c1-1" })).toEqual({});
    expect(client.roots.size).toBe(0);
    expect(client.messages).toEqual([{ method: "Target.detachedFromTarget", params: { sessionId: "S-c1-1", targetId: "T1" } }]);
    expect((await rejection(call("Target.detachFromTarget", { sessionId: "nope" }))).code).toBe(-32001);
  });

  it("closeTarget closes an owned tab", async () => {
    expect(await call("Target.closeTarget", { targetId: "T2" })).toEqual({ success: true });
    expect(backend.calls).toEqual(["closeTab(2)"]);
  });

  it("activateTarget on an owned tab makes it the active tab only: no window is touched", async () => {
    expect(await call("Target.activateTarget", { targetId: "T2" })).toEqual({});
    expect(backend.calls).toEqual(['updateTab(2, {"active":true})']);
  });

  describe("a target the session does not own (a user's tab) is refused and never reaches the backend", () => {
    for (const method of ["Target.attachToTarget", "Target.closeTarget", "Target.activateTarget"]) {
      it(method, async () => {
        const e = await rejection(call(method, { targetId: "T3", flatten: true }));
        expect(e.code).toBe(-32602);
        expect(e.message).toBe("No target with given id found");
        expect(e.data?.cause).toBe("tab_not_owned");
        expect(backend.calls).toEqual([]);
        expect(client.messages).toEqual([]);
        expect(client.roots.size).toBe(0);
      });
    }
    it("an id nobody has is refused the same way", async () => {
      const e = await rejection(call("Target.closeTarget", { targetId: "nope" }));
      expect(e.message).toBe("No target with given id found");
      expect(backend.calls).toEqual([]);
    });
  });

  it("getBrowserContexts answers an empty list", async () => {
    expect(await call("Target.getBrowserContexts")).toEqual({ browserContextIds: [] });
  });

  it("Browser.getVersion uses the gate's version mapping", async () => {
    expect(await call("Browser.getVersion")).toEqual({
      protocolVersion: "1.3", product: "Chrome/157.0.7000.12", revision: "@0", userAgent: "FakeAgent/1", jsVersion: "",
    });
  });

  it("Browser.close answers {} and the backend sees nothing", async () => {
    expect(await call("Browser.close")).toEqual({});
    expect(backend.calls).toEqual([]);
  });

  it("setDownloadBehavior answers {} without touching the backend", async () => {
    expect(await call("Browser.setDownloadBehavior", { behavior: "deny" })).toEqual({});
    expect(backend.calls).toEqual([]);
  });

  describe("permissions", () => {
    it("grant then reset restores the user's own value", async () => {
      backend.permissionValues.set("https://a.test|notifications", "block");
      await call("Browser.grantPermissions", { origin: "https://a.test", permissions: ["notifications", "geolocation"] });
      expect(grantList).toEqual([
        { origin: "https://a.test", permission: "notifications", previous: "block" },
        { origin: "https://a.test", permission: "geolocation", previous: "ask" },
      ]);
      expect(backend.permissionValues.get("https://a.test|notifications")).toBe("allow");
      await call("Browser.resetPermissions");
      expect(backend.permissionValues.get("https://a.test|notifications")).toBe("block");
      expect(backend.permissionValues.get("https://a.test|geolocation") ?? "ask").toBe("ask");
      expect(grantList).toEqual([]);
    });

    it("I2: a reset takes Sonbal's rule away (default), so no extension-controlled rule is left, also where the user had allow", async () => {
      backend.permissionValues.set("https://a.test|notifications", "allow");
      await call("Browser.grantPermissions", { origin: "https://a.test", permissions: ["notifications", "geolocation"] });
      expect(backend.sonbalRules()).toEqual(["https://a.test|notifications", "https://a.test|geolocation"]);
      await call("Browser.resetPermissions");
      expect(backend.calls.filter((c) => c.startsWith("setPermissions")).slice(-2)).toEqual([
        "setPermissions(https://a.test, notifications, default)", "setPermissions(https://a.test, geolocation, default)",
      ]);
      expect(backend.sonbalRules()).toEqual([]);
      expect(backend.permissionValues.get("https://a.test|notifications")).toBe("allow");
      expect(backend.permissionValues.has("https://a.test|geolocation")).toBe(false);
    });

    it("a second grant keeps the first previous value", async () => {
      backend.permissionValues.set("https://a.test|notifications", "block");
      await call("Browser.grantPermissions", { origin: "https://a.test", permissions: ["notifications"] });
      await call("Browser.grantPermissions", { origin: "https://a.test", permissions: ["notifications"] });
      expect(grantList).toEqual([{ origin: "https://a.test", permission: "notifications", previous: "block" }]);
    });

    it("a grant without an origin covers each owned tab's origin and no other", async () => {
      ownedTabs.push(tabOf(5, { url: "https://b.test:8080/x" }));
      await call("Browser.grantPermissions", { permissions: ["geolocation"] });
      const set = backend.calls.filter((c) => c.startsWith("setPermissions"));
      expect(set).toEqual(["setPermissions(https://a.test, geolocation, allow)", "setPermissions(https://b.test:8080, geolocation, allow)"]);
      expect(backend.calls.join("\n")).not.toContain("user.test");
    });

    it("a grant before the first navigation is recorded and restored (an origin no owned tab is on yet)", async () => {
      backend.permissionValues.set("https://later.test|geolocation", "block");
      await call("Browser.grantPermissions", { origin: "https://later.test", permissions: ["geolocation"] });
      expect(grantList).toEqual([{ origin: "https://later.test", permission: "geolocation", previous: "block" }]);
      expect(backend.permissionValues.get("https://later.test|geolocation")).toBe("allow");
      await call("Browser.resetPermissions");
      expect(backend.permissionValues.get("https://later.test|geolocation")).toBe("block");
      expect(grantList).toEqual([]);
    });

    it("a grant for a non-web origin is refused and touches nothing", async () => {
      for (const origin of ["chrome://settings", "file:///C:/", "chrome-extension://abc", "not a url"]) {
        expect((await rejection(call("Browser.grantPermissions", { origin, permissions: ["geolocation"] }))).code).toBe(-32602);
      }
      expect(backend.calls).toEqual([]);
      expect(grantList).toEqual([]);
    });

    it("a reset with nothing granted touches nothing", async () => {
      expect(await call("Browser.resetPermissions")).toEqual({});
      expect(backend.calls).toEqual([]);
    });
  });

  it("getWindowForTarget answers the session window's id and bounds", async () => {
    expect(await call("Browser.getWindowForTarget", { targetId: "T1" })).toEqual({
      windowId: 1, bounds: { left: 10, top: 20, width: 800, height: 600, windowState: "normal" },
    });
    expect((await call("Browser.getWindowForTarget") as { windowId: number }).windowId).toBe(1);
    expect((await rejection(call("Browser.getWindowForTarget", { targetId: "T3" }))).data?.cause).toBe("tab_not_owned");
  });

  describe("windows", () => {
    it("getWindowBounds and setWindowBounds work on a session window", async () => {
      expect(await call("Browser.getWindowBounds", { windowId: 1 })).toEqual({ bounds: { left: 10, top: 20, width: 800, height: 600, windowState: "normal" } });
      expect(await call("Browser.setWindowBounds", { windowId: 1, bounds: { width: 900, height: 700 } })).toEqual({});
      expect(backend.calls.at(-1)).toBe('updateWindow(1, {"width":900,"height":700})');
      ownedTabs.length = 0;
      expect((await rejection(call("Browser.getWindowBounds", { windowId: 1 }))).code).toBe(-32602);
    });

    it("a taken tab's window is read-only", async () => {
      ownedTabs.push(tabOf(5, { windowId: 2, url: "https://taken.test/" }));
      expect(await call("Browser.getWindowForTarget", { targetId: "T5" })).toMatchObject({ windowId: 2 });
      expect(await call("Browser.getWindowBounds", { windowId: 2 })).toMatchObject({ bounds: { width: 1000 } });
      backend.calls.length = 0;
      const e = await rejection(call("Browser.setWindowBounds", { windowId: 2, bounds: { width: 500 } }));
      expect(e.code).toBe(-32000);
      expect(e.message).toBe("the window is the user's");
      expect(backend.calls.filter((c) => c.startsWith("updateWindow"))).toEqual([]);
    });

    it("a window no owned tab is in is refused", async () => {
      expect((await rejection(call("Browser.setWindowBounds", { windowId: 3, bounds: { width: 500 } }))).code).toBe(-32602);
    });

    it("sends nothing to a minimized window and reports it", async () => {
      backend.windows.set(1, { windowId: 1, left: 0, top: 0, width: 800, height: 600, state: "minimized", focused: false });
      expect(await call("Browser.setWindowBounds", { windowId: 1, bounds: { width: 900, windowState: "normal" } })).toEqual({});
      expect(backend.calls.filter((c) => c.startsWith("updateWindow"))).toEqual([]);
      expect(reports).toEqual([["window.minimized_untouched", { windowId: 1 }]]);
    });

    it("sends the state of a normal window", async () => {
      await call("Browser.setWindowBounds", { windowId: 1, bounds: { windowState: "normal" } });
      expect(backend.calls.at(-1)).toBe('updateWindow(1, {"state":"normal"})');
    });
  });

  it("Storage.getCookies maps to Network.getAllCookies on an owned tab", async () => {
    backend.answer("Network.getAllCookies", () => ({ cookies: [{ name: "a" }] }));
    expect(await call("Storage.getCookies")).toEqual({ cookies: [{ name: "a" }] });
    expect(backend.sent.map((s) => [s.tabId, s.sessionId, s.method])).toEqual([[1, undefined, "Network.getAllCookies"]]);
  });

  it("Storage.setCookies maps to Network.setCookies", async () => {
    await call("Storage.setCookies", { cookies: [{ name: "a", value: "b" }] });
    expect(backend.sent.map((s) => [s.method, s.params])).toEqual([["Network.setCookies", { cookies: [{ name: "a", value: "b" }] }]]);
  });

  it("Storage.clearCookies deletes only the cookies of the owned tabs' registrable domains", async () => {
    ownedTabs.push(tabOf(5, { url: "https://www.shop.co.uk/" }));
    const cookie = (name: string, domain: string) => ({ name, domain, path: "/" });
    backend.answer("Network.getAllCookies", () => ({
      cookies: [cookie("a", ".a.test"), cookie("b", "sub.a.test"), cookie("c", ".user.test"), cookie("d", "other.test"), cookie("e", ".shop.co.uk"), cookie("f", ".evil-a.test")],
    }));
    expect(await call("Storage.clearCookies")).toEqual({});
    expect(backend.sent.map((s) => s.method)).not.toContain("Network.clearBrowserCookies");
    expect(backend.sent.filter((s) => s.method === "Network.deleteCookies").map((s) => s.params)).toEqual([
      { name: "a", domain: ".a.test", path: "/" }, { name: "b", domain: "sub.a.test", path: "/" }, { name: "e", domain: ".shop.co.uk", path: "/" },
    ]);
    expect(reports).toEqual([["cookies.cleared", { count: 3 }]]);
  });

  it("Storage.clearCookies with no cookie of the owned sites deletes nothing", async () => {
    backend.answer("Network.getAllCookies", () => ({ cookies: [{ name: "c", domain: ".user.test", path: "/" }] }));
    await call("Storage.clearCookies");
    expect(backend.sent.map((s) => s.method)).toEqual(["Network.getAllCookies"]);
    expect(reports).toEqual([["cookies.cleared", { count: 0 }]]);
  });

  it("Storage.* without an owned tab answers 'no tab is open in this session'", async () => {
    ownedTabs.length = 0;
    const e = await rejection(call("Storage.getCookies"));
    expect(e.code).toBe(-32000);
    expect(e.message).toBe("no tab is open in this session");
    expect(backend.calls).toEqual([]);
  });

  it("an unemulated browser-level method gets -32601 and is counted", async () => {
    const e = await rejection(call("Tracing.start"));
    expect(e.code).toBe(METHOD_NOT_FOUND);
    expect(e.message).toBe("'Tracing.start' wasn't found");
    await rejection(call("Tracing.start"));
    expect(unemulated.get("Tracing.start")).toBe(2);
    expect(backend.calls).toEqual([]);
  });
});

describe("attach failures", () => {
  const blocked: AttachResult = { targetId: "T1", blocked: {} };

  it("setAutoAttach skips a tab that fails, reports it, and applies the others", async () => {
    ownedTabs.push(tabOf(5));
    backend.attachAnswer = (id) => { if (id === 2) throw new SonbalError("unattachable", "Another debugger is already attached"); return { targetId: `T${id}`, armed: true }; };
    expect(await call("Target.setAutoAttach", { autoAttach: true, flatten: true })).toEqual({});
    expect([...client.roots.keys()]).toEqual([1, 5]);
    expect(reports).toEqual([["target.unattachable", { tabId: 2, cause: "unattachable" }]]);
  });

  it("a failure that is not a Sonbal error is reported as unattachable", async () => {
    backend.attachAnswer = () => { throw new Error("boom"); };
    expect(await call("Target.setAutoAttach", { autoAttach: true })).toEqual({});
    expect(client.roots.size).toBe(0);
    expect(reports.map((r) => r[0])).toEqual(["target.unattachable", "target.unattachable"]);
  });

  it("attachToTarget answers blocked_by_dialog for a tab with a dialog open", async () => {
    backend.attachAnswer = () => blocked;
    const e = await rejection(call("Target.attachToTarget", { targetId: "T1" }));
    expect(e.code).toBe(-32000);
    expect(e.message).toBe("a dialog is open in this tab");
    expect(e.data?.cause).toBe("blocked_by_dialog");
    expect(client.roots.size).toBe(0);
    expect(client.messages).toEqual([]);
  });

  it("setAutoAttach skips a blocked tab and reports tab.blocked", async () => {
    backend.attachAnswer = (id) => (id === 1 ? blocked : { targetId: `T${id}`, armed: true });
    expect(await call("Target.setAutoAttach", { autoAttach: true })).toEqual({});
    expect([...client.roots.keys()]).toEqual([2]);
    expect(reports).toEqual([["tab.blocked", { tabId: 1 }]]);
  });

  it("tabAppeared skips a blocked tab and reports tab.blocked", async () => {
    client.autoAttach = true;
    backend.attachAnswer = () => blocked;
    await tabAppeared(scope, client, ownedTabs[0]!);
    expect(client.roots.size).toBe(0);
    expect(reports).toEqual([["tab.blocked", { tabId: 1 }]]);
  });

  it("createTarget answers blocked_by_dialog when the new tab came up blocked", async () => {
    scope.openTab = async (url) => { const t = await backend.createTab({ url }); return { ...t, armed: { targetId: t.targetId!, blocked: {} } }; };
    const e = await rejection(call("Target.createTarget", { url: "https://x.test/" }));
    expect(e.data?.cause).toBe("blocked_by_dialog");
  });

  it("createTarget closes a tab that came up blocked by a dialog before it fails", async () => {
    scope.openTab = async (url) => { const t = await backend.createTab({ url }); return { ...t, armed: { targetId: t.targetId!, blocked: {} } }; };
    const e = await rejection(call("Target.createTarget", { url: "https://x.test/" }));
    expect(e.data?.cause).toBe("blocked_by_dialog");
    expect(backend.calls).toContain("closeTab(100)");
    expect(backend.tabList.some((t) => t.tabId === 100)).toBe(false);
  });

  it("createTarget under auto-attach closes the tab and fails when the attach fails", async () => {
    client.autoAttach = true;
    backend.attachAnswer = () => { throw new SonbalError("unattachable", "cannot attach"); };
    scope.openTab = async (url) => { const { armed: _a, ...t } = await backend.createTab({ url }); ownedTabs.push(t); return t; };
    const e = await rejection(call("Target.createTarget", { url: "https://x.test/" }));
    expect(e.data?.cause).toBe("unattachable");
    expect(backend.calls).toContain("closeTab(100)");
    expect(client.messages.filter((m) => m.method === "Target.attachedToTarget")).toEqual([]);
  });

  it("createTarget closes a tab that came up without a targetId and fails", async () => {
    scope.openTab = async (url) => { const t = await backend.createTab({ url }); const { targetId: _t, ...rest } = t; return rest; };
    const e = await rejection(call("Target.createTarget", { url: "https://x.test/" }));
    expect(e.code).toBe(-32000);
    expect(backend.calls).toContain("closeTab(100)");
  });

  it("createTarget under auto-attach closes a tab that cannot be attached and fails", async () => {
    client.autoAttach = true;
    scope.openTab = async (url) => { const t = await backend.createTab({ url }); t.attachable = false; return t; };
    const e = await rejection(call("Target.createTarget", { url: "chrome://settings" }));
    expect(e.code).toBe(-32000);
    expect(e.data?.cause).toBe("unattachable");
    expect(backend.calls).toContain("closeTab(100)");
    expect(client.messages).toEqual([]);
  });
});

describe("tabAppeared (the later half of auto-attach)", () => {
  it("announces and attaches a tab that joined the session, in that order", async () => {
    client.discover = true;
    client.autoAttach = true;
    const later = tabOf(7, { url: "https://later.test/" });
    ownedTabs.push(later);
    await tabAppeared(scope, client, later);
    expect(client.log).toEqual(["Target.targetCreated", "Target.attachedToTarget"]);
    expect(client.roots.get(7)).toBe("S-c1-7");
    expect(backend.calls).toEqual(["attach(7)"]);
  });

  it("does only what the client asked for", async () => {
    const later = tabOf(7);
    ownedTabs.push(later);
    await tabAppeared(scope, client, later);
    expect(client.log).toEqual([]);
    client.discover = true;
    const another = tabOf(8);
    ownedTabs.push(another);
    await tabAppeared(scope, client, another);
    expect(client.log).toEqual(["Target.targetCreated"]);
    expect(backend.calls).toEqual([]);
  });

  it("says nothing of a tab the session does not own", async () => {
    client.discover = true;
    client.autoAttach = true;
    await tabAppeared(scope, client, tabOf(3, { url: "https://user.test/" }));
    expect(client.log).toEqual([]);
    expect(backend.calls).toEqual([]);
  });

  it("says nothing of a tab that cannot be attached", async () => {
    client.discover = true;
    client.autoAttach = true;
    await tabAppeared(scope, client, ownedTabs[2]!);
    expect(client.log).toEqual([]);
  });

  it("announces a tab once per client", async () => {
    client.discover = true;
    await tabAppeared(scope, client, ownedTabs[0]!);
    await tabAppeared(scope, client, ownedTabs[0]!);
    expect(client.log).toEqual(["Target.targetCreated"]);
  });
});

describe("small rules", () => {
  it("getTargetInfo hides an unattachable owned tab as getTargets does", async () => {
    const e = await rejection(call("Target.getTargetInfo", { targetId: "T4" }));
    expect(e.message).toBe("No target with given id found");
  });

  it("setAutoAttach refuses a non-flatten session", async () => {
    expect((await rejection(call("Target.setAutoAttach", { autoAttach: true, flatten: false }))).code).toBe(-32602);
    expect(client.autoAttach).toBe(false);
  });

  it("the unemulated map keeps at most 200 names; the rest count under 'other'", async () => {
    for (let i = 0; i < 205; i++) await rejection(call(`Fake.method${i}`));
    await rejection(call("Fake.method0"));
    expect(unemulated.size).toBe(201);
    expect(unemulated.get("Fake.method0")).toBe(2);
    expect(unemulated.get("other")).toBe(5);
  });
});
