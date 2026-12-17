// The dedicated window (design 5.3, 6.3): browser_open and `sonbal browser open` show the dedicated browser as a visible
// window on this computer, where the user signs in or passes a bot check.
//
// Signed-in sites: while a tab browser_open opened is open (a "sign-in"), the window's cookies are read every few
// seconds and soon after each page navigation (the browser takes them along when it ends, so the last reading is what
// counts then). When the last such tab closes, or the window does, the cookies created since the sign-in began are
// recorded as signed-in sites (core.loginHosts) by their registrable domains, but only for the sites the user's own
// tabs went to (every hop of their main-frame navigations, so a single sign-on host counts): a page read_url renders in
// the window, or a tracker's third-party cookie, is not a sign-in. Only cookie names, domains and paths are compared;
// no value is kept or recorded. A limit of that: signing in again where the same cookie names already exist (a sign-in
// that only refreshed its cookies' values) records nothing new, which is right when the site was recorded before.
//
// Downloads: the user's own downloads in the window are copied to the Downloads folder (downloads.ts); the browser's
// own download handling stays with the renderer, whose files are read and removed.
import { closeSync, mkdirSync, openSync, rmSync } from "node:fs";
import { extname, join } from "node:path";
import type { BrowserContext, Download, Frame, Page, Request as PwRequest } from "playwright-core";
import { privateBlocked } from "../../core/http.js";
import type { Core } from "../../core/index.js";
import { safeFileName } from "../../core/save.js";
import { SonbalError } from "../../core/types.js";
import { registrableDomain } from "../login-hosts.js";
import { parseAddress, refuseAdminPage } from "../read.js";
import { findDownloadsFolder } from "./downloads.js";
import { LocalRenderer } from "./renderer.js";
import { BrowserSession, type BrowserHandle } from "./session.js";

/** What browser_open answers once the window shows the page (followed by where downloads go). */
export const OPENED_NOTE = "opened; sign in or pass the check, then close the tab or window. When signing in, choose \"keep me signed in\" "
  + "(or similar): sign-ins that end when the browser closes are not kept";
/** How often the cookies are read during a sign-in. */
export const COOKIE_POLL_MS = 2_000;
/** After a page of the window navigates (a sign-in redirect), its cookies are read this soon. */
const NAVIGATED_READ_MS = 500;
/** At shutdown, the last cookie reading gets this long. */
const FLUSH_READ_MS = 3_000;
/** Tabs a fresh window shows before anything was opened in it: browser_open uses such a tab instead of adding one. */
const BLANK_TAB = /^(about:blank|chrome:\/\/new-?tab|edge:\/\/newtab|chrome-search:)/i;

/** The parts of the local renderer the window shares: its browser, its egress filter and which tabs are its own. */
export type WindowRenderer = Pick<LocalRenderer, "session" | "withEgress" | "ownsPage">;

export interface DedicatedWindowOptions {
  /** Default: the local renderer's browser session, else the core's shared one. */
  session?: BrowserSession;
  /** Default: the core's local renderer (core.renderers). */
  renderer?: WindowRenderer;
  /** How often the cookies are read during a sign-in (default 2 s). */
  pollMs?: number;
  /** Where the user's own downloads in the window go (default: web.browser.downloads_dir, else the system's folder). */
  downloadsDir?: string;
  /** How the system's Downloads folder is looked up (tests; default findDownloadsFolder). */
  findDownloads?: () => Promise<{ dir: string; fallback: boolean }>;
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const within = (p: Promise<unknown>, ms: number): Promise<void> =>
  Promise.race([p.then(() => {}, () => {}), new Promise<void>((r) => { const t = setTimeout(r, ms); t.unref?.(); })]);
const cookieKey = (c: { name: string; domain: string; path: string }): string => `${c.name}\u0000${c.domain}\u0000${c.path}`;
const siteOf = (url: string): string | undefined => {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? registrableDomain(u.hostname) : undefined;
  } catch { return undefined; }
};

/** Cookie identity (name, domain, path) to its domain. */
type Jar = Map<string, string>;

/** One sign-in: from the first browser_open tab until the last one closes (or the window does). */
interface SignIn {
  follow: Follow;
  /** The cookies there were when it began. */
  baseline: Set<string>;
  /** The latest reading. */
  last: Jar;
  /** The tabs browser_open opened. */
  tabs: Set<Page>;
  /** The registrable domains the user's tabs went to. */
  visited: Set<string>;
  timer: NodeJS.Timeout;
  soon?: NodeJS.Timeout;
  ended: boolean;
}

/** The visible browser, followed from the first browser_open until it ends: downloads, navigations, the daemon hold. */
interface Follow {
  handle: BrowserHandle;
  seen: WeakSet<Page>;
  offs: Array<() => void>;
  signIn?: SignIn;
  ended: boolean;
  /** Settles when the following ends (the daemon holds until then). */
  closed: Promise<void>;
  close: () => void;
}

/** The core's local renderer, when it has one (the window shares its browser and its egress filter). */
export function localRenderer(core: Core): LocalRenderer | undefined {
  return core.renderers.find((r): r is LocalRenderer => r instanceof LocalRenderer);
}

/** The browser session the core's reads use: the local renderer's, else the core's shared one. */
export function dedicatedSession(core: Core): BrowserSession {
  return localRenderer(core)?.session ?? BrowserSession.shared(core);
}

/** Reserves a free file in `dir` (created at once, so no other save takes it): the name, else "name (1).ext", ... */
function reserveFile(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 0; ; i++) {
    const p = join(dir, i === 0 ? name : `${stem} (${i})${ext}`);
    try {
      closeSync(openSync(p, "wx"));
      return p;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || i >= 9999) throw e;
    }
  }
}

export class DedicatedWindow {
  private static readonly windows = new WeakMap<Core, DedicatedWindow>();

  /** The core's one window (one browser per profile). */
  static shared(core: Core): DedicatedWindow {
    let w = DedicatedWindow.windows.get(core);
    if (!w) { w = new DedicatedWindow(core); DedicatedWindow.windows.set(core, w); }
    return w;
  }

  private follower?: Follow;
  private queue: Promise<unknown> = Promise.resolve();
  private recording: Promise<void> = Promise.resolve();
  private holder?: (open: Promise<void>) => unknown;
  /** The system's Downloads folder, kept once found (on Windows a PowerShell run); a fallback is looked up again. */
  private systemDownloads?: Promise<string>;

  constructor(private readonly core: Core, private readonly o: DedicatedWindowOptions = {}) {}

  private get renderer(): WindowRenderer | undefined { return this.o.renderer ?? localRenderer(this.core); }
  private get session(): BrowserSession { return this.o.session ?? this.renderer?.session ?? BrowserSession.shared(this.core); }

  /** Where the user's own downloads in the window go. */
  async downloadsDir(): Promise<string> {
    if (this.o.downloadsDir) return this.o.downloadsDir;
    const configured = this.core.config.get().web.browser.downloads_dir;
    if (configured) return configured;
    if (this.systemDownloads) return this.systemDownloads;
    const forget = (): void => { if (this.systemDownloads === looking) this.systemDownloads = undefined; };
    const looking: Promise<string> = (this.o.findDownloads ?? findDownloadsFolder)().then((r) => {
      // <home>/Downloads because the lookup found nothing (PowerShell failed, say): not kept, so the next asks again.
      if (r.fallback) forget();
      return r.dir;
    }, (e: unknown) => { forget(); throw e; });
    this.systemDownloads = looking;   // concurrent callers share one lookup
    return looking;
  }

  /**
   * The daemon: `hold` is given a promise for as long as a visible window is followed (it settles when the window
   * ends), so the daemon does not stop for idleness and close the user's window.
   */
  holdWith(hold: (open: Promise<void>) => unknown): void {
    this.holder = hold;
  }

  /**
   * Shows `url` in the visible window (launched, or replacing a headless browser) and returns once its tab is loading
   * it. Refuses what a read refuses: not an http(s) address, the admin page, a private address under deny. Under deny
   * the window runs behind the egress filter, like the browser reads.
   */
  open(url: string, o: { onProgress?: (msg: string) => void } = {}): Promise<{ url: string; downloads: string }> {
    const run = this.queue.then(() => this.openNow(url, o));
    this.queue = run.catch(() => {});
    return run;
  }

  /** Daemon shutdown: reads the cookies once more, records the sign-in in progress and waits for it to be written. */
  async flush(): Promise<void> {
    const f = this.follower;
    // Bounded: a browser that is connected but frozen must not hold up the daemon's stop.
    if (f?.signIn) await within(this.readCookies(f.signIn, true), FLUSH_READ_MS);
    if (f) this.endFollow(f, true);
    await this.recording;
  }

  /** Stops following the window without recording anything (`sonbal browser reset` forgets the sign-ins anyway). */
  discard(): void {
    if (this.follower) this.endFollow(this.follower, false);
  }

  private async openNow(url: string, o: { onProgress?: (msg: string) => void }): Promise<{ url: string; downloads: string }> {
    const u = parseAddress(url);
    refuseAdminPage(this.core, u.href, []);
    const deny = this.core.config.get().network.private_addresses === "deny";
    const host = u.hostname.replace(/^\[(.*)\]$/, "$1");
    if (deny && await this.core.isPrivateHost(host)) throw privateBlocked(host, "The window was not opened.");

    const progress = o.onProgress ? { onProgress: o.onProgress } : {};
    let handle: BrowserHandle;
    if (deny) {
      const r = this.renderer;
      if (!r) throw new SonbalError("unreachable", "the address filter (network.private_addresses: deny) is not available: this computer's browser reader is not set up");
      handle = await r.withEgress((proxy) => this.session.get({ visible: true, proxy, ...progress }));
    } else {
      handle = await this.session.get({ visible: true, ...progress });
    }

    // A browser not followed yet was just launched for this window: its blank tab (there as it came, before a read
    // that gets the browser after this one opens its own) is used instead of a second tab.
    const cur = this.follower;
    const fresh = !(cur && !cur.ended && cur.handle.browser === handle.browser);
    const before = fresh ? handle.context.pages() : [];
    const follow = this.followFor(handle);
    const signIn = await this.signInFor(follow);
    const page = await this.tabFor(signIn, before);
    signIn.tabs.add(page);
    const site = siteOf(u.href);
    if (site) signIn.visited.add(site);
    page.on("close", () => this.tabClosed(signIn, page));
    // The admin page is the user's own browser's (approvals, keys): this window does not show it, redirects included.
    page.on("framenavigated", (fr) => {
      if (fr !== page.mainFrame()) return;
      try { refuseAdminPage(this.core, fr.url(), []); } catch {
        void page.goto("about:blank").catch(() => {});
      }
    });
    await page.bringToFront().catch(() => {});
    void page.goto(u.href).catch((e: unknown) => {
      // A download or a closed tab ends the navigation; the page shows its own errors to the user.
      this.core.log.info(`browser_open: the navigation ended (${errorText(e).split("\n")[0]})`);
    });
    this.core.log.info(`browser_open: showing ${u.origin} in the dedicated window`);
    return { url: u.href, downloads: await this.downloadsDir() };
  }

  /** A tab for browser_open: a blank tab of a freshly launched window (one of `before`), else a new one. */
  private async tabFor(si: SignIn, before: Page[]): Promise<Page> {
    for (const p of before) {
      if (p.isClosed() || si.tabs.has(p) || !BLANK_TAB.test(p.url())) continue;
      if (await this.renderer?.ownsPage(p)) continue;
      return p;
    }
    return si.follow.handle.context.newPage();
  }

  /** The follower of this visible browser: the current one, or a new one (the one of an earlier browser ends). */
  private followFor(handle: BrowserHandle): Follow {
    const cur = this.follower;
    if (cur && !cur.ended && cur.handle.browser === handle.browser) return cur;
    if (cur) this.endFollow(cur, true);
    let close!: () => void;
    const closed = new Promise<void>((r) => { close = r; });
    const f: Follow = { handle, seen: new WeakSet(), offs: [], ended: false, closed, close };
    this.follower = f;
    const onDisconnect = (): void => this.endFollow(f, true);
    const onPage = (p: Page): void => this.followPage(f, p);
    handle.browser.on("disconnected", onDisconnect);
    handle.context.on("page", onPage);
    f.offs.push(() => handle.browser.off("disconnected", onDisconnect), () => handle.context.off("page", onPage));
    for (const p of handle.context.pages()) this.followPage(f, p);
    if (this.holder) {
      try { void this.holder(closed); } catch (e) { this.core.log.error(`holding the daemon for the window failed: ${errorText(e)}`); }
    }
    if (!handle.browser.isConnected()) this.endFollow(f, true);
    return f;
  }

  /** The sign-in in progress, or a new one with the cookies there are now as its baseline. */
  private async signInFor(f: Follow): Promise<SignIn> {
    if (f.signIn && !f.signIn.ended) return f.signIn;
    const jar = await this.cookies(f.handle.context);
    const si: SignIn = {
      follow: f, baseline: new Set(jar.keys()), last: jar, tabs: new Set(), visited: new Set(), ended: false,
      timer: setInterval(() => { void this.readCookies(si); }, this.o.pollMs ?? COOKIE_POLL_MS),
    };
    si.timer.unref?.();
    f.signIn = si;
    return si;
  }

  /** A page of the window: its downloads (the user's own go to Downloads), its navigations (sites visited, cookies read soon). */
  private followPage(f: Follow, p: Page): void {
    if (f.seen.has(p)) return;
    f.seen.add(p);
    const onDownload = (d: Download): void => { void this.keepDownload(f, p, d); };
    // Every hop of a main-frame navigation, redirects included (a single sign-on host the sign-in passes through).
    const onRequest = (q: PwRequest): void => {
      let main = false;
      try { main = q.isNavigationRequest() && q.frame() === p.mainFrame(); } catch { /* detached */ }
      if (main) void this.visited(f, p, q.url());
    };
    const onNavigated = (fr: Frame): void => {
      const si = f.signIn;
      if (!si || si.ended || fr !== p.mainFrame()) return;
      void this.visited(f, p, fr.url());
      clearTimeout(si.soon);
      si.soon = setTimeout(() => { void this.readCookies(si); }, NAVIGATED_READ_MS);
      si.soon.unref?.();
    };
    p.on("download", onDownload);
    p.on("request", onRequest);
    p.on("framenavigated", onNavigated);
    f.offs.push(() => { p.off("download", onDownload); p.off("request", onRequest); p.off("framenavigated", onNavigated); });
  }

  /** Notes a site a user's tab went to (a read's tab is not the user's). */
  private async visited(f: Follow, p: Page, url: string): Promise<void> {
    const si = f.signIn;
    const site = siteOf(url);
    if (!si || si.ended || !site || si.visited.has(site)) return;
    if (await this.renderer?.ownsPage(p)) return;
    si.visited.add(site);
  }

  private tabClosed(si: SignIn, page: Page): void {
    si.tabs.delete(page);
    if (si.ended) return;
    void this.readCookies(si).then(() => {
      if (si.tabs.size === 0) this.endSignIn(si, true);   // the last browser_open tab: the sign-in is over
      else void this.record(si);
    });
  }

  private async keepDownload(f: Follow, p: Page, d: Download): Promise<void> {
    if (await this.renderer?.ownsPage(p)) return;   // a read's file: the renderer takes it
    if (f.ended) return;
    let dest: string | undefined;
    try {
      dest = reserveFile(await this.downloadsDir(), safeFileName(d.suggestedFilename()));
      await d.saveAs(dest);
      this.core.log.info(`browser_open: a download of the dedicated window was saved to ${dest}`);
      void this.core.notices.add({ kind: "browser_download", message: `Downloaded in the dedicated browser window: ${dest}` })
        .catch((e: unknown) => this.core.log.error(`notice failed: ${errorText(e)}`));
    } catch (e) {
      if (dest) rmSync(dest, { force: true });
      this.core.log.warn(`browser_open: a download of the dedicated window was not saved (${errorText(e)})`);
    }
  }

  /** The context's cookies by identity. Throws when the browser cannot be asked. */
  private async cookies(ctx: BrowserContext): Promise<Jar> {
    const jar: Jar = new Map();
    for (const c of await ctx.cookies()) jar.set(cookieKey(c), c.domain);
    return jar;
  }

  /** Reads the cookies into `last`; once the browser is going, the last reading stays. `final`: also after the end. */
  private async readCookies(si: SignIn, final = false): Promise<void> {
    if ((si.ended && !final) || !si.follow.handle.browser.isConnected()) return;
    try {
      const jar = await this.cookies(si.follow.handle.context);
      if (!si.ended || final) si.last = jar;
    } catch { /* the browser is closing: keep the last reading */ }
  }

  /** Records the sign-in's signed-in sites (one recording at a time). */
  private record(si: SignIn): Promise<void> {
    const run = this.recording.then(() => this.recordNow(si));
    this.recording = run.catch(() => {});
    return run;
  }

  /** The registrable domains of the cookies created since the sign-in began, of the sites the user's tabs went to. */
  private async recordNow(si: SignIn): Promise<void> {
    const domains = new Set<string>();
    for (const [key, domain] of si.last) {
      const site = registrableDomain(domain);
      if (!si.baseline.has(key) && si.visited.has(site)) domains.add(site);
    }
    if (domains.size === 0) return;
    const fresh = await this.core.loginHosts.add([...domains], "local").catch((e: unknown) => {
      this.core.log.error(`recording the signed-in sites failed: ${errorText(e)}`);
      return [];
    });
    if (fresh.length === 0) return;
    const message = `signed-in sites recorded: ${[...fresh].sort().join(", ")}`;
    this.core.log.info(`browser_open: ${message}`);
    await this.core.notices.add({ kind: "login_hosts_recorded", message }).catch((e: unknown) => this.core.log.error(`notice failed: ${errorText(e)}`));
  }

  private endSignIn(si: SignIn, record: boolean): void {
    if (si.ended) return;
    si.ended = true;
    clearInterval(si.timer);
    clearTimeout(si.soon);
    if (si.follow.signIn === si) si.follow.signIn = undefined;
    if (record) void this.record(si);
  }

  private endFollow(f: Follow, record: boolean): void {
    if (f.ended) return;
    f.ended = true;
    if (f.signIn) this.endSignIn(f.signIn, record);
    for (const off of f.offs.splice(0)) { try { off(); } catch { /* the page is gone */ } }
    if (this.follower === f) this.follower = undefined;
    void this.recording.then(() => f.close());
  }
}
