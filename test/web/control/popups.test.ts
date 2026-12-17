// New windows, pop-up settings and the page hook (B1, design 5 6.5, J6): a pop-up of a session's tab joins the session,
// the sites the session navigates to may open pop-ups (kept in kv until `popups reset`), and the page hook follows them.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../../../src/core/config.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import { ALL_SITES, popupLists, popupsKey, PopupSites, resetAllPopups, siteOf } from "../../../src/web/control/popups.js";
import { KV_NS, type ControlSession, type SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { sitePatterns } from "../../../src/web/extension/wire.js";
import { CdpClient } from "../../helpers/cdp-client.js";
import { fakeClock } from "../../helpers/clock.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;

const KEY_A: SessionKey = { client: "local|claude-code", name: "default" };
const KEY_B: SessionKey = { client: "local|claude-code", name: "helper" };

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let gate: CdpGate;
const clients: CdpClient[] = [];

async function start(config?: string): Promise<void> {
  core = await testCore({ clock: fakeClock(), ...(config !== undefined ? { config } : {}) });
  sessions = new ControlSessions(core, () => backend);
  gate = new CdpGate(core, (s) => sessions.bySecret(s));
  await gate.listen();
}

async function connect(s: ControlSession): Promise<CdpClient> {
  const c = await CdpClient.connect(gate.endpoint(s.secret).ws);
  clients.push(c);
  return c;
}

const calls = (re: RegExp): string[] => backend.calls.filter((c) => re.test(c));
const kept = (browserId = "fake-browser"): unknown => { const v = core.kv.get(KV_NS, popupsKey(browserId)); return v === undefined ? undefined : JSON.parse(v) as unknown; };
/** A top-level navigation of a tab, as the browser reports it (CDP, the tab's root session). */
const navigate = (tabId: number, url: string): void => backend.emit({ kind: "cdp", tabId, method: "Page.frameNavigated", params: { frame: { id: `F${tabId}`, url } } });
/** The extension's report of a tab another tab opened, armed at once when the opener is a session's. */
const opened = (tabId: number, opener: number, o: { url?: string; armed?: boolean } = {}): void => {
  const tab = tabOf(tabId, { windowId: 900, url: o.url ?? "https://pay.example.net/checkout", openerTabId: opener });
  backend.tabList.push(tab);
  backend.emit({ kind: "tab", what: "created", tab, via: "tabs.onCreated", ...(o.armed !== false ? { armed: { targetId: `T${tabId}`, armed: true as const }, armedInMs: 42 } : {}) });
};

beforeEach(async () => {
  backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/", title: "user" }));
  await start();
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await sessions.close();
  await gate.close();
  await core.close();
});

describe("siteOf", () => {
  it("is the registrable domain of a web address, the origin of a loopback or IP one, and nothing for the rest", () => {
    expect(siteOf("https://shop.example.com/cart")).toBe("example.com");
    expect(siteOf("http://www.example.co.kr/")).toBe("example.co.kr");
    expect(siteOf("http://127.0.0.1:8731/x")).toBe("http://127.0.0.1:8731");
    expect(siteOf("http://localhost:3000/")).toBe("http://localhost:3000");
    for (const u of ["about:blank", "chrome://settings", "data:text/html,x", "file:///C:/x.html", "not a url", ""]) expect(siteOf(u)).toBeUndefined();
  });
});

describe("PopupSites", () => {
  const cfg = (popups: Config["browser"]["popups"]): (() => Config["browser"]) => () => ({ ...core.config.get().browser, popups });
  const other = (): FakeBackend => { const b = new FakeBackend(); b.browserId = "other-browser"; return b; };

  it("work_sites: each new registrable domain is allowed once per browser, kept in kv under that browser", async () => {
    const p = new PopupSites(core.kv, () => backend, cfg("work_sites"));
    await p.visited("https://shop.example.com/a");
    await p.visited("https://www.example.com/b");
    await Promise.all([p.visited("https://pay.example.net/"), p.visited("https://pay.example.net/again")]);
    expect(calls(/^allowPopups/)).toEqual([`allowPopups(${JSON.stringify(sitePatterns(["example.com"]))})`, `allowPopups(${JSON.stringify(sitePatterns(["example.net"]))})`]);
    expect(p.list()).toEqual(["example.com", "example.net"]);
    expect(kept()).toEqual({ sites: [{ site: "example.com" }, { site: "example.net" }] });
    const later = new PopupSites(core.kv, () => backend, cfg("work_sites"));
    await later.visited("https://example.com/");
    expect(calls(/^allowPopups/)).toHaveLength(2);
    // Another browser (another profile, another pairing) has its own list: the same site is allowed there too.
    const b2 = other();
    const p2 = new PopupSites(core.kv, () => b2, cfg("work_sites"));
    await p2.visited("https://shop.example.com/");
    expect(b2.calls).toEqual([`allowPopups(${JSON.stringify(sitePatterns(["example.com"]))})`]);
    expect(kept("other-browser")).toEqual({ sites: [{ site: "example.com" }] });
    // A loopback origin is its own site; a page that is no web address allows nothing.
    await later.visited("http://127.0.0.1:8731/app");
    await later.visited("about:blank");
    expect(calls(/^allowPopups/).at(-1)).toBe(`allowPopups(${JSON.stringify(["http://127.0.0.1:8731/*"])})`);
    expect(calls(/^allowPopups/)).toHaveLength(3);
  });

  it("all: every site once; chrome_default: nothing; a launch-flag browser: nothing; no browser: nothing", async () => {
    const all = new PopupSites(core.kv, () => backend, cfg("all"));
    await all.visited("https://a.example/");
    await all.visited("https://b.example/");
    expect(calls(/^allowPopups/)).toEqual(['allowPopups(["<all_urls>"])']);
    expect(all.list()).toEqual([ALL_SITES]);

    backend.calls.length = 0;
    await new PopupSites(core.kv, () => backend, cfg("chrome_default")).visited("https://c.example/");
    const flag = other();
    flag.caps = { ...flag.caps, popups: "launch_flag" };
    await new PopupSites(core.kv, () => flag, cfg("work_sites")).visited("https://d.example/");
    await new PopupSites(core.kv, () => undefined, cfg("work_sites")).visited("https://e.example/");
    expect(calls(/^allowPopups/)).toEqual([]);
    expect(flag.calls).toEqual([]);
    expect(kept()).toEqual({ sites: [{ site: ALL_SITES }] });
  });

  it("a failed or unclear allow stays kept as pending (the browser may hold it): the next visit tries it again, a reset clears it", async () => {
    const p = new PopupSites(core.kv, () => backend, cfg("work_sites"));
    const allow = backend.allowPopups.bind(backend);
    backend.allowPopups = async () => { throw new Error("timed out"); };
    await expect(p.visited("https://shop.example.com/")).rejects.toThrow("timed out");
    expect(kept()).toEqual({ sites: [{ site: "example.com", pending: true }] });
    expect(p.list()).toEqual(["example.com"]);
    backend.allowPopups = allow;
    await p.visited("https://pay.example.net/");
    // The pending one goes again with the new one, in one request.
    expect(calls(/^allowPopups/)).toEqual([`allowPopups(${JSON.stringify([...sitePatterns(["example.com"]), ...sitePatterns(["example.net"])])})`]);
    expect(kept()).toEqual({ sites: [{ site: "example.com" }, { site: "example.net" }] });
  });

  it("sync sends the pending entries, or with all the whole list (once per daemon run: allowPopups is idempotent)", async () => {
    await core.kv.set(KV_NS, popupsKey(backend.browserId), JSON.stringify({ sites: [{ site: "example.com" }, { site: "example.net", pending: true }] }));
    const p = new PopupSites(core.kv, () => backend, cfg("work_sites"));
    await p.sync({ all: false });
    expect(calls(/^allowPopups/)).toEqual([`allowPopups(${JSON.stringify(sitePatterns(["example.net"]))})`]);
    await p.sync({ all: true });
    expect(calls(/^allowPopups/).at(-1)).toBe(`allowPopups(${JSON.stringify([...sitePatterns(["example.com"]), ...sitePatterns(["example.net"])])})`);
    expect(kept()).toEqual({ sites: [{ site: "example.com" }, { site: "example.net" }] });
    backend.calls.length = 0;
    await p.sync({ all: false });
    expect(backend.calls).toEqual([]);
  });

  it("reset of a connected browser clears every pattern its extension set and empties its list", async () => {
    const p = new PopupSites(core.kv, () => backend, cfg("work_sites"));
    await p.visited("https://shop.example.com/");
    await p.visited("http://127.0.0.1:8731/");
    await new PopupSites(core.kv, () => backend, cfg("all")).visited("https://x.example/");
    backend.calls.length = 0;
    expect(await p.reset()).toBe(3);
    expect(calls(/^clearPopups/)).toEqual([`clearPopups(${JSON.stringify([...sitePatterns(["example.com"]), "http://127.0.0.1:8731/*", ALL_SITES])}, all)`]);
    expect(backend.popups.size).toBe(0);
    expect(kept()).toBeUndefined();
    expect(p.list()).toEqual([]);
    backend.calls.length = 0;
    expect(await p.reset()).toBe(0);
    expect(backend.calls).toEqual([]);
  });

  it("resetAllPopups: a connected browser now, an offline one marked and cleared when it next connects", async () => {
    const b2 = other();
    await new PopupSites(core.kv, () => backend, cfg("work_sites")).visited("https://shop.example.com/");
    const p2 = new PopupSites(core.kv, () => b2, cfg("work_sites"));
    await p2.visited("https://pay.example.net/");
    await p2.visited("https://shop.example.com/");
    b2.up = false;
    const r = await resetAllPopups(core.kv, (id) => (id === backend.browserId ? backend : id === b2.browserId ? b2 : undefined));
    expect(r).toEqual({ sites: 3, now: 1, pending: 1 });
    expect(kept()).toBeUndefined();
    expect(kept("other-browser")).toEqual({ sites: [], reset: true });
    expect(b2.calls.filter((c) => c.startsWith("clearPopups"))).toEqual([]);
    expect(p2.list()).toEqual([]);
    // Nothing to do twice: still pending, no site.
    expect(await resetAllPopups(core.kv, () => undefined)).toEqual({ sites: 0, now: 0, pending: 1 });
    b2.up = true;
    await p2.sync({ all: false });
    expect(b2.calls.filter((c) => c.startsWith("clearPopups"))).toEqual(["clearPopups([], all)"]);
    expect(kept("other-browser")).toBeUndefined();
    expect(popupLists(core.kv)).toEqual({});
  });
});

describe("following new windows", () => {
  it("a pop-up of an owned tab joins the session as popup, is muted, announced with openerId and logged", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    const discover = await connect(s);
    await discover.send("Target.setDiscoverTargets", { discover: true });
    const auto = await connect(s);
    await auto.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    backend.calls.length = 0;

    opened(300, tab.tabId);

    await vi.waitFor(() => expect(s.owns(300)).toBe(true));
    expect(s.ownedTabs().find((t) => t.tabId === 300)).toEqual({ tabId: 300, targetId: "T300", how: "popup", openerTabId: tab.tabId });
    await vi.waitFor(() => expect(calls(/^updateTab/)).toEqual(['updateTab(300, {"muted":true})']));
    const created = await vi.waitFor(() => {
      const e = discover.events.find((x) => x.method === "Target.targetCreated" && (x.params as { targetInfo: { targetId: string } }).targetInfo.targetId === "T300");
      if (!e) throw new Error("not yet");
      return e.params as { targetInfo: Record<string, unknown> };
    });
    expect(created.targetInfo).toMatchObject({ targetId: "T300", type: "page", openerId: tab.targetId, canAccessOpener: true });
    const attached = await vi.waitFor(() => {
      const e = auto.events.find((x) => x.method === "Target.attachedToTarget" && (x.params as { targetInfo: { targetId: string } }).targetInfo.targetId === "T300");
      if (!e) throw new Error("not yet");
      return e.params as { targetInfo: Record<string, unknown> };
    });
    expect(attached.targetInfo).toMatchObject({ targetId: "T300", openerId: tab.targetId, attached: true });
    // The tab was armed by the extension: no second attach. Its requested address never committed: it allows nothing.
    expect(calls(/^attach\(300\)/)).toEqual([]);
    expect(calls(/^allowPopups/)).toEqual([]);
    expect(s.sites()).toEqual([]);
    const e = s.events.since(0).find((x) => x.kind === "target.created");
    expect(e).toMatchObject({ kind: "target.created", tab: 300, url: "https://pay.example.net/checkout", opener: tab.tabId, via: "tabs.onCreated", armedInMs: 42 });
    // The ownership is kept (with the opener) for a restart.
    await vi.waitFor(() => {
      const r = JSON.parse(core.kv.get(KV_NS, `session:${s.id}`)!) as { tabs: { tabId: number; how: string; openerTabId?: number }[] };
      expect(r.tabs).toContainEqual({ tabId: 300, targetId: "T300", how: "popup", openerTabId: tab.tabId });
    });
  });

  it("a pop-up of the user's own tab is not taken, announced or muted", async () => {
    const s = await sessions.open(KEY_A);
    await s.openTab("https://work.example/");
    const discover = await connect(s);
    await discover.send("Target.setDiscoverTargets", { discover: true });
    backend.calls.length = 0;
    opened(301, 5, { armed: false });
    await new Promise((r) => setTimeout(r, 30));
    expect(s.owns(301)).toBe(false);
    expect(calls(/^updateTab/)).toEqual([]);
    expect(discover.events.some((x) => x.method === "Target.targetCreated" && (x.params as { targetInfo: { targetId: string } }).targetInfo.targetId === "T301")).toBe(false);
    expect(s.events.since(0).some((x) => x.kind === "target.created")).toBe(false);
  });
});

describe("pop-up permission follows the session's navigations", () => {
  it("keys only on top-level navigations of owned tabs the browser reports, never on what a page says", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    backend.calls.length = 0;

    navigate(tab.tabId, "https://shop.example.com/cart");
    await vi.waitFor(() => expect(calls(/^allowPopups/)).toEqual([`allowPopups(${JSON.stringify(sitePatterns(["example.com"]))})`]));
    // A child frame, a child session's frame and a user's tab allow nothing.
    backend.emit({ kind: "cdp", tabId: tab.tabId, method: "Page.frameNavigated", params: { frame: { id: "C", parentId: `F${tab.tabId}`, url: "https://ads.example/" } } });
    backend.emit({ kind: "cdp", tabId: tab.tabId, sessionId: "CHILD", method: "Page.frameNavigated", params: { frame: { id: "W", url: "https://iframe.example/" } } });
    navigate(5, "https://user-nav.example/");
    // A forged report: the page names another site as its own and as the pop-up's address.
    backend.emit({ kind: "hook", tabId: tab.tabId, frameUrl: "https://forged.example/", what: "popup.blocked", url: "https://other.example/pay", target: "_blank", userGesture: true });
    await new Promise((r) => setTimeout(r, 30));
    expect(calls(/^allowPopups/)).toHaveLength(1);
    expect(kept()).toEqual({ sites: [{ site: "example.com" }] });
  });

  it("popup.blocked is logged for owned tabs only (and hinted under chrome_default), never acted on", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    backend.calls.length = 0;
    backend.emit({ kind: "hook", tabId: tab.tabId, frameUrl: "https://work.example/", what: "popup.blocked", url: "https://pay.example.net/", target: "_blank", userGesture: false });
    backend.emit({ kind: "hook", tabId: 5, frameUrl: "https://user.example/", what: "popup.blocked", url: "https://x.example/", target: "_blank", userGesture: false });
    const blocked = s.events.since(0).filter((x) => x.kind === "popup.blocked");
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({ tab: tab.tabId, url: "https://pay.example.net/", frameUrl: "https://work.example/", userGesture: false });
    expect(calls(/^allowPopups|^clearPopups/)).toEqual([]);
  });

  it("a page hook's dialog.called on an owned tab goes to the dialog tracker; a user tab's does not", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    const note = vi.spyOn(s.dialogs, "noteHook");
    const dialog = { type: "alert" as const, message: "hi", frameUrl: "https://work.example/" };
    backend.emit({ kind: "hook", tabId: tab.tabId, frameUrl: dialog.frameUrl, what: "dialog.called", dialog });
    backend.emit({ kind: "hook", tabId: 5, frameUrl: "https://user.example/", what: "dialog.called", dialog: { ...dialog, frameUrl: "https://user.example/" } });
    expect(note.mock.calls).toEqual([[tab.tabId, dialog]]);
  });
});

describe("the page hook's sites", () => {
  it("follow the sessions' visits, are sent again after link up, and are emptied when the last session ends", async () => {
    const a = await sessions.open(KEY_A);
    const b = await sessions.open(KEY_B);
    const ta = await a.openTab("https://work.example/");
    const tb = await b.openTab("https://work.example/");
    backend.calls.length = 0;

    navigate(ta.tabId, "https://shop.example.com/");
    await vi.waitFor(() => expect(calls(/^hookSites/)).toEqual(['hookSites(["example.com"])']));
    navigate(ta.tabId, "https://www.example.com/again");
    navigate(tb.tabId, "http://127.0.0.1:8731/");
    await vi.waitFor(() => expect(calls(/^hookSites/).at(-1)).toBe('hookSites(["example.com","http://127.0.0.1:8731"])'));
    expect(calls(/^hookSites/)).toHaveLength(2);

    // The extension drops its registration when the daemon is away: the list goes again after link up.
    backend.calls.length = 0;
    backend.link(false);
    backend.link(true);
    await vi.waitFor(() => expect(calls(/^hookSites/)).toEqual(['hookSites(["example.com","http://127.0.0.1:8731"])']));

    // One session ends: the other's sites stay; the last one ends: the hook goes.
    backend.calls.length = 0;
    await b.end();
    await vi.waitFor(() => expect(calls(/^hookSites/)).toEqual(['hookSites(["example.com"])']));
    await a.end();
    await vi.waitFor(() => expect(calls(/^hookSites/)).toEqual(['hookSites(["example.com"])', "hookSites([])"]));
  });

  it("the last session ending while the link is down: the next link up sends the empty list", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    navigate(tab.tabId, "https://shop.example.com/");
    await vi.waitFor(() => expect(calls(/^hookSites/)).toEqual(['hookSites(["example.com"])']));
    // While the link is down, the browser hears nothing (the extension keeps its registration for under 60 s).
    const hook = backend.hookSites.bind(backend);
    backend.hookSites = async (sites) => { if (!backend.up) { backend.calls.push("hookSites failed"); throw new Error("link down"); } return hook(sites); };
    backend.link(false);
    await s.end();
    backend.calls.length = 0;
    backend.link(true);
    await vi.waitFor(() => expect(calls(/^hookSites/)).toEqual(["hookSites([])"]));
  });

  it("browser.page_hook off registers no site, while pop-ups are still allowed", async () => {
    await sessions.close(); await gate.close(); await core.close();
    await start("browser:\n  page_hook: off\n");
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    navigate(tab.tabId, "https://shop.example.com/");
    await vi.waitFor(() => expect(calls(/^allowPopups/)).toHaveLength(1));
    await vi.waitFor(() => expect(calls(/^hookSites/)).toEqual(["hookSites([])"]));
    navigate(tab.tabId, "https://pay.example.net/");
    await new Promise((r) => setTimeout(r, 30));
    expect(calls(/^hookSites/)).toEqual(["hookSites([])"]);
  });

  it("a browser without a page hook is sent no site", async () => {
    backend.caps = { ...backend.caps, pageHook: false };
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    navigate(tab.tabId, "https://shop.example.com/");
    await vi.waitFor(() => expect(calls(/^allowPopups/)).toHaveLength(1));
    await s.end();
    expect(calls(/^hookSites/)).toEqual([]);
  });
});

describe("ControlSessions: pop-up lists per browser", () => {
  it("resets every browser's list, now where connected and pending where not, and lists them per browser", async () => {
    const b2 = new FakeBackend();
    b2.browserId = "other-browser";
    await sessions.close();
    sessions = new ControlSessions(core, () => backend, { backendOf: (id) => (id === b2.browserId && b2.up ? b2 : undefined) });
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    navigate(tab.tabId, "https://shop.example.com/");
    navigate(tab.tabId, "https://pay.example.net/");
    await vi.waitFor(() => expect(kept()).toEqual({ sites: [{ site: "example.com" }, { site: "example.net" }] }));
    await core.kv.set(KV_NS, popupsKey(b2.browserId), JSON.stringify({ sites: [{ site: "example.org" }] }));
    expect(sessions.popupSites()).toEqual({ "fake-browser": ["example.com", "example.net"], "other-browser": ["example.org"] });
    b2.up = false;
    expect(await sessions.resetPopups()).toEqual({ sites: 3, now: 1, pending: 1 });
    expect(calls(/^clearPopups/)).toEqual([`clearPopups(${JSON.stringify([...sitePatterns(["example.com"]), ...sitePatterns(["example.net"])])}, all)`]);
    expect(kept()).toBeUndefined();
    expect(kept("other-browser")).toEqual({ sites: [], reset: true });
  });

  it("on its first link up in a daemon run a browser gets its whole list again, and a pending reset is applied when it connects", async () => {
    await core.kv.set(KV_NS, popupsKey(backend.browserId), JSON.stringify({ sites: [{ site: "example.com" }, { site: "example.net" }] }));
    const s = await sessions.open(KEY_A);
    await vi.waitFor(() => expect(calls(/^allowPopups/)).toEqual([`allowPopups(${JSON.stringify([...sitePatterns(["example.com"]), ...sitePatterns(["example.net"])])})`]));
    // Later link ups in the same run do not send it again.
    backend.link(false);
    backend.link(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(calls(/^allowPopups/)).toHaveLength(1);
    // A reset while the browser is away is marked, and applied at its next link up.
    backend.link(false);
    expect(await resetAllPopups(core.kv, () => undefined)).toEqual({ sites: 2, now: 0, pending: 1 });
    expect(kept()).toEqual({ sites: [], reset: true });
    backend.link(true);
    await vi.waitFor(() => expect(calls(/^clearPopups/)).toEqual(["clearPopups([], all)"]));
    await vi.waitFor(() => expect(kept()).toBeUndefined());
    await s.end();
  });

  it("a browser that connects with no session (the hub reports it) gets its pending reset and its list", async () => {
    let connected: ((b: FakeBackend) => void) | undefined;
    await sessions.close();
    sessions = new ControlSessions(core, () => backend, { connections: (fn) => { connected = fn; return () => { connected = undefined; }; } });
    await core.kv.set(KV_NS, popupsKey(backend.browserId), JSON.stringify({ sites: [], reset: true }));
    connected!(backend);
    await vi.waitFor(() => expect(calls(/^clearPopups/)).toEqual(["clearPopups([], all)"]));
    await vi.waitFor(() => expect(kept()).toBeUndefined());
    await sessions.close();
    expect(connected).toBeUndefined();
  });
});
