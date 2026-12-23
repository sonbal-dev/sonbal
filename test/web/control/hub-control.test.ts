// B5 Task 6 (design 5 6.1, 10.4): the hub's own browser behind the CDP gate. startControl in hub mode has no extension
// pool, the dedicated browser is the one backend, the gate listens on loopback, and the hub's browser has no screen.
import { request } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Core } from "../../../src/core/index.js";
import { Session } from "../../../src/mcp/session.js";
import { Toolset, type ToolCtx } from "../../../src/mcp/toolset.js";
import { browserAvailable } from "../../../src/mcp/tools/browser/common.js";
import { browserSpec } from "../../../src/mcp/tools/browser/index.js";
import { HUB_NO_SCREEN, loginSpec, type LoginToolDeps } from "../../../src/mcp/tools/browser/login.js";
import { tabsSpec } from "../../../src/mcp/tools/browser/tabs.js";
import { HubBrowsers } from "../../../src/server/browser-route.js";
import { JobHub } from "../../../src/server/jobs.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { refuseSiteOffDevice, siteWhere } from "../../../src/web/control/secret-input.js";
import { acceptRequest, CdpGate } from "../../../src/web/control/gate.js";
import { ControlSessions, startControl } from "../../../src/web/control/sessions.js";
import type { Control } from "../../../src/web/control/gate.js";
import { ToolSessions } from "../../../src/web/control/tool-session.js";
import { fakeClock } from "../../helpers/clock.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";

type TCore = Awaited<ReturnType<typeof testCore>>;
const cfgWith = (path: string): string => `web:\n  browser:\n    path: ${JSON.stringify(path)}\n`;

describe("startControl on a hub", () => {
  let core: TCore;
  let control: Control | undefined;
  afterEach(async () => { await control?.sessions.close(); await control?.gate.close(); await core.close(); control = undefined; });

  it("hub mode starts the gate on loopback with no extension pool (stub browser finder)", async () => {
    core = await testCore({ config: cfgWith(process.execPath) });
    const launch = vi.fn(async () => ({ started: false, running: false }));
    core.launchUserBrowser = launch;
    control = await startControl(core);
    expect(control).toBeDefined();
    const port = control!.gate.port!;
    expect(port).toBeGreaterThan(0);
    // A request with an unknown secret gets the gate's plain 404 on loopback.
    const status = await new Promise<number>((resolve, reject) => {
      const r = request({ host: "127.0.0.1", port, path: `/cdp/${"a".repeat(43)}/json/version`, headers: { Host: `127.0.0.1:${port}` } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      r.on("error", reject); r.end();
    });
    expect(status).toBe(404);
    expect(launch).not.toHaveBeenCalled();   // the user's own browser is never started on a hub
  });

  it("a hub with no browser and no paired extension offers no browser tools", async () => {
    core = await testCore({ config: cfgWith("/nowhere/at/all/chromium") });
    control = await startControl(core);
    core.control = control;
    expect(browserAvailable(core)).toBe(false);
  });

  it("a hub uses the user's own browser once its extension is paired, the dedicated one before that", async () => {
    core = await testCore();
    (core as Core).nodeJobs = new JobHub({ clock: core.clock });
    control = await startControl(core);
    vi.stubEnv("SONBAL_SCREEN", "none");
    const only = (control!.sessions as unknown as { o: { dedicatedOnly(): boolean } }).o.dedicatedOnly;
    expect(only()).toBe(true);
    vi.spyOn(core.extension, "paired").mockReturnValue(true);
    expect(only()).toBe(false);
    vi.unstubAllEnvs();
  });

  it("the gate refuses a non-loopback peer (hub instance)", () => {
    const base = { headers: { host: "127.0.0.1:9" }, url: `/cdp/${"a".repeat(43)}/json/version` };
    expect(acceptRequest({ ...base, remoteAddress: "10.0.0.5" }, 9)).toEqual({ ok: false, status: 403 });
    expect(acceptRequest({ ...base, remoteAddress: "127.0.0.1" }, 9).ok).toBe(true);
  });

  it("a hub session drives the dedicated browser even when web.browser.use says extension", async () => {
    core = await testCore({ config: "web:\n  browser:\n    use: extension\n" });
    const backend = new FakeBackend();
    const sessions = new ControlSessions(core, () => undefined, { dedicated: async () => ({ backend, front: false }), dedicatedOnly: () => true });
    const gate = new CdpGate(core, (x) => sessions.bySecret(x));
    const tools = new ToolSessions(makeControl(core, gate, sessions), { queue: core.queue, unreceived: () => [], core });
    try {
      const ts = await tools.open({ client: "remote|claude-ai", name: "default" });
      expect(ts.session.backend).toBe(backend);
    } finally { await sessions.close(); await gate.close(); }
  });
});

describe("the hub's own browser has no screen", () => {
  beforeEach(() => { vi.stubEnv("SONBAL_SCREEN", "none"); });
  afterEach(() => { vi.unstubAllEnvs(); });
  let core: TCore;
  let backend: FakeBackend;
  let sessions: ControlSessions;
  let cdpGate: CdpGate;
  let toolset: Toolset;
  let deps: { [K in keyof LoginToolDeps]: ReturnType<typeof vi.fn> };
  const session = (): Session => new Session({ id: "s1", client: "claude-ai", route: "remote", capabilities: {} });
  const ctx = (s: Session): ToolCtx => ({ session: s, requestId: 1, resent: false });
  const textOf = (r: unknown): Record<string, unknown> => JSON.parse(((r as { content: [{ text: string }] }).content[0]).text) as Record<string, unknown>;

  beforeEach(async () => {
    const clock = fakeClock();
    backend = new FakeBackend();
    backend.tabList.push(tabOf(5, { windowId: 7, url: "https://hub.example/", title: "Page" }));
    core = await testCore({ clock });
    const jobs = new JobHub({ clock: core.clock });
    core.hubBrowsers = new HubBrowsers(jobs, { hubBrowser: () => true, clock: core.clock });
    sessions = new ControlSessions(core, () => backend);
    cdpGate = new CdpGate(core, (s) => sessions.bySecret(s));
    const control = makeControl(core, cdpGate, sessions);
    core.control = control;
    core.browserTools = new ToolSessions(control, { queue: core.queue, unreceived: () => [], core });
    deps = {
      signIn: vi.fn(async () => ({ state: "needs_user" as const, method: "vault" as const, site: "demo", origin: "https://demo.example", asks: "code" as const, hints: [] })),
      judgeOnce: vi.fn(async () => "pending" as const),
      shot: vi.fn(),
    };
    toolset = new Toolset(core as Core);
    toolset.register(browserSpec(tabsSpec(core), core));
    toolset.register(browserSpec(loginSpec(core, deps as unknown as LoginToolDeps), core));
  });
  afterEach(async () => { await sessions.close(); await cdpGate.close(); await core.close(); });

  it("show on the hub browser is refused with HUB_NO_SCREEN", async () => {
    const r = textOf(await toolset.call("browser_tabs", { action: "new", url: "https://hub.example/" }, ctx(session())));
    expect(r.ok).toBe(true);
    const shown = textOf(await toolset.call("browser_tabs", { action: "show" }, ctx(session())));
    expect(shown.ok).toBe(false);
    expect(JSON.stringify(shown)).toContain(HUB_NO_SCREEN);
    expect(backend.calls.filter((c) => /^updateWindow\(|"active":true|"focused":true/.test(c))).toEqual([]);
  });

  it("browser_login needs_user on the hub browser says the hub has no screen", async () => {
    const r = textOf(await toolset.call("browser_login", { site: "demo", url: "https://demo.example/login" }, ctx(session())));
    expect(r).toMatchObject({ ok: true, data: { state: "needs_user" } });
    expect(r.next_steps).toEqual([HUB_NO_SCREEN]);
    expect(HUB_NO_SCREEN).toMatch(/hub's browser has no screen; turn on a PC with your browser/);
  });
});

describe("J16 on a hub with a browser of its own", () => {
  const SITE = "{{secret:site.demo.password}}";
  let core: TCore;
  afterEach(async () => { await core.close(); });

  it("an attached session never reaches the hub's own browser, even when its PC has none", async () => {
    core = await testCore();
    const jobs = new JobHub({ clock: core.clock });
    core.hubBrowsers = new HubBrowsers(jobs, { hubBrowser: () => true, clock: core.clock });
    const local = vi.fn(async () => ({ ok: true as const, data: "ran on the hub" }));
    const session = new Session({ id: "s1", client: "pc-shim", route: "attached", node: "pc-1", capabilities: {} } as never);
    const { hubBrowserCall } = await import("../../../src/server/browser-forward.js");
    const env = await hubBrowserCall(core, { session, requestId: 1, resent: false }, "browser", { cmds: ["open https://demo.example"] }, local);
    expect(env).toMatchObject({ ok: false, cause: "no_browser" });
    expect(local).not.toHaveBeenCalled();
  });

  it("hub.browser_control: false keeps connected apps out of this machine's browser, and says so", async () => {
    core = await testCore({ config: "hub:\n  browser_control: false\n" });
    vi.spyOn(core.extension, "paired").mockReturnValue(true);
    core.control = {} as Control;
    core.hubBrowsers = new HubBrowsers(new JobHub({ clock: core.clock }), { hubBrowser: (s) => s?.route === "local" || core.config.get().hub.browser_control, clock: core.clock });
    const local = vi.fn(async () => ({ ok: true as const, data: "ran here" }));
    const { hubBrowserCall } = await import("../../../src/server/browser-forward.js");
    const run = (route: "remote" | "local") => hubBrowserCall(core, { session: new Session({ id: route, client: "app", route, capabilities: {} } as never), requestId: 1, resent: false }, "browser", { cmds: ["get url"] }, local);
    expect(await run("remote")).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "hub.browser_control" });
    expect(local).not.toHaveBeenCalled();
    expect(await run("local")).toMatchObject({ ok: true, data: "ran here" });
  });

  it("site entries are refused off the device on every route, except a hub session in the hub's own browser", () => {
    for (const route of ["remote", "attached"]) {
      expect(() => refuseSiteOffDevice(route, SITE)).toThrow(/J16/);
      expect(() => refuseSiteOffDevice(route, SITE, "device")).toThrow(/J16/);
    }
    expect(() => refuseSiteOffDevice("remote", SITE, "hub_browser")).not.toThrow();
    // An attached session never runs in the hub's browser (10.1); the second layer refuses it even there.
    expect(() => refuseSiteOffDevice("attached", SITE, "hub_browser")).toThrow(/J16/);
    expect(() => refuseSiteOffDevice("local", SITE)).not.toThrow();
  });

  it("a call that runs on a hub is the hub's own browser; on a PC it is the device", async () => {
    core = await testCore();
    expect(siteWhere(core)).toBe("device");
    core.hubBrowsers = new HubBrowsers(new JobHub({ clock: core.clock }), { hubBrowser: () => true, clock: core.clock });
    expect(siteWhere(core)).toBe("hub_browser");
  });
});
