// The dedicated browser: one Chrome/Edge process per home on Sonbal's own profile, launched "normally" (no
// --enable-automation) and attached over CDP with playwright-core, which is an optional module loaded on first use (never
// bundled). On a PC (local mode) the browser's DevTools are a pipe only the daemon holds (--remote-debugging-pipe, J17):
// reads reach it through the CDP gate's reader scope, and browser control through PipeBackend. A hub (server mode) does
// the same since B5, always headless, and in the :browser image as another OS user (run-as.ts). Headless by default; a visible window (browser_open)
// replaces a headless one, and reads then open tabs in that window, since one profile takes one process. While a browser
// control session holds the browser (`hold`) it runs visible and is never relaunched.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { chmodSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import type { Browser as PwBrowser, BrowserContext as PwContext } from "playwright-core";
import type { Core } from "../../core/index.js";
import { ensureModule, PLAYWRIGHT_CORE, requireModule } from "../../core/modules.js";
import { BRAND } from "../../brand.js";
import { SonbalError } from "../../core/types.js";
import { AFTER_LOAD_MS } from "../thin-page.js";
import { CdpGate, GATE_REVISION } from "../control/gate.js";
import { dedicatedBrowserId, PipeBackend } from "../control/pipe-backend.js";
import { PipeDownloads } from "../control/pipe-downloads.js";
import { ReaderScope } from "../control/reader-scope.js";
import { findDownloadsFolder } from "./downloads.js";
import { CdpPipe, TargetClaims } from "./cdp-pipe.js";
import { browserLaunchCommand, downloadsPlace, endRunAsBrowser, isAlive, LAUNCHED_BROWSER, RUN_AS_ENV, writeOwnFile } from "./run-as.js";
import { findBrowser, type BrowserKind, type FoundBrowser } from "./find.js";

export type { PwBrowser, PwContext };
/** What this file uses of playwright-core (its type only: the module itself is loaded at run time). */
export type PlaywrightModule = Pick<typeof import("playwright-core"), "chromium">;

export interface BrowserHandle {
  browser: PwBrowser;
  /** The profile's default context: its cookies and sign-ins persist in the profile. */
  context: PwContext;
  visible: boolean;
  /** For a headless browser, its user agent without the "HeadlessChrome" marker (what its pages send; see launch). */
  userAgent?: string;
  /** With get({lease: true}): the read is done with the browser (once is enough; later calls do nothing). */
  release?: () => void;
  /** The read goes on in a browser a control session holds, with the settings it asked for deferred (HOLD_DEFERRED). */
  deferred?: string;
}

/** What a read whose new settings wait for a browser control session is told (in its render step). */
export const HOLD_DEFERRED = "a browser control session is using the dedicated browser; it restarts with the new settings when that session ends";

export interface ExitInfo {
  visible: boolean;
  /**
   * closed: Sonbal closed it (idle, a headless one replaced by a visible one, close, shutdown); exited: it ended by
   * itself (a crash, or the user closed the window). Sonbal never closes a visible window except through close().
   */
  reason: "closed" | "exited";
}

export interface BrowserSessionOptions {
  /** How playwright-core is loaded (default: the optional module, downloaded on first use). */
  loadPlaywright?: (onProgress?: (msg: string) => void) => Promise<PlaywrightModule>;
  /** Tests: launch "visible" browsers headless too, keeping the visible/headless relaunch logic. */
  forceHeadless?: boolean;
  /** Close an unused headless browser after this long (default 5 minutes). */
  idleMs?: number;
  /** Which browser to launch (default: findBrowser with web.browser.path). */
  find?: () => FoundBrowser | undefined;
  /** The version to name in a headless launch's user agent (tests; default: the recorded one, else browserVersion). */
  version?: (exe: string, profile: string) => Promise<string | undefined>;
  /** How long a headless browser that reads still use waits for them before it is replaced (default 13 s). */
  drainMs?: number;
  /**
   * Tests only (not reachable from config): more launch arguments. A `--disable-features=` among them is merged into the
   * one flag launchArgs makes.
   */
  extraArgs?: string[];
  /** Tests only: preferences merged into the profile's Default/Preferences before a launch (HTTPS-First: the Task 1 recipe). */
  profilePrefs?: Record<string, unknown>;
  /** Tests only: leave out the flags that switch HTTPS-First off, to show that a test reproduces the mode. */
  withoutHttpsFlags?: boolean;
  /** Tests: where the pipe's per-run download folder is made (default the system's temp folder), and the user's Downloads folder. */
  downloadsTemp?: string;
  userDownloads?: () => Promise<string>;
}

/** The features the dedicated window switches off: Chrome's HTTPS upgrade and HTTPS-First (balanced) auto-enable. A site on plain http reads as it is. */
export const DISABLED_FEATURES = ["HttpsUpgrades", "HttpsFirstBalancedModeAutoEnable"] as const;
/**
 * A headed window behind others or off-screen keeps rendering as a shown one: Chrome's own occlusion tracking (Windows)
 * and backgrounding are off. In the one --disable-features flag and as flags of their own.
 */
export const RENDER_ALWAYS_FEATURES = ["CalculateNativeWinOcclusion"] as const;
export const RENDER_ALWAYS_FLAGS = ["--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"] as const;
/**
 * A headed window that only reads (nobody uses it) starts off-screen: Chrome 158 on Windows keeps this position (seen:
 * the window's bounds stay far left and above the screens, the page stays "visible" and its timers run) and does not
 * take the foreground. A window the user uses (browser_open) is placed and shown as Chrome chooses.
 */
export const OFFSCREEN_FLAGS = ["--window-position=-32000,-32000", "--window-size=1280,800"] as const;

export const IDLE_MS = 5 * 60_000;
// 5 s, plus the wait a thin page may still be in (a read that is filling in a page would otherwise be cut off).
const DRAIN_MS = 5_000 + AFTER_LOAD_MS;
const START_TIMEOUT_MS = 15_000;
const CLOSE_WAIT_MS = 5_000;
const KILL_WAIT_MS = 3_000;
const PORT_FILE = "DevToolsActivePort";

interface Running {
  proc: ChildProcess;
  /** Local mode: the browser's DevTools pipe, the targets browser control claims on it, and the reads' door (the gate's reader scope). */
  pipe?: CdpPipe;
  claims?: TargetClaims;
  scope?: { reader: ReaderScope; drop: () => void };
  /** Local mode: the one owner of the browser's download behaviour (Task 14b), set at launch. */
  downloads?: PipeDownloads;
  /** The PipeBackend browser control uses on this browser (made on the first control session). */
  backend?: Promise<PipeBackend>;
  /**
   * Launched for a browser control session's hold (with the launch-flag pop-ups). While held it is never relaunched nor
   * idle-closed; once the last hold ends it is a visible window like the user's (W6: never closed but through close()).
   */
  forControl: boolean;
  /** The tab id counter of browser control on this browser: every PipeBackend made on it goes on numbering (m7). */
  tabIds: { next: number };
  /** The private gate the reads came through (none: the daemon's): closed with the last browser that used it (m3). */
  ownGate?: CdpGate;
  pid: number;
  browser: PwBrowser;
  context: PwContext;
  /** The user's window (browser_open): shown, and never closed by Sonbal but through close(). */
  visible: boolean;
  /** A headed window that only reads, off-screen (not the user's: it closes when idle like a headless one). */
  offscreen: boolean;
  proxy?: string;
  userAgent?: string;
  /** The version the browser itself reports (headless launches). */
  realVersion?: string;
  /** The browser's identity (pipe mode), for the gate. */
  version?: { product: string; version: string; userAgent: string };
  exited: Promise<void>;
  closing: boolean;
  /** Reads using it now (leases), and who waits for them to end. */
  leases: number;
  drained: Array<() => void>;
}

/** The launched browser ended at once: on a locked profile it hands over to the browser holding it and exits. */
class ExitedAtOnce extends SonbalError {}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const within = (p: Promise<unknown>, ms: number): Promise<boolean> =>
  Promise.race([p.then(() => true, () => true), sleep(ms).then(() => false)]);
const alive = (pid: number): boolean => isAlive(pid);

/** Waits up to `ms` for a process to end (for an unknown pid, a short pause instead). */
async function gone(pid: number | undefined, ms: number): Promise<void> {
  if (pid === undefined) { await sleep(1_000); return; }
  const until = Date.now() + ms;
  while (alive(pid) && Date.now() < until) await sleep(100);
}

/** Ends the process and everything it started (renderers, GPU and crash handlers). */
function killTree(pid: number): Promise<void> {
  // The hub's browser runs as another user through sudo (run-as.ts): `pid` is sudo's, which relays SIGTERM only.
  const user = process.env[RUN_AS_ENV];
  if (user !== undefined && user !== "") return endRunAsBrowser(pid, user, KILL_WAIT_MS);
  if (process.platform === "win32") {
    return new Promise((r) => { execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => r()); });
  }
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  return Promise.resolve();
}

/**
 * Windows: the icacls arguments that leave the profile to the current user alone, or undefined when nothing is needed.
 * A profile under %USERPROFILE% already inherits an ACL that keeps other users out; one elsewhere (the home moved to
 * another drive) may inherit a drive's "Users can read" ACL, so its inheritance is cut and only the user is granted.
 */
export function restrictArgs(profile: string, o: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {}): string[] | undefined {
  if ((o.platform ?? process.platform) !== "win32") return undefined;
  const env = o.env ?? process.env;
  const home = env.USERPROFILE;
  const p = resolve(profile).toLowerCase();
  if (home && p.startsWith(resolve(home).toLowerCase() + sep)) return undefined;
  const user = env.USERNAME || userInfo().username;
  const who = env.USERDOMAIN ? `${env.USERDOMAIN}\\${user}` : user;
  return [profile, "/inheritance:r", "/grant:r", `${who}:(OI)(CI)F`];
}

/** A saved window place this far left or up is an off-screen reading window's (OFFSCREEN_FLAGS), not one to restore. */
const OFFSCREEN_EDGE = -10_000;

/**
 * Before a window the user uses: forgets the window place Chrome saved in the profile when it was an off-screen reading
 * window's, so browser_open never opens off-screen. Other places (the user's own) are kept. Exported for its test.
 */
export function clearOffscreenPlacement(profile: string): boolean {
  const file = join(profile, "Default", "Preferences");
  let prefs: Record<string, unknown>;
  try { prefs = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>; } catch { return false; }
  const browser = prefs.browser as Record<string, unknown> | undefined;
  const place = browser?.window_placement as Record<string, unknown> | undefined;
  const off = (v: unknown): boolean => typeof v === "number" && v < OFFSCREEN_EDGE;
  if (!browser || !place || !(off(place.left) || off(place.top) || off(place.right) || off(place.bottom))) return false;
  delete browser.window_placement;
  writeFileSync(file, JSON.stringify(prefs));
  return true;
}

/** The profile folder, readable by the user only: mode 0700 on POSIX (set again on an existing folder); see restrictArgs on Windows. */
async function prepareProfile(profile: string, log: Core["log"], visible = false): Promise<void> {
  // The hub's browser runs as another user that shares this folder by group (run-as.ts prepared it at the daemon's start).
  const shared = process.env[RUN_AS_ENV] !== undefined && process.env[RUN_AS_ENV] !== "";
  // Shared: the browser folder is sticky (3770), so the browser's user cannot replace the daemon's entries in it.
  for (const [d, mode] of [[dirname(profile), 0o3770], [profile, 0o2770]] as const) {
    mkdirSync(d, { recursive: true, mode: shared ? mode : 0o700 });
    if (process.platform !== "win32") chmodSync(d, shared ? mode : 0o700);
  }
  // A window the user uses never opens where an off-screen reading window was saved.
  if (visible && clearOffscreenPlacement(profile)) log.info("forgot the off-screen window place saved in the dedicated browser's profile");
  const args = restrictArgs(profile);
  if (!args) return;
  await new Promise<void>((r) => {
    execFile("icacls", args, { windowsHide: true }, (e) => {
      if (e) log.warn(`could not limit the browser profile to this user (icacls: ${errorText(e)})`);
      r();
    });
  });
}

/**
 * Asked of headless pages: Chrome adds the weights itself, so the header becomes "ko-KR,ko;q=0.9,en;q=0.8" (passing
 * the weighted form would double them).
 */
export const ACCEPT_LANGUAGE = "ko-KR,ko,en";

const VERSION = /^\d+\.\d+\.\d+\.\d+$/;
/** The version a launch last reported, in the daemon's own state folder (never the folder it shares with the browser). */
const VERSION_FILE = "browser-version";
const major = (version: string): string => version.split(".")[0]!;
const newer = (a: string, b: string): number => {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
};

/**
 * The installed browser's version, read without starting it: on Windows the folder named after it next to the
 * executable (the newest one, as an update leaves the old folder for a while); elsewhere `<exe> --version` (which on
 * Windows would open a window instead). The profile's "Last Version" (written by the browser on each run) is the
 * fallback. Undefined when none says. It can be ahead of the executable during an update; the launch checks it.
 */
export async function browserVersion(exe: string, profile: string, o: { platform?: NodeJS.Platform; run?: (exe: string) => Promise<string> } = {}): Promise<string | undefined> {
  if ((o.platform ?? process.platform) === "win32") {
    try {
      const found = readdirSync(dirname(exe)).filter((n) => VERSION.test(n)).sort(newer).pop();
      if (found) return found;
    } catch { /* not readable: try the profile */ }
  } else {
    try {
      const run = o.run ?? ((e: string) => new Promise<string>((ok, no) => {
        execFile(e, ["--version"], { encoding: "utf8", timeout: 5_000 }, (err, out) => { if (err) no(err); else ok(out); });
      }));
      const m = /(\d+\.\d+\.\d+\.\d+)/.exec(await run(exe));
      if (m) return m[1];
    } catch { /* did not answer: try the profile */ }
  }
  try {
    const last = readFileSync(join(profile, "Last Version"), "utf8").trim();
    if (VERSION.test(last)) return last;
  } catch { /* first run */ }
  return undefined;
}

/** The user agent a visible browser of this kind and version sends (Chrome's reduced form: only the major version). */
export function normalUserAgent(kind: BrowserKind, version: string, platform: NodeJS.Platform = process.platform): string {
  const v = major(version);
  const os = platform === "win32" ? "Windows NT 10.0; Win64; x64" : platform === "darwin" ? "Macintosh; Intel Mac OS X 10_15_7" : "X11; Linux x86_64";
  const edge = kind === "edge" ? ` Edg/${v}.0.0.0` : "";
  return `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36${edge}`;
}

/**
 * The browser's command line after its executable. Both kinds: the profile, the DevTools (a pipe only the daemon holds,
 * on a PC and on a hub alike), no first-run pages, and
 * navigator.webdriver off (remote debugging turns it on, also in a visible window, and sign-in pages may refuse an
 * automated browser). Headless only: --headless=new, Korean-first languages (a visible window keeps the user's own) and
 * `userAgent` (the normal one, without "HeadlessChrome"; a visible window sends the browser's own). With a proxy:
 * everything through it (see below). `popups`: pop-ups are not blocked (browser control's launch-flag pop-ups; the
 * profile is Sonbal's own).
 */
const DISK_CACHE_BYTES = 64 * 1024 * 1024;

export function launchArgs(o: { headless: boolean; profile: string; proxy?: string; userAgent?: string; extraArgs?: readonly string[]; withoutHttpsFlags?: boolean; offscreen?: boolean; popups?: boolean }, env: NodeJS.ProcessEnv = process.env): string[] {
  // One --disable-features flag: Chrome reads only the last when several are given.
  const prefix = "--disable-features=";
  const extra = (o.extraArgs ?? []).filter((a) => !a.startsWith(prefix));
  const features = [...(o.withoutHttpsFlags ? [] : DISABLED_FEATURES), ...RENDER_ALWAYS_FEATURES, ...(o.extraArgs ?? []).filter((a) => a.startsWith(prefix)).flatMap((a) => a.slice(prefix.length).split(",").filter(Boolean))];
  return [
    `--user-data-dir=${o.profile}`,
    "--remote-debugging-pipe",
    "--no-first-run", "--no-default-browser-check", "--disable-blink-features=AutomationControlled",
    // The dedicated profile only renders pages for reading: a small HTTP cache keeps it from growing to hundreds of MB.
    ...(extra.some((a) => a.startsWith("--disk-cache-size=")) ? [] : [`--disk-cache-size=${DISK_CACHE_BYTES}`]),
    ...(features.length > 0 ? [`${prefix}${[...new Set(features)].join(",")}`] : []),
    ...RENDER_ALWAYS_FLAGS,
    ...(!o.headless && o.offscreen ? OFFSCREEN_FLAGS : []),
    ...(o.popups ? ["--disable-popup-blocking"] : []),
    // A container (the hub's :browser image sets this variable) lacks the user namespaces Chrome's sandbox needs.
    ...(env[`${BRAND.envPrefix}_BROWSER_NO_SANDBOX`] === "1" ? ["--no-sandbox"] : []),
    ...(o.headless ? ["--headless=new", `--accept-lang=${ACCEPT_LANGUAGE}`] : []),
    ...(o.headless && o.userAgent ? [`--user-agent=${o.userAgent}`] : []),
    // Chrome sends loopback and link-local addresses around a proxy unless told not to: "<-loopback>" removes that
    // implicit bypass, so the egress filter sees those requests too. WebRTC sends UDP straight to the network, around
    // any HTTP proxy (and so around the filter): with a proxy, it may only use proxied connections.
    ...(o.proxy ? [`--proxy-server=${o.proxy}`, "--proxy-bypass-list=<-loopback>", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] : []),
    ...extra,
  ];
}

/** Tests: `prefs` merged into `<profile>/Default/Preferences` (made when missing), before the browser starts. */
function writeProfilePrefs(profile: string, prefs: Record<string, unknown>): void {
  const dir = join(profile, "Default");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "Preferences");
  let now: Record<string, unknown> = {};
  try { now = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>; } catch { /* none yet */ }
  writeFileSync(file, JSON.stringify({ ...now, ...prefs }));
}

function readPortFile(profile: string): { port: number; path: string } | undefined {
  let text: string;
  try { text = readFileSync(join(profile, PORT_FILE), "utf8"); } catch { return undefined; }
  const [port, path] = text.split(/\r?\n/);
  if (!port || !/^\d+$/.test(port.trim()) || !path?.startsWith("/devtools/browser/")) return undefined;   // still being written
  return { port: Number(port.trim()), path: path.trim() };
}

/** A few CDP calls over a plain WebSocket (no playwright-core needed); undefined when nothing answers there. */
async function cdpConnect(url: string, timeoutMs: number): Promise<{ call(method: string): Promise<unknown>; close(): void; closed: Promise<void> } | undefined> {
  let ws: WebSocket;
  try { ws = new WebSocket(url); } catch { return undefined; }
  const closed = new Promise<void>((r) => { ws.addEventListener("close", () => r()); ws.addEventListener("error", () => r()); });
  const open = await Promise.race([
    new Promise<boolean>((r) => { ws.addEventListener("open", () => r(true)); ws.addEventListener("error", () => r(false)); }),
    sleep(timeoutMs).then(() => false),
  ]);
  if (!open) { try { ws.close(); } catch { /* not open */ } return undefined; }
  const pending = new Map<number, (v: unknown) => void>();
  let id = 0;
  ws.addEventListener("message", (m) => {
    try {
      const d = JSON.parse(String(m.data)) as { id?: number; result?: unknown; error?: unknown };
      if (d.id !== undefined) pending.get(d.id)?.(d.error ? undefined : d.result);
    } catch { /* not ours */ }
  });
  void closed.then(() => { for (const r of pending.values()) r(undefined); });
  return {
    call: (method) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method })); }),
    close: () => { try { ws.close(); } catch { /* closed */ } },
    closed,
  };
}

/**
 * A browser left running on this profile by an earlier run (the daemon was killed) holds the profile lock, so a new
 * one would only hand over to it and exit. Its DevToolsActivePort names its exact endpoint (a per-process id), so only
 * that browser is asked to close (CDP Browser.close); anything else on that port does not answer to it. Returns the
 * orphan (its pid when it said so), or undefined when none was there.
 */
async function reapOrphan(profile: string, log: Core["log"]): Promise<{ pid?: number } | undefined> {
  const old = readPortFile(profile);
  if (!old) return undefined;
  const cdp = await cdpConnect(`ws://127.0.0.1:${old.port}${old.path}`, 2_000);
  if (!cdp) return undefined;   // a stale file: nothing listens there
  log.warn("closing a dedicated browser left running by an earlier run");
  const info = await Promise.race([cdp.call("SystemInfo.getProcessInfo"), sleep(2_000).then(() => undefined)]) as
    { processInfo?: Array<{ type: string; id: number }> } | undefined;
  const pid = info?.processInfo?.find((p) => p.type === "browser")?.id;
  void cdp.call("Browser.close");
  await within(cdp.closed, CLOSE_WAIT_MS);
  cdp.close();
  await gone(pid, CLOSE_WAIT_MS);   // the profile lock is released as the process ends
  return pid !== undefined ? { pid } : {};
}

/** The files by which Chromium on Linux and macOS marks a profile in use. */
const SINGLETON_FILES = ["SingletonLock", "SingletonSocket", "SingletonCookie"] as const;

/**
 * A profile lock no browser holds any more. Chromium's SingletonLock is a link to "<host>-<pid>"; after a container
 * restarts (the hub's :browser image) the host name is new, and Chromium takes a lock of another host for a browser on
 * another computer and exits at once (code 21) instead of using the profile. A lock of another host, or of this host
 * with a pid that is gone, is removed with its socket and cookie. Windows locks differently: nothing to do there.
 */
export function clearStaleLock(profile: string, log: Core["log"], o: { host?: string; alive?: (pid: number) => boolean; platform?: NodeJS.Platform; readlink?: (path: string) => string } = {}): boolean {
  if ((o.platform ?? process.platform) === "win32") return false;
  let target: string;
  try { target = (o.readlink ?? readlinkSync)(join(profile, "SingletonLock")); } catch { return false; }
  const m = /^(.*)-(\d+)$/.exec(target);
  if (!m) return false;
  const [, host, pidText] = m;
  const pid = Number(pidText);
  const alive = o.alive ?? ((p: number) => { try { process.kill(p, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } });
  if (host === (o.host ?? hostname()) && alive(pid)) return false;
  for (const f of SINGLETON_FILES) {
    try { rmSync(join(profile, f), { force: true }); } catch (e) { log.warn(`could not remove the stale ${f} of the browser profile: ${errorText(e)}`); }
  }
  log.info(`removed a stale browser profile lock (${target}): no browser of this ${host === (o.host ?? hostname()) ? "computer" : "container"} holds it`);
  return true;
}

/**
 * The production loader: the optional module, installed on first use and loaded with `require` (playwright-core is
 * CommonJS behind its index.mjs). A module that installed but does not load (damaged files) is removed and installed
 * once more, then loaded with the require cache of its folder dropped, before failing with the cause.
 */
export async function loadPlaywright(
  core: Core,
  o: { onProgress?: (msg: string) => void; ensure?: typeof ensureModule; load?: (dir: string, o: { fresh?: boolean }) => PlaywrightModule } = {},
): Promise<PlaywrightModule> {
  const ensure = o.ensure ?? ensureModule;
  const load = o.load ?? ((dir: string, lo: { fresh?: boolean }) => requireModule<PlaywrightModule>(dir, lo));
  const usable = (m: PlaywrightModule): PlaywrightModule => {
    if (typeof m?.chromium?.connectOverCDP !== "function") throw new Error("it has no chromium.connectOverCDP");
    return m;
  };
  const dir = await ensure(core, PLAYWRIGHT_CORE, { onProgress: o.onProgress });
  try {
    return usable(load(dir, {}));
  } catch (first) {
    core.log.warn(`the ${PLAYWRIGHT_CORE.label} did not load (${errorText(first)}); reinstalling it`);
    try { rmSync(dirname(dir), { recursive: true, force: true, maxRetries: 3 }); } catch (e) {
      throw new SonbalError("unreachable", `the ${PLAYWRIGHT_CORE.label} is damaged and could not be removed (${errorText(e)})`);
    }
    const again = await ensure(core, PLAYWRIGHT_CORE, { onProgress: o.onProgress });
    try {
      return usable(load(again, { fresh: true }));
    } catch (e) {
      throw new SonbalError("unreachable", `the ${PLAYWRIGHT_CORE.label} does not load even after reinstalling it (${errorText(e)})`);
    }
  }
}

export class BrowserSession {
  private static readonly sessions = new WeakMap<Core, BrowserSession>();

  /** The core's one session (one browser process per profile). */
  static shared(core: Core): BrowserSession {
    let s = BrowserSession.sessions.get(core);
    if (!s) { s = new BrowserSession(core); BrowserSession.sessions.set(core, s); }
    return s;
  }

  /** Closes the core's session if one was ever made (daemon shutdown); makes none. */
  static async closeShared(core: Core): Promise<void> {
    await BrowserSession.sessions.get(core)?.close();
  }

  private cur?: Running;
  private queue: Promise<unknown> = Promise.resolve();
  private idle?: NodeJS.Timeout;
  /** Whether the log already said that web.browser.path is not used under run-as (M6). */
  private toldLauncher = false;
  private pw?: Promise<PlaywrightModule>;
  private readonly exitListeners = new Set<(info: ExitInfo) => void>();
  /** The browser control sessions holding the browser (J17): while any does, it runs visible and is never relaunched. */
  private readonly holds = new Map<string, number>();
  /** The daemon's CDP gate (startControl gives it); without one, a private loopback gate of the same kind. */
  private gate?: CdpGate;
  private ownGate?: Promise<CdpGate>;
  private ownGateNow?: CdpGate;

  constructor(private readonly core: Core, private readonly o: BrowserSessionOptions = {}) {}

  /** The gate whose reader scope the reads connect through (the next launch uses it). */
  useGate(gate: CdpGate | undefined): void { this.gate = gate; }

  /** The running browser's DevTools pipe (local mode), or undefined. */
  get pipe(): CdpPipe | undefined { return this.cur?.pipe; }

  /**
   * A browser control session holds the browser (J17): while a hold exists the browser runs visible and is never
   * relaunched. A headless or off-screen get uses the visible browser; a read whose proxy would loosen the filter (or keep
   * one) goes on with HOLD_DEFERRED; one that needs the filter while none runs is blocked_by_policy. Read leases stay (a
   * hold is one more reason not to relaunch, never a reason to cut a lease). Answers the release (once is enough). After
   * the last one a window launched for the holds stays, as the user's visible window does (W6, ruling m4): it is never
   * idle-closed, and a read that needs other settings is refused until it is closed. A browser that ended takes no hold
   * along: its sessions release theirs (ControlSessions), and reads launch as they normally do.
   */
  hold(owner: string): () => void {
    this.holds.set(owner, (this.holds.get(owner) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const n = (this.holds.get(owner) ?? 1) - 1;
      if (n <= 0) this.holds.delete(owner); else this.holds.set(owner, n);
      if (this.holds.size === 0 && this.cur?.forControl) this.cur.forControl = false;
    };
  }

  /** Whether any control session holds the browser. */
  get held(): boolean { return this.holds.size > 0; }

  /**
   * The backend browser control uses on the running browser (local mode), made once per browser; undefined on a hub
   * (port mode) or when none runs. The caller holds the browser and got it visible first.
   */
  controlBackend(): Promise<PipeBackend | undefined> {
    return this.serial(async () => {
      const run = this.cur;
      if (!run?.pipe || !run.claims || !run.pipe.isOpen) return undefined;
      const known = run.backend ? await run.backend.catch(() => undefined) : undefined;
      if (known && !known.closed) return known;
      const v = run.version ?? { product: "Chrome", version: "", userAgent: "" };
      run.backend = PipeBackend.open(run.pipe, run.claims, { browserId: dedicatedBrowserId(this.core.paths.browserProfile), version: v, ...(this.hub ? { label: "the hub's own browser" } : {}), log: this.core.log, tabIds: run.tabIds, pid: run.pid, ...(run.downloads ? { downloads: run.downloads } : {}) });
      return run.backend;
    });
  }

  /**
   * The pipe's download owner: the browser's downloads land in a folder of its own for this run (`<temp>/<brand>-downloads-XXXXXX`, removed with the browser) by guid and go to their owner
   * (pipe-downloads.ts); a download of neither a control tab nor a read goes to the user's Downloads folder
   * (web.browser.downloads_dir, else the system's), with a notice, as browser_open's window saves the user's own.
   */
  /** Where each run's downloads folder is made: under run-as, a group folder the browser's user can write (run-as.ts). */
  private downloadsPlace(): { parent: string; mode: number } {
    if (this.o.downloadsTemp !== undefined) return { parent: this.o.downloadsTemp, mode: 0o700 };
    return downloadsPlace(process.env, this.core.paths.browserProfile, tmpdir());
  }

  private pipeDownloads(pipe: CdpPipe, claims: TargetClaims, visible: boolean): PipeDownloads {
    const userDownloads = this.o.userDownloads ?? (async () => this.core.config.get().web.browser.downloads_dir || (await findDownloadsFolder()).dir);
    return new PipeDownloads({
      pipe, claims, ...this.downloadsPlace(), userDownloads, log: this.core.log, visible: () => visible,
      onUserFile: (path) => {
        this.core.log.info(`a download of the dedicated window was saved to ${path}`);
        void this.core.notices.add({ kind: "browser_download", message: `Downloaded in the dedicated browser window: ${path}` })
          .catch((e: unknown) => this.core.log.error(`notice failed: ${errorText(e)}`));
      },
    });
  }

  /** B5: this daemon is a hub. Its browser is always headless (no screen), and its profile may be shared with another user. */
  private hub = false;
  markHub(): void { this.hub = true; }
  get isHub(): boolean { return this.hub; }

  /**
   * The gate the reads connect through: the daemon's, else a private one (loopback, never keeping the process alive). The
   * daemon gives its gate (startControl) before its MCP pipe listens; the private one serves tests and a daemon whose gate
   * did not start, and closes with the last browser that used it.
   */
  private async readerGate(): Promise<{ gate: CdpGate; own: boolean }> {
    if (this.gate?.port !== undefined) return { gate: this.gate, own: false };
    if (!this.ownGate) {
      const g = new CdpGate(this.core, () => undefined);
      this.ownGate = g.listen({ unref: true }).then(() => { this.ownGateNow = g; return g; });
      this.ownGate.catch(() => { this.ownGate = undefined; });
    }
    return { gate: await this.ownGate, own: true };
  }

  /** m3: the private gate closes once no running browser came through it. */
  private retireOwnGate(run: Running): void {
    const g = run.ownGate;
    if (!g || this.cur?.ownGate === g) return;
    if (this.ownGateNow === g) { this.ownGate = undefined; this.ownGateNow = undefined; }
    void g.close().catch(() => {});
  }

  /** The running browser's process id and kind, or undefined when none runs. */
  get running(): { pid: number; visible: boolean; proxy?: string } | undefined {
    const c = this.cur;
    return c ? { pid: c.pid, visible: c.visible, ...(c.proxy ? { proxy: c.proxy } : {}) } : undefined;
  }

  /**
   * The browser, launched when needed. A visible request replaces a headless browser with a visible one; a headless
   * request uses a visible one that runs. A headless browser with another proxy is relaunched; an open visible window
   * with another proxy is the user's and stays: the request fails (blocked_by_policy) until the window is closed.
   */
  get(o: { visible: boolean; offscreen?: boolean; proxy?: string; onProgress?: (msg: string) => void; lease?: boolean }): Promise<BrowserHandle> {
    return this.serial(async () => {
      const h = await this.getNow(o);
      return o.lease ? this.lease(h) : h;
    });
  }

  /**
   * A lease on the running browser: while one is held, replacing a headless browser (by a visible window, or for
   * another proxy) waits up to a few seconds, so a read in progress finishes instead of failing with "the browser
   * closed during the read".
   */
  private lease(h: BrowserHandle): BrowserHandle {
    const run = this.cur;
    if (!run || run.browser !== h.browser) return h;
    run.leases++;
    let done = false;
    return {
      ...h, release: () => {
        if (done) return;
        done = true;
        if (--run.leases === 0) for (const r of run.drained.splice(0)) r();
      },
    };
  }

  /** Waits until no read holds a lease on `run`, or `drainMs` passed. */
  private async drain(run: Running): Promise<void> {
    if (run.leases === 0) return;
    await within(new Promise<void>((r) => { run.drained.push(r); }), this.o.drainMs ?? DRAIN_MS);
  }

  private async getNow(o: { visible: boolean; offscreen?: boolean; proxy?: string; onProgress?: (msg: string) => void }): Promise<BrowserHandle> {
    const proxy = o.proxy || undefined;
    let cur = this.cur;
    if (cur && (!cur.browser.isConnected() || (cur.pipe !== undefined && !cur.pipe.isOpen))) {
      // Its connection is gone (a crash, or the window was just closed) and its exit is on the way: once it has
      // ended (which clears it and tells the exit listeners), launch anew rather than hand out a dead browser.
      await within(cur.exited, CLOSE_WAIT_MS);
      if (this.cur === cur) await this.stop(cur);
      cur = this.cur;
    }
    if (cur && this.holds.size > 0 && cur.visible) {
      // A control session holds this browser: it is used as it is, and nothing relaunches it (J17).
      this.touch();
      if (cur.proxy === proxy) return this.handle(cur);
      if (cur.proxy === undefined) {
        throw new SonbalError("blocked_by_policy",
          "the dedicated browser runs without the address filter for a browser control session (network.private_addresses changed)",
          { setting: "network.private_addresses", next_steps: ["End the browser control session (browser_tabs end), then try again: the browser restarts with the filter."] });
      }
      return { ...this.handle(cur), deferred: HOLD_DEFERRED };
    }
    if (cur) {
      if (cur.visible && cur.proxy !== proxy) {
        throw new SonbalError("blocked_by_policy",
          cur.proxy === undefined
            ? "the dedicated window is open without the address filter (network.private_addresses changed)"
            : "the dedicated window was opened with different settings (network.private_addresses changed)",
          { setting: "network.private_addresses", next_steps: ["Close the dedicated browser window, then try again."] });
      }
      // A headless request uses any browser; a headed read uses the user's window or an off-screen one; the user's
      // window (browser_open) replaces a headless or an off-screen one.
      const fits = o.visible ? cur.visible : o.offscreen ? cur.visible || cur.offscreen : true;
      if (fits && cur.proxy === proxy) { this.touch(); return this.handle(cur); }
      // Headless: replaced by a visible one, or relaunched with the new proxy, once the reads using it are done.
      await this.drain(cur);
      if (this.cur === cur) await this.stop(cur);
    }
    const forControl = this.holds.size > 0;
    const run = await this.launch(o.visible || forControl, proxy, o.onProgress, !o.visible && !forControl && o.offscreen === true, forControl);
    run.forControl = forControl;
    this.touch();
    return this.handle(run);
  }

  /** Marks the browser used now: a headless one closes after the idle time without use. A visible window stays. */
  touch(): void {
    clearTimeout(this.idle);
    this.idle = undefined;
    const cur = this.cur;
    const closable = (c: Running): boolean => !c.visible;
    if (!cur || !closable(cur)) return;
    this.idle = setTimeout(() => {
      void this.serial(async () => { if (this.cur === cur && closable(cur)) await this.stop(cur); });
    }, this.o.idleMs ?? IDLE_MS);
    this.idle.unref?.();
  }

  /** Closes the browser (it saves its cookies first; forced after a few seconds). The next get launches again. */
  close(): Promise<void> {
    return this.serial(async () => { if (this.cur) await this.stop(this.cur); });
  }

  /**
   * Closes the browser, then runs `fn` before anything launches it again (`sonbal browser reset` deletes the profile
   * in between): reads that arrive meanwhile wait for it.
   */
  closeFor<T>(fn: () => T | Promise<T>): Promise<T> {
    return this.serial(async () => {
      if (this.cur) await this.stop(this.cur);
      return fn();
    });
  }

  /** Daemon start: closes a browser an earlier run left on the profile (only that exact browser; see reapOrphan). */
  reapStale(): Promise<boolean> {
    return this.serial(async () => {
      if (this.cur) return false;
      return (await reapOrphan(this.core.paths.browserProfile, this.core.log)) !== undefined;
    });
  }

  /** Called when the browser ends, for any reason. Returns a function that removes the listener. */
  onExit(cb: (info: ExitInfo) => void): () => void {
    this.exitListeners.add(cb);
    return () => { this.exitListeners.delete(cb); };
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  private handle(c: Running): BrowserHandle {
    return { browser: c.browser, context: c.context, visible: c.visible, ...(c.userAgent ? { userAgent: c.userAgent } : {}) };
  }

  private emitExit(info: ExitInfo): void {
    for (const cb of [...this.exitListeners]) {
      try { cb(info); } catch (e) { this.core.log.error(`a browser exit listener failed: ${errorText(e)}`); }
    }
  }

  private playwright(onProgress?: (msg: string) => void): Promise<PlaywrightModule> {
    if (!this.pw) {
      const load = this.o.loadPlaywright ?? ((p?: (msg: string) => void) => loadPlaywright(this.core, { onProgress: p }));
      this.pw = load(onProgress);
      this.pw.catch(() => { this.pw = undefined; });   // a failed download is tried again on the next read
    }
    return this.pw;
  }

  /** Whether a browser to read in is there (the configured path, or an installed Chrome or Edge). */
  hasBrowser(): boolean {
    const configPath = this.core.config.get().web.browser.path;
    return (this.o.find ? this.o.find() : findBrowser({ configPath: configPath || undefined })) !== undefined;
  }

  private findOrFail(): FoundBrowser {
    const config = this.core.config.get();
    const configPath = config.web.browser.path;
    const found = this.o.find ? this.o.find() : findBrowser({ configPath: configPath || undefined });
    if (found) return found;
    if (!configPath && config.server.enabled) {
      // A hub (home server, usually a container) has no browser unless it runs the :browser image.
      throw new SonbalError("unreachable", "this hub has no browser", {
        setting: "web.browser.path",
        next_steps: [`Use the hub's :browser image, set web.browser.path, or attach a PC with ${BRAND.product}: its browser reads the page.`],
      });
    }
    throw new SonbalError("unreachable",
      configPath ? `web.browser.path (${configPath}) does not exist` : "no Chrome or Edge was found on this computer",
      { setting: "web.browser.path", next_steps: ["install Chrome or Edge, or set web.browser.path"] });
  }

  private async launch(visible: boolean, proxy: string | undefined, onProgress?: (msg: string) => void, offscreen = false, forControl = false): Promise<Running> {
    const found = this.findOrFail();   // first: without a browser there is nothing to download the module for
    const pw = await this.playwright(onProgress);
    const profile = this.core.paths.browserProfile;
    await prepareProfile(profile, this.core.log, visible);
    const orphan = await reapOrphan(profile, this.core.log);
    if (!orphan) clearStaleLock(profile, this.core.log);
    // Headless Chrome names itself "HeadlessChrome" in its user agent. The launch flag replaces it everywhere (pages,
    // cross-site frames, workers, every request) and keeps the browser's own client hints (Sec-CH-UA, userAgentData),
    // so the two agree; a per-page CDP override would miss frames and workers and empty the client hints.
    const headless = (!visible && !offscreen) || this.o.forceHeadless === true || this.hub;
    const version = headless ? await this.knownVersion(found.path, profile) : undefined;
    let run: Running;
    try {
      run = await this.start(pw, found, profile, visible, proxy, version, offscreen, forControl);
    } catch (e) {
      if (!orphan || !(e instanceof ExitedAtOnce)) throw e;
      await gone(orphan.pid, CLOSE_WAIT_MS);   // the orphan still held the profile: once it is gone, try once more
      run = await this.start(pw, found, profile, visible, proxy, version, offscreen, forControl);
    }
    const real = run.realVersion;
    if (headless && real && (!version || major(version) !== major(real))) {
      // The version read beforehand was missing or wrong (during an update the new version's folder is installed
      // before the running executable is swapped): the user agent would not match the client hints. Relaunch once.
      this.core.log.info(`the browser is version ${real}, not ${version ?? "unknown"} as read before launch; relaunching with the matching user agent`);
      this.rememberVersion(real);
      await this.stop(run, { silent: true });
      run = await this.start(pw, found, profile, visible, proxy, real, offscreen, forControl);
    }
    return run;
  }

  /** The version to name in the user agent: the one a launch last reported, else what the installation says. */
  private async knownVersion(exe: string, profile: string): Promise<string | undefined> {
    if (this.o.version) return this.o.version(exe, profile);
    let remembered: string | undefined;
    try { remembered = readFileSync(join(this.core.paths.state, VERSION_FILE), "utf8").trim(); } catch { /* none yet */ }
    if (remembered && VERSION.test(remembered)) return remembered;
    return browserVersion(exe, profile);
  }

  private rememberVersion(version: string): void {
    try { writeOwnFile(join(this.core.paths.state, VERSION_FILE), `${version}\n`); } catch (e) {
      this.core.log.warn(`could not record the browser version (${errorText(e)})`);
    }
  }

  private async start(pw: PlaywrightModule, found: FoundBrowser, profile: string, visible: boolean, proxy: string | undefined, version: string | undefined, offscreen = false, forControl = false): Promise<Running> {
    rmSync(join(profile, PORT_FILE), { force: true });   // never read an earlier run's port
    const headless = (!visible && !offscreen) || this.o.forceHeadless === true || this.hub;
    const launchUa = headless && version ? normalUserAgent(found.kind, version) : undefined;
    if (this.o.profilePrefs) writeProfilePrefs(profile, this.o.profilePrefs);
    // Browser control's pop-ups go by the launch flag (the profile is Sonbal's own), unless the user keeps Chrome's own.
    const popups = forControl && this.core.config.get().browser.popups !== "chrome_default";
    const args = launchArgs({
      headless, profile, ...(proxy ? { proxy } : {}), ...(launchUa ? { userAgent: launchUa } : {}),
      ...(this.o.extraArgs ? { extraArgs: this.o.extraArgs } : {}), ...(this.o.withoutHttpsFlags ? { withoutHttpsFlags: true } : {}),
      ...(!visible && offscreen ? { offscreen: true } : {}), ...(popups ? { popups: true } : {}),
    });
    // The pipe: the browser reads commands on its fd 3 and writes on its fd 4. Never the master key in its env; in the
    // :browser image it starts as another OS user (run-as.ts).
    const cmd = browserLaunchCommand(found.path, args, process.env);
    if (cmd.file === "sudo" && found.path !== LAUNCHED_BROWSER && !this.toldLauncher) {
      this.toldLauncher = true;
      this.core.log.info(`the hub's browser runs as another user through its launcher, which starts ${LAUNCHED_BROWSER}; ${found.path} (web.browser.path) is not used`);
    }
    const proc = spawn(cmd.file, cmd.args, { detached: false, env: cmd.env, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], windowsHide: headless });
    let exitCode: number | null | undefined;
    let spawnError: Error | undefined;
    const exited = new Promise<void>((resolve) => {
      proc.once("exit", (code) => { exitCode = code; resolve(); });
      proc.once("error", (e) => { spawnError = e; exitCode = null; resolve(); });
    });
    const pipe = new CdpPipe(proc.stdio[3] as Writable, proc.stdio[4] as Readable);
    let door: { reader: ReaderScope; drop: () => void } | undefined;
    let downloads: PipeDownloads | undefined;
    let ownGate: CdpGate | undefined;
    const fail = async (why: string, Err: typeof SonbalError = SonbalError): Promise<never> => {
      void downloads?.close();
      door?.reader.close();
      door?.drop();
      pipe?.close();
      if (proc.pid !== undefined && exitCode === undefined) { await killTree(proc.pid); await within(exited, KILL_WAIT_MS); }
      throw new Err("unreachable", `the browser (${found.path}) did not start: ${why}`);
    };
    const exitedAtOnce = (): Promise<never> => fail(`it exited at once (code ${exitCode}); another browser may be using the profile ${profile}`, ExitedAtOnce);

    let wsUrl: string;
    let pipeVersion: { product: string; userAgent: string } | undefined;
    const claims = new TargetClaims();
    {
      // The browser is up once it answers on its pipe; it ends at once on a profile another browser holds.
      const answer = await Promise.race([
        pipe.send("Browser.getVersion").then((v) => ({ v: v as { product: string; userAgent: string } }), (e: unknown) => ({ e })),
        exited.then(() => "exited" as const),
        sleep(START_TIMEOUT_MS).then(() => "timeout" as const),
      ]);
      if (answer === "exited") return spawnError ? fail(errorText(spawnError)) : exitedAtOnce();
      if (answer === "timeout") return fail(`no answer on its debugging pipe after ${START_TIMEOUT_MS / 1000} s`);
      if ("e" in answer) {
        await within(exited, 1_000);
        if (exitCode !== undefined) return spawnError ? fail(errorText(spawnError)) : exitedAtOnce();
        return fail(`its debugging pipe failed (${errorText(answer.e)})`);
      }
      pipeVersion = answer.v;
      // The browser's download behaviour is the daemon's, set once now, before any client (S8, Task 14b).
      downloads = this.pipeDownloads(pipe, claims!, visible);
      try {
        await downloads.start();
      } catch (e) {
        // No owner: the reads' own Playwright sets the behaviour as before (the reader scope passes it on).
        this.core.log.warn(`the dedicated browser did not take Sonbal's download settings (${errorText(e)}); the reads set their own`);
        void downloads.close();
        downloads = undefined;
      }
      const reader = new ReaderScope({
        pipe, claims: claims!, ...(downloads ? { downloads } : {}),
        version: () => ({ product: pipeVersion!.product, userAgent: pipeVersion!.userAgent, revision: GATE_REVISION }),
      });
      let gate: CdpGate;
      try {
        const g = await this.readerGate();
        gate = g.gate;
        if (g.own) ownGate = g.gate;
      } catch (e) { return fail(`the CDP gate for reads did not open (${errorText(e)})`); }
      const internal = gate.internal("reader", { version: () => reader.version(), targets: () => [], connect: (ws) => reader.connect(ws) });
      door = { reader, drop: internal.drop };
      wsUrl = internal.ws;
    }

    let browser: PwBrowser;
    try {
      browser = await pw.chromium.connectOverCDP(wsUrl, { timeout: START_TIMEOUT_MS });
    } catch (e) {
      return fail(`could not attach to it (${errorText(e)})`);
    }
    const context = browser.contexts()[0];
    if (!context) { await browser.close().catch(() => {}); return fail("it has no default context"); }
    // What pages send: the launch flag's user agent, else the browser's own (still marked headless).
    let userAgent: string | undefined;
    let realVersion: string | undefined;
    if (headless) {
      try {
        let v = pipeVersion;
        if (!v) {
          const cdp = await browser.newBrowserCDPSession();
          v = await cdp.send("Browser.getVersion");
          await cdp.detach().catch(() => {});
        }
        userAgent = launchUa ?? v.userAgent;
        realVersion = /\/(\d+\.\d+\.\d+\.\d+)/.exec(v.product)?.[1];
      } catch { userAgent = launchUa; }
    }
    const fullVersion = pipeVersion ? /\/(\d+(?:\.\d+)*)/.exec(pipeVersion.product)?.[1] ?? "" : "";

    const run: Running = {
      proc, pid: proc.pid!, browser, context, visible, offscreen: !visible && offscreen, proxy, userAgent, realVersion, exited, closing: false, leases: 0, drained: [], forControl, tabIds: { next: 1 }, ...(ownGate ? { ownGate } : {}),
      ...(pipe ? { pipe, claims: claims!, ...(door ? { scope: door } : {}), ...(downloads ? { downloads } : {}) } : {}),
      ...(pipeVersion ? { version: { product: pipeVersion.product, version: fullVersion, userAgent: launchUa ?? pipeVersion.userAgent } } : {}),
    };
    void exited.then(() => {
      for (const r of run.drained.splice(0)) r();   // nothing left to wait for
      if (this.cur === run) { this.cur = undefined; clearTimeout(this.idle); this.idle = undefined; }
      run.scope?.reader.close();
      run.scope?.drop();
      void run.downloads?.close();
      run.pipe?.close();
      this.retireOwnGate(run);
      void browser.close().catch(() => {});
      if (!run.closing) {
        this.core.log.info(`the dedicated browser ended by itself (code ${String(exitCode)})`);
        this.emitExit({ visible: run.visible, reason: "exited" });
      }
    });
    // The process lives on but the connection is gone: it cannot be driven, so end it (the exit above clears it). Over the
    // pipe it is asked to close first, so it writes its cookies.
    browser.on("disconnected", () => {
      if (run.closing || exitCode !== undefined) return;
      if (run.pipe?.isOpen) {
        void run.pipe.send("Browser.close").catch(() => {});
        void within(exited, CLOSE_WAIT_MS).then((ended) => { if (!ended) void killTree(run.pid); });
      } else void killTree(run.pid);
    });
    this.cur = run;
    this.touch();
    return run;
  }

  /** Asks the browser to close (so it writes its cookies), then ends its process tree if it has not ended. */
  private async stop(run: Running, o: { silent?: boolean } = {}): Promise<void> {
    run.closing = true;
    if (this.cur === run) { this.cur = undefined; clearTimeout(this.idle); this.idle = undefined; }
    // One wait covers the request and the exit (a disconnected browser simply does not answer). Over the pipe directly:
    // the reads' door answers Browser.close with nothing.
    if (run.pipe) void run.pipe.send("Browser.close").catch(() => {});
    else void run.browser.newBrowserCDPSession().then((cdp) => cdp.send("Browser.close")).catch(() => {});
    if (!await within(run.exited, CLOSE_WAIT_MS)) {
      await killTree(run.pid);
      if (!await within(run.exited, KILL_WAIT_MS)) this.core.log.warn(`the dedicated browser (pid ${run.pid}) did not end`);
    }
    await run.browser.close().catch(() => {});
    run.scope?.reader.close();
    run.scope?.drop();
    await run.downloads?.close();
    run.pipe?.close();
    this.retireOwnGate(run);
    if (!o.silent) this.emitExit({ visible: run.visible, reason: "closed" });   // silent: replaced inside one launch
  }
}
