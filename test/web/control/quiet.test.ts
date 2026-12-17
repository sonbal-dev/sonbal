// Quiet mode, the gate side (B4 Task 7, design 5 9.3): which hosts are quiet, what entering does (the engines stop, the tab's
// Runtime is disabled on its root and child sessions, one `quiet.entered`), and the gate's refusal of Runtime.enable on a
// quiet tab for every client.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quietHost, QuietState, siteHasQuietHost } from "../../../src/web/control/quiet.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions, type EngineProc } from "../../../src/web/control/tool-session.js";
import { CdpClient } from "../../helpers/cdp-client.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;
const KEY: SessionKey = { client: "local|claude-code", name: "default" };
const QUIET_URL = "https://example.test/page";
const LOUD_URL = "https://other.example/";

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let gate: CdpGate;
let tools: ToolSessions;
const clients: CdpClient[] = [];

beforeEach(async () => {
  backend = new FakeBackend();
  core = await testCore({ config: "browser:\n  quiet_sites:\n    - example.test\n    - '*.shop.test'\n" });
  sessions = new ControlSessions(core, () => backend);
  gate = new CdpGate(core, (s) => sessions.bySecret(s));
  await gate.listen();
  const control = makeControl(core, gate, sessions);
  tools = new ToolSessions(control, { queue: core.queue, unreceived: () => [], core });
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await sessions.close();
  await gate.close();
  await core.close();
});

function fakeEngine(name: string): EngineProc & { resets: string[] } {
  const e = { name, resets: [] as string[], alive: () => true, reset: async (why?: string) => { e.resets.push(why ?? ""); }, close: async () => {} };
  return e;
}

describe("quietHost", () => {
  it("matches an exact host, a *. pattern and its bare host, and a rule with quiet: true", () => {
    const sites = ["example.test", "*.shop.test"];
    expect(quietHost("example.test", { sites })).toBe(true);
    expect(quietHost("a.shop.test", { sites })).toBe(true);
    expect(quietHost("shop.test", { sites })).toBe(true);
    expect(quietHost("other.test", { sites })).toBe(false);
    expect(quietHost("notshop.test", { sites })).toBe(false);
    expect(quietHost("EXAMPLE.test", { sites })).toBe(true);
    expect(quietHost("other.test", { sites, rule: { quiet: true } })).toBe(true);
    expect(quietHost("other.test", { sites, rule: { quiet: false } })).toBe(false);
  });
});

describe("siteHasQuietHost", () => {
  it("a site is left out when a pattern is for it or for a host under it; origins are judged by their host", () => {
    expect(siteHasQuietHost("example.test", ["example.test"])).toBe(true);
    expect(siteHasQuietHost("example.test", ["app.example.test"])).toBe(true);
    expect(siteHasQuietHost("example.test", ["*.example.test"])).toBe(true);
    expect(siteHasQuietHost("example.test", ["*.shop.test"])).toBe(false);
    expect(siteHasQuietHost("example.test", ["notexample.test"])).toBe(false);
    expect(siteHasQuietHost("http://127.0.0.1:8731", ["127.0.0.1"])).toBe(true);
    expect(siteHasQuietHost("example.test", [])).toBe(false);
  });
});

describe("QuietState", () => {
  it("a failed Runtime.disable is not counted as entered: the next enter tries again and reports once", async () => {
    const ts = await tools.open(KEY);
    const tab = await ts.session.openTab(QUIET_URL);
    let fail = true;
    backend.answer("Runtime.disable", () => { if (fail) throw new Error("no answer"); return {}; });
    await ts.quiet.enter(tab.tabId, "config");
    expect(ts.session.events.since(0).filter((x) => x.kind === "quiet.entered")).toHaveLength(0);
    fail = false;
    await ts.quiet.enter(tab.tabId, "config");
    await ts.quiet.enter(tab.tabId, "config");
    expect(ts.session.events.since(0).filter((x) => x.kind === "quiet.entered")).toHaveLength(1);
    expect(backend.sent.filter((c) => c.method === "Runtime.disable")).toHaveLength(2);
  });

  it("enter stops engines and disables Runtime on the root and each child, once per tab and host", async () => {
    const ts = await tools.open(KEY);
    const tab = await ts.session.openTab(QUIET_URL);
    const e = fakeEngine("agent-browser");
    ts.engines.set(e.name, e);
    // A child session (an iframe) of the tab.
    backend.emit({ kind: "cdp", tabId: tab.tabId, method: "Target.attachedToTarget", params: {
      sessionId: "CHILD1", targetInfo: { targetId: "F-CHILD1", type: "iframe", title: "", url: "https://frame.test/", attached: true, canAccessOpener: false }, waitingForDebugger: false,
    } });
    backend.sent.length = 0;
    expect(ts.quiet.isQuiet(tab.tabId)).toBe(true);
    await ts.quiet.enter(tab.tabId, "config");
    expect(e.resets).toHaveLength(1);
    expect(backend.sent.filter((c) => c.method === "Runtime.disable").map((c) => [c.tabId, c.sessionId])).toEqual([[tab.tabId, undefined], [tab.tabId, "CHILD1"]]);
    expect(ts.session.events.since(0).filter((x) => x.kind === "quiet.entered")).toEqual([
      expect.objectContaining({ kind: "quiet.entered", tab: tab.tabId, host: "example.test", why: "config" }),
    ]);
    // Again: nothing more is sent or reported.
    await ts.quiet.enter(tab.tabId, "config");
    expect(backend.sent.filter((c) => c.method === "Runtime.disable")).toHaveLength(2);
    expect(e.resets).toHaveLength(1);
    expect(ts.session.events.since(0).filter((x) => x.kind === "quiet.entered")).toHaveLength(1);
  });

  it("a navigation into a quiet site disables Runtime at once, before any sweep; leaving and coming back does it again (B4 I8)", async () => {
    const ts = await tools.open(KEY);
    const tab = await ts.session.openTab(LOUD_URL);
    const e = fakeEngine("agent-browser");
    ts.engines.set(e.name, e);
    backend.sent.length = 0;
    const nav = (url: string): void => backend.emit({ kind: "cdp", tabId: tab.tabId, method: "Page.frameNavigated", params: { frame: { id: `F${tab.tabId}`, url } } });
    const disables = (): number => backend.sent.filter((c) => c.method === "Runtime.disable").length;
    nav(QUIET_URL);
    await vi.waitFor(() => expect(disables()).toBe(1));
    // A running call is not cut off: the engines stay until the next call's sweep, which also reports the entry.
    expect(e.resets).toHaveLength(0);
    await ts.quiet.sweep();
    expect(e.resets).toHaveLength(1);
    expect(ts.session.events.since(0).filter((x) => x.kind === "quiet.entered")).toHaveLength(1);
    // Another page of the same quiet site: Runtime is off already.
    nav("https://example.test/other");
    await new Promise((r) => setTimeout(r, 20));
    expect(disables()).toBe(2);
    // Loud, then quiet again: disabled again without a sweep.
    nav(LOUD_URL);
    nav(QUIET_URL);
    await vi.waitFor(() => expect(disables()).toBe(3));
  });

  it("a loud tab is not quiet; the session flag makes every tab quiet", async () => {
    const ts = await tools.open(KEY);
    const tab = await ts.session.openTab(LOUD_URL);
    expect(ts.quiet.isQuiet(tab.tabId)).toBe(false);
    ts.quiet.session = true;
    expect(ts.quiet.isQuiet(tab.tabId)).toBe(true);
    expect(ts.quiet).toBeInstanceOf(QuietState);
  });

  it("a rule with browser.quiet makes its site quiet", async () => {
    core.webRules.add("u_quiet", { id: "u_quiet", match: { hosts: ["rule.example"] }, browser: { quiet: true } });
    const ts = await tools.open(KEY);
    const tab = await ts.session.openTab("https://rule.example/x");
    expect(ts.quiet.isQuiet(tab.tabId)).toBe(true);
  });
});

describe("the gate stage", () => {
  async function client(ts: Awaited<ReturnType<ToolSessions["open"]>>, tab: number): Promise<{ c: CdpClient; sid: string }> {
    const c = await CdpClient.connect(gate.endpoint(ts.session.secret).ws);
    clients.push(c);
    const { sessionId } = (await c.send("Target.attachToTarget", { targetId: ts.session.ownedTabs().find((t) => t.tabId === tab)!.targetId, flatten: true })) as { sessionId: string };
    return { c, sid: sessionId };
  }

  it("a raw client's Runtime.enable on a quiet tab gets the quiet-mode error; on a tab that is not quiet it passes", async () => {
    const ts = await tools.open(KEY);
    const quiet = await ts.session.openTab(QUIET_URL);
    const loud = await ts.session.openTab(LOUD_URL);
    const q = await client(ts, quiet.tabId);
    await expect(q.c.send("Runtime.enable", {}, q.sid)).rejects.toThrow("'Runtime.enable' is refused: quiet mode is on for this tab");
    expect(backend.sent.filter((c) => c.method === "Runtime.enable")).toEqual([]);
    const l = await client(ts, loud.tabId);
    await l.c.send("Runtime.enable", {}, l.sid);
    expect(backend.sent.filter((c) => c.method === "Runtime.enable")).toHaveLength(1);
  });

  it("a child (iframe) session's Runtime.enable on a quiet tab is refused too", async () => {
    const ts = await tools.open(KEY);
    const quiet = await ts.session.openTab(QUIET_URL);
    const q = await client(ts, quiet.tabId);
    await q.c.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, q.sid);
    backend.emit({ kind: "cdp", tabId: quiet.tabId, method: "Target.attachedToTarget", params: {
      sessionId: "CHILD7", targetInfo: { targetId: "F-CHILD7", type: "iframe", title: "", url: "https://frame.test/", attached: true, canAccessOpener: false }, waitingForDebugger: false,
    } });
    await vi.waitFor(() => expect(q.c.events.some((e) => e.method === "Target.attachedToTarget")).toBe(true));
    await expect(q.c.send("Runtime.enable", {}, "CHILD7")).rejects.toThrow("quiet mode is on for this tab");
    expect(backend.sent.filter((c) => c.method === "Runtime.enable")).toEqual([]);
  });

  it("the refusal carries the quiet_mode cause (Sonbal's own sender and an engine's alias alike)", async () => {
    const ts = await tools.open(KEY);
    const quiet = await ts.session.openTab(QUIET_URL);
    await expect(ts.session.command(quiet.tabId, "Runtime.enable", {})).rejects.toMatchObject({ code: -32000, data: { cause: "quiet_mode" } });
    const alias = ts.alias("agent-browser");
    const c = await CdpClient.connect(alias.ws);
    clients.push(c);
    const { sessionId } = (await c.send("Target.attachToTarget", { targetId: ts.session.ownedTabs().find((t) => t.tabId === quiet.tabId)!.targetId, flatten: true })) as { sessionId: string };
    await expect(c.send("Runtime.enable", {}, sessionId)).rejects.toThrow("quiet mode is on for this tab");
  });
});

describe("the page hook follows quiet mode", () => {
  const hooks = (): string[] => backend.calls.filter((c) => /^hookSites/.test(c));
  const nav = (tab: number, url: string): void => backend.emit({ kind: "cdp", tabId: tab, method: "Page.frameNavigated", params: { frame: { id: `F${tab}`, url } } });

  it("a host quiet by a site rule gets no hook; a loud one does", async () => {
    core.webRules.add("quiet_rule", { id: "quiet_rule", match: { hosts: ["shop.rulequiet.example"] }, browser: { quiet: true } });
    const ts = await tools.open(KEY);
    const tab = await ts.session.openTab(LOUD_URL);
    backend.calls.length = 0;
    nav(tab.tabId, "https://loud.other.example/");
    await vi.waitFor(() => expect(hooks().at(-1)).toBe('hookSites(["other.example"])'));
    nav(tab.tabId, "https://shop.rulequiet.example/");
    await vi.waitFor(() => expect(hooks().at(-1)).toBe('hookSites(["other.example"])'));
    await ts.quiet.sweep();
    expect(hooks().at(-1)).not.toContain("rulequiet");
  });

  it("a site rule that is quiet for a subdomain only drops the site's hook even with no tab open on that subdomain", async () => {
    core.webRules.add("quiet_sub", { id: "quiet_sub", match: { hosts: ["pay.subquiet.example"] }, browser: { quiet: true } });
    const ts = await tools.open(KEY);
    const tab = await ts.session.openTab(LOUD_URL);
    backend.calls.length = 0;
    nav(tab.tabId, "https://www.subquiet.example/");
    nav(tab.tabId, "https://loud.other.example/");
    await vi.waitFor(() => expect(hooks().at(-1)).toBe('hookSites(["other.example"])'));
    expect(hooks().join(" ")).not.toContain("subquiet");
    expect(ts.session.sites()).toContain("subquiet.example");
  });

  it("a quiet site rule added later drops the site from the hook at once, with no navigation or sweep (final review I9)", async () => {
    const ts = await tools.open(KEY);
    const tab = await ts.session.openTab(LOUD_URL);
    nav(tab.tabId, "https://shop.laterrule.example/");
    nav(tab.tabId, "https://loud.other.example/");
    await vi.waitFor(() => expect(hooks().at(-1)).toBe('hookSites(["laterrule.example","other.example"])'));
    core.webRules.add("quiet_later", { id: "quiet_later", match: { hosts: ["shop.laterrule.example"] }, browser: { quiet: true } });
    await vi.waitFor(() => expect(hooks().at(-1)).toBe('hookSites(["other.example"])'));
  });

  it("a quiet_sites change drops the site from the hook at once (final review I9)", async () => {
    const ts = await tools.open(KEY);
    const tab = await ts.session.openTab(LOUD_URL);
    nav(tab.tabId, "https://shop.laterconf.example/");
    nav(tab.tabId, "https://loud.other.example/");
    await vi.waitFor(() => expect(hooks().at(-1)).toBe('hookSites(["laterconf.example","other.example"])'));
    const { writeFileSync } = await import("node:fs");
    writeFileSync(core.paths.config, "browser:\n  quiet_sites:\n    - example.test\n    - '*.shop.test'\n    - laterconf.example\n");
    core.config.reload();
    await vi.waitFor(() => expect(hooks().at(-1)).toBe('hookSites(["other.example"])'));
  });

  it("a site one session is quiet on is left out even when another loud session visits it (final review M4)", async () => {
    const quietTs = await tools.open(KEY);
    const qt = await quietTs.session.openTab("https://www.shared.example/");
    nav(qt.tabId, "https://www.shared.example/");
    await quietTs.quiet.set(true);
    const loud = await tools.open({ client: "local|other", name: "loud" });
    const lt = await loud.session.openTab(LOUD_URL);
    nav(lt.tabId, "https://www.shared.example/");
    nav(lt.tabId, "https://loud.other.example/");
    await vi.waitFor(() => expect(hooks().at(-1)).toContain("other.example"));
    expect(hooks().at(-1)).not.toContain("shared.example");
  });

  it("browser_tabs quiet on removes the session's sites from the hook, off puts them back", async () => {
    const ts = await tools.open(KEY);
    const tab = await ts.session.openTab(LOUD_URL);
    nav(tab.tabId, "https://loud.other.example/");
    await vi.waitFor(() => expect(hooks().at(-1)).toBe('hookSites(["other.example"])'));
    await ts.quiet.set(true);
    await vi.waitFor(() => expect(hooks().at(-1)).toBe("hookSites([])"));
    await ts.quiet.set(false);
    await vi.waitFor(() => expect(hooks().at(-1)).toBe('hookSites(["other.example"])'));
  });
});
