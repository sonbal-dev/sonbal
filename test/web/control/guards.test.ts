// The tab guards (B1 Task 16, design 5 6.2, 6.3 and 9.5, J15): Chrome's warning pages, local files, unattachable tabs,
// and the user's cancel and pause. The classifier and the file rule are pure; the rest runs a session on a FakeBackend
// with raw CDP clients on a fake socket.
import { execSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { linkSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { CallQueue } from "../../../src/core/calls.js";
import { interstitialType, localFileBlocked, localFileRefusal, REAL_FS, type WarningPassHook } from "../../../src/web/control/guards.js";
import { SessionQueue } from "../../../src/web/control/queue.js";
import { ClientConn } from "../../../src/web/control/relay.js";
import type { ControlSession, SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { DANGER, type TabInfo } from "../../../src/web/extension/protocol.js";
import { isDefaultTitle } from "../../../src/web/warning-kind.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";
import { tmpDir } from "../../helpers/tmp-dir.js";

type Core = Awaited<ReturnType<typeof testCore>>;
type Msg = { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string; result?: unknown; error?: { code: number; message: string; data?: string; sonbal?: { cause?: string } } };

class FakeWs extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  onMessage: (m: Msg) => void = () => {};
  send(data: string): void { this.onMessage(JSON.parse(data) as Msg); }
  close(): void { this.readyState = 3; }
  terminate(): void { this.readyState = 3; }
}

/** A raw CDP client of a session; `events` keeps what it was told on its own. */
class TestClient {
  readonly ws = new FakeWs();
  readonly events: Msg[] = [];
  private nextId = 1;
  private readonly pending = new Map<number, (m: Msg) => void>();
  constructor(scope: ControlSession) {
    this.ws.onMessage = (m) => {
      if (typeof m.id !== "number") { this.events.push(m); return; }
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      p?.(m);
    };
    new ClientConn(scope, this.ws as unknown as WebSocket);
  }
  call(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Msg> {
    const id = this.nextId++;
    const p = new Promise<Msg>((resolve) => this.pending.set(id, resolve));
    this.ws.emit("message", Buffer.from(JSON.stringify({ id, method, params, ...(sessionId !== undefined ? { sessionId } : {}) })), false);
    return p;
  }
  async attach(t: Pick<TabInfo, "targetId">): Promise<string> {
    const m = await this.call("Target.attachToTarget", { targetId: t.targetId, flatten: true });
    if (m.error) throw new Error(m.error.message);
    return (m.result as { sessionId: string }).sessionId;
  }
}

const KEY_A: SessionKey = { client: "local|claude-code", name: "default" };
const KEY_B: SessionKey = { client: "local|other-agent", name: "default" };
const clock = { now: (): number => Date.now(), sleep: (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)) };
const tick = async (ms: number): Promise<void> => { await vi.advanceTimersByTimeAsync(ms); };
const fake = (): void => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] }); };

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;

async function start(config?: string): Promise<void> {
  core = await testCore({ clock, ...(config !== undefined ? { config } : {}) });
  sessions = new ControlSessions(core, () => backend);
}

beforeEach(async () => {
  backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/", title: "user" }));
});
afterEach(async () => {
  vi.useRealTimers();
  // The pure tests start no session.
  await (sessions as ControlSessions | undefined)?.close();
  await (core as Core | undefined)?.close();
  sessions = undefined as unknown as ControlSessions;
  core = undefined as unknown as Core;
});

const cdp = (tabId: number, method: string, params: Record<string, unknown>, sessionId?: string): void =>
  backend.emit({ kind: "cdp", tabId, method, params, ...(sessionId !== undefined ? { sessionId } : {}) });
const navigated = (tabId: number, url: string, more: Record<string, unknown> = {}): void =>
  cdp(tabId, "Page.frameNavigated", { frame: { id: `F${tabId}`, loaderId: "L", url, ...more }, type: "Navigation" });
const navError = (tabId: number, error: string, url: string, frameId = 0): void => backend.emit({ kind: "nav_error", tabId, frameId, url, error });
const titled = (tabId: number, title: string, url?: string): void => {
  const t = backend.tabList.find((x) => x.tabId === tabId)!;
  t.title = title;
  if (url !== undefined) t.url = url;
};
const sentMethods = (tabId?: number): string[] => backend.sent.filter((s) => tabId === undefined || s.tabId === tabId).map((s) => s.method);
const kinds = (s: ControlSession): string[] => s.events.since(0).map((e) => e.kind);
const blanked = (tabId: number): boolean => backend.calls.includes(`updateTab(${tabId}, {"url":"about:blank"})`);

/** A session with one opened tab and a client holding its root. */
async function opened(url = "https://work.example/", config?: string): Promise<{ s: ControlSession; tab: TabInfo; c: TestClient; root: string }> {
  await start(config);
  const s = await sessions.open(KEY_A);
  const tab = await s.openTab(url);
  const c = new TestClient(s);
  const root = await c.attach(tab);
  return { s, tab, c, root };
}

/** A hook that records its asks and answers `answer`. */
function passHook(answer: { passed: boolean; why?: string }): WarningPassHook & { asked: unknown[] } {
  const asked: unknown[] = [];
  return { asked, holdMs: 0, pass: async (w) => { asked.push(w); return answer; } };
}

describe("interstitialType (W6's rules, one classifier for the extension and the daemon)", () => {
  const BLOCKED = "net::ERR_BLOCKED_BY_CLIENT";

  it("Safe Browsing's titles over ERR_BLOCKED_BY_CLIENT are safe_browsing, in Korean and English, on http too", () => {
    for (const title of ["보안 오류", "Security error"]) {
      expect(interstitialType({ error: BLOCKED, title, url: "http://bad.example/", urls: ["http://bad.example/"] })).toBe("safe_browsing");
      expect(interstitialType({ error: BLOCKED, title, url: "https://bad.example/", urls: [] })).toBe("safe_browsing");
    }
    // The extension's DANGER answer (UI Automation saw Safe Browsing's buttons) is Safe Browsing whatever the title.
    expect(interstitialType({ error: BLOCKED, title: "plain.example", url: "http://plain.example/", urls: ["http://plain.example/"], why: DANGER })).toBe("safe_browsing");
  });

  it("HTTPS-First: ERR_BLOCKED_BY_CLIENT on http with the address's own title (www. left out too)", () => {
    expect(interstitialType({ error: BLOCKED, title: "plain.example", url: "http://plain.example/a", urls: ["http://plain.example/a"] })).toBe("https_first");
    expect(interstitialType({ error: BLOCKED, title: "plain.example", url: "http://www.plain.example/", urls: ["http://www.plain.example/"] })).toBe("https_first");
    expect(interstitialType({ error: BLOCKED, title: "", url: "http://plain.example/", urls: [] })).toBe("https_first");
  });

  it("certificate errors are certificate (passable or not), and so is the privacy error title", () => {
    expect(interstitialType({ error: "net::ERR_CERT_DATE_INVALID", title: "Privacy error", url: "https://old.example/", urls: [] })).toBe("certificate");
    expect(interstitialType({ error: "net::ERR_CERT_REVOKED", url: "https://revoked.example/", urls: [] })).toBe("certificate");
    expect(interstitialType({ error: "net::ERR_SSL_PINNED_KEY_NOT_IN_CERT_CHAIN", url: "https://pinned.example/", urls: [] })).toBe("certificate");
    expect(interstitialType({ title: "개인 정보 보호 오류", url: "https://x.example/", urls: [] })).toBe("certificate");
  });

  it("another title over ERR_BLOCKED_BY_CLIENT, or the address's own on https, is other", () => {
    expect(interstitialType({ error: BLOCKED, title: "Blocked by your organization", url: "http://plain.example/", urls: ["http://plain.example/"] })).toBe("other");
    expect(interstitialType({ error: BLOCKED, title: "plain.example", url: "https://plain.example/", urls: ["https://plain.example/"] })).toBe("other");
  });

  it("isDefaultTitle lives in the shared module (the extension imports it from there)", () => {
    expect(isDefaultTitle("example.com", ["https://www.example.com/"])).toBe(true);
    expect(isDefaultTitle("A page", ["https://example.com/"])).toBe(false);
  });
});

describe("localFileBlocked (J15)", () => {
  const win = { home: "C:\\Users\\u\\.sonbal", fileUrls: "allow" as const, platform: "win32" as const };
  const nix = { home: "/home/u/.sonbal", fileUrls: "allow" as const, platform: "linux" as const };

  it("blocks the home, the master key file and /proc, decoded, with .. resolved and \\ read as /", () => {
    expect(localFileBlocked("file:///C:/Users/u/.sonbal/vault/master.key", win)).toBe(true);
    expect(localFileBlocked("FILE:///c:/USERS/u/.SONBAL/x", win)).toBe(true);
    expect(localFileBlocked("file:///C:/Users/u/.sonbal", win)).toBe(true);
    expect(localFileBlocked("file:///C:/Users/u/docs/..%5C.sonbal%5Cvault", win)).toBe(true);
    expect(localFileBlocked("file:///home/u/.sonbal/../.sonbal/x", nix)).toBe(true);
    expect(localFileBlocked("file:///home/u/docs/%2E%2E/.sonbal/x", nix)).toBe(true);
    expect(localFileBlocked("file:///home/u/docs/..%2F.sonbal/x", nix)).toBe(true);
    expect(localFileBlocked("file:///home/u/docs/%2e%2e%2f.sonbal%2fvault", nix)).toBe(true);
    expect(localFileBlocked("file:///proc/self/environ", nix)).toBe(true);
    expect(localFileBlocked("file:///run/secrets/key", { ...nix, masterKeyFile: "/run/secrets/key" })).toBe(true);
    expect(localFileBlocked("view-source:file:///home/u/.sonbal/config.yaml", nix)).toBe(true);
  });

  it("allows another file:, a look-alike name, the home's case on Linux, and anything not file:", () => {
    expect(localFileBlocked("file:///home/u/docs/a.html", nix)).toBe(false);
    expect(localFileBlocked("file:///home/u/.sonbal-old/x", nix)).toBe(false);
    expect(localFileBlocked("file:///home/u/.SONBAL/x", nix)).toBe(false);
    expect(localFileBlocked("file:///C:/Users/u/docs/a.html", win)).toBe(false);
    expect(localFileBlocked("https://example.com/home/u/.sonbal/x", nix)).toBe(false);
    expect(localFileBlocked("about:blank", nix)).toBe(false);
  });

  it("m5: on macOS (case-insensitive by default) the home's other case is blocked too", () => {
    const mac = { home: "/Users/u/.sonbal", fileUrls: "allow" as const, platform: "darwin" as const };
    expect(localFileBlocked("file:///Users/u/.SONBAL/state/kv/x.json", mac)).toBe(true);
    expect(localFileBlocked("file:///users/U/.Sonbal", mac)).toBe(true);
    expect(localFileBlocked("file:///Users/u/.sonbal-old/x", mac)).toBe(false);
    expect(localFileBlocked("file:///run/secrets/KEY", { ...mac, masterKeyFile: "/run/secrets/key" })).toBe(true);
  });

  it("with deny every file: address is blocked", () => {
    expect(localFileBlocked("file:///home/u/docs/a.html", { ...nix, fileUrls: "deny" })).toBe(true);
    expect(localFileBlocked("https://example.com/", { ...nix, fileUrls: "deny" })).toBe(false);
  });
});

describe("localFileBlocked on Windows fails closed on forms Windows reads in other ways (C-1)", () => {
  const win = { home: "C:\\Users\\u\\.sonbal", fileUrls: "allow" as const, platform: "win32" as const };

  it("a host (an admin share, any UNC server), a device or extended path, a stream name, a trailing dot or space, an unparsable file:", () => {
    for (const url of [
      "file://127.0.0.1/C$/Users/u/.sonbal/vault/master.key",
      "file://server/share/anything.txt",
      "file:////./C:/Users/u/.sonbal/vault/master.key",
      "file:////%3F/C:/Users/u/.sonbal/vault/master.key",
      "file:////localhost/C$/Users/u/.sonbal/vault/master.key",
      "file:///C:/Users/u/.sonbal::$INDEX_ALLOCATION/vault/master.key",
      "file:///C:/Users/u/docs/key.txt::$DATA",
      "file:///C:/Users/u/docs/a.txt:stream",
      "file:///C:/Users/u/.sonbal./vault/master.key",
      "file:///C:/Users/u/.sonbal%20/vault/master.key",
      "file:///C:/Users/u/docs/key.txt.",
      "file://[bad/x",
    ]) expect(localFileBlocked(url, win), url).toBe(true);
  });

  it("network folders: those of the home network by default, of any server or none as set; never this computer or a Sonbal home by such a name", () => {
    const net = { ...win, networkFiles: "private" as const, ownHosts: () => ["MAIN", "192.168.0.7"] };
    for (const u of ["file://192.168.0.9/Plex/%EC%98%81%EC%83%81.html", "file:////nas/share/a.html", "file://nas.local/share/a.html"]) expect(localFileRefusal(u, net), u).toBeUndefined();
    for (const u of ["file://files.example.com/x/a.html", "file://8.8.8.8/x/a.html", "file:////files.example.com@SSL/x/a.html"]) {
      expect(localFileRefusal(u, net), u).toMatchObject({ kind: "network", setting: "browser.network_files" });
      expect(localFileRefusal(u, { ...net, networkFiles: "any" }), u).toBeUndefined();
    }
    expect(localFileRefusal("file://192.168.0.9/Plex/a.html", { ...net, networkFiles: "off" })).toMatchObject({ setting: "browser.network_files" });
    expect(localFileRefusal("file://192.168.0.9/Plex/a.html", { ...net, fileUrls: "deny" })).toMatchObject({ setting: "browser.file_urls" });
    for (const u of ["file://main/C$/Users/u/a.txt", "file://main.lan/Users/a.txt", "file://192.168.0.7/C$/a.txt", "file://127.0.0.1/C$/a.txt", "file:////2130706433/C$/a.txt",
      "file://nas/x/.sonbal/vault/v.json", "file://nas/x/master.key", "file:////./C:/a.txt", "file:////./C:/Users/u/.sonbal/vault/v.json", "file:////C:/a.txt", "file:////%3F/C:/a.txt", "file:////nas:80/x/a.txt", "file://nas/x/a.txt:stream", "file://nas/x/a.txt."]) {
      expect(localFileBlocked(u, { ...net, networkFiles: "any" }), u).toBe(true);
    }
  });

  it("a page in the workspace folder may be shown; the rest of the home may not", () => {
    const o = { ...win, workspace: "C:\\Users\\u\\.sonbal\\workspace" };
    expect(localFileBlocked("file:///C:/Users/u/.sonbal/workspace/page.html", o)).toBe(false);
    expect(localFileBlocked("file:///C:/Users/u/.sonbal/workspace/../vault/v.json", o)).toBe(true);
  });

  it("an ordinary other file, and localhost (which WHATWG reads as no host), stay allowed", () => {
    expect(localFileBlocked("file:///C:/Users/u/docs/a.html", win)).toBe(false);
    expect(localFileBlocked("file://localhost/C:/Users/u/docs/a.html", win)).toBe(false);
    expect(localFileBlocked("file:///C:/Users/u/docs/v1.2/a.html", win)).toBe(false);
  });
});

describe("localFileBlocked against the real file system (C-1)", () => {
  /** A home with a vault key, a key file outside it, and a plain file, as the reviewer's probe makes them. */
  function layout(): { base: string; home: string; key: string; plain: string; rule: Parameters<typeof localFileBlocked>[1] } {
    const base = realpathSync.native(tmpDir("j15-"));
    const home = join(base, ".sonbal");
    mkdirSync(join(home, "vault"), { recursive: true });
    writeFileSync(join(home, "vault", "master.key"), "SECRET");
    const key = join(base, "key.txt");
    writeFileSync(key, "SECRET2");
    const plain = join(base, "plain.html");
    writeFileSync(plain, "<p>hi</p>");
    return { base, home, key, plain, rule: { home, masterKeyFile: key, fileUrls: "allow", platform: process.platform, fs: REAL_FS } };
  }
  const url = (p: string): string => pathToFileURL(p).href;

  it("a plain other file stays allowed; the home and the key file are blocked", () => {
    const l = layout();
    expect(localFileBlocked(url(l.plain), l.rule)).toBe(false);
    expect(localFileBlocked(url(join(l.home, "vault", "master.key")), l.rule)).toBe(true);
    expect(localFileBlocked(url(l.key), l.rule)).toBe(true);
    expect(localFileBlocked(url(join(l.home, "vault", "not-yet")), l.rule)).toBe(true);
  });

  it.runIf(process.platform === "win32")("Windows: the probe's forms on real files are all blocked", () => {
    const l = layout();
    const H = l.home.replace(/\\/g, "/");
    const B = l.base.replace(/\\/g, "/");
    const drive = H.slice(0, 1);
    const rest = H.slice(3);
    const forms = [
      `file:///${H}./vault/master.key`,
      `file:///${H}%20/vault/master.key`,
      `file:///${H}::$INDEX_ALLOCATION/vault/master.key`,
      `file:///${B}/key.txt::$DATA`,
      `file:///${B}/key.txt.`,
      `file:////./${H}/vault/master.key`,
      `file:////%3F/${H}/vault/master.key`,
      `file://127.0.0.1/${drive}$/${rest}/vault/master.key`,
      `file:////localhost/${drive}$/${rest}/vault/master.key`,
    ];
    for (const f of forms) expect(localFileBlocked(f, l.rule), f).toBe(true);
    // The 8.3 short name of the home, where the volume makes one.
    const short = execSync(`cmd /c for %I in ("${l.home}") do @echo %~sI`).toString().trim();
    if (short.toLowerCase() !== l.home.toLowerCase()) {
      expect(localFileBlocked(`file:///${short.replace(/\\/g, "/")}/vault/master.key`, l.rule)).toBe(true);
      expect(localFileBlocked(`file:///${short.replace(/\\/g, "/")}/vault/missing`, l.rule)).toBe(true);
    }
  });

  it("a link into the home (a junction or symlink) and a hard link of the key file are blocked", () => {
    const l = layout();
    const link = join(l.base, "innocent");
    symlinkSync(l.home, link, process.platform === "win32" ? "junction" : "dir");
    expect(localFileBlocked(url(join(link, "vault", "master.key")), l.rule)).toBe(true);
    expect(localFileBlocked(url(join(link, "vault", "missing", "deeper")), l.rule)).toBe(true);
    const hard = join(l.base, "copy.txt");
    linkSync(l.key, hard);
    expect(localFileBlocked(url(hard), l.rule)).toBe(true);
    expect(localFileBlocked(url(l.plain), l.rule)).toBe(false);
  });
});

describe("browser.block_admin in a session (the second layer, 9.4)", () => {
  const ADMIN = "http://127.0.0.1:7662";
  const ADMIN_NAME = "http://localhost:7662";
  const WHY = "the admin page is blocked for browser control (browser.block_admin)";
  const ON = "browser:\n  block_admin: true\n";
  const withAdmin = async (config?: string): ReturnType<typeof opened> => {
    const r = await opened("https://work.example/", config);
    core.selfOrigins = new Set([ADMIN, ADMIN_NAME]);
    return r;
  };

  it("navigate and createTarget to the admin origin (either name) are refused before anything is sent; so is openTab", async () => {
    const { s, tab, c, root } = await withAdmin(ON);
    for (const url of [`${ADMIN}/approvals`, `${ADMIN_NAME}/`, "HTTP://127.0.0.1:7662/x"]) {
      const nav = await c.call("Page.navigate", { url }, root);
      expect(nav.error?.sonbal?.cause, url).toBe("blocked_by_policy");
      expect(nav.error?.message).toContain(WHY);
      expect((await c.call("Target.createTarget", { url })).error?.sonbal?.cause, url).toBe("blocked_by_policy");
      await expect(s.openTab(url)).rejects.toMatchObject({ cause: "blocked_by_policy", message: expect.stringContaining(WHY) });
    }
    expect(sentMethods(tab.tabId)).not.toContain("Page.navigate");
    expect(backend.calls.filter((x) => x.startsWith("createTab("))).toHaveLength(1);
    // Another port on the same host is not the admin page.
    expect((await c.call("Page.navigate", { url: "http://127.0.0.1:9999/" }, root)).error).toBeUndefined();
  });

  it("a main frame that still lands there is sent to about:blank and its commands fail blocked_by_policy until another address", async () => {
    const { s, tab, c, root } = await withAdmin(ON);
    navigated(tab.tabId, `${ADMIN}/approvals`);
    await vi.waitFor(() => expect(blanked(tab.tabId)).toBe(true));
    const r = await c.call("Runtime.evaluate", { expression: "document.body.innerText" }, root);
    expect(r.error?.sonbal?.cause).toBe("blocked_by_policy");
    expect(r.error?.message).toContain(WHY);
    expect(sentMethods(tab.tabId)).not.toContain("Runtime.evaluate");
    expect(kinds(s)).toContain("admin_blocked");
    // The about:blank it was sent to does not lift the block; another address does.
    navigated(tab.tabId, "about:blank");
    expect((await c.call("Runtime.evaluate", {}, root)).error?.sonbal?.cause).toBe("blocked_by_policy");
    navigated(tab.tabId, "https://work.example/next");
    expect((await c.call("Runtime.evaluate", {}, root)).error).toBeUndefined();
  });

  it("the first layer's own error page (ERR_BLOCKED_BY_CLIENT on the admin page, after a redirect) is blocked_by_policy, and the pass hook is not asked", async () => {
    const { s, tab, c, root } = await withAdmin(ON);
    const hook = passHook({ passed: true });
    s.warningPass = hook;
    titled(tab.tabId, "127.0.0.1");
    navError(tab.tabId, "net::ERR_BLOCKED_BY_CLIENT", `${ADMIN}/approvals`);
    navigated(tab.tabId, "chrome-error://chromewebdata/", { unreachableUrl: `${ADMIN}/approvals` });
    await vi.waitFor(() => expect(blanked(tab.tabId)).toBe(true));
    const r = await c.call("Runtime.evaluate", {}, root);
    expect(r.error?.sonbal?.cause).toBe("blocked_by_policy");
    expect(r.error?.message).toContain(WHY);
    expect(hook.asked).toEqual([]);
    expect(kinds(s)).not.toContain("interstitial");
  });

  it("a navigation requested to the admin page is stopped before it commits", async () => {
    const { tab } = await withAdmin(ON);
    cdp(tab.tabId, "Page.frameRequestedNavigation", { frameId: tab.targetId, reason: "scriptInitiated", url: `${ADMIN}/`, disposition: "currentTab" });
    await vi.waitFor(() => expect(blanked(tab.tabId)).toBe(true));
  });

  it("the browser is told the admin origins while the setting is on, and none when it is turned off in config.yaml", async () => {
    await start();
    core.selfOrigins = new Set([ADMIN, ADMIN_NAME]);
    const s = await sessions.open(KEY_A);
    await s.openTab("https://work.example/");
    await new Promise((r) => setTimeout(r, 20));
    expect(backend.adminLists).toEqual([]);   // off: nothing to say to a browser that was told nothing
    writeFileSync(core.paths.config, ON);
    core.config.reload();
    await vi.waitFor(() => expect(backend.adminLists).toEqual([[ADMIN, ADMIN_NAME]]));
    writeFileSync(core.paths.config, "browser:\n  block_admin: false\n");
    core.config.reload();
    await vi.waitFor(() => expect(backend.adminLists).toEqual([[ADMIN, ADMIN_NAME], []]));
    // A link that comes up again is told the list it should hold.
    writeFileSync(core.paths.config, ON);
    core.config.reload();
    await vi.waitFor(() => expect(backend.adminLists).toHaveLength(3));
    sessions.linkUp(backend);
    await vi.waitFor(() => expect(backend.adminLists).toHaveLength(4));
    expect(backend.adminLists.at(-1)).toEqual([ADMIN, ADMIN_NAME]);
  });

  it("a paused request rewritten to the admin page (Fetch.continueRequest url, the older continueInterceptedRequest, a fulfilled redirect) is refused (I3)", async () => {
    const { tab, c, root } = await withAdmin(ON);
    for (const url of [`${ADMIN}/locks`, `${ADMIN_NAME}/`]) {
      const cont = await c.call("Fetch.continueRequest", { requestId: "R1", url }, root);
      expect(cont.error?.sonbal?.cause, url).toBe("blocked_by_policy");
      expect(cont.error?.message).toContain(WHY);
      expect((await c.call("Network.continueInterceptedRequest", { interceptionId: "I1", url }, root)).error?.sonbal?.cause, url).toBe("blocked_by_policy");
      const redirect = await c.call("Fetch.fulfillRequest", { requestId: "R1", responseCode: 302, responseHeaders: [{ name: "location", value: url }] }, root);
      expect(redirect.error?.sonbal?.cause, url).toBe("blocked_by_policy");
    }
    expect(sentMethods(tab.tabId).filter((m) => m.startsWith("Fetch.") || m.startsWith("Network.continue"))).toEqual([]);
    // The same answers without a rewrite, or to another address, go.
    expect((await c.call("Fetch.continueRequest", { requestId: "R1" }, root)).error).toBeUndefined();
    expect((await c.call("Fetch.continueRequest", { requestId: "R2", url: "https://work.example/other" }, root)).error).toBeUndefined();
    expect((await c.call("Fetch.fulfillRequest", { requestId: "R3", responseCode: 302, responseHeaders: [{ name: "Location", value: "https://work.example/" }] }, root)).error).toBeUndefined();
    expect((await c.call("Fetch.fulfillRequest", { requestId: "R4", responseCode: 200, responseHeaders: [{ name: "Location", value: `${ADMIN}/` }] }, root)).error).toBeUndefined();
  });

  it("off: a rewrite to the admin page goes (I3)", async () => {
    const { c, root } = await withAdmin();
    expect((await c.call("Fetch.continueRequest", { requestId: "R1", url: `${ADMIN}/locks` }, root)).error).toBeUndefined();
  });

  it("off (the default): the admin page opens (decision 4, J9)", async () => {
    const { s, tab, c, root } = await withAdmin();
    expect((await c.call("Page.navigate", { url: `${ADMIN}/approvals` }, root)).error).toBeUndefined();
    expect((await c.call("Target.createTarget", { url: ADMIN_NAME })).error).toBeUndefined();
    navigated(tab.tabId, `${ADMIN}/approvals`);
    await new Promise((r) => setTimeout(r, 20));
    expect(blanked(tab.tabId)).toBe(false);
    expect((await c.call("Runtime.evaluate", {}, root)).error).toBeUndefined();
    await s.openTab(`${ADMIN}/`);
  });
});

describe("local files in a session", () => {
  const homeFile = (): string => pathToFileURL(join(core.paths.home, "vault", "x")).href;

  it("a redirect into the home: the frameNavigated sends the tab to about:blank and its commands fail local_file_blocked", async () => {
    const { s, tab, c, root } = await opened();
    navigated(tab.tabId, homeFile());
    await vi.waitFor(() => expect(blanked(tab.tabId)).toBe(true));
    const r = await c.call("Runtime.evaluate", { expression: "document.body.innerText" }, root);
    expect(r.error?.sonbal?.cause).toBe("local_file_blocked");
    expect((await c.call("Page.captureScreenshot", {}, root)).error?.sonbal?.cause).toBe("local_file_blocked");
    expect(sentMethods(tab.tabId)).not.toContain("Runtime.evaluate");
    expect(sentMethods(tab.tabId)).not.toContain("Page.captureScreenshot");
    expect(kinds(s)).toContain("local_file_blocked");
    // The about:blank it was sent to does not lift the block; another address does.
    navigated(tab.tabId, "about:blank");
    expect((await c.call("Runtime.evaluate", {}, root)).error?.sonbal?.cause).toBe("local_file_blocked");
    navigated(tab.tabId, "https://work.example/next");
    expect((await c.call("Runtime.evaluate", {}, root)).error).toBeUndefined();
  });

  it("a Page.navigate or a new target to a blocked file is refused before anything is sent", async () => {
    const { s, tab, c, root } = await opened();
    expect((await c.call("Page.navigate", { url: homeFile() }, root)).error?.sonbal?.cause).toBe("local_file_blocked");
    expect((await c.call("Target.createTarget", { url: homeFile() })).error?.sonbal?.cause).toBe("local_file_blocked");
    await expect(s.openTab(homeFile())).rejects.toMatchObject({ cause: "local_file_blocked" });
    expect(sentMethods(tab.tabId)).not.toContain("Page.navigate");
    expect(backend.calls.filter((x) => x.startsWith("createTab("))).toHaveLength(1);
  });

  it("a paused request rewritten to a protected file (Fetch.continueRequest url, a fulfilled redirect) is refused (I3, J15)", async () => {
    const { tab, c, root } = await opened();
    expect((await c.call("Fetch.continueRequest", { requestId: "R1", url: homeFile() }, root)).error?.sonbal?.cause).toBe("local_file_blocked");
    expect((await c.call("Network.continueInterceptedRequest", { interceptionId: "I1", url: homeFile() }, root)).error?.sonbal?.cause).toBe("local_file_blocked");
    expect((await c.call("Fetch.fulfillRequest", { requestId: "R1", responseCode: 307, responseHeaders: [{ name: "Location", value: homeFile() }] }, root)).error?.sonbal?.cause).toBe("local_file_blocked");
    expect(sentMethods(tab.tabId).filter((m) => m.startsWith("Fetch.") || m.startsWith("Network.continue"))).toEqual([]);
  });

  it("with browser.file_urls: deny any file: page is blocked", async () => {
    const { tab, c, root } = await opened("https://work.example/", "browser:\n  file_urls: deny\n");
    navigated(tab.tabId, "file:///tmp/notes.html");
    await vi.waitFor(() => expect(blanked(tab.tabId)).toBe(true));
    expect((await c.call("Runtime.evaluate", {}, root)).error?.sonbal?.cause).toBe("local_file_blocked");
  });

  it("a blocked subframe: its child session's commands are refused, the tab's own still go, its screenshot does not", async () => {
    const { tab, c, root } = await opened();
    await c.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, root);
    cdp(tab.tabId, "Target.attachedToTarget", { sessionId: "CHILD1", targetInfo: { targetId: "F-CHILD1", type: "iframe", url: homeFile() }, waitingForDebugger: false });
    expect((await c.call("Runtime.evaluate", {}, "CHILD1")).error?.sonbal?.cause).toBe("local_file_blocked");
    expect((await c.call("Runtime.evaluate", {}, root)).error).toBeUndefined();
    expect((await c.call("Page.captureScreenshot", {}, root)).error?.sonbal?.cause).toBe("local_file_blocked");
    expect(backend.sent.some((x) => x.sessionId === "CHILD1" && x.method === "Runtime.evaluate")).toBe(false);
    expect(blanked(tab.tabId)).toBe(false);
  });

  it("a command to a tab whose address is not known looks it up at once: a blocked file is refused, no address is about:blank", async () => {
    const { s, tab, c } = await opened();
    await c.call("Target.setDiscoverTargets", { discover: true });
    const popup = async (id: number, browserUrl: string): Promise<string> => {
      backend.tabList.push(tabOf(id, { url: browserUrl, openerTabId: tab.tabId }));
      backend.emit({ kind: "tab", what: "created", tab: tabOf(id, { url: "", openerTabId: tab.tabId }), armed: { targetId: `T${id}`, armed: true } });
      await vi.waitFor(() => expect(s.owns(id)).toBe(true));
      return c.attach({ targetId: `T${id}` });
    };
    // The browser knows the pop-up is on a home file: the command is refused and the tab sent away, without any event.
    const r200 = await popup(200, homeFile());
    expect((await c.call("Runtime.evaluate", {}, r200)).error?.sonbal?.cause).toBe("local_file_blocked");
    expect(blanked(200)).toBe(true);
    // No address at all yet: it is the initial about:blank, and the command goes.
    const r201 = await popup(201, "");
    expect((await c.call("Runtime.evaluate", { expression: "1" }, r201)).error).toBeUndefined();
    expect(sentMethods(201)).toContain("Runtime.evaluate");
  });

  it("when the browser cannot even be asked, the held command fails unreachable after 10 s, saying the address was not known", async () => {
    const { s, tab, c } = await opened();
    backend.emit({ kind: "tab", what: "created", tab: tabOf(202, { url: "", openerTabId: tab.tabId }), armed: { targetId: "T202", armed: true } });
    await vi.waitFor(() => expect(s.owns(202)).toBe(true));
    const root = await c.attach({ targetId: "T202" });
    backend.tabs = () => new Promise(() => {});
    fake();
    const late = c.call("Runtime.evaluate", {}, root);
    let settled = false;
    void late.then(() => { settled = true; });
    await tick(9_900);
    expect(settled).toBe(false);
    await tick(200);
    const r = await late;
    expect(r.error?.sonbal?.cause).toBe("unreachable");
    expect(r.error?.message).toMatch(/address was not known/);
    expect(sentMethods(202)).not.toContain("Runtime.evaluate");
  });

  it("while a tab is blocked on a file only its Target and Page lifecycle events reach the clients", async () => {
    const { tab, c, root } = await opened();
    navigated(tab.tabId, homeFile());
    const before = c.events.length;
    cdp(tab.tabId, "Runtime.consoleAPICalled", { type: "log", args: [{ type: "string", value: "file content" }] });
    cdp(tab.tabId, "Network.responseReceived", { requestId: "1", response: { url: homeFile() } });
    cdp(tab.tabId, "Page.lifecycleEvent", { frameId: "F", loaderId: "L", name: "load", timestamp: 1 });
    cdp(tab.tabId, "Target.attachedToTarget", { sessionId: "W1", targetInfo: { targetId: "W1T", type: "worker", url: "https://w.example/w.js" }, waitingForDebugger: false });
    const got = c.events.slice(before).map((m) => m.method);
    expect(got).toEqual(["Page.lifecycleEvent", "Target.attachedToTarget"]);
    // Once it is somewhere allowed, everything flows again.
    navigated(tab.tabId, "https://work.example/again");
    cdp(tab.tabId, "Runtime.consoleAPICalled", { type: "log", args: [] });
    expect(c.events.at(-1)?.method).toBe("Runtime.consoleAPICalled");
    expect(root).toBeDefined();
  });

  it("a navigation the page requested or started into the home is blocked before it commits", async () => {
    const { s, tab, c, root } = await opened();
    const second = await s.openTab("https://two.example/");
    const root2 = await c.attach(second);
    const ev = { reason: "anchorClick", disposition: "currentTab", loaderId: "L2", navigationType: "differentDocument" };
    cdp(tab.tabId, "Page.frameRequestedNavigation", { frameId: `F${tab.tabId}`, url: homeFile(), ...ev });
    cdp(second.tabId, "Page.frameStartedNavigating", { frameId: `F${second.tabId}`, url: homeFile(), ...ev });
    await vi.waitFor(() => expect(blanked(tab.tabId) && blanked(second.tabId)).toBe(true));
    expect((await c.call("Runtime.evaluate", {}, root)).error?.sonbal?.cause).toBe("local_file_blocked");
    expect((await c.call("Runtime.evaluate", {}, root2)).error?.sonbal?.cause).toBe("local_file_blocked");
  });

  it("a history navigation is checked against the entry's address before it is sent", async () => {
    const { tab, c, root } = await opened();
    backend.answer("Page.getNavigationHistory", () => ({ currentIndex: 1, entries: [{ id: 1, url: homeFile() }, { id: 2, url: "https://work.example/" }, { id: 3, url: "https://work.example/next" }] }));
    expect((await c.call("Page.navigateToHistoryEntry", { entryId: 1 }, root)).error?.sonbal?.cause).toBe("local_file_blocked");
    expect(sentMethods(tab.tabId)).not.toContain("Page.navigateToHistoryEntry");
    expect((await c.call("Page.navigateToHistoryEntry", { entryId: 3 }, root)).error).toBeUndefined();
    expect(sentMethods(tab.tabId)).toContain("Page.navigateToHistoryEntry");
  });

  it("a blocked child also refuses the tab's snapshot, PDF and screencast", async () => {
    const { tab, c, root } = await opened();
    cdp(tab.tabId, "Target.attachedToTarget", { sessionId: "CHILD1", targetInfo: { targetId: "F-CHILD1", type: "iframe", url: homeFile() }, waitingForDebugger: false });
    for (const m of ["Page.captureScreenshot", "Page.captureSnapshot", "Page.printToPDF", "Page.startScreencast"]) {
      expect((await c.call(m, {}, root)).error?.sonbal?.cause).toBe("local_file_blocked");
    }
    expect(sentMethods(tab.tabId).filter((m) => m.startsWith("Page.") && m !== "Page.enable")).toEqual([]);
  });

  it("J11: files given to a file input or a drag, and a file: resource load, are refused when protected", async () => {
    const { tab, c, root } = await opened();
    const keyPath = join(core.paths.home, "vault", "master.key");
    const other = join(core.paths.home, "..", "upload.txt");
    writeFileSync(other, "to upload");
    const input = await c.call("DOM.setFileInputFiles", { files: [keyPath], backendNodeId: 3 }, root);
    expect(input.error).toMatchObject({ code: -32000, message: `${keyPath}: inside the Sonbal home (only its workspace folder may be uploaded)`, data: "blocked_by_policy", sonbal: { cause: "blocked_by_policy" } });
    const drag = await c.call("Input.dispatchDragEvent", { type: "drop", x: 1, y: 1, data: { items: [], files: [other, keyPath], dragOperationsMask: 1 } }, root);
    expect(drag.error).toMatchObject({ code: -32000, data: "blocked_by_policy", sonbal: { cause: "blocked_by_policy" } });
    expect(drag.error?.message).toMatch(/master\.key: inside the Sonbal home/);
    expect((await c.call("Network.loadNetworkResource", { url: homeFile(), options: { disableCache: false, includeCredentials: false } }, root)).error?.sonbal?.cause).toBe("local_file_blocked");
    expect(sentMethods(tab.tabId)).not.toContain("DOM.setFileInputFiles");
    expect(sentMethods(tab.tabId)).not.toContain("Input.dispatchDragEvent");
    expect(sentMethods(tab.tabId)).not.toContain("Network.loadNetworkResource");
    // An ordinary file the user means to upload goes.
    expect((await c.call("DOM.setFileInputFiles", { files: [other], backendNodeId: 3 }, root)).error).toBeUndefined();
  });

  it("uploads (P15): the workspace goes unchanged; a relative or missing file and the rest of the home are refused before the backend sees them", async () => {
    const { tab, c, root } = await opened();
    const ws = core.paths.workspace;
    const downloaded = join(ws, "report.pdf");
    writeFileSync(downloaded, "%PDF");
    const sent = (): unknown[] => backend.sent.filter((x) => x.tabId === tab.tabId && x.method === "DOM.setFileInputFiles").map((x) => x.params);
    // A file in the workspace is handed to the browser as given.
    expect((await c.call("DOM.setFileInputFiles", { files: [downloaded], backendNodeId: 3 }, root)).error).toBeUndefined();
    expect(sent()).toEqual([{ files: [downloaded], backendNodeId: 3 }]);
    const refused = async (files: unknown[], why: RegExp): Promise<void> => {
      const r = await c.call("DOM.setFileInputFiles", { files, backendNodeId: 3 }, root);
      expect(r.error, JSON.stringify(files)).toMatchObject({ code: -32000, data: "blocked_by_policy", sonbal: { cause: "blocked_by_policy" } });
      expect(r.error?.message, JSON.stringify(files)).toMatch(why);
    };
    // The browser would read a relative path from where it runs: at the gate it stays refused.
    await refused(["report.pdf"], /^report\.pdf: a relative path/);
    await refused([join(ws, "gone.pdf")], /gone\.pdf: no such file$/);
    await refused([join(core.paths.home, "state", "x.json")], /x\.json: inside the Sonbal home/);
    await refused([join(ws, "..", "vault", "master.key")], /inside the Sonbal home/);
    await refused([42], /^42: not a path/);
    expect(sent()).toHaveLength(1);
  });

  it("an upload refusal carries next steps for the tools (B1's, and the workspace copy where it applies)", async () => {
    const { s, tab } = await opened();
    const ws = core.paths.workspace;
    const fail = async (files: unknown[]): Promise<{ cause: string; message: string; next: string[] }> => {
      const e = await s.command(tab.tabId, "DOM.setFileInputFiles", { files, backendNodeId: 3 }).catch((x: unknown) => x) as { cause: string; message: string; extra: { next_steps?: string[] } };
      return { cause: e.cause, message: e.message, next: e.extra?.next_steps ?? [] };
    };
    const home = await fail([join(core.paths.home, "state", "x.json")]);
    expect(home).toMatchObject({ cause: "blocked_by_policy", message: expect.stringMatching(/x\.json: inside the Sonbal home/) });
    expect(home.next.join(" ")).toMatch(/Use another file/);
    expect(home.next.join(" ")).not.toMatch(/[Cc]opy/);
    const rel = await fail(["report.pdf"]);
    expect(rel.next.join(" ")).toContain(join(ws, "report.pdf"));
    const missing = await fail([join(ws, "gone.pdf")]);
    expect(missing.next.join(" ")).toContain(ws);
    expect(sentMethods(tab.tabId)).not.toContain("DOM.setFileInputFiles");
  });

  it("uploads: browser.upload_dirs allows only the listed folders, the workspace only when listed", async () => {
    const dir = realpathSync.native(tmpDir("upload-dirs-"));
    const listedFile = join(dir, "a.txt");
    writeFileSync(listedFile, "a");
    const { c, root, tab } = await opened("https://work.example/", `browser:\n  upload_dirs: [${JSON.stringify(dir)}]\n`);
    const inWs = join(core.paths.workspace, "w.txt");
    writeFileSync(inWs, "w");
    expect((await c.call("DOM.setFileInputFiles", { files: [listedFile], backendNodeId: 3 }, root)).error).toBeUndefined();
    const r = await c.call("DOM.setFileInputFiles", { files: [inWs], backendNodeId: 3 }, root);
    expect(r.error).toMatchObject({ code: -32000, data: "blocked_by_policy", sonbal: { cause: "blocked_by_policy" } });
    expect(r.error?.message).toMatch(/w\.txt: outside browser\.upload_dirs/);
    expect(backend.sent.filter((x) => x.tabId === tab.tabId && x.method === "DOM.setFileInputFiles")).toHaveLength(1);
  });

  it("a pop-up that opens on a blocked file goes to about:blank at once", async () => {
    const { s, tab } = await opened();
    backend.tabList.push(tabOf(202, { url: homeFile(), openerTabId: tab.tabId }));
    backend.emit({ kind: "tab", what: "created", tab: tabOf(202, { url: homeFile(), openerTabId: tab.tabId }), armed: { targetId: "T202", armed: true } });
    await vi.waitFor(() => expect(blanked(202)).toBe(true));
    expect(s.owns(202)).toBe(true);
  });

  it("a user's tab on a blocked file is not taken", async () => {
    await start();
    const s = await sessions.open(KEY_A);
    backend.tabList.push(tabOf(9, { url: pathToFileURL(join(core.paths.home, "config.yaml")).href }));
    await expect(s.take(9)).rejects.toMatchObject({ cause: "local_file_blocked" });
    expect(backend.calls).not.toContain("attach(9)");
    expect(s.owns(9)).toBe(false);
  });
});

describe("Chrome's warning pages", () => {
  it("a certificate nav_error: interstitial {type, url}, the pass hook first, then commands fail interstitial with next steps", async () => {
    const { s, tab, c, root } = await opened("https://work.example/", "browser:\n  interstitial: report\n");
    const hook = passHook({ passed: false, why: "not allowed" });
    s.warningPass = hook;
    titled(tab.tabId, "Privacy error");
    navError(tab.tabId, "net::ERR_CERT_DATE_INVALID", "https://old.example/");
    const r = await c.call("Runtime.evaluate", {}, root);
    expect(r.error?.sonbal?.cause).toBe("interstitial");
    expect(r.error?.message).toMatch(/certificate/);
    expect(hook.asked).toEqual([{ tabId: tab.tabId, type: "certificate", url: "https://old.example/", cert: "expired" }]);
    expect(s.events.since(0).filter((e) => e.kind === "interstitial")).toMatchObject([{ type: "certificate", url: "https://old.example/", tab: tab.tabId }]);
    expect(s.events.since(0).find((e) => e.kind === "interstitial")?.final).toBeUndefined();
    // No navigation event for the warning itself (F2: it is the interstitial).
    expect(kinds(s)).not.toContain("navigation");
    expect(sentMethods(tab.tabId)).not.toContain("Runtime.evaluate");
    expect(blanked(tab.tabId)).toBe(false);
    // Another address lifts it; Page.navigate itself goes through to get there.
    expect((await c.call("Page.navigate", { url: "https://work.example/" }, root)).error).toBeUndefined();
    navigated(tab.tabId, "https://work.example/");
    expect((await c.call("Runtime.evaluate", {}, root)).error).toBeUndefined();
  });

  it("a revoked certificate is certificate without a cert kind and never goes to the pass hook", async () => {
    const { s, tab, c, root } = await opened("https://work.example/", "browser:\n  interstitial: report\n");
    const hook = passHook({ passed: true });
    s.warningPass = hook;
    titled(tab.tabId, "Privacy error");
    navError(tab.tabId, "net::ERR_CERT_REVOKED", "https://revoked.example/");
    expect((await c.call("Runtime.evaluate", {}, root)).error?.sonbal?.cause).toBe("interstitial");
    expect(hook.asked).toEqual([]);
  });

  it("HTTPS-First (http, the address's own title) goes to the pass hook; passed, nothing is blocked", async () => {
    const { s, tab, c, root } = await opened();
    const hook = passHook({ passed: true });
    s.warningPass = hook;
    titled(tab.tabId, "plain.example", "http://plain.example/");
    fake();
    navError(tab.tabId, "net::ERR_BLOCKED_BY_CLIENT", "http://plain.example/");
    const r = c.call("Runtime.evaluate", {}, root);
    await tick(2_500);
    expect((await r).error).toBeUndefined();
    expect(hook.asked).toEqual([{ tabId: tab.tabId, type: "https_first", url: "http://plain.example/" }]);
    expect(s.events.since(0).filter((e) => e.kind === "interstitial")).toMatchObject([{ type: "https_first" }]);
    expect(blanked(tab.tabId)).toBe(false);
  });

  it("the pass hook's DANGER answer makes it Safe Browsing, final", async () => {
    const { s, tab, c, root } = await opened("https://work.example/", "browser:\n  interstitial: report\n");
    s.warningPass = passHook({ passed: false, why: DANGER });
    titled(tab.tabId, "plain.example", "http://plain.example/");
    fake();
    navError(tab.tabId, "net::ERR_BLOCKED_BY_CLIENT", "http://plain.example/");
    const r = c.call("Runtime.evaluate", {}, root);
    await tick(2_500);
    const m = await r;
    expect(m.error?.sonbal?.cause).toBe("interstitial");
    expect(s.events.since(0).filter((e) => e.kind === "interstitial").at(-1)).toMatchObject({ type: "safe_browsing", final: true });
  });

  it("a chrome-error:// page with Safe Browsing's title: safe_browsing, final, no pass, no \"pass it themselves\"", async () => {
    const { s, tab, c, root } = await opened("https://work.example/", "browser:\n  interstitial: report\n");
    const hook = passHook({ passed: true });
    s.warningPass = hook;
    titled(tab.tabId, "Security error");
    navigated(tab.tabId, "chrome-error://chromewebdata/", { unreachableUrl: "https://bad.example/" });
    const r = await c.call("Runtime.evaluate", {}, root);
    expect(r.error?.sonbal?.cause).toBe("interstitial");
    expect(hook.asked).toEqual([]);
    expect(s.events.since(0).filter((e) => e.kind === "interstitial")).toMatchObject([{ type: "safe_browsing", url: "https://bad.example/", final: true }]);
    const steps = await s.guardError(tab.tabId);
    expect(steps?.extra.next_steps?.join(" ")).not.toMatch(/themselves/);
    expect(steps?.extra.next_steps?.join(" ")).toMatch(/another address/);
  });

  it("\"Cannot attach to this target\" on a command is the third signal: the command fails interstitial", async () => {
    const { s, tab, c, root } = await opened("https://work.example/", "browser:\n  interstitial: report\n");
    titled(tab.tabId, "Privacy error");
    backend.answer("DOM.getDocument", () => { throw new Error("Cannot attach to this target"); });
    const r = await c.call("DOM.getDocument", {}, root);
    expect(r.error?.sonbal?.cause).toBe("interstitial");
    expect(s.events.since(0).filter((e) => e.kind === "interstitial")).toMatchObject([{ type: "certificate" }]);
    const steps = await s.guardError(tab.tabId);
    expect(steps?.extra.next_steps?.join(" ")).toMatch(/themselves/);
  });

  it("\"Cannot attach to this target\" with no other sign of a warning page is unattachable, and the tab is not blanked", async () => {
    const { s, tab, c, root } = await opened();
    titled(tab.tabId, "Work");
    backend.answer("DOM.getDocument", () => { throw new Error("Cannot attach to this target"); });
    const r = await c.call("DOM.getDocument", {}, root);
    expect(r.error?.sonbal?.cause).toBe("unattachable");
    expect(kinds(s)).toContain("target.unattachable");
    expect(kinds(s)).not.toContain("interstitial");
    expect(blanked(tab.tabId)).toBe(false);
    expect((await c.call("Runtime.evaluate", {}, root)).error?.sonbal?.cause).toBe("unattachable");
  });

  it("the title wait is 2 s of wall time, however slow each look at the tab is", async () => {
    const { s, tab, c, root } = await opened();
    const hook = passHook({ passed: true });
    s.warningPass = hook;
    titled(tab.tabId, "plain.example", "http://plain.example/");
    const tabs = backend.tabs.bind(backend);
    backend.tabs = async (o) => { await new Promise((r) => setTimeout(r, 600)); return tabs(o); };
    fake();
    navError(tab.tabId, "net::ERR_BLOCKED_BY_CLIENT", "http://plain.example/");
    const r = c.call("Runtime.evaluate", {}, root);
    // Sleep-bounded, 8 polls of 250 ms + 600 ms would take about 7 s; wall-bounded, it is over by 2 s + one look.
    await tick(3_300);
    expect(hook.asked).toHaveLength(1);
    expect((await r).error).toBeUndefined();
  });

  it("a command that waited out a warning decision says so", async () => {
    const { s, tab, c, root } = await opened();
    s.warningPass = { holdMs: 0, pass: () => new Promise(() => {}) };
    titled(tab.tabId, "Privacy error");
    fake();
    navError(tab.tabId, "net::ERR_CERT_DATE_INVALID", "https://old.example/");
    const r = c.call("Runtime.evaluate", {}, root);
    await tick(10_100);
    const m = await r;
    expect(m.error?.sonbal?.cause).toBe("unreachable");
    expect(m.error?.message).toMatch(/warning page .* was not decided/);
  });

  it("a file block during a running warning decision is not overwritten by it", async () => {
    const { s, tab, c, root } = await opened("https://work.example/", "browser:\n  interstitial: report\n");
    let release!: (v: { passed: boolean }) => void;
    s.warningPass = { holdMs: 0, pass: () => new Promise((r) => { release = r; }) };
    titled(tab.tabId, "Privacy error");
    navError(tab.tabId, "net::ERR_CERT_DATE_INVALID", "https://old.example/");
    await vi.waitFor(() => expect(release).toBeDefined());
    // A frame of the tab's own process goes to a home file meanwhile.
    navigated(tab.tabId, pathToFileURL(join(core.paths.home, "x")).href, { id: "SUB", parentId: `F${tab.tabId}` });
    release({ passed: false });
    expect((await c.call("Runtime.evaluate", {}, root)).error?.sonbal?.cause).toBe("local_file_blocked");
  });

  it("a DNS failure and ERR_ABORTED are navigation events, not interstitials (F2), and commands still go", async () => {
    const { s, tab, c, root } = await opened("https://work.example/", "browser:\n  interstitial: report\n");
    navError(tab.tabId, "net::ERR_NAME_NOT_RESOLVED", "https://nope.example/");
    titled(tab.tabId, "nope.example");
    navigated(tab.tabId, "chrome-error://chromewebdata/", { unreachableUrl: "https://nope.example/" });
    navError(tab.tabId, "net::ERR_ABORTED", "https://work.example/x");
    expect((await c.call("Runtime.evaluate", {}, root)).error).toBeUndefined();
    expect(kinds(s)).not.toContain("interstitial");
    expect(kinds(s).filter((k) => k === "navigation")).toHaveLength(2);
    expect(blanked(tab.tabId)).toBe(false);
  });

  it("a subframe's certificate error is not an interstitial", async () => {
    const { s, tab, c, root } = await opened();
    navError(tab.tabId, "net::ERR_CERT_DATE_INVALID", "https://frame.example/", 3);
    expect((await c.call("Runtime.evaluate", {}, root)).error).toBeUndefined();
    expect(kinds(s)).not.toContain("interstitial");
  });

  it("blank (the default) sends only a tab Sonbal opened to about:blank, and its next command is not blocked", async () => {
    const { s, tab, c, root } = await opened();
    titled(tab.tabId, "Security error");
    navError(tab.tabId, "net::ERR_BLOCKED_BY_CLIENT", "https://bad.example/");
    await vi.waitFor(() => expect(blanked(tab.tabId)).toBe(true));
    await vi.waitFor(async () => expect((await c.call("Runtime.evaluate", {}, root)).error).toBeUndefined());
    // A taken tab is the user's: it is not navigated, and its commands fail interstitial.
    await s.take(5);
    const r5 = await c.attach(tabOf(5));
    titled(5, "Security error");
    navError(5, "net::ERR_BLOCKED_BY_CLIENT", "https://bad.example/");
    expect((await c.call("Runtime.evaluate", {}, r5)).error?.sonbal?.cause).toBe("interstitial");
    expect(blanked(5)).toBe(false);
    expect(s.events.since(0).filter((e) => e.kind === "interstitial")).toMatchObject([{ tab: tab.tabId, final: true }, { tab: 5, final: true }]);
  });

  it("the session's other tab, and another session, keep working", async () => {
    const { s, tab, c, root } = await opened("https://work.example/", "browser:\n  interstitial: report\n");
    const other = await s.openTab("https://two.example/");
    const otherRoot = await c.attach(other);
    const b = await sessions.open(KEY_B);
    const bTab = await b.openTab("https://b.example/");
    const cb = new TestClient(b);
    const bRoot = await cb.attach(bTab);
    titled(tab.tabId, "Privacy error");
    navError(tab.tabId, "net::ERR_CERT_AUTHORITY_INVALID", "https://self.example/");
    expect((await c.call("Runtime.evaluate", {}, root)).error?.sonbal?.cause).toBe("interstitial");
    expect((await c.call("Runtime.evaluate", {}, otherRoot)).error).toBeUndefined();
    expect((await cb.call("Runtime.evaluate", {}, bRoot)).error).toBeUndefined();
    expect(c.ws.readyState).toBe(1);
  });
});

describe("unattachable tabs, cancel and pause", () => {
  it("a tab that navigates to chrome:// is target.unattachable: its clients hear targetDestroyed, it is not listed, it cannot be attached", async () => {
    const { s, tab, c } = await opened();
    await c.call("Target.setDiscoverTargets", { discover: true });
    navigated(tab.tabId, "chrome://settings/");
    await vi.waitFor(() => expect(kinds(s)).toContain("target.unattachable"));
    expect(s.events.since(0).find((e) => e.kind === "target.unattachable")).toMatchObject({ url: "chrome://settings/", tab: tab.tabId });
    expect(c.events.some((m) => m.method === "Target.targetDestroyed" && m.params?.targetId === tab.targetId)).toBe(true);
    expect(c.events.some((m) => m.method === "Target.detachedFromTarget")).toBe(true);
    expect(((await c.call("Target.getTargets")).result as { targetInfos: unknown[] }).targetInfos).toEqual([]);
    expect((await c.call("Target.attachToTarget", { targetId: tab.targetId, flatten: true })).error?.sonbal?.cause).toBe("unattachable");
    expect(s.owns(tab.tabId)).toBe(true);
    // The session may still close it.
    expect((await c.call("Target.closeTarget", { targetId: tab.targetId })).error).toBeUndefined();
  });

  it("a debugger let go with target_closed while the tab stays, on the Web Store, is unattachable, not closed", async () => {
    const { s, tab } = await opened();
    const t = backend.tabList.find((x) => x.tabId === tab.tabId)!;
    t.url = "https://chromewebstore.google.com/detail/x";
    t.attachable = false;
    backend.emit({ kind: "detached", tabId: tab.tabId, reason: "target_closed" });
    await vi.waitFor(() => expect(kinds(s)).toContain("target.unattachable"));
    expect(s.owns(tab.tabId)).toBe(true);
    expect(s.owned().find((x) => x.tabId === tab.tabId)?.attachable).toBe(false);
  });

  it("a tab that really closed is still dropped on target_closed", async () => {
    const { s, tab } = await opened();
    backend.tabList = backend.tabList.filter((x) => x.tabId !== tab.tabId);
    backend.emit({ kind: "detached", tabId: tab.tabId, reason: "target_closed" });
    await vi.waitFor(() => expect(s.owns(tab.tabId)).toBe(false));
    expect(kinds(s)).not.toContain("target.unattachable");
  });

  it("the user's cancel: debugger.canceled, and the next command attaches again first", async () => {
    const { s, tab, c, root } = await opened();
    backend.emit({ kind: "detached", tabId: tab.tabId, reason: "canceled_by_user" });
    expect(s.events.since(0).filter((e) => e.kind === "debugger.canceled")).toMatchObject([{ tab: tab.tabId }]);
    const before = backend.calls.length;
    expect((await c.call("Runtime.evaluate", {}, root)).error).toBeUndefined();
    const after = backend.calls.slice(before);
    expect(after[0]).toBe(`attach(${tab.tabId})`);
    expect(after.some((x) => x.includes("Runtime.evaluate"))).toBe(true);
    // Once: the command after that goes straight.
    const again = backend.calls.length;
    await c.call("Runtime.evaluate", {}, root);
    expect(backend.calls.slice(again).filter((x) => x.startsWith("attach("))).toEqual([]);
  });

  it("pause: browser-level commands that touch the user's state are refused too; read-only ones still answer", async () => {
    const { s, tab, c } = await opened();
    backend.emit({ kind: "paused", sessionId: s.id, label: s.label });
    const before = backend.calls.length;
    for (const [m, p] of [
      ["Browser.grantPermissions", { origin: "https://work.example", permissions: ["geolocation"] }],
      ["Browser.resetPermissions", {}],
      ["Browser.setWindowBounds", { windowId: tab.windowId, bounds: { left: 0 } }],
      ["Browser.setDownloadBehavior", { behavior: "deny" }],
      ["Storage.getCookies", {}],
      ["Storage.setCookies", { cookies: [] }],
      ["Storage.clearCookies", {}],
    ] as const) expect((await c.call(m, p)).error?.sonbal?.cause, m).toBe("paused_by_user");
    expect(backend.calls.slice(before)).toEqual([]);
    expect((await c.call("Target.getTargets")).error).toBeUndefined();
    expect((await c.call("Browser.getVersion")).error).toBeUndefined();
    expect((await c.call("Target.getTargetInfo", { targetId: tab.targetId })).error).toBeUndefined();
  });

  it("after resumed each tab is attached again at its next command, its address checked from the browser", async () => {
    const { s, tab, c, root } = await opened();
    const second = await s.openTab("https://two.example/");
    const root2 = await c.attach(second);
    backend.emit({ kind: "paused", sessionId: s.id, label: s.label });
    // While paused the user took the second tab to a home file (no event reaches the daemon then).
    titled(second.tabId, "x", pathToFileURL(join(core.paths.home, "config.yaml")).href);
    backend.emit({ kind: "resumed", sessionId: s.id, label: s.label });
    const before = backend.calls.length;
    expect((await c.call("Runtime.evaluate", {}, root)).error).toBeUndefined();
    expect(backend.calls.slice(before)[0]).toBe(`attach(${tab.tabId})`);
    expect((await c.call("Runtime.evaluate", {}, root2)).error?.sonbal?.cause).toBe("local_file_blocked");
    expect(blanked(second.tabId)).toBe(true);
  });

  it("pause: every call of that session fails paused_by_user (CDP and session ops) until resumed; other sessions go on", async () => {
    const { s, tab, c, root } = await opened();
    const b = await sessions.open(KEY_B);
    const bTab = await b.openTab("https://b.example/");
    const cb = new TestClient(b);
    const bRoot = await cb.attach(bTab);
    backend.emit({ kind: "paused", sessionId: s.id, label: s.label });
    expect(s.paused).toBe(true);
    const before = backend.calls.length;
    expect((await c.call("Runtime.evaluate", {}, root)).error?.sonbal?.cause).toBe("paused_by_user");
    expect((await c.call("Target.activateTarget", { targetId: tab.targetId })).error?.sonbal?.cause).toBe("paused_by_user");
    expect((await c.call("Target.createTarget", { url: "https://new.example/" })).error?.sonbal?.cause).toBe("paused_by_user");
    expect((await c.call("Page.bringToFront", {}, root)).error?.sonbal?.cause).toBe("paused_by_user");
    await expect(s.openTab("https://new.example/")).rejects.toMatchObject({ cause: "paused_by_user" });
    await expect(s.take(5)).rejects.toMatchObject({ cause: "paused_by_user" });
    const line = new SessionQueue(s, { queue: new CallQueue(), unreceived: () => [] });
    await expect(line.run(undefined, { label: "x" }, async () => 1)).rejects.toMatchObject({ cause: "paused_by_user" });
    expect(backend.calls.slice(before)).toEqual([]);
    expect(kinds(s)).toContain("session.paused");
    // Another session's pause event is not this one's.
    expect((await cb.call("Runtime.evaluate", {}, bRoot)).error).toBeUndefined();
    backend.emit({ kind: "resumed", sessionId: s.id, label: s.label });
    expect(s.paused).toBe(false);
    expect((await c.call("Runtime.evaluate", {}, root)).error).toBeUndefined();
    expect(kinds(s)).toContain("session.resumed");
  });
});
