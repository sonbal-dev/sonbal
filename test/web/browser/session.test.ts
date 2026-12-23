import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Core } from "../../../src/core/index.js";
import { PLAYWRIGHT_CORE } from "../../../src/core/modules.js";
import { BRAND } from "../../../src/brand.js";
import { SonbalError } from "../../../src/core/types.js";
import { findBrowser } from "../../../src/web/browser/find.js";
import { ACCEPT_LANGUAGE, BrowserSession, browserVersion, clearOffscreenPlacement, clearStaleLock, DISABLED_FEATURES, HOLD_DEFERRED, IDLE_MS, launchArgs, OFFSCREEN_FLAGS, RENDER_ALWAYS_FEATURES, RENDER_ALWAYS_FLAGS, type BrowserSessionOptions, loadPlaywright, normalUserAgent, restrictArgs, type ExitInfo, type PlaywrightModule } from "../../../src/web/browser/session.js";
import { hubOwnRenderers } from "../../../src/web/pc-renderer.js";
import { cleanupEach, removeHome } from "../../helpers/cleanups.js";
import { testCore } from "../../helpers/test-core.js";
import { waitFor } from "../../helpers/wait.js";
import { tmpDir } from "../../helpers/tmp-dir.js";

afterEach(() => { vi.unstubAllEnvs(); });

// The devDependency stands in for the downloaded module, so these tests never download anything.
const devPlaywright = async (): Promise<PlaywrightModule> => await import("playwright-core");

const cleanups = cleanupEach({ before: () => vi.useRealTimers() });

async function setup(o: Pick<BrowserSessionOptions, "idleMs" | "version" | "drainMs" > & { config?: string } = {}): Promise<{ core: Core; session: BrowserSession; exits: ExitInfo[] }> {
  const { config, ...so } = o;
  const core = await testCore(config !== undefined ? { config } : {});
  const session = new BrowserSession(core, { forceHeadless: true, loadPlaywright: devPlaywright, ...so });
  const exits: ExitInfo[] = [];
  session.onExit((i) => exits.push(i));
  cleanups.push(async () => {
    await session.close();
    await core.close();
    await removeHome(core.paths.home);
  });
  return { core, session, exits };
}

async function page(): Promise<{ url: string; hits: () => number }> {
  let n = 0;
  const server: Server = createServer((_q, res) => { n++; res.writeHead(200, { "content-type": "text/html" }); res.end("<title>t</title><p id=x>loopback page</p>"); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  cleanups.push(() => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, hits: () => n };
}

/** The browser's command line as chrome://version shows it. */
async function commandLine(h: { context: import("playwright-core").BrowserContext }): Promise<string> {
  const p = await h.context.newPage();
  try {
    await p.goto("chrome://version");
    return (await p.textContent("body")) ?? "";
  } finally { await p.close(); }
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe("BrowserSession without a browser", () => {
  it("no browser found: unreachable, with the install advice and the setting, before any module download", async () => {
    const core = await testCore();
    let loads = 0;
    const s = new BrowserSession(core, { loadPlaywright: async () => { loads++; return devPlaywright(); }, find: () => undefined });
    const e = await s.get({ visible: false }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SonbalError);
    expect(e).toMatchObject({ cause: "unreachable", message: "no Chrome or Edge was found on this computer" });
    expect((e as SonbalError).extra).toMatchObject({ setting: "web.browser.path", next_steps: ["install Chrome or Edge, or set web.browser.path"] });
    expect(loads).toBe(0);
    await core.close();
  });

  it("on a hub (server mode) without a browser: the hub says it has no browser (and points at the :browser image), not 'install Chrome'", async () => {
    vi.stubEnv("SONBAL_SCREEN", "none");
    const core = await testCore({ config: "server:\n  enabled: true\n" });
    const e = await new BrowserSession(core, { loadPlaywright: devPlaywright, find: () => undefined }).get({ visible: false }).catch((x: unknown) => x);
    expect(e).toMatchObject({ cause: "unreachable", message: "this hub has no browser" });
    expect((e as SonbalError).extra.setting).toBe("web.browser.path");
    expect((e as SonbalError).extra.next_steps).toEqual(["Use the hub's :browser image, set web.browser.path, or attach a PC with Sonbal: its browser reads the page."]);
    await core.close();
  });

  it("a web.browser.path that does not exist is named, and no other browser is tried", async () => {
    const core = await testCore({ config: "web:\n  browser:\n    path: /nowhere/chrome\n" });
    const e = await new BrowserSession(core, { loadPlaywright: devPlaywright }).get({ visible: false }).catch((x: unknown) => x);
    expect(e).toMatchObject({ cause: "unreachable", message: "web.browser.path (/nowhere/chrome) does not exist" });
    await core.close();
  });

  it("a module load failure is not kept: the next get tries again", async () => {
    const core = await testCore();
    let calls = 0;
    const s = new BrowserSession(core, { find: () => ({ path: "/opt/chrome", kind: "chrome" }), loadPlaywright: async () => { calls++; throw new SonbalError("unreachable", "offline"); } });
    await expect(s.get({ visible: false })).rejects.toThrow("offline");
    await expect(s.get({ visible: false })).rejects.toThrow("offline");
    expect(calls).toBe(2);
    await core.close();
  });
});

describe("a stale profile lock (Linux, the hub's container)", () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Core["log"];
  const withLock = (): string => {
    const dir = tmpDir("sonbal-lock-");
    for (const f of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) writeFileSync(join(dir, f), "");
    return dir;
  };
  it("removes a lock of another host (the container restarted with a new name) with its socket and cookie", () => {
    const dir = withLock();
    expect(clearStaleLock(dir, log, { platform: "linux", host: "new-box", readlink: () => "old-box-17" })).toBe(true);
    expect(["SingletonLock", "SingletonSocket", "SingletonCookie"].some((f) => existsSync(join(dir, f)))).toBe(false);
  });
  it("removes a lock of this host whose browser is gone, keeps one whose browser runs, and does nothing on Windows", () => {
    const dir = withLock();
    expect(clearStaleLock(dir, log, { platform: "linux", host: "box", readlink: () => "box-17", alive: () => true })).toBe(false);
    expect(existsSync(join(dir, "SingletonLock"))).toBe(true);
    expect(clearStaleLock(dir, log, { platform: "win32", host: "box", readlink: () => "other-1" })).toBe(false);
    expect(clearStaleLock(dir, log, { platform: "linux", host: "box", readlink: () => "box-17", alive: () => false })).toBe(true);
    expect(existsSync(join(dir, "SingletonLock"))).toBe(false);
  });
});

describe("profile permissions on Windows", () => {
  const env = { USERPROFILE: "C:\\Users\\u", USERNAME: "u", USERDOMAIN: "PC" };
  it("a profile under %USERPROFILE% keeps its inherited ACL; one elsewhere is limited to the user", () => {
    expect(restrictArgs("C:\\Users\\u\\.sonbal\\browser\\profile", { platform: "win32", env })).toBeUndefined();
    expect(restrictArgs("D:\\data\\sonbal\\browser\\profile", { platform: "win32", env }))
      .toEqual(["D:\\data\\sonbal\\browser\\profile", "/inheritance:r", "/grant:r", "PC\\u:(OI)(CI)F"]);
    expect(restrictArgs("/srv/sonbal/browser/profile", { platform: "linux", env })).toBeUndefined();
  });

  it.skipIf(process.platform !== "win32")("icacls with those arguments leaves only the user on the folder", () => {
    const dir = tmpDir("acl-test-");
    try {
      const args = restrictArgs(dir, { platform: "win32", env: { ...process.env, USERPROFILE: "Z:\\elsewhere" } })!;
      execFileSync("icacls", args, { windowsHide: true });
      const acl = execFileSync("icacls", [dir], { windowsHide: true, encoding: "utf8" });
      const entries = acl.split(/\r?\n/).map((l) => l.replace(dir, "").trim()).filter((l) => l.includes(":("));
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatch(/\(OI\)\(CI\)\(F\)/);
      expect(acl).not.toMatch(/\(I\)/);   // nothing inherited
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the user agent of headless launches", () => {
  it("reads the version from the folder next to the executable on Windows (newest), else from the profile", async () => {
    const dir = tmpDir("ver-test-");
    try {
      const app = join(dir, "Application"), profile = join(dir, "profile");
      mkdirSync(join(app, "156.0.7000.9"), { recursive: true });
      mkdirSync(join(app, "157.0.8103.79"));
      mkdirSync(join(app, "157.0.810.100"));
      mkdirSync(join(app, "Locales"));
      mkdirSync(profile);
      expect(await browserVersion(join(app, "chrome.exe"), profile, { platform: "win32" })).toBe("157.0.8103.79");
      writeFileSync(join(profile, "Last Version"), "155.0.1.2\n");
      expect(await browserVersion(join(dir, "nowhere", "chrome.exe"), profile, { platform: "win32" })).toBe("155.0.1.2");
      expect(await browserVersion("/usr/bin/google-chrome", profile, { platform: "linux", run: async () => "Google Chrome 157.0.8103.79 \n" })).toBe("157.0.8103.79");
      expect(await browserVersion("/usr/bin/chromium", profile, { platform: "linux", run: async () => { throw new Error("no"); } })).toBe("155.0.1.2");
      expect(await browserVersion("/usr/bin/chromium", join(dir, "none"), { platform: "linux", run: async () => "?" })).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("builds the reduced user agent a visible browser sends", () => {
    expect(normalUserAgent("chrome", "157.0.8103.79", "win32")).toBe("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36");
    expect(normalUserAgent("edge", "142.0.3595.53", "darwin")).toBe("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0");
    expect(normalUserAgent("chromium", "150.0.1.1", "linux")).toContain("(X11; Linux x86_64)");
  });
});

describe("the hub's own browser", () => {
  const ext = { id: "extension" }, local = { id: "local" };
  it("the hub keeps LocalRenderer only when a browser is found", () => {
    expect(hubOwnRenderers([ext, local] as never, { path: "/usr/bin/chromium", kind: "chrome" }).map((r) => r.id)).toEqual(["extension", "local"]);
    expect(hubOwnRenderers([ext, local] as never, undefined).map((r) => r.id)).toEqual(["extension"]);
  });
});

describe("launch arguments", () => {
  const common = ["--user-data-dir=/p", "--remote-debugging-pipe", "--no-first-run",
    "--no-default-browser-check", "--disable-blink-features=AutomationControlled", "--disk-cache-size=67108864", "--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,CalculateNativeWinOcclusion",
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"];

  it("a visible window: not marked automated (navigator.webdriver off, for sign-ins), the user's own languages and user agent", () => {
    expect(launchArgs({ headless: false, profile: "/p" })).toEqual(common);
    // A user agent passed for a visible launch is not used: the window sends the browser's own.
    expect(launchArgs({ headless: false, profile: "/p", userAgent: "UA" })).toEqual(common);
  });

  it("headless: also --headless=new, Korean-first languages and the normal user agent when known", () => {
    expect(launchArgs({ headless: true, profile: "/p" })).toEqual([...common, "--headless=new", `--accept-lang=${ACCEPT_LANGUAGE}`]);
    expect(launchArgs({ headless: true, profile: "/p", userAgent: "UA" })).toEqual([...common, "--headless=new", `--accept-lang=${ACCEPT_LANGUAGE}`, "--user-agent=UA"]);
  });

  it("launchArgs disables HttpsUpgrades, HttpsFirstBalancedModeAutoEnable and Windows' occlusion tracking, in one --disable-features", () => {
    const flag = "--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,CalculateNativeWinOcclusion";
    for (const headless of [true, false]) {
      expect(launchArgs({ headless, profile: "/p" })).toContain(flag);
      expect(launchArgs({ headless, profile: "/p" }).filter((a) => a.startsWith("--disable-features"))).toEqual([flag]);
    }
  });

  it("a test's extra --disable-features is merged into the same flag", () => {
    const args = launchArgs({ headless: true, profile: "/p", extraArgs: ["--disable-features=Other", "--foo"] });
    expect(args.filter((a) => a.startsWith("--disable-features"))).toEqual(["--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,CalculateNativeWinOcclusion,Other"]);
    expect(args).toContain("--foo");
  });

  it("a window behind others or off-screen keeps rendering: no backgrounding of occluded windows or renderers, also without the HTTPS flags", () => {
    for (const headless of [true, false]) {
      const args = launchArgs({ headless, profile: "/p", withoutHttpsFlags: true });
      expect(args.filter((a) => a.startsWith("--disable-features"))).toEqual(["--disable-features=CalculateNativeWinOcclusion"]);
      expect(args).toEqual(expect.arrayContaining(["--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"]));
    }
  });

  it("a headed window that only reads starts off-screen; the user's window and a headless browser are not placed", () => {
    expect(launchArgs({ headless: false, profile: "/p", offscreen: true })).toEqual([...common, "--window-position=-32000,-32000", "--window-size=1280,800"]);
    expect(launchArgs({ headless: false, profile: "/p" })).not.toContain("--window-position=-32000,-32000");
    expect(launchArgs({ headless: true, profile: "/p", offscreen: true })).not.toContain("--window-position=-32000,-32000");
  });

  it("--no-sandbox only when the browser-no-sandbox variable is 1 (a container has no user namespaces for the sandbox)", () => {
    const name = `${BRAND.envPrefix}_BROWSER_NO_SANDBOX`;
    expect(launchArgs({ headless: true, profile: "/p" }, {})).not.toContain("--no-sandbox");
    expect(launchArgs({ headless: true, profile: "/p" }, { [name]: "0" })).not.toContain("--no-sandbox");
    expect(launchArgs({ headless: true, profile: "/p" }, { [name]: "1" })).toContain("--no-sandbox");
    expect(launchArgs({ headless: false, profile: "/p" }, { [name]: "1" })).toContain("--no-sandbox");
  });

  it("every launch uses --remote-debugging-pipe and never a port or address (B5: the hub too)", () => {
    for (const args of [launchArgs({ headless: false, profile: "/p" }), launchArgs({ headless: true, profile: "/p" })]) {
      expect(args).toContain("--remote-debugging-pipe");
      expect(args.filter((a) => a.startsWith("--remote-debugging-port") || a.startsWith("--remote-debugging-address"))).toEqual([]);
    }
    expect(launchArgs({ headless: false, profile: "/p" })).toEqual(["--user-data-dir=/p", "--remote-debugging-pipe", ...common.slice(2)]);
  });

  it("launchArgs keeps W6's DISABLED_FEATURES, RENDER_ALWAYS_FLAGS, RENDER_ALWAYS_FEATURES and the off-screen flags of an offscreen launch", () => {
    const args = launchArgs({ headless: false, profile: "/p", offscreen: true });
    expect(args.filter((a) => a.startsWith("--disable-features"))).toEqual([`--disable-features=${[...DISABLED_FEATURES, ...RENDER_ALWAYS_FEATURES].join(",")}`]);
    expect(args).toEqual(expect.arrayContaining([...RENDER_ALWAYS_FLAGS, ...OFFSCREEN_FLAGS]));
    expect(launchArgs({ headless: true, profile: "/p" })).toEqual(expect.arrayContaining([...RENDER_ALWAYS_FLAGS]));
  });

  it("popups: --disable-popup-blocking (browser control's launch-flag pop-ups); none otherwise", () => {
    expect(launchArgs({ headless: false, profile: "/p", popups: true })).toContain("--disable-popup-blocking");
    expect(launchArgs({ headless: false, profile: "/p" })).not.toContain("--disable-popup-blocking");
    expect(launchArgs({ headless: false, profile: "/p", popups: false })).not.toContain("--disable-popup-blocking");
  });

  it("with a proxy (either kind): no implicit loopback bypass and WebRTC only through proxied connections", () => {
    const proxied = ["--proxy-server=http://127.0.0.1:9", "--proxy-bypass-list=<-loopback>", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"];
    expect(launchArgs({ headless: false, profile: "/p", proxy: "http://127.0.0.1:9" })).toEqual([...common, ...proxied]);
    expect(launchArgs({ headless: true, profile: "/p", proxy: "http://127.0.0.1:9" })).toEqual([...common, "--headless=new", `--accept-lang=${ACCEPT_LANGUAGE}`, ...proxied]);
  });
});

describe("clearOffscreenPlacement", () => {
  it("forgets a window place saved off-screen, keeps an on-screen one and the rest of the preferences", () => {
    const profile = mkdtempSync(join(tmpdir(), "sonbal-placement-"));
    try {
      mkdirSync(join(profile, "Default"), { recursive: true });
      const file = join(profile, "Default", "Preferences");
      writeFileSync(file, JSON.stringify({ browser: { window_placement: { left: -21845, top: -21845, right: -20565, bottom: -21045 }, other: 1 }, keep: true }));
      expect(clearOffscreenPlacement(profile)).toBe(true);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ browser: { other: 1 }, keep: true });
      const onScreen = { browser: { window_placement: { left: 10, top: 10, right: 1290, bottom: 810 } } };
      writeFileSync(file, JSON.stringify(onScreen));
      expect(clearOffscreenPlacement(profile)).toBe(false);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(onScreen);
      rmSync(file);
      expect(clearOffscreenPlacement(profile)).toBe(false);   // no preferences yet
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  });
});

describe("loadPlaywright", () => {
  // The real package's layout: index.mjs imports the CommonJS index.js, which requires the lib files.
  const write = (dir: string, version: string, broken: boolean): void => {
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "package.json"), '{"name":"playwright-core","exports":{".":{"import":"./index.mjs","require":"./index.js"}}}');
    writeFileSync(join(dir, "index.mjs"), "import pw from './index.js';\nexport const chromium = pw.chromium;\n");
    writeFileSync(join(dir, "index.js"),
      "const version = require('./lib/version.js');\nconst a = require('./lib/a.js');\nmodule.exports = { chromium: { connectOverCDP() {}, version, a } };\n");
    writeFileSync(join(dir, "lib", "version.js"), `module.exports = "${version}";\n`);
    writeFileSync(join(dir, "lib", "a.js"), broken ? "module.exports = {;\n" : "module.exports = 1;\n");
  };
  const pkgDir = (core: Core): string => join(core.paths.modules, `${PLAYWRIGHT_CORE.name}@${PLAYWRIGHT_CORE.version}`, "package");

  it("a module whose lib file is damaged is removed, installed once more and loaded from the new files", async () => {
    const core = await testCore();
    const dir = pkgDir(core);
    const seen: boolean[] = [];
    let n = 0;
    const ensure = async (): Promise<string> => {
      seen.push(existsSync(dir));
      if (n++ === 0) write(dir, "v1", true); else write(dir, "v2", false);
      return dir;
    };
    const m = await loadPlaywright(core, { ensure: ensure as never });
    expect(typeof m.chromium.connectOverCDP).toBe("function");
    expect((m.chromium as unknown as { version: string }).version).toBe("v2");   // nothing kept from the damaged files
    expect(seen).toEqual([false, false]);   // removed before the second install
    await core.close();
  });

  it("still not loadable after reinstalling: unreachable with the cause", async () => {
    const core = await testCore();
    const ensure = async (): Promise<string> => { write(pkgDir(core), "v1", true); return pkgDir(core); };
    const e = await loadPlaywright(core, { ensure: ensure as never }).catch((x: unknown) => x);
    expect(e).toMatchObject({ cause: "unreachable" });
    expect((e as Error).message).toMatch(/does not load even after reinstalling it/);
    await core.close();
  });

  it("loads the real playwright-core layout (the devDependency folder)", async () => {
    const core = await testCore();
    const dir = join(process.cwd(), "node_modules", "playwright-core");
    const m = await loadPlaywright(core, { ensure: (async () => dir) as never });
    expect(typeof m.chromium.connectOverCDP).toBe("function");
    await core.close();
  });
});

describe.skipIf(!findBrowser())("BrowserSession with the installed browser", () => {
  it("launches headless on its own profile, reads a loopback page, and the page is not marked automated", async () => {
    const { core, session } = await setup();
    const site = await page();
    const h = await session.get({ visible: false });
    expect(h.visible).toBe(false);
    expect(h.context).toBe(h.browser.contexts()[0]);   // the profile's own context: cookies stay in the profile
    // Local mode: a DevTools pipe only the daemon holds, no port (and no port file); playwright came through the gate.
    expect(existsSync(join(core.paths.browserProfile, "DevToolsActivePort"))).toBe(false);
    expect(session.pipe?.isOpen).toBe(true);
    const line = await commandLine(h);
    expect(line).toContain("--remote-debugging-pipe");
    expect(line).not.toContain("--remote-debugging-port");
    expect(h.userAgent).toMatch(/Chrome\//);
    expect(h.userAgent).not.toMatch(/Headless/);
    const p = await h.context.newPage();
    await p.goto(site.url);
    expect(await p.textContent("#x")).toBe("loopback page");
    expect(await p.evaluate(() => navigator.webdriver)).toBe(false);
    expect(site.hits()).toBeGreaterThan(0);
    await p.close();
    const again = await session.get({ visible: false });
    expect(again.browser).toBe(h.browser);   // reused, not relaunched
  }, 60_000);

  it("a version read before launch that is wrong (an update in progress) or missing is corrected by one relaunch", async () => {
    for (const before of ["999.0.0.0", undefined]) {
      const { core, session, exits } = await setup({ version: async () => before });
      const h = await session.get({ visible: false });
      const cdp = await h.browser.newBrowserCDPSession();
      const real = /\/(\d+)\./.exec((await cdp.send("Browser.getVersion")).product)![1];
      await cdp.detach();
      expect(h.userAgent).toContain(`Chrome/${real}.0.0.0`);
      const p = await h.context.newPage();
      expect(await p.evaluate(() => navigator.userAgent)).toBe(h.userAgent);
      await p.close();
      expect(exits).toEqual([]);   // the replaced launch is internal
      expect(readFileSync(join(core.paths.state, "browser-version"), "utf8")).toMatch(new RegExp(`^${real}\\.`));
    }
  }, 90_000);

  it("concurrent gets share one launch", async () => {
    const { session } = await setup();
    const [a, b] = await Promise.all([session.get({ visible: false }), session.get({ visible: false })]);
    expect(a.browser).toBe(b.browser);
  }, 60_000);

  it("the process ending by itself clears the session, and the next get relaunches", async () => {
    const { session, exits } = await setup();
    await session.get({ visible: false });
    const first = session.running!.pid;
    process.kill(first);
    await waitFor(() => session.running === undefined, 10_000);
    expect(exits).toEqual([{ visible: false, reason: "exited" }]);
    const h = await session.get({ visible: false });   // the dead browser's DevToolsActivePort is stale: never read
    expect(session.running!.pid).not.toBe(first);
    const p = await h.context.newPage();
    await p.goto("about:blank");
    await p.close();
  }, 60_000);

  it("a get right after the browser died waits for its exit and relaunches (never a dead browser)", async () => {
    const { session, exits } = await setup();
    const first = await session.get({ visible: false });
    const pid = session.running!.pid;
    const gone = new Promise<void>((r) => first.browser.once("disconnected", () => r()));
    process.kill(pid);
    await gone;   // the connection is gone; the session may not have seen the process exit yet
    const h = await session.get({ visible: false });
    expect(h.browser).not.toBe(first.browser);
    expect(h.browser.isConnected()).toBe(true);
    expect(session.running!.pid).not.toBe(pid);
    expect(exits).toEqual([{ visible: false, reason: "exited" }]);
  }, 60_000);

  it("closes a headless browser after 5 minutes unused", async () => {
    const { session, exits } = await setup();
    await session.get({ visible: false });
    const pid = session.running!.pid;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    session.touch();
    vi.advanceTimersByTime(IDLE_MS - 1);
    await Promise.resolve();
    expect(session.running?.pid).toBe(pid);
    vi.advanceTimersByTime(1);
    vi.useRealTimers();   // the close itself runs on real timers
    await waitFor(() => exits.length > 0, 15_000);
    expect(alive(pid)).toBe(false);
    expect(session.running).toBeUndefined();
    expect(exits).toEqual([{ visible: false, reason: "closed" }]);
  }, 60_000);

  it("with a proxy, loopback addresses go through it too (no implicit bypass)", async () => {
    const { session } = await setup();
    const target = await page();
    const seen: string[] = [];
    const proxy = createServer((q, res) => { seen.push(q.url ?? ""); res.writeHead(200, { "content-type": "text/html" }); res.end("<p id=x>via proxy</p>"); });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => { proxy.close(() => r()); proxy.closeAllConnections(); }));
    const h = await session.get({ visible: false, proxy: `127.0.0.1:${(proxy.address() as AddressInfo).port}` });
    const p = await h.context.newPage();
    await p.goto(`${target.url}secret`);
    expect(await p.textContent("#x")).toBe("via proxy");
    expect(seen).toContain(`${target.url}secret`);
    expect(target.hits()).toBe(0);
    // WebRTC's UDP does not go through an HTTP proxy, so it is limited to proxied traffic.
    await p.goto("chrome://version");
    expect(await p.textContent("body")).toContain("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
    await p.close();
  }, 60_000);

  it("a headless browser with another proxy is relaunched", async () => {
    const { session } = await setup();
    await session.get({ visible: false });
    const first = session.running!.pid;
    await session.get({ visible: false, proxy: "127.0.0.1:9" });
    expect(session.running).toMatchObject({ visible: false, proxy: "127.0.0.1:9" });
    expect(session.running!.pid).not.toBe(first);
  }, 60_000);

  it("visible after headless relaunches visible; headless then reuses it; another proxy leaves the window and fails", async () => {
    const { session, exits } = await setup({ idleMs: 200 });
    await session.get({ visible: false });
    const headless = session.running!.pid;
    const v = await session.get({ visible: true });
    expect(v.visible).toBe(true);
    const visible = session.running!.pid;
    expect(visible).not.toBe(headless);
    expect(exits).toEqual([{ visible: false, reason: "closed" }]);
    expect(alive(headless)).toBe(false);

    const r = await session.get({ visible: false });
    expect(r.visible).toBe(true);
    expect(r.browser).toBe(v.browser);
    await new Promise((res) => setTimeout(res, 400));   // past the idle time: a visible window is not closed for idleness
    expect(session.running?.pid).toBe(visible);

    const e = await session.get({ visible: false, proxy: "127.0.0.1:9" }).catch((x: unknown) => x);
    expect(e).toMatchObject({ cause: "blocked_by_policy", message: "the dedicated window is open without the address filter (network.private_addresses changed)" });
    expect((e as SonbalError).extra.next_steps).toEqual(["Close the dedicated browser window, then try again."]);
    expect(session.running?.pid).toBe(visible);   // the user's window stays
    expect(exits).toHaveLength(1);
  }, 90_000);

  it("a headless browser in use by a read is replaced only once the read let go of it (or after a few seconds)", async () => {
    const { session } = await setup();
    const h = await session.get({ visible: false, lease: true });
    const headless = session.running!.pid;
    let switched = false;
    const v = session.get({ visible: true }).then((x) => { switched = true; return x; });
    await new Promise((res) => setTimeout(res, 500));
    expect(switched).toBe(false);
    expect(h.browser.isConnected()).toBe(true);   // the read's browser is still there
    h.release!();
    h.release!();   // twice is once
    expect((await v).visible).toBe(true);
    expect(session.running!.pid).not.toBe(headless);
    // A lease on a browser that was replaced does nothing.
    h.release!();
  }, 60_000);

  it("a read that holds on longer than the wait does not keep the window from opening", async () => {
    const { session } = await setup({ drainMs: 300 });
    const h = await session.get({ visible: false, lease: true });
    const t0 = Date.now();
    expect((await session.get({ visible: true })).visible).toBe(true);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    expect(h.browser.isConnected()).toBe(false);
  }, 60_000);

  it("a window opened with the filter refuses a read without it", async () => {
    const { session } = await setup();
    await session.get({ visible: true, proxy: "127.0.0.1:9" });
    const e = await session.get({ visible: false }).catch((x: unknown) => x);
    expect(e).toMatchObject({ cause: "blocked_by_policy", message: "the dedicated window was opened with different settings (network.private_addresses changed)" });
  }, 60_000);

  it("a browser an earlier run left on the profile is closed (only that exact one), then the launch works", async () => {
    const { core, session } = await setup();
    const exe = findBrowser()!.path;
    const orphanOf = async (): Promise<number> => {
      mkdirSync(core.paths.browserProfile, { recursive: true });
      rmSync(join(core.paths.browserProfile, "DevToolsActivePort"), { force: true });
      const c = spawn(exe, [`--user-data-dir=${core.paths.browserProfile}`, "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1",
        "--no-first-run", "--headless=new"], { stdio: "ignore" });
      cleanups.push(() => { if (c.pid && alive(c.pid)) process.kill(c.pid); });
      await waitFor(() => existsSync(join(core.paths.browserProfile, "DevToolsActivePort")) && readFileSync(join(core.paths.browserProfile, "DevToolsActivePort"), "utf8").includes("/devtools/"), 15_000);
      return c.pid!;
    };
    // A port file whose browser id does not match: that browser is someone else's and is left alone.
    let orphan = await orphanOf();
    const f = join(core.paths.browserProfile, "DevToolsActivePort");
    const [port] = readFileSync(f, "utf8").split("\n");
    writeFileSync(f, `${port}\n/devtools/browser/00000000-0000-0000-0000-000000000000\n`);
    expect(await session.reapStale()).toBe(false);
    expect(alive(orphan)).toBe(true);
    process.kill(orphan);
    await waitFor(() => !alive(orphan), 10_000);

    orphan = await orphanOf();
    expect(await session.reapStale()).toBe(true);
    expect(alive(orphan)).toBe(false);

    orphan = await orphanOf();
    await session.get({ visible: false });   // reaped on launch too
    expect(alive(orphan)).toBe(false);
    expect(session.running!.pid).not.toBe(orphan);
  }, 90_000);

  it("under a hold, a headless get gets the visible browser without a relaunch; a browser launched for the hold lets pop-ups through", async () => {
    const { session, exits } = await setup();
    await session.get({ visible: false });
    const headless = session.running!.pid;
    const release = session.hold("aaaaaaaaaaaa");
    const v = await session.get({ visible: true });   // the control session's own get: the browser becomes visible once
    expect(v.visible).toBe(true);
    const held = session.running!.pid;
    expect(held).not.toBe(headless);
    expect(exits).toEqual([{ visible: false, reason: "closed" }]);
    expect(await commandLine(v)).toContain("--disable-popup-blocking");
    for (const o of [{ visible: false }, { visible: false, offscreen: true }, { visible: true }]) {
      const h = await session.get(o);
      expect(h.browser).toBe(v.browser);
      expect(h.deferred).toBeUndefined();
    }
    expect(session.running!.pid).toBe(held);
    release();
    release();   // twice is once
    expect(session.held).toBe(false);
  }, 90_000);

  it("browser.popups chrome_default: a launch for a hold keeps Chrome's own pop-up blocking (no launch flag)", async () => {
    const { session } = await setup({ config: "browser:\n  popups: chrome_default\n" });
    const release = session.hold("aaaaaaaaaaaa");
    const v = await session.get({ visible: true });
    expect(await commandLine(v)).not.toContain("--disable-popup-blocking");
    release();
  }, 60_000);

  it("under a hold a looser proxy change is deferred with the note, a stricter one is blocked_by_policy; after the last hold the window stays as the user's (m4)", async () => {
    const { session, exits } = await setup({ idleMs: 200 });
    const release = session.hold("aaaaaaaaaaaa");
    await session.get({ visible: true, proxy: "127.0.0.1:9" });   // the held browser runs behind a filter
    const held = session.running!.pid;
    // No filter wanted now, or another filter: the read goes on in the held browser, told why its settings wait.
    for (const proxy of [undefined, "127.0.0.1:10"]) {
      const h = await session.get({ visible: false, ...(proxy ? { proxy } : {}) });
      expect(h.deferred).toBe(HOLD_DEFERRED);
      expect(session.running!.pid).toBe(held);
    }
    await new Promise((r) => setTimeout(r, 400));   // past the idle time: never closed while held
    expect(session.running?.pid).toBe(held);
    release();
    // Released (ruling m4): a visible window launched for the hold is the user's from now on, as W6 has it: never closed
    // for idleness, and a read that needs other settings is refused until it is closed.
    await new Promise((r) => setTimeout(r, 400));
    expect(session.running?.pid).toBe(held);
    expect(exits).toEqual([]);
    const refused = await session.get({ visible: false }).catch((x: unknown) => x);
    expect(refused).toMatchObject({ cause: "blocked_by_policy", message: "the dedicated window was opened with different settings (network.private_addresses changed)" });
    expect(session.running?.pid).toBe(held);
    await session.close();

    // Held without a filter: a read that needs one is refused, never read unfiltered.
    const again = session.hold("bbbbbbbbbbbb");
    await session.get({ visible: true });
    const e = await session.get({ visible: false, proxy: "127.0.0.1:9" }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SonbalError);
    expect(e).toMatchObject({ cause: "blocked_by_policy" });
    expect((e as SonbalError).extra.setting).toBe("network.private_addresses");
    again();
  }, 120_000);

  it("a hold waits for nothing: during a hold get returns with no relaunch within 0 ticks (a read's lease does not hold it up); a hold never cuts a lease: the holder's own relaunch waits for the read", async () => {
    const { session } = await setup({ drainMs: 60_000 });
    const release = session.hold("aaaaaaaaaaaa");
    await session.get({ visible: true });
    const held = session.running!.pid;
    const lease = await session.get({ visible: false, lease: true });   // a read in progress
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate"] });
    const before = vi.getTimerCount();
    let got: Awaited<ReturnType<BrowserSession["get"]>> | undefined;
    void session.get({ visible: false, proxy: "127.0.0.1:9" }).catch(() => undefined);   // blocked at once: no filter runs
    void session.get({ visible: false }).then((h) => { got = h; });
    for (let i = 0; i < 20 && !got; i++) await Promise.resolve();   // microtasks only: no timer turn is given
    expect(got).toBeDefined();
    expect(got!.browser).toBe(lease.browser);
    expect(session.running!.pid).toBe(held);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(before + 1);   // at most the idle timer is set again; no drain wait
    vi.useRealTimers();
    release();
    lease.release!();
    await session.close();
    // A headless browser a read holds a lease on: a hold placed now does not cut the read; the holder's visible launch waits for it.
    const read = await session.get({ visible: false, lease: true });
    const hold = session.hold("bbbbbbbbbbbb");
    let shown = false;
    const next = session.get({ visible: true }).then((h) => { shown = true; return h; });
    await new Promise((r) => setTimeout(r, 500));
    expect(shown).toBe(false);
    expect(read.browser.isConnected()).toBe(true);
    read.release!();
    expect((await next).browser).not.toBe(read.browser);
    hold();
  }, 120_000);

  it("the held browser ending: once its holds are let go (the sessions do it, I1), the next headless get launches headless again", async () => {
    const { session, exits } = await setup();
    const release = session.hold("aaaaaaaaaaaa");
    await session.get({ visible: true });
    expect(session.running!.visible).toBe(true);
    const pid = session.running!.pid;
    const gone = new Promise<void>((r) => { session.pipe!.onClose(() => r()); });
    process.kill(pid);
    await gone;
    release();   // what ControlSessions does when the dedicated backend's link goes down
    await waitFor(() => exits.length > 0, 10_000);
    const h = await session.get({ visible: false });
    expect(h.visible).toBe(false);
    expect(session.running!.visible).toBe(false);
    expect(session.running!.pid).not.toBe(pid);
  }, 90_000);

  it("close ends the process and the next get launches again", async () => {
    const { session, exits } = await setup();
    await session.get({ visible: false });
    const pid = session.running!.pid;
    await session.close();
    expect(alive(pid)).toBe(false);
    expect(exits).toEqual([{ visible: false, reason: "closed" }]);
    await session.get({ visible: false });
    expect(session.running!.pid).not.toBe(pid);
  }, 60_000);
});
