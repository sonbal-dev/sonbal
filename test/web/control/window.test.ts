import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CdpGate } from "../../../src/web/control/gate.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { KV_NS, type ControlSession, type SessionKey } from "../../../src/web/control/session.js";
import { CdpClient } from "../../helpers/cdp-client.js";
import { fakeClock } from "../../helpers/clock.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;

const KEY: SessionKey = { client: "local|claude-code", name: "default" };

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let gate: CdpGate;
const clients: CdpClient[] = [];

const record = (id: string): { windowId?: number; tabs: { tabId: number }[] } | undefined => {
  const v = core.kv.get(KV_NS, `session:${id}`);
  return v === undefined ? undefined : JSON.parse(v);
};
const calls = (re: RegExp): string[] => backend.calls.filter((c) => re.test(c));
const connect = async (s: ControlSession): Promise<CdpClient> => { const c = await CdpClient.connect(gate.endpoint(s.secret).ws); clients.push(c); return c; };

beforeEach(async () => {
  core = await testCore({ clock: fakeClock() });
  backend = new FakeBackend();
  // The user's own tabs, in a window of their own.
  backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/" }));
  sessions = new ControlSessions(core, () => backend);
  gate = new CdpGate(core, (s) => sessions.bySecret(s));
  await gate.listen();
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await sessions.close();
  await gate.close();
  await core.close();
});

describe("the session window", () => {
  it("the first tab opens in a new unfocused window, later tabs in the same window, and the window is kept", async () => {
    const s = await sessions.open(KEY);
    const a = await s.openTab("https://a.example/");
    const b = await s.openTab("https://b.example/");
    expect(calls(/^createTab/)).toEqual([
      'createTab({"url":"https://a.example/","newWindow":{"focused":false}})',
      `createTab({"url":"https://b.example/","windowId":${a.windowId}})`,
    ]);
    expect(b.windowId).toBe(a.windowId);
    expect(s.sessionWindows()).toEqual([a.windowId]);
    expect(record(s.id)?.windowId).toBe(a.windowId);
    expect(calls(/^updateWindow/)).toEqual([]);
  });

  it("a kept window that is gone gets a new one", async () => {
    const s = await sessions.open(KEY);
    const a = await s.openTab("https://a.example/");
    // The user closed the window behind the session's back.
    backend.windows.delete(a.windowId);
    backend.calls.length = 0;
    const b = await s.openTab("https://b.example/");
    expect(calls(/^createTab/)).toEqual(['createTab({"url":"https://b.example/","newWindow":{"focused":false}})']);
    expect(b.windowId).not.toBe(a.windowId);
    expect(s.sessionWindows()).toEqual([b.windowId]);
    expect(record(s.id)?.windowId).toBe(b.windowId);
  });

  it("a window probe that fails is not a gone window: the window id stays and the error answers the call", async () => {
    const s = await sessions.open(KEY);
    const a = await s.openTab("https://a.example/");
    backend.window = async () => { throw new Error("link down"); };
    backend.calls.length = 0;
    await expect(s.openTab("https://b.example/")).rejects.toThrow("link down");
    expect(calls(/^createTab/)).toEqual([]);
    expect(s.sessionWindows()).toEqual([a.windowId]);
    expect(record(s.id)?.windowId).toBe(a.windowId);
  });

  it("two first opens at once make one window; the second waits and uses it", async () => {
    const s = await sessions.open(KEY);
    const [a, b] = await Promise.all([s.openTab("https://a.example/"), s.openTab("https://b.example/")]);
    expect(calls(/^createTab/)).toEqual([
      'createTab({"url":"https://a.example/","newWindow":{"focused":false}})',
      `createTab({"url":"https://b.example/","windowId":${a.windowId}})`,
    ]);
    expect(b.windowId).toBe(a.windowId);
    expect(s.sessionWindows()).toEqual([a.windowId]);
  });

  it("closing the last opened tab clears the window id, a tab left keeps it", async () => {
    const s = await sessions.open(KEY);
    const a = await s.openTab("https://a.example/");
    const b = await s.openTab("https://b.example/");
    backend.emit({ kind: "tab", what: "removed", tab: tabOf(a.tabId, { windowId: a.windowId, targetId: a.targetId }) });
    await vi.waitFor(() => expect(s.owns(a.tabId)).toBe(false));
    expect(s.sessionWindows()).toEqual([a.windowId]);
    backend.emit({ kind: "tab", what: "removed", tab: tabOf(b.tabId, { windowId: b.windowId, targetId: b.targetId }) });
    await vi.waitFor(() => expect(s.sessionWindows()).toEqual([]));
    await vi.waitFor(() => expect(record(s.id)?.windowId).toBeUndefined());
  });
});

describe("work tabs are muted", () => {
  it("an opened tab is muted, a taken tab never", async () => {
    const s = await sessions.open(KEY);
    const a = await s.openTab("https://a.example/");
    await s.take(5);
    expect(calls(/^updateTab/)).toEqual([`updateTab(${a.tabId}, {"muted":true})`]);
    expect(s.owned().find((t) => t.tabId === a.tabId)?.muted).toBe(true);
  });

  it("nothing is muted when the browser cannot mute", async () => {
    backend.caps = { ...backend.caps, mute: false };
    const s = await sessions.open(KEY);
    await s.openTab("https://a.example/");
    expect(calls(/^updateTab/)).toEqual([]);
  });

  it("a mute that fails does not fail the open", async () => {
    backend.updateTab = async () => { throw new Error("no such tab"); };
    const s = await sessions.open(KEY);
    const a = await s.openTab("https://a.example/");
    expect(s.owns(a.tabId)).toBe(true);
  });

  it("after link up the verified opened tabs are muted again; taken tabs and tabs that failed the check are not", async () => {
    const s = await sessions.open(KEY);
    const a = await s.openTab("https://a.example/");
    const b = await s.openTab("https://b.example/");
    await s.take(5);
    backend.calls.length = 0;
    backend.link(false);
    // Chrome unmuted everything on the extension's reload; b's id now names another tab.
    for (const t of backend.tabList) t.muted = false;
    backend.tabList.find((t) => t.tabId === b.tabId)!.targetId = "T-other";
    backend.link(true);
    await vi.waitFor(() => expect(calls(/^updateTab/)).toEqual([`updateTab(${a.tabId}, {"muted":true})`]));
    await vi.waitFor(() => expect(s.verifying).toBe(false));
    expect(calls(/^updateTab/)).toEqual([`updateTab(${a.tabId}, {"muted":true})`]);
    expect(backend.tabList.find((t) => t.tabId === 5)!.muted).toBe(false);
  });

  it("a mute that fails after link up does not drop the tab", async () => {
    const s = await sessions.open(KEY);
    const a = await s.openTab("https://a.example/");
    backend.updateTab = async () => { throw new Error("gone"); };
    backend.calls.length = 0;
    backend.link(true);
    await vi.waitFor(() => expect(backend.calls).toContain(`attach(${a.tabId})`));
    await vi.waitFor(() => expect(s.verifying).toBe(false));
    expect(s.owns(a.tabId)).toBe(true);
  });
});

describe("nothing brings a window to the front", () => {
  async function ready(): Promise<{ c: CdpClient; sessionId: string; tabId: number; targetId: string }> {
    const s = await sessions.open(KEY);
    const a = await s.openTab("https://a.example/");
    const c = await connect(s);
    const { sessionId } = (await c.send("Target.attachToTarget", { targetId: a.targetId, flatten: true })) as { sessionId: string };
    backend.calls.length = 0;
    return { c, sessionId, tabId: a.tabId, targetId: a.targetId! };
  }
  const touched = (): string[] => backend.calls.filter((x) => /^(updateTab|updateWindow)/.test(x));

  it("Page.bringToFront only makes the tab the active one of its window", async () => {
    const { c, sessionId, tabId } = await ready();
    expect(await c.send("Page.bringToFront", {}, sessionId)).toEqual({});
    expect(touched()).toEqual([`updateTab(${tabId}, {"active":true})`]);
    expect(backend.sent.filter((x) => x.method === "Page.bringToFront")).toEqual([]);
  });

  it("Target.activateTarget does the same", async () => {
    const { c, tabId, targetId } = await ready();
    expect(await c.send("Target.activateTarget", { targetId })).toEqual({});
    expect(touched()).toEqual([`updateTab(${tabId}, {"active":true})`]);
  });

  it("a target the session does not own is refused and nothing is touched", async () => {
    const { c } = await ready();
    await expect(c.send("Target.activateTarget", { targetId: "T5" })).rejects.toThrow();
    expect(touched()).toEqual([]);
  });
});
