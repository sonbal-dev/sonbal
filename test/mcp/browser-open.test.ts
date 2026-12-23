// browser_open (design 5.3, 6.3): refused off this computer; the window is shown at once; when its tab or the window
// closes, the registrable domains of the cookies it created are recorded as signed-in sites. A fake browser session
// stands in for the window, except in the last block (a real browser, headless, skipped without one).
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Core } from "../../src/core/index.js";
import { isPrivateIp } from "../../src/core/netaddr.js";
import { Lifecycle } from "../../src/daemon/lifecycle.js";
import { SonbalError } from "../../src/core/types.js";
import { Session } from "../../src/mcp/session.js";
import { browserOpenTool, NO_PC_REFUSAL, OWN_BROWSER_NOTE, PC_NO_BROWSER_OPEN, REMOTE_WINDOW_REFUSAL, type BrowserOpenHub } from "../../src/mcp/tools/browser-open.js";
import { registerCoreTools, type AdminLinks } from "../../src/mcp/tools/index.js";
import type { ToolCtx } from "../../src/mcp/toolset.js";
import { findBrowser } from "../../src/web/browser/find.js";
import { LocalRenderer } from "../../src/web/browser/renderer.js";
import { BrowserSession, type PlaywrightModule } from "../../src/web/browser/session.js";
import { DedicatedWindow, OPENED_NOTE, type WindowRenderer } from "../../src/web/browser/window.js";
import type { Connection } from "../../src/web/extension/hub.js";
import type { Renderer } from "../../src/web/render-types.js";
import { VERSION } from "../../src/version.js";
import { JobHub } from "../../src/server/jobs.js";
import { fakePc, type Answer, type SeenJob } from "../helpers/fake-pc.js";
import { cleanupEach, removeHome } from "../helpers/cleanups.js";
import { connect, text } from "../helpers/mcp.js";
import { TEST_SESSION, testCore } from "../helpers/test-core.js";
import { waitFor } from "../helpers/wait.js";
import { tmpDir } from "../helpers/tmp-dir.js";
import { blockAdminRequests } from "../helpers/admin-block.js";

afterEach(() => { vi.unstubAllEnvs(); });

const links: AdminLinks = { secretUrl: () => "fake", open: async () => false, adminUrl: () => "fake", approvalUrl: () => "fake" };
const parse = (r: Parameters<typeof text>[0]) => JSON.parse(text(r));
const cleanups = cleanupEach();

async function core(config?: string): Promise<Core> {
  const c = await testCore(config !== undefined ? { config } : {});
  cleanups.push(async () => { await c.close(); await removeHome(c.paths.home); });
  return c;
}
const ctx = (route: Session["info"]["route"] = "local"): ToolCtx => ({ session: new Session({ ...TEST_SESSION, route }), requestId: 1, resent: false });

interface FakeCookie { name: string; domain: string; path: string; value: string }

/** A page of the fake browser: goto and navigate fire its request and navigation events; close() is the user closing it. */
class FakePage extends EventEmitter {
  gotos: string[] = [];
  closed = false;
  private at = "about:blank";
  readonly frame = { url: (): string => this.at };
  constructor(private readonly ctx: FakeContext) { super(); }
  url(): string { return this.at; }
  isClosed(): boolean { return this.closed; }
  mainFrame(): unknown { return this.frame; }
  /** A main-frame navigation through `hops` (redirects) to the last one. */
  navigate(...hops: string[]): void {
    for (const u of hops) this.emit("request", { isNavigationRequest: () => true, frame: () => this.frame, url: () => u });
    this.at = hops[hops.length - 1]!;
    this.emit("framenavigated", this.frame);
  }
  async goto(u: string): Promise<null> { this.gotos.push(u); this.navigate(u); return null; }
  async bringToFront(): Promise<void> {}
  async opener(): Promise<null> { return null; }
  async close(): Promise<void> { this.closed = true; this.ctx.tabs.splice(this.ctx.tabs.indexOf(this), 1); this.emit("close", this); }
}

class FakeContext extends EventEmitter {
  jar: FakeCookie[] = [];
  tabs: FakePage[] = [];
  reads = 0;
  constructor(private readonly browser: FakeBrowser) { super(); }
  async cookies(): Promise<FakeCookie[]> {
    if (!this.browser.connected) throw new Error("Target page, context or browser has been closed");
    this.reads++;
    return this.jar.map((c) => ({ ...c }));
  }
  pages(): FakePage[] { return [...this.tabs]; }
  async newPage(): Promise<FakePage> { const p = new FakePage(this); this.tabs.push(p); this.emit("page", p); return p; }
}

class FakeBrowser extends EventEmitter {
  connected = true;
  isConnected(): boolean { return this.connected; }
  /** The user closes the window: the browser ends and its cookies can no longer be read. */
  gone(): void { this.connected = false; this.emit("disconnected", this); }
}

function fakeSession(o: { fail?: SonbalError } = {}) {
  const browser = new FakeBrowser();
  const context = new FakeContext(browser);
  const gets: Array<{ visible: boolean; proxy?: string }> = [];
  const session = {
    gets,
    get: async (q: { visible: boolean; proxy?: string }) => {
      gets.push({ visible: q.visible, ...(q.proxy ? { proxy: q.proxy } : {}) });
      if (o.fail) throw o.fail;
      return { browser, context, visible: q.visible };
    },
    touch: () => {}, onExit: () => () => {}, running: undefined,
  } as unknown as BrowserSession & { gets: typeof gets };
  return { browser, context, session };
}

/** A renderer stand-in whose tabs are those in `owned`. */
const rendererOf = (session: BrowserSession, owned: Set<unknown> = new Set()): WindowRenderer => ({
  session, ownsPage: async (p: unknown) => owned.has(p), withEgress: async (use: (proxy: string) => Promise<unknown>) => use("127.0.0.1:9999"),
}) as unknown as WindowRenderer;

const cookie = (name: string, domain: string): FakeCookie => ({ name, domain, path: "/", value: "secret-value-123" });
/** The signed-in-sites notices, oldest first. */
const notices = (c: Core): string[] => c.notices.list().filter((n) => n.kind === "login_hosts_recorded").map((n) => n.message).reverse();
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe("browser_open off this computer", () => {
  it("a remote or attached session is refused before anything opens", async () => {
    for (const route of ["remote", "attached"] as const) {
      const c = await connect({ route, register: (ts, k) => registerCoreTools(ts, k, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] }) });
      const r = parse(await c.call("browser_open", { url: "https://nid.naver.com/" }));
      expect(r).toMatchObject({ ok: false, cause: "bad_request", error: REMOTE_WINDOW_REFUSAL });
      expect(r.error).toBe("the dedicated window opens on the machine you use, and this computer is not a hub with attached PCs to open it on");
      expect(r.next_steps[0]).toContain("sonbal browser open <url>");
      await c.core.close();
    }
  });

  it("is a write tool, audited with its address", async () => {
    const c = await connect({ route: "remote", register: (ts, k) => registerCoreTools(ts, k, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] }) });
    const tool = (await c.client.listTools()).tools.find((t) => t.name === "browser_open");
    expect(tool?.annotations?.readOnlyHint).toBe(false);
    await c.call("browser_open", { url: "https://example.com/sign-in" });
    const audit = await c.core.audit.query({});
    expect(audit.find((r) => r.tool === "browser_open")?.note).toBe('args {"url":"https://example.com/sign-in"}');
    await c.core.close();
  });
});

describe("browser_open on a hub, from an attached or remote session", () => {
  const BROWSER_PC = ["notify", "open_url", "browser.read", "browser.open"];
  const quick = (): JobHub => new JobHub({ timers: { every: () => () => {}, after: (fn) => { const t = setTimeout(fn, 5); return () => clearTimeout(t); } } });
  const opened = (job: SeenJob): Answer => (job.kind === "browser.open" ? { ok: true, data: { opened: "extension" } } : { ok: true });
  async function hubCall(route: "attached" | "remote", jobs: JobHub, args: Record<string, unknown> = { url: "https://example.com/sign-in" }) {
    const c = await connect({
      route,
      register: (ts, k) => { k.nodeJobs = jobs; registerCoreTools(ts, k, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] }); },
    });
    if (route === "attached") { c.session.info.node = "n1"; c.session.info.pc = "pc-n1"; }
    cleanups.push(() => c.core.close());
    return { c, r: parse(await c.call("browser_open", args)) };
  }

  it("an attached session opens the page on its own PC, with a 15 s deadline", async () => {
    const jobs = quick();
    const own = fakePc(jobs, "n1", opened, { capabilities: BROWSER_PC });
    const other = fakePc(jobs, "n2", opened, { capabilities: BROWSER_PC, last_request: "2999-01-01T00:00:00Z" });
    const send = vi.spyOn(jobs, "send");
    const { r } = await hubCall("attached", jobs);
    expect(r).toMatchObject({ ok: true, data: { opened_on: "pc-n1", where: "extension" }, note: "sign in there, then read again", next_steps: expect.any(Array) });
    expect(own.jobs.map((j) => [j.kind, j.args])).toEqual([["browser.open", { url: "https://example.com/sign-in" }]]);
    expect(other.jobs).toEqual([]);
    expect(send).toHaveBeenCalledWith("n1", "browser.open", { url: "https://example.com/sign-in" }, 15_000);
  });

  it("a file of the user's computer, address or path, goes to the PC as given; the PC opens it and says so", async () => {
    const jobs = quick();
    const pc = fakePc(jobs, "n1", (j) => (j.kind === "browser.open" ? { ok: true, data: { opened: "file" } } : { ok: true }), { capabilities: BROWSER_PC });
    const { r } = await hubCall("remote", jobs, { url: "C:\\회계\\보고서.pdf" });
    expect(r).toMatchObject({ ok: true, data: { opened_on: "pc-n1", where: "file", opened: "C:\\회계\\보고서.pdf" } });
    expect(r.next_steps).toBeUndefined();
    const { r: r2 } = await hubCall("remote", jobs, { url: "file:///C:/a/b.pdf#page=5" });
    expect(r2).toMatchObject({ ok: true, data: { where: "file", opened: "file:///C:/a/b.pdf#page=5" } });
    // A network folder's file is for the PC to judge (browser.network_files is its setting).
    const { r: r3 } = await hubCall("remote", jobs, { url: "file://nas/share/a.pdf" });
    expect(r3).toMatchObject({ ok: true });
    expect(pc.jobs.map((j) => j.args)).toEqual([{ url: "C:\\회계\\보고서.pdf" }, { url: "file:///C:/a/b.pdf#page=5" }, { url: "file://nas/share/a.pdf" }]);
  });

  it("a remote session opens the page on the PC used most recently", async () => {
    const jobs = quick();
    const a = fakePc(jobs, "n1", opened, { capabilities: BROWSER_PC });
    const b = fakePc(jobs, "n2", (j) => (j.kind === "browser.open" ? { ok: true, data: { opened: "dedicated" } } : { ok: true }), { capabilities: BROWSER_PC, last_request: "2999-01-01T00:00:00Z" });
    const { r } = await hubCall("remote", jobs);
    expect(r).toMatchObject({ ok: true, data: { opened_on: "pc-n2", where: "dedicated" }, note: "sign in there, then read again" });
    expect(a.jobs).toEqual([]);
    expect(b.jobs).toHaveLength(1);
  });

  it("a PC online without a browser says so; with no PC online the refusal says that (a hub without a screen)", async () => {
    vi.stubEnv("SONBAL_SCREEN", "none");
    for (const route of ["attached", "remote"] as const) {
      const jobs = quick();
      const pc = fakePc(jobs, "n1", opened, { capabilities: ["notify", "open_url", "web.fetch"] });   // no browser.open
      const { r } = await hubCall(route, jobs);
      expect(r).toMatchObject({ ok: false, cause: "unreachable", error: PC_NO_BROWSER_OPEN, next_steps: [expect.stringContaining("install Chrome or Edge")] });
      expect(pc.jobs).toEqual([]);
      const { r: none } = await hubCall(route, quick());
      expect(none).toMatchObject({ ok: false, cause: "unreachable", error: NO_PC_REFUSAL });
    }
  });

  it("the PC's own advice comes back with its failure", async () => {
    const jobs = quick();
    fakePc(jobs, "n1", () => ({ ok: false, error: "the extension is not connected", cause: "unreachable", extra: { next_steps: ["start your browser on that PC"] } }), { capabilities: BROWSER_PC });
    const { r } = await hubCall("attached", jobs);
    expect(r).toMatchObject({ ok: false, cause: "unreachable", next_steps: ["start your browser on that PC"] });
  });

  it("an attached session never falls back to another PC", async () => {
    const jobs = quick();
    const other = fakePc(jobs, "n2", opened, { capabilities: BROWSER_PC });
    const { r } = await hubCall("attached", jobs);
    expect(r).toMatchObject({ ok: false, error: "no attached PC is online to open this page" });
    expect(other.jobs).toEqual([]);
  });

  it("a PC that does not answer is a failure with its reason", async () => {
    const jobs = quick();
    fakePc(jobs, "n1", () => "silent", { capabilities: BROWSER_PC });
    const { r } = await hubCall("remote", jobs);
    expect(r).toMatchObject({ ok: false, cause: "unreachable", error: expect.stringContaining("the PC did not answer") });
  });

  it("the admin page and a non-http address are refused before any job", async () => {
    const jobs = quick();
    const pc = fakePc(jobs, "n1", opened, { capabilities: BROWSER_PC });
    const c = await connect({
      route: "remote",
      register: (ts, k) => { k.nodeJobs = jobs; k.selfOrigins = new Set(["http://127.0.0.1:7662"]); blockAdminRequests(k); registerCoreTools(ts, k, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] }); },
    });
    cleanups.push(() => c.core.close());
    expect(parse(await c.call("browser_open", { url: "http://127.0.0.1:7662/approvals" }))).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "admin_page" });
    expect(parse(await c.call("browser_open", { url: "ftp://example.com/a" }))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(pc.jobs).toEqual([]);
  });
});

/** A connected (or paired) extension of the user's Chrome, whose open requests are recorded and answered by `answer`. */
function fakeHub(o: { connected?: boolean; paired?: boolean; answer?: () => Promise<unknown> } = {}) {
  const conn: Connection = {
    pairing: { id: "p1", name: "Chrome 157", browser: { name: "chrome", version: "157.0" }, created: 0, last_seen: 0 },
    browser: { name: "chrome", version: "157.0" }, build: VERSION, since: 1, lastSignal: 1,
  };
  const requests: Array<{ conn: Connection; op: string; payload: Record<string, unknown>; timeoutMs: number }> = [];
  const hub: BrowserOpenHub = {
    pick: () => (o.connected === false ? undefined : conn),
    pairings: { list: () => (o.paired === false ? [] : [conn.pairing]) },
    request: async (c, op, payload, opts) => { requests.push({ conn: c, op, payload, timeoutMs: opts.timeoutMs }); return (o.answer ?? (async () => ({})))(); },
  };
  return { hub, requests, conn };
}

/**
 * A core whose reads go to the user's browser first (the extension renderer is one of its renderers). `connection` is
 * the renderer's wait for an extension that is away (ExtensionRenderer.connection).
 */
async function coreWithExtension(config?: string, connection?: (o: { onProgress?: (m: string) => void }) => Promise<Connection>): Promise<Core> {
  const extension = {
    id: "extension", label: "your browser", render: async () => { throw new Error("not used"); },
    ...(connection ? { connection } : {}),
  } as unknown as Renderer;
  const c = await testCore({ renderers: [extension], ...(config !== undefined ? { config } : {}) });
  cleanups.push(async () => { await c.close(); await removeHome(c.paths.home); });
  return c;
}

describe("browser_open in the user's own browser (extension connected)", () => {
  it("asks the extension to open the address in a focused tab and says the sign-in stays in that browser; no dedicated window", async () => {
    const c = await coreWithExtension();
    const f = fakeSession();
    const h = fakeHub();
    const tool = browserOpenTool(c, { window: new DedicatedWindow(c, { session: f.session }), hub: h.hub });
    const r = await tool.handler({ url: "https://nid.naver.com/nidlogin.login#x" }, ctx());
    expect(r).toEqual({
      ok: true, data: { opened: "https://nid.naver.com/nidlogin.login#x", window: "your browser", browser: "Chrome 157" },
      note: OWN_BROWSER_NOTE("your Chrome"),
      next_steps: ["When the user says they are done, read the page again with read_url (fresh: true).", expect.stringMatching(/do not act on this tab.*browser_tabs/)],
    });
    expect(OWN_BROWSER_NOTE("your Chrome")).toBe("opened in a new tab of your Chrome; sign in or pass the check there. The sign-in stays in that browser, "
      + "which read_url reads with, so read the page again afterwards");
    expect(h.requests).toEqual([{ conn: h.conn, op: "open", payload: { url: "https://nid.naver.com/nidlogin.login#x" }, timeoutMs: expect.any(Number) }]);
    expect(f.session.gets).toEqual([]);
    expect(tool.description).toContain("the user's own browser");
  });

  it("refuses the admin page and a non-http address before asking the extension", async () => {
    const c = await coreWithExtension();
    c.selfOrigins = new Set(["http://127.0.0.1:7662"]);
    blockAdminRequests(c);
    const h = fakeHub();
    const tool = browserOpenTool(c, { window: new DedicatedWindow(c, { session: fakeSession().session }), hub: h.hub });
    expect(await tool.handler({ url: "http://127.0.0.1:7662/approvals" }, ctx())).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "admin_page" });
    expect(await tool.handler({ url: "file:///etc/passwd" }, ctx())).toMatchObject({ ok: false, cause: "bad_request" });
    expect(await tool.handler({ url: "https://user:pw@example.com/" }, ctx())).toMatchObject({ ok: false, cause: "bad_request" });
    expect(h.requests).toEqual([]);
  });

  it("an extension that fails to open it is a failure with its cause, not a silent switch to the dedicated window", async () => {
    const c = await coreWithExtension();
    const f = fakeSession();
    const h = fakeHub({ answer: async () => { throw new SonbalError("unreachable", "the browser extension disconnected during the request"); } });
    const tool = browserOpenTool(c, { window: new DedicatedWindow(c, { session: f.session }), hub: h.hub });
    const r = await tool.handler({ url: "https://example.com/sign-in" }, ctx());
    expect(r).toMatchObject({ ok: false, cause: "unreachable", error: expect.stringContaining("your Chrome did not open the address") });
    expect(String(r.error)).toContain("the browser extension disconnected during the request");
    expect(r.next_steps).toEqual([expect.stringContaining("browser_open")]);
    expect(f.session.gets).toEqual([]);
  });

  it("the dedicated window when reads of the address do not go to the user's browser: not connected, use dedicated, an excluded host, deny, no extension renderer", async () => {
    const cases: Array<{ config?: string; url?: string; connected?: boolean; paired?: boolean; extension?: boolean }> = [
      { connected: false, paired: false },
      { config: "web:\n  browser:\n    use: dedicated\n" },
      { config: "web:\n  browser:\n    exclude: [bank.example.com]\n", url: "https://login.bank.example.com/" },
      { config: "network:\n  private_addresses: deny\n" },
      { extension: false },
    ];
    for (const k of cases) {
      const c = k.extension === false ? await core(k.config) : await coreWithExtension(k.config);
      const f = fakeSession();
      const h = fakeHub({ connected: k.connected ?? true, ...(k.paired !== undefined ? { paired: k.paired } : {}) });
      const renderer = rendererOf(f.session);
      const tool = browserOpenTool(c, { window: new DedicatedWindow(c, { renderer, downloadsDir: "/files/dl" }), hub: h.hub });
      const r = await tool.handler({ url: k.url ?? "https://example.com/sign-in" }, ctx());
      expect(r, JSON.stringify(k)).toMatchObject({ ok: true, data: { window: "dedicated", downloads: "/files/dl" } });
      expect(h.requests, JSON.stringify(k)).toEqual([]);
      expect(f.session.gets, JSON.stringify(k)).toHaveLength(1);
    }
  });
});

describe("browser_open while a pairing exists but its extension is away (ruling R31)", () => {
  it("waits for the extension like a read, then opens the address in the user's browser; no dedicated window", async () => {
    const h = fakeHub({ connected: false });
    let waited = 0;
    const c = await coreWithExtension(undefined, async (o) => { waited++; o.onProgress?.("waiting up to 35 s for the extension in your Chrome to connect"); return h.conn; });
    const f = fakeSession();
    const tool = browserOpenTool(c, { window: new DedicatedWindow(c, { session: f.session }), hub: h.hub });
    const r = await tool.handler({ url: "https://example.com/sign-in" }, ctx());
    expect(r).toMatchObject({ ok: true, data: { window: "your browser", browser: "Chrome 157" } });
    expect(waited).toBe(1);
    expect(h.requests).toEqual([expect.objectContaining({ op: "open", payload: { url: "https://example.com/sign-in" } })]);
    expect(f.session.gets).toEqual([]);
  });

  it("an extension that does not connect, or waits to be accepted: ok false with what to do, never the dedicated window", async () => {
    const cases: Array<{ thrown: SonbalError; advice: RegExp }> = [
      { thrown: new SonbalError("unreachable", "not connected after 35 s (browser started: yes)", { skip: true, extension: "not_connected" }), advice: /^start your browser .*browser_open again/ },
      { thrown: new SonbalError("unreachable", "not connected (browser not running; web.browser.launch is false)", { skip: true, extension: "not_connected" }), advice: /^start your browser/ },
      { thrown: new SonbalError("unreachable", "waiting for you to accept the extension (admin page or sonbal browser status)", { skip: true, extension: "pending" }), advice: /^accept the extension connection/ },
    ];
    for (const k of cases) {
      const c = await coreWithExtension(undefined, async () => { throw k.thrown; });
      const f = fakeSession();
      const h = fakeHub({ connected: false });
      const tool = browserOpenTool(c, { window: new DedicatedWindow(c, { session: f.session }), hub: h.hub });
      const r = await tool.handler({ url: "https://example.com/sign-in" }, ctx());
      expect(r, k.thrown.message).toMatchObject({ ok: false, cause: "unreachable", error: expect.stringContaining(`(${k.thrown.message})`) });
      expect(String(r.error)).toContain("was not opened in the dedicated window");
      expect(r.next_steps).toEqual([expect.stringMatching(k.advice)]);
      expect(h.requests).toEqual([]);
      expect(f.session.gets).toEqual([]);
    }
  });

  it("under web.browser.use: extension with no pairing: ok false with the install advice, never the dedicated window", async () => {
    const c = await coreWithExtension("web:\n  browser:\n    use: extension\n");
    const f = fakeSession();
    const h = fakeHub({ connected: false, paired: false });
    const tool = browserOpenTool(c, { window: new DedicatedWindow(c, { session: f.session }), hub: h.hub });
    const r = await tool.handler({ url: "https://example.com/sign-in" }, ctx());
    expect(r).toMatchObject({ ok: false, cause: "unreachable", error: expect.stringContaining("(not installed)") });
    expect(r.next_steps).toEqual(["install the Sonbal extension in your everyday browser: `sonbal browser extension install`"]);
    expect(f.session.gets).toEqual([]);
  });
});

describe("browser_open with a fake window", () => {
  it("opens at once and says where downloads go; on close it records the sites the user went to that got new cookies, read before the window went", async () => {
    const c = await core();
    const f = fakeSession();
    f.context.jar = [cookie("NNB", ".naver.com"), cookie("old", "old.example.org")];
    f.context.tabs.push(new FakePage(f.context));   // the blank tab a fresh window shows: used, not a second tab
    const tool = browserOpenTool(c, { window: new DedicatedWindow(c, { session: f.session, pollMs: 20, downloadsDir: "/files/dl" }) });
    const r = await tool.handler({ url: "https://nid.naver.com/nidlogin.login#x" }, ctx());
    expect(r).toMatchObject({
      ok: true, data: { opened: "https://nid.naver.com/nidlogin.login", window: "dedicated", downloads: "/files/dl" },
      note: `${OPENED_NOTE}; files you download there are copied to /files/dl`,
    });
    expect(OPENED_NOTE).toBe("opened; sign in or pass the check, then close the tab or window. When signing in, choose \"keep me signed in\" "
      + "(or similar): sign-ins that end when the browser closes are not kept");
    const desc = tool.description;
    expect(desc).toContain("choose \"keep me signed in\" (or similar); sign-ins that end when the browser closes are not kept");
    expect(f.session.gets).toEqual([{ visible: true }]);
    expect(f.context.tabs).toHaveLength(1);
    const tab = f.context.tabs[0]!;
    expect(tab.gotos).toEqual(["https://nid.naver.com/nidlogin.login"]);

    // The user signs in through a single sign-on host and lands back: new cookies on naver.com (which had one already)
    // and on the sign-on host; an ad network's third-party cookie on the page is no sign-in.
    tab.navigate("https://sso.example.co.kr/auth?x=1", "https://www.naver.com/");
    f.context.jar.push(cookie("NID_AUT", ".naver.com"), cookie("sid", "sso.example.co.kr"), cookie("IDE", ".ads.example.net"));
    const reads = f.context.reads;
    await waitFor(() => f.context.reads > reads + 1);
    f.browser.gone();
    await waitFor(() => notices(c).length === 1);
    expect(c.loginHosts.list().map((h) => [h.domain, h.where])).toEqual([["example.co.kr", "local"], ["naver.com", "local"]]);
    expect(notices(c)).toEqual(["signed-in sites recorded: example.co.kr, naver.com"]);
    expect(readFileSync(c.paths.notices, "utf8")).not.toContain("secret-value-123");
  });

  it("a page read_url renders in the window is not a sign-in, even with new cookies", async () => {
    const c = await core();
    const f = fakeSession();
    const owned = new Set<unknown>();
    const win = new DedicatedWindow(c, { renderer: rendererOf(f.session, owned), pollMs: 10 });
    await win.open("https://accounts.example.com/");
    // A read opens its tab in the same window and loads a news site that sets cookies.
    const read = await f.context.newPage();
    owned.add(read);
    read.navigate("https://news.example.org/article");
    f.context.jar.push(cookie("visitor", ".news.example.org"), cookie("SID", ".example.com"));
    const reads = f.context.reads;
    await waitFor(() => f.context.reads > reads + 1);
    f.browser.gone();
    await waitFor(() => notices(c).length === 1);
    expect(c.loginHosts.list().map((h) => h.domain)).toEqual(["example.com"]);
  });

  it("closing the last browser_open tab ends the sign-in and records at once; a later open starts a new one", async () => {
    const c = await core();
    const f = fakeSession();
    const win = new DedicatedWindow(c, { session: f.session, pollMs: 60_000 });
    await win.open("https://accounts.example.com/");
    f.context.jar.push(cookie("SID", ".example.com"));
    await f.context.tabs[0]!.close();
    await waitFor(() => c.loginHosts.has("example.com"));
    // The window stays open; cookies set now (no browser_open tab) are no sign-in.
    const other = await f.context.newPage();
    other.navigate("https://shop.example.net/");
    f.context.jar.push(cookie("cart", "shop.example.net"));
    // A blank tab that appeared meanwhile (a read about to load its page) is not taken: the window was not just launched.
    const blank = await f.context.newPage();
    await win.open("https://login.example.net/");
    expect(blank.gotos).toEqual([]);
    const mine = f.context.tabs.find((t) => t.gotos.length > 0)!;
    expect(mine.gotos).toEqual(["https://login.example.net/"]);
    f.context.jar.push(cookie("t", ".example.net"));
    await mine.close();
    await waitFor(() => notices(c).length === 2);   // the notice follows the record
    expect(notices(c)).toEqual(["signed-in sites recorded: example.com", "signed-in sites recorded: example.net"]);
    expect(f.browser.listenerCount("disconnected")).toBe(1);   // still following the window (downloads)
    f.browser.gone();
    await sleep(30);
    expect(f.browser.listenerCount("disconnected")).toBe(0);
    expect(f.context.listenerCount("page")).toBe(0);
    expect(notices(c)).toHaveLength(2);
  });

  it("flush (daemon shutdown) reads the cookies once more and records the sign-in before it returns", async () => {
    const c = await core();
    const f = fakeSession();
    const win = new DedicatedWindow(c, { session: f.session, pollMs: 60_000 });
    await win.open("https://accounts.example.com/");
    f.context.jar.push(cookie("SID", ".example.com"));   // just now: no reading has seen it
    await win.flush();
    expect(c.loginHosts.has("example.com")).toBe(true);
    expect(notices(c)).toEqual(["signed-in sites recorded: example.com"]);
    expect(f.browser.listenerCount("disconnected")).toBe(0);
  });

  it("flush does not wait more than a few seconds for a browser that is connected but no longer answers", async () => {
    const c = await core();
    const f = fakeSession();
    const win = new DedicatedWindow(c, { session: f.session, pollMs: 60_000 });
    await win.open("https://accounts.example.com/");
    f.context.cookies = () => new Promise(() => {});   // frozen
    const started = Date.now();
    await win.flush();
    expect(Date.now() - started).toBeLessThan(4_500);
    expect(f.browser.listenerCount("disconnected")).toBe(0);
  }, 10_000);

  it("holds the daemon while the window is open: no idle exit until the window ends", async () => {
    const c = await core();
    const f = fakeSession();
    let idle = 0;
    const lifecycle = new Lifecycle({ idleMs: () => 20, alwaysOn: () => false, onIdle: () => { idle++; } });
    const win = new DedicatedWindow(c, { session: f.session });
    win.holdWith((open) => lifecycle.hold(open));
    lifecycle.start();
    await win.open("https://example.com/");
    await sleep(80);
    expect(idle).toBe(0);
    f.browser.gone();
    await waitFor(() => idle === 1);
  });

  it("refuses the admin page, a non-http address and, under deny, a private address, before opening anything", async () => {
    const c = await core("network:\n  private_addresses: deny\n");
    c.selfOrigins = new Set(["http://127.0.0.1:7662"]);
    blockAdminRequests(c);
    const f = fakeSession();
    const tool = browserOpenTool(c, { window: new DedicatedWindow(c, { session: f.session }) });
    expect(await tool.handler({ url: "http://127.0.0.1:7662/approvals" }, ctx())).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "admin_page" });
    expect(await tool.handler({ url: "file:///etc/passwd" }, ctx())).toMatchObject({ ok: false, cause: "bad_request" });
    const lan = await tool.handler({ url: "http://192.168.0.10/" }, ctx());
    expect(lan).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "network.private_addresses" });
    expect(String(lan.error)).toContain("The window was not opened.");
    expect(f.session.gets).toEqual([]);
  });

  it("under deny the window opens behind the renderer's egress filter; a window open with other settings is refused with the step", async () => {
    const c = await core("network:\n  private_addresses: deny\n");
    const f = fakeSession();
    const held: string[] = [];
    const renderer: WindowRenderer = {
      session: f.session,
      withEgress: async (use) => { held.push("start"); try { return await use("127.0.0.1:9999"); } finally { held.push("end"); } },
      ownsPage: async () => false,
    } as WindowRenderer;
    const win = new DedicatedWindow(c, { renderer });
    await win.open("https://example.com/");
    expect(f.session.gets).toEqual([{ visible: true, proxy: "127.0.0.1:9999" }]);
    expect(held).toEqual(["start", "end"]);

    const blocked = new SonbalError("blocked_by_policy", "the dedicated window is open without the address filter (network.private_addresses changed)",
      { setting: "network.private_addresses", next_steps: ["Close the dedicated browser window, then try again."] });
    const g = fakeSession({ fail: blocked });
    const tool = browserOpenTool(c, { window: new DedicatedWindow(c, { renderer: { ...renderer, session: g.session } as WindowRenderer }) });
    expect(await tool.handler({ url: "https://example.com/" }, ctx("cli"))).toMatchObject({
      ok: false, cause: "blocked_by_policy", setting: "network.private_addresses", next_steps: ["Close the dedicated browser window, then try again."],
    });
  });

  it("the system's Downloads folder is kept once found; the home\\Downloads fallback (lookup failed) is looked up again", async () => {
    const c = await core();
    let calls = 0;
    let answer = { dir: "/home/u/Downloads", fallback: true };
    const win = new DedicatedWindow(c, { session: fakeSession().session, findDownloads: async () => { calls++; return answer; } });
    expect(await win.downloadsDir()).toBe("/home/u/Downloads");
    expect(await win.downloadsDir()).toBe("/home/u/Downloads");
    expect(calls).toBe(2);
    answer = { dir: "/data/내려받기", fallback: false };
    expect(await Promise.all([win.downloadsDir(), win.downloadsDir()])).toEqual(["/data/내려받기", "/data/내려받기"]);
    expect(await win.downloadsDir()).toBe("/data/내려받기");
    expect(calls).toBe(3);
  });

  it("discard stops following the window without recording (browser reset)", async () => {
    const c = await core();
    const f = fakeSession();
    const add = vi.spyOn(c.loginHosts, "add");
    const win = new DedicatedWindow(c, { session: f.session, pollMs: 10 });
    await win.open("https://example.com/");
    f.context.jar.push(cookie("a", ".example.com"));
    const reads = f.context.reads;
    await waitFor(() => f.context.reads > reads);
    win.discard();
    await f.context.tabs[0]!.close();
    f.browser.gone();
    await win.flush();
    expect(add).not.toHaveBeenCalled();
    expect(f.browser.listenerCount("disconnected")).toBe(0);
  });
});

// The devDependency stands in for the downloaded module, so these tests never download anything.
const devPlaywright = async (): Promise<PlaywrightModule> => await import("playwright-core");

describe.skipIf(!findBrowser())("browser_open in a real browser (headless)", () => {
  it("open, sign in, close: the domain is recorded; the user's download goes to Downloads, a read's download to the read", async () => {
    const c = await core();
    const server = createServer((q: IncomingMessage, r: ServerResponse) => {
      const path = new URL(q.url ?? "/", "http://x").pathname;
      if (path === "/signin") { r.writeHead(200, { "content-type": "text/html", "set-cookie": "session=abc; Path=/; Max-Age=3600" }); return r.end("<title>in</title><p>signed in</p>"); }
      if (path === "/file.pdf" || path === "/report.pdf") {
        r.writeHead(200, { "content-type": "application/pdf", "content-disposition": `attachment; filename="${path.slice(1)}"` });
        return r.end("%PDF-1.4\n%%EOF\n");
      }
      if (path === "/get-report") { r.writeHead(200, { "content-type": "text/html" }); return r.end("<script>location.href = '/report.pdf'</script>"); }
      r.writeHead(404); r.end();
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", () => ok()));
    cleanups.push(() => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); }));
    const port = (server.address() as AddressInfo).port;

    const session = new BrowserSession(c, { forceHeadless: true, loadPlaywright: devPlaywright });
    const renderer = new LocalRenderer(c, { session, proxy: { isPrivateIp: (ip) => (ip === "127.0.0.1" ? false : isPrivateIp(ip)) } });
    cleanups.push(async () => { await renderer.close(); await session.close(); });
    const downloads = tmpDir("sonbal-downloads-");
    cleanups.push(() => removeHome(downloads));
    const win = new DedicatedWindow(c, { renderer, downloadsDir: downloads, pollMs: 200 });

    await win.open(`http://localhost:${port}/signin`);
    expect(session.running?.visible).toBe(true);
    const handle = await session.get({ visible: true });
    await waitFor(async () => (await handle.context.cookies()).some((k) => k.name === "session"), 10_000);

    // The user downloads a file in the window: it lands in Downloads under its own name, a second one beside it.
    await win.open(`http://localhost:${port}/file.pdf`);
    await waitFor(() => readdirSync(downloads).includes("file.pdf"), 10_000);
    await win.open(`http://localhost:${port}/file.pdf`);
    await waitFor(() => readdirSync(downloads).includes("file (1).pdf"), 10_000);
    // A read in the same (visible) browser still gets its own download, and it does not land in Downloads.
    const res = await renderer.render({ url: `http://localhost:${port}/get-report`, timeout_ms: 15_000, max_bytes: 1_000_000, denyPrivate: false });
    expect(res).toMatchObject({ kind: "file", file: { name: "report.pdf" } });
    expect(readdirSync(downloads).sort()).toEqual(["file (1).pdf", "file.pdf"]);
    // A read in the window that gets a cookie of another site (127.0.0.1) is no sign-in.
    await renderer.render({ url: `http://127.0.0.1:${port}/signin`, timeout_ms: 15_000, max_bytes: 1_000_000, denyPrivate: false });
    expect((await handle.context.cookies()).filter((k) => k.name === "session").map((k) => k.domain).sort()).toEqual(["127.0.0.1", "localhost"]);

    await new Promise((r) => setTimeout(r, 500));   // a reading after the sign-in
    await session.close();
    await waitFor(() => c.loginHosts.has("localhost"), 10_000);
    expect(notices(c)).toEqual(["signed-in sites recorded: localhost"]);
  }, 60_000);
});
