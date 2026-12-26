// The local renderer: reads a page in the dedicated browser on this computer (design 6.4 and 6.5). A pool of tabs
// (web.browser.tabs), one tab per host at a time with the other reads of that host waiting in line, a download the page starts
// handed back as the file, a bot check waited out (never clicked), the admin page never loaded, every request through
// the egress filter under network.private_addresses: deny, and every read bounded by a deadline.
import { readFile, stat } from "node:fs/promises";
import type { CDPSession, Download, Frame, Page, Request as PwRequest, Response as PwResponse } from "playwright-core";
import { BRAND } from "../../brand.js";
import { adminPageRefusal, requestBlockedOrigins } from "../../core/admin-origin.js";
import { privateBlocked } from "../../core/http.js";
import type { Core } from "../../core/index.js";
import { isPrivateIp } from "../../core/netaddr.js";
import { SonbalError } from "../../core/types.js";
import { isBotCheckText, isStaticDenyText } from "../bot-check.js";
import { HIDDEN_ATTR, snapshot } from "../page-snapshot.js";
import { FRAME_MIN, frameProbe, waitForFrames } from "../frame-wait.js";
import { scrollThrough } from "../page-scroll.js";
import { AFTER_LOAD_MS, SCROLL_STEP_MS, SCROLL_STEPS, THIN_WAIT_MS, Asking, grewSince, textSettled, waitForText } from "../thin-page.js";
import { BLOCKED_BY_CHROME, DIALOGS_MAX, FRAME_CONTENT_MS, IMAGE_MIN_PX, LOAD_GRACE_MS, PASSABLE_CERT_ERRORS, passableCert, StageLog, stageLabel, MIN_RENDER_MS, type CertKind, type PageDialog, type Renderer, type RenderRequest, type RenderResult } from "../render-types.js";
import { SAME_SITE_BUSY } from "../extension/wire.js";
import { HSTS_ADVICE, HSTS_REFUSAL, hstsHost } from "./cert-pass.js";
import { startEgressProxy, type EgressProxy, type EgressProxyOptions } from "./proxy.js";
import { BrowserSession, type BrowserHandle } from "./session.js";
import { CHALLENGE_WAIT_MS } from "../waits.js";
import { errorText } from "../../core/util.js";

const POLL_MS = 1_000;
/** After the load: how long a redirect or download started by the page's scripts gets to begin. */
const SETTLE_MS = 300;
/** A read's page part ends at the sum of its waits + this, whatever the page does (a script that never returns). */
const DEADLINE_MARGIN_MS = 10_000;
/** The load wait after a bot check clears. */
const CLEARED_LOAD_MS = 10_000;
/** Getting the browser and a tab (a launch, the first time with the module download) ends within this. */
const OPEN_MS = 90_000;
/** When the open bound fires while the browser is being prepared: the preparing goes on, so try again after this. */
const OPEN_RETRY_S = 60;
/** How long a tab gets to close before it is closed from the browser side (a renderer stuck in a script). */
const CLOSE_WAIT_MS = 3_000;
/** One frame's HTML is waited for this long at most (and never past the read's deadline); a slower frame is skipped. The extension shares the value. */
export { FRAME_CONTENT_MS };
/** At most this many frames are collected (the extension has no cap; a page with more is cut at this). */
export const FRAMES_MAX = 50;
const READ_TRIES = 4;
/** Egress filter reports are kept this long for the reads that asked for those hosts. */
const REPORT_KEEP_MS = 10 * 60_000;

/** The child frames (not the main frame) that are read: http(s), not detached, not the admin page, at most FRAMES_MAX. */
function readableFrames(p: Page, isAdmin: (url: string) => boolean): Frame[] {
  const main = p.mainFrame();
  return p.frames().filter((f) => f !== main && !f.isDetached() && /^https?:\/\//i.test(f.url()) && !isAdmin(f.url())).slice(0, FRAMES_MAX);
}

/** Runs `work` with at most `ms` to answer; undefined when it threw or ran out (its late rejection is swallowed). */
async function boundedBy<T>(work: () => Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work(), new Promise<undefined>((ok) => { timer = setTimeout(() => ok(undefined), ms); })]);
  } catch { return undefined; } finally { clearTimeout(timer); }
}

/**
 * The HTML of the page's child frames (not the main frame), in frame-tree order. Only http(s) frames that are not the
 * admin page; a frame that throws (detached) or does not answer within FRAME_CONTENT_MS is skipped.
 */
export async function collectFrames(p: Page, isAdmin: (url: string) => boolean, leftMs: () => number): Promise<{ url: string; html: string }[]> {
  const ms = Math.max(1, Math.min(FRAME_CONTENT_MS, leftMs()));
  const got = await Promise.all(readableFrames(p, isAdmin).map(async (f) => {
    const html = await boundedBy(() => f.content(), ms);
    return html === undefined ? undefined : { url: f.url(), html };
  }));
  return got.filter((x): x is { url: string; html: string } => x !== undefined);
}

/** In a frame: how many <img> are content (loaded size over `min` px both ways, or a non-empty alt). */
const MEANINGFUL_IMAGES = `((min) => {
  let n = 0;
  for (const img of Array.from(document.querySelectorAll("img"))) {
    if ((img.getAttribute("alt") || "").trim() !== "" || (img.naturalWidth > min && img.naturalHeight > min)) n++;
  }
  return n;
})`;

/** Content images over the main frame and the frames collectFrames reads, each bounded like a frame's content. */
export async function countMeaningfulImages(p: Page, isAdmin: (url: string) => boolean, leftMs: () => number): Promise<number> {
  const ms = Math.max(1, Math.min(FRAME_CONTENT_MS, leftMs()));
  const counts = await Promise.all([p.mainFrame(), ...readableFrames(p, isAdmin)].map(async (f) =>
    Number(await boundedBy(() => f.evaluate(`${MEANINGFUL_IMAGES}(${IMAGE_MIN_PX})`), ms)) || 0));
  return counts.reduce((a, b) => a + b, 0);
}

export interface LocalRendererOptions {
  /** Default: the core's shared browser session. */
  session?: BrowserSession;
  /** The egress filter's name lookup and address test (tests). Default: the system resolver and isPrivateIp. */
  proxy?: Pick<EgressProxyOptions, "lookup" | "isPrivateIp">;
  /** How long a bot check is waited for (tests). Default 30 s. */
  challengeWaitMs?: number;
  /** The longest a page with little text is read again for more (default: as waitForText has it). Tests, whose pages are short on purpose. */
  textWaitMs?: number;
  /** How long getting the browser and a tab may take (tests). Default 90 s. */
  openMs?: number;
}

// The certificate warnings the dedicated window passes (by the user's decision): the table both browser paths share.
export { PASSABLE_CERT_ERRORS };

/** The kind of certificate warning a failed navigation's message names, when it is one that is passed. */
export function certKindOfNavError(message: string): CertKind | undefined {
  const code = /net::ERR_[A-Z0-9_]+/.exec(message)?.[0];
  return code !== undefined ? passableCert(code) : undefined;
}

// The HSTS refusal and its probe live in cert-pass.ts (shared with browser control).
export { HSTS_ADVICE, HSTS_REFUSAL };

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** The most windows a page may keep open during a read; any beyond is closed at once (and still counted). */
export const POPUPS_OPEN_MAX = 20;
const within = (p: Promise<unknown>, ms: number): Promise<boolean> =>
  Promise.race([p.then(() => true, () => true), sleep(ms).then(() => false)]);
/** An address in a message cut to its origin: a path or query can carry tokens. */
const originOnly = (s: string): string => s.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]*/gi, (m) => {
  try { const o = new URL(m).origin; return o === "null" ? "<address>" : o; } catch { return "<address>"; }
});
/** The failure of a read whose page asks for HTTP authentication (the daemon matches ERR_INVALID_AUTH_CREDENTIALS in it). */
export const HTTP_AUTH_FAILURE = "the page did not load (net::ERR_INVALID_AUTH_CREDENTIALS)";
/** Playwright's message without its "page.goto: " prefix, its call log, or any path and query. */
const shortError = (e: unknown): string => originOnly(errorText(e).split("\n")[0]!.replace(/^[a-zA-Z.]+: /, ""));
const mb = (n: number): string => (n >= 1_048_576 ? `${(n / 1_048_576).toFixed(1)} MB` : `${n} bytes`);
const cancelled = (): SonbalError => new SonbalError("unreachable", "the read was cancelled by the caller");
const unhost = (h: string): string => h.replace(/^\[(.*)\]$/, "$1");

/** `host:port` as the egress filter labels a request (an IPv6 host in brackets); undefined for a non-network URL. */
export function hostLabel(url: string): string | undefined {
  let u: URL;
  try { u = new URL(url); } catch { return undefined; }
  const port = u.port || ({ "http:": "80", "ws:": "80", "https:": "443", "wss:": "443" } as Record<string, string>)[u.protocol];
  if (!port) return undefined;
  return `${u.hostname.toLowerCase().replace(/\.+$/, "")}:${port}`;
}

/** How long the browser gets to hand over a tab created in the background (it is closed after that). */
const PICKUP_MS = 10_000;

/**
 * A new tab for a read. In the visible window it is created in the background (CDP Target.createTarget with
 * background: true), so the tab the user is on keeps the focus (playwright's newPage brings its tab to the front), and
 * the page playwright then announces for it is picked by its target id. Headless: newPage.
 */
export async function openReadTab(h: Pick<BrowserHandle, "browser" | "context" | "visible">, o: { pickupMs?: number } = {}): Promise<{ page: Page; targetId?: string }> {
  if (!h.visible) return { page: await h.context.newPage() };
  const ctx = h.context;
  const before = new Set(ctx.pages());
  const arrived: Page[] = [];
  let want: string | undefined;
  let found!: (p: Page) => void;
  const picked = new Promise<Page>((r) => { found = r; });
  const test = (pg: Page): void => {
    void ctx.newCDPSession(pg).then(async (s) => {
      try {
        const info = await s.send("Target.getTargetInfo") as { targetInfo: { targetId: string } };
        if (info.targetInfo.targetId === want) found(pg);
      } finally { await s.detach().catch(() => {}); }
    }).catch(() => {});   // a tab that closed meanwhile is not the read's
  };
  const onPage = (pg: Page): void => { arrived.push(pg); if (want !== undefined) test(pg); };
  const bs = await h.browser.newBrowserCDPSession();
  ctx.on("page", onPage);   // before the tab exists: its page event can come before createTarget answers
  try {
    const { targetId } = await bs.send("Target.createTarget", { url: "about:blank", background: true });
    want = targetId;
    for (const pg of new Set([...arrived, ...ctx.pages().filter((p) => !before.has(p))])) test(pg);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const page = await Promise.race([picked, new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), o.pickupMs ?? PICKUP_MS); })]);
    clearTimeout(timer);
    if (!page) {
      await bs.send("Target.closeTarget", { targetId }).catch(() => {});
      throw new SonbalError("unreachable", "the browser did not hand over the read's tab");
    }
    return { page, targetId };
  } finally {
    ctx.off("page", onPage);
    await bs.detach().catch(() => {});
  }
}

/** Grants in arrival order, up to a limit read at each grant (a config change applies to the next read). */
class Slots {
  private used = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly limit: () => number) {}

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(cancelled());
    if (this.used < this.limit()) { this.used++; return Promise.resolve(this.releaser()); }
    return new Promise((ok, no) => {
      const grant = (): void => { signal?.removeEventListener("abort", onAbort); this.used++; ok(this.releaser()); };
      const onAbort = (): void => {
        const i = this.waiting.indexOf(grant);
        if (i >= 0) this.waiting.splice(i, 1);
        no(cancelled());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiting.push(grant);
    });
  }

  private releaser(): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.used--;
      while (this.waiting.length > 0 && this.used < this.limit()) this.waiting.shift()!();
    };
  }
}

/** Downloads a page starts: the first is the read's file; any other, or one after the read, is cancelled. */
interface DownloadWatch {
  first: Promise<Download>;
  download: Download | undefined;
  tooBig: boolean;
  /** The read is over: a download starting now is cancelled at once. */
  done: boolean;
  started(): boolean;
}

type Answers = Map<string, { status: number; mime?: string }>;

export class LocalRenderer implements Renderer {
  readonly id = "local";
  readonly label = "this computer's browser";
  /** The browser this renderer reads in (browser_open opens its visible window in the same one). */
  readonly session: BrowserSession;
  private readonly tabs: Slots;
  /** The tabs this renderer opened (a download in another tab of a visible window is the user's own). */
  private readonly pages = new WeakSet<Page>();
  /** The egress filter's latest word on each host label, and when. A read keeps those its own page was refused. */
  private readonly reports = new Map<string, { what: string; at: number }>();
  private readonly challengeMs: number;
  private proxy?: Promise<EgressProxy>;
  private proxyUrl?: string;
  private active = 0;
  private readonly offExit: () => void;

  constructor(private readonly core: Core, private readonly o: LocalRendererOptions = {}) {
    this.session = o.session ?? BrowserSession.shared(core);
    this.tabs = new Slots(() => core.config.get().web.browser.tabs);
    this.challengeMs = o.challengeWaitMs ?? CHALLENGE_WAIT_MS;
    this.offExit = this.session.onExit(() => { void this.retireProxy(); });
  }

  /** Whether it can read now: a browser is installed (or configured). Its module downloads on the first read. */
  available(): boolean { return this.session.hasBrowser(); }

  /** The egress filter's address while one runs (deny), for a window opened under the same policy. */
  get egressProxyUrl(): string | undefined { return this.proxyUrl; }

  /** Whether this renderer opened the tab, or the tab was opened by one it opened (a popup). */
  async ownsPage(p: Page): Promise<boolean> {
    if (this.pages.has(p)) return true;
    const opener = await p.opener().catch(() => null);
    return opener !== null && this.pages.has(opener);
  }

  /**
   * Runs `use` with the egress filter's address (started if needed), for a window opened under deny (browser_open):
   * the filter is kept while `use` runs and then for as long as the browser runs through it.
   */
  async withEgress<T>(use: (proxy: string) => Promise<T>): Promise<T> {
    this.active++;
    try {
      return await use(await this.egress());
    } finally {
      this.active--;
      void this.retireProxy();
    }
  }

  /** Stops the egress filter. The browser itself belongs to the session (closed at daemon shutdown). */
  async close(): Promise<void> {
    this.offExit();
    const p = this.proxy;
    this.proxy = undefined;
    this.proxyUrl = undefined;
    await (await p?.catch(() => undefined))?.close();
  }

  async render(req: RenderRequest, signal?: AbortSignal): Promise<RenderResult> {
    let url: URL;
    try { url = new URL(req.url); } catch { throw new SonbalError("bad_request", `not a web address: ${originOnly(req.url)}`); }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new SonbalError("bad_request", `only http and https addresses are read in the browser (got ${url.protocol})`);
    const refused = this.adminError(url.href, "before");
    if (refused) throw refused;
    if (signal?.aborted) throw cancelled();

    // One read of a site at a time: the daemon's line `local|<host>`, FIFO with no length limit. A waiter leaves it when
    // the caller aborts (cancelled) or at `deadline - MIN_RENDER_MS` (a skip, SAME_SITE_BUSY: the read goes on to its
    // next renderer). The turn is given back whatever the read did.
    const host = url.hostname.toLowerCase().replace(/\.+$/, "");
    const busy = (): SonbalError => new SonbalError("unreachable", SAME_SITE_BUSY, { skip: true, extension: "busy" });
    let started = false;
    return this.core.queue.run(`local|${host}`, {
      ...(req.deadline !== undefined ? { leaveAt: req.deadline - MIN_RENDER_MS } : {}),
      onLeave: busy, ...(signal ? { signal } : {}), label: host,
    }, async () => {
      started = true;
      this.active++;
      try {
        const releaseTab = await this.tabs.acquire(signal);
        try {
          return await this.renderIn(url, req, signal);
        } finally {
          releaseTab();
        }
      } finally {
        this.active--;
        this.session.touch();   // the idle close counts from the end of the last read
        void this.retireProxy();
      }
    }).catch((e: unknown) => {
      // An abort while waiting in the line is the read's own cancel, as during the read.
      throw !started && signal?.aborted ? cancelled() : e;
    });
  }

  /**
   * The admin page refusal. `before`: nothing was sent (the direct reader's wording). `allow`: the page started to
   * open it with no filter in between, so the request may have reached it. `filtered`: the egress filter refused it.
   */
  private adminError(url: string, when: "before" | "allow" | "filtered"): SonbalError | undefined {
    const r = adminPageRefusal(requestBlockedOrigins(this.core), url, "the web reader");
    if (!r) return undefined;
    this.core.log.warn(`browser: a navigation to the admin page (${r.origin}) was refused`);
    const error = when === "allow"
      ? `${r.origin} is this computer's ${BRAND.product} admin page; the page being read tried to open it and the read was stopped (the request may have reached it).`
      : r.error;
    return new SonbalError("blocked_by_policy", error, { setting: "admin_page", next_steps: r.next_steps });
  }

  private report(label: string, what: string): void {
    const now = Date.now();
    this.reports.set(label, { what, at: now });
    if (this.reports.size > 500) for (const [l, r] of this.reports) if (now - r.at > REPORT_KEEP_MS) this.reports.delete(l);
  }

  /** The egress filter, started on the first read under deny and kept while the browser uses it (a stable address). */
  private async egress(): Promise<string> {
    if (!this.proxy) {
      const started = startEgressProxy({
        isPrivateIp,
        ...(requestBlockedOrigins(this.core) ? { selfOrigins: requestBlockedOrigins(this.core) } : {}),
        ...this.o.proxy,
        onBlock: (label, reason) => this.report(label, reason),
        onFail: (label, code) => this.report(label, code),
      });
      this.proxy = started;
      started.then((p) => { if (this.proxy === started) this.proxyUrl = p.url; }, () => { if (this.proxy === started) this.proxy = undefined; });
    }
    return (await this.proxy).url;
  }

  /** Stops the filter once nothing uses it: no read in progress and no browser running through it. */
  private async retireProxy(): Promise<void> {
    if (!this.proxy || this.proxyUrl === undefined || this.active > 0) return;
    if (this.session.running?.proxy === this.proxyUrl) return;
    const p = this.proxy;
    this.proxy = undefined;
    this.proxyUrl = undefined;
    await (await p.catch(() => undefined))?.close();
  }

  private async renderIn(url: URL, req: RenderRequest, signal?: AbortSignal): Promise<RenderResult> {
    // Everything below races `failed`: the browser ending, the tab closing, the admin page, the deadline, or the
    // caller giving up. Whatever wins, the tab is closed and a download in progress cancelled.
    const startedAt = Date.now();
    // Each stage is the read's current step as it begins ("<host>: <stage>").
    const onProgress = req.onProgress;
    const stages = new StageLog(onProgress ? (stage) => onProgress(`${url.hostname}: ${stageLabel(stage)}`) : undefined);
    let failure: Error | undefined;
    let fail!: (e: Error) => void;
    const failed = new Promise<never>((_ok, no) => { fail = no; });
    failed.catch(() => {});
    let handle: BrowserHandle | undefined;
    let page: Page | undefined;
    let targetId: string | undefined;
    let closing: Promise<void> | undefined;
    const popups: Page[] = [];
    const closePopups = (): Promise<void> => Promise.all(popups.map((w) => within(w.close().catch(() => {}), CLOSE_WAIT_MS))).then(() => undefined);
    const closePage = (): Promise<void> => {
      if (!page) return Promise.resolve();
      const p = page, h = handle;
      closing ??= (async () => {
        const done = p.close().catch(() => {});
        if (await within(done, CLOSE_WAIT_MS) || !h || !targetId) return;
        // A renderer stuck in a script does not answer: close its tab from the browser's side.
        const bs = await h.browser.newBrowserCDPSession().catch(() => undefined);
        await bs?.send("Target.closeTarget", { targetId }).catch(() => {});
        await bs?.detach().catch(() => {});
        await within(done, CLOSE_WAIT_MS);
      })();
      return closing;
    };
    let downloads: DownloadWatch | undefined;
    const stopWith = (e: Error): void => {
      if (failure) return;
      failure = e;
      fail(e);
      void closePage();
    };
    const race = <T>(p: Promise<T>): Promise<T> => Promise.race([p, failed]);
    const onAbort = (): void => stopWith(cancelled());
    signal?.addEventListener("abort", onAbort, { once: true });
    let deadline: NodeJS.Timeout | undefined;
    let deadlineAt = Infinity;
    const openMs = this.o.openMs ?? OPEN_MS;
    const arm = (ms: number, why: () => SonbalError): void => {
      clearTimeout(deadline);
      deadline = setTimeout(() => stopWith(why()), ms);
      deadlineAt = Date.now() + ms;
    };
    // What the open bound names when it fires: the egress filter starting, the browser being prepared (the module
    // download on first use, or the launch), or the tab. Preparing goes on in the background, so the next read soon
    // finds it ready. The bound starts again once the filter runs: its start is not the browser's time.
    let phase: "filter" | "browser" | "tab" = req.denyPrivate ? "filter" : "browser";
    const openBound = (): SonbalError => {
      const s = Math.round(openMs / 1000);
      if (phase === "filter") return new SonbalError("unreachable", `the address filter (network.private_addresses: deny) did not start within ${s} s`);
      if (phase === "browser") {
        return new SonbalError("unreachable", "the browser (or its module) is still being prepared; try again in a minute", {
          retry_in_s: OPEN_RETRY_S, next_steps: ["The browser is still being prepared; call again in about a minute."],
        });
      }
      return new SonbalError("unreachable", `the browser did not open a tab within ${s} s`);
    };
    arm(openMs, openBound);

    // Hosts this page's requests failed on or the filter answered for; the filter's reports give the reasons.
    const refusedHere = new Set<string>();
    const dialogs: PageDialog[] = [];
    const blockedHere = (): string[] => {
      const out: string[] = [];
      for (const label of refusedHere) {
        const r = this.reports.get(label);
        if (r && r.at >= startedAt) out.push(`${label} (${r.what})`);
      }
      return out;
    };

    let onDisconnect: (() => void) | undefined;
    let ignoring: CDPSession | undefined;   // the tab session whose certificate errors are being ignored
    try {
      let proxy: string | undefined;
      if (req.denyPrivate) {
        proxy = await race(this.egress());
        phase = "browser";
        arm(openMs, openBound);
      }
      // A lease: a visible window asked for meanwhile waits a few seconds for this read before replacing the browser.
      const getting = this.session.get({
        // A headed read (req.visible) reads in the user's window when one is open, else in an off-screen one.
        visible: false, ...(req.visible === true ? { offscreen: true } : {}), lease: true, ...(proxy ? { proxy } : {}), ...(req.onProgress ? { onProgress: req.onProgress } : {}),
      });
      getting.then((g) => { if (failure && g !== handle) g.release?.(); }, () => {});   // arrived after the read gave up
      const h = handle = await race(getting);
      phase = "tab";
      onDisconnect = () => stopWith(new SonbalError("unreachable", "the browser closed during the read"));
      h.browser.on("disconnected", onDisconnect);
      if (!h.browser.isConnected()) onDisconnect();

      stages.begin("navigate");
      // In the visible window the tab opens in the background: the user's tab keeps the focus.
      const opening = openReadTab(h);
      opening.then(({ page: pg }) => {
        this.pages.add(pg);
        if (failure && pg !== page) void pg.close().catch(() => {});   // arrived too late
      }, () => {});
      const p = page = (await race(opening)).page;
      // Every wait the read may take: the navigation, the settle, extra_ms after the load and again after a bot check
      // clears, the bot-check wait and the load after it, the wait for a thin page's text, and a margin.
      const extra = req.wait?.extra_ms ?? 0;
      let budgetMs = req.timeout_ms + SETTLE_MS + 2 * extra + this.challengeMs + CLEARED_LOAD_MS + AFTER_LOAD_MS + DEADLINE_MARGIN_MS;
      // The read's own end comes first when it is sooner: the read then fails with its stages before the budget aborts it.
      if (req.deadline !== undefined) budgetMs = Math.max(1_000, Math.min(budgetMs, req.deadline - Date.now()));
      const secs = Math.round(budgetMs / 1000);
      arm(budgetMs, () => new SonbalError("unreachable", downloads?.started() ? `the download did not finish within ${secs} s` : `the page stopped responding within ${secs} s`));
      // A tab closes first when the whole browser goes: the browser's own disconnect, a moment later, names the cause.
      p.on("close", () => {
        if (closing) return;
        setTimeout(() => stopWith(new SonbalError("unreachable",
          h.browser.isConnected() ? "the tab was closed during the read" : "the browser closed during the read")), 300);
      });
      p.on("crash", () => stopWith(new SonbalError("unreachable", "the page crashed during the read")));

      const filtered = req.denyPrivate ? "filtered" as const : "allow" as const;
      const checkAdmin = (u: string): void => { const e = this.adminError(u, filtered); if (e) stopWith(e); };
      // Windows the page opens are not part of the read, and never the admin page. They are kept (their requests still
      // go through the egress filter) and closed with the read, in the finally.
      // HTTP authentication (Basic, Digest, NTLM) is cancelled in the read's tab and its popups: the browser's own user name
      // and password dialog would stay open in a visible window, and nobody answers it. Only the read tab's own page
      // fails the read; a frame's or a popup's challenge only loses that frame or popup. The Fetch domain pauses the
      // documents of this one tab (the egress proxy still sees each request: a paused one is only continued), and a
      // paused request is always continued, also after the read has failed (the page would hang otherwise).
      // Limit: only Document requests are paused, so only a document's challenge is cancelled. A sub-resource's (an image,
      // a script, a fetch) is not: Chrome may show its dialog for it, which nobody answers, and that resource is missing.
      const cancelAuth = async (s: CDPSession, ownTab: boolean): Promise<void> => {
        s.on("Fetch.requestPaused", (e: { requestId: string }) => { void s.send("Fetch.continueRequest", { requestId: e.requestId }).catch(() => {}); });
        s.on("Fetch.authRequired", (e: { requestId: string; frameId?: string }) => {
          void s.send("Fetch.continueWithAuth", { requestId: e.requestId, authChallengeResponse: { response: "CancelAuth" } }).catch(() => {});
          if (ownTab && e.frameId === targetId) stopWith(new SonbalError("upstream_error", HTTP_AUTH_FAILURE));   // the tab's own document, not a frame
        });
        await s.send("Fetch.enable", { handleAuthRequests: true, patterns: [{ urlPattern: "*", resourceType: "Document" }] });
      };
      const track = (w: Page): void => {
        popups.push(w);
        void h.context.newCDPSession(w).then((s) => cancelAuth(s, false)).catch(() => {});   // a popup that is gone already has nothing to cancel
        checkAdmin(w.url());
        w.on("request", (q) => { if (q.isNavigationRequest()) checkAdmin(q.url()); });
        w.on("popup", track);   // a popup's own popup counts too
        if (popups.length > POPUPS_OPEN_MAX) void w.close().catch(() => {});   // counted, but not kept open
      };
      p.on("popup", track);

      const cdp = await race(h.context.newCDPSession(p));
      targetId = ((await race(cdp.send("Target.getTargetInfo"))) as { targetInfo: { targetId: string } }).targetInfo.targetId;
      const dl = downloads = this.watchDownloads(p, cdp, req.max_bytes);
      await race(cdp.send("Page.enable"));   // for its download progress events
      await race(cancelAuth(cdp, true));

      // The main document's answers and navigations; the hosts the page was refused or failed on.
      const main = { status: 0, proxy: undefined as string | undefined, pending: new Set<PwRequest>(), navigations: 0, url: url.href };
      const answers: Answers = new Map();   // by URL, for a download's file
      const isMainNav = (q: PwRequest): boolean => {
        try { return q.isNavigationRequest() && q.frame() === p.mainFrame(); } catch { return false; }
      };
      const asking = new Asking(() => { try { return new URL(main.url).hostname; } catch { return ""; } });
      const ofPage = (q: PwRequest): boolean => { try { return /^(?:xhr|fetch)$/.test(q.resourceType()) && q.frame() === p.mainFrame(); } catch { return false; } };
      p.on("request", (q) => {
        if (ofPage(q)) asking.begin(q, q.url());
        if (q.isNavigationRequest()) checkAdmin(q.url());
        if (isMainNav(q)) { main.pending.add(q); main.navigations++; main.url = q.url(); }
      });
      p.on("framenavigated", (f) => checkAdmin(f.url()));
      p.on("response", (r: PwResponse) => {
        const q = r.request();
        if (r.headers()["x-sonbal-proxy"] !== undefined) { const l = hostLabel(r.url()); if (l) refusedHere.add(l); }
        if (!isMainNav(q)) return;
        main.pending.delete(q);
        main.status = r.status();
        main.proxy = r.headers()["x-sonbal-proxy"];
        const type = r.headers()["content-type"];
        answers.set(r.url(), { status: r.status(), ...(type ? { mime: type.split(";")[0]!.trim().toLowerCase() } : {}) });
      });
      p.on("requestfinished", (q) => { main.pending.delete(q); asking.end(q); });
      // Dialogs are answered as a person reading the page would (confirm OK, prompt its default) and reported; playwright
      // would otherwise dismiss them, and a page that asks "continue?" first would send the read away.
      p.on("dialog", (d) => {
        const type = d.type();
        if ((type === "alert" || type === "confirm" || type === "prompt") && dialogs.length < DIALOGS_MAX) dialogs.push({ type, message: d.message().slice(0, 500) });
        void (type === "beforeunload" ? d.dismiss() : d.accept(type === "prompt" ? d.defaultValue() : undefined)).catch(() => undefined);
      });
      p.on("requestfailed", (q) => {
        main.pending.delete(q);
        asking.end(q);
        // HTTPS-First is off in this window, so the browser blocking ANY main-frame navigation of the read (the first one, a
        // script's redirect after the load, the second go after a certificate pass) is Safe Browsing or a policy: final.
        // This process's own filter refusal for the address comes first.
        if (isMainNav(q) && /ERR_BLOCKED_BY_CLIENT/.test(q.failure()?.errorText ?? "")) {
          stopWith(filterError() ?? new SonbalError("blocked_by_policy", BLOCKED_BY_CHROME, { final: true }));
          return;
        }
        const l = hostLabel(q.url());
        if (l) refusedHere.add(l);
      });

      const until = req.wait?.until ?? "load";
      const navDeadline = Date.now() + req.timeout_ms;
      // A refusal by the filter for the last address the main document went to (a redirect may have moved it).
      const filterError = (): SonbalError | undefined => {
        const label = hostLabel(main.url);
        const r = label ? this.reports.get(label) : undefined;
        if (!label || !r || r.at < startedAt) return undefined;
        const target = new URL(main.url);
        if (r.what === "private address") return privateBlocked(unhost(target.hostname), "The browser did not load it.");
        if (r.what === "self origin") return this.adminError(target.origin, "filtered") ?? new SonbalError("blocked_by_policy", `${target.host} is this computer's admin page; the browser does not load it.`, { setting: "admin_page" });
        return new SonbalError("unreachable", `could not reach ${target.host} (${r.what})`);
      };

      // The load wait: `load` is waited for LOAD_GRACE_MS after DOMContentLoaded at most (a request that never ends keeps it
      // from firing), then the page is read with the document it has.
      const go = async (): Promise<void> => {
        await race(p.goto(url.href, { waitUntil: "domcontentloaded", timeout: req.timeout_ms }));
        if (until === "domcontentloaded") return;
        let done = false;
        const loaded = p.waitForLoadState(until, { timeout: Math.max(1, Math.min(LOAD_GRACE_MS, navDeadline - Date.now())) }).catch(() => {}).then(() => { done = true; });
        // A read that asks for no wait of its own goes on as soon as the page's text is there.
        if (req.wait === undefined) {
          await race(textSettled(() => this.snapshot(p, 1, true).catch(() => undefined), (ms) => Promise.race([loaded, sleep(ms)]), () => done || failure !== undefined));
        } else {
          await race(loaded);
        }
      };
      let gotoError: unknown;
      stages.begin("load");   // the certificate pass's second goto, the extra wait and the settle count here too
      try {
        await go();
      } catch (e) {
        if (failure) throw failure;
        gotoError = e;
      }
      // A certificate warning of a listed kind is passed for this tab only: the read goes again with the tab's own
      // certificate errors ignored (other tabs of the browser keep theirs). The setting stays on for the whole read of
      // this tab (its late subresources and frames load too) and is taken back once, in the outer finally.
      let certificate: CertKind | undefined;
      const passable = gotoError !== undefined && !dl.started() ? certKindOfNavError(errorText(gotoError)) : undefined;
      if (passable) {
        // The probe asks the address that failed (after redirects), not the one asked for: http:// can redirect to an HSTS host.
        if (await race(this.hstsHost(new URL(main.url), req.denyPrivate, signal))) throw new SonbalError("unreachable", HSTS_REFUSAL, { next_steps: [HSTS_ADVICE] });
        try {
          ignoring = cdp;   // before the send: taking the setting back is harmless when it never took effect
          await race(cdp.send("Security.setIgnoreCertificateErrors", { ignore: true }));
          gotoError = undefined;
          // The first load's error page may still be committing: it can interrupt the new navigation once. One more go.
          for (let attempt = 1; ; attempt++) {
            try {
              await go();
              break;
            } catch (e) {
              if (failure || attempt >= 2 || !/interrupted by another navigation/i.test(errorText(e))) throw e;
              await race(sleep(SETTLE_MS));
            }
          }
          certificate = passable;
        } catch (e) {
          if (failure) throw failure;
          gotoError = e;
        }
      }
      if (gotoError !== undefined && !dl.started() && /Download is starting/i.test(errorText(gotoError))) {
        await race(Promise.race([dl.first, sleep(2_000)]));
      }
      if (!dl.started()) {
        if (gotoError !== undefined) {
          const timedOut = /timeout/i.test(errorText(gotoError));
          const committed = p.url() !== "about:blank" && main.status > 0;
          if (!(committed && timedOut)) {   // a page that never settled: keep what loaded
            // HTTPS-First is off in this window, so the browser blocking the main frame is Safe Browsing or a policy: final.
            const refused = filterError();
            if (!refused && /ERR_BLOCKED_BY_CLIENT/.test(errorText(gotoError))) throw new SonbalError("blocked_by_policy", BLOCKED_BY_CHROME, { final: true });
            throw refused ?? new SonbalError("unreachable",
              timedOut ? `the page did not load within ${Math.round(req.timeout_ms / 1000)} s` : `the page did not load (${shortError(gotoError)})`);
          }
        } else if (main.proxy !== undefined) {
          throw filterError() ?? new SonbalError("unreachable", `could not reach ${new URL(main.url).host}`);
        }
        if (req.wait?.extra_ms) await race(sleep(req.wait.extra_ms));
        // A script that redirects or starts a download right after the load (a JS redirect to a PDF) gets to begin.
        const before = main.navigations;
        await race(sleep(SETTLE_MS));
        while (!dl.started() && main.pending.size > 0 && Date.now() < navDeadline) await race(sleep(100));
        if (!dl.started() && main.navigations > before) {
          await race(p.waitForLoadState(until === "networkidle" ? "load" : until, { timeout: Math.max(1, Math.min(LOAD_GRACE_MS, navDeadline - Date.now())) }).catch(() => {}));
        }
      }
      if (dl.started()) return await race(this.takeFile(await race(dl.first), dl, answers, req, h.deferred));

      // Bot check: wait for it to clear by itself, reading the page once a second. Never click.
      stages.begin("bot_wait");
      let snap = await race(this.snapshot(p));
      let challenge: RenderResult["challenge"] = "none";
      let refused = false;
      if (isBotCheckText(snap.text, snap.title, p.url())) {
        challenge = "unresolved";
        // A static refusal page (an edge server's "Access Denied") never resolves: no wait.
        refused = isStaticDenyText(snap.text, snap.title);
        const end = Date.now() + (refused ? 0 : this.challengeMs);
        while (Date.now() < end && !dl.started()) {
          await race(sleep(Math.min(POLL_MS, Math.max(0, end - Date.now()))));
          const s = await race(this.snapshot(p, 1, true)).catch(() => { if (failure) throw failure; return undefined; });   // mid-navigation
          if (!s) continue;
          snap = s;
          if (!isBotCheckText(s.text, s.title, p.url())) { challenge = "waited"; break; }
        }
        if (dl.started()) return await race(this.takeFile(await race(dl.first), dl, answers, req, h.deferred));
        if (challenge === "waited") {
          await race(p.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => {}));
          if (req.wait?.extra_ms) await race(sleep(req.wait.extra_ms));
          snap = await race(this.snapshot(p));
        }
      }

      // Sections that load as they come into view are brought in by scrolling the page through once; then a page its
      // scripts fill in after the load is waited for (not a bot check that did not clear).
      if (challenge !== "unresolved") {
        for (let pass = 0; pass < 2; pass++) {
          stages.begin("scroll");
          const scrolled = Number(await race(p.evaluate(scrollThrough, { steps: SCROLL_STEPS, stepMs: SCROLL_STEP_MS }).catch(() => 0))) || 0;
          if (dl.started()) return await race(this.takeFile(await race(dl.first), dl, answers, req, h.deferred));
          if (scrolled > 0) snap = (await race(this.snapshot(p, 1, true).catch(() => { if (failure) throw failure; return undefined; }))) ?? snap;
          const first = snap;
          stages.begin("wait_text");
          snap = (await race(waitForText(snap,
            () => this.snapshot(p, 1, true).catch(() => { if (failure) throw failure; return undefined; }),
            (ms) => race(sleep(ms)), { stop: () => dl.started(), said: () => dialogs.length > 0, asking: () => asking.any, ...(this.o.textWaitMs !== undefined ? { waitMs: this.o.textWaitMs } : pass > 0 ? { waitMs: THIN_WAIT_MS } : {}) }))).snap;
          stages.chars(snap.text.length);
          if (dl.started()) return await race(this.takeFile(await race(dl.first), dl, answers, req, h.deferred));
          if (!grewSince(first, snap)) break;
        }
        await race(waitForFrames(() => Promise.all(p.frames().map((f) => boundedBy(() => f.evaluate(frameProbe, { ...FRAME_MIN, asked: req.url }), FRAME_CONTENT_MS))), (ms) => race(sleep(ms)), () => dl.started()));
      }

      // Every child frame's HTML, inside the window where a passed certificate warning is still in force (the outer
      // finally takes it back). Parallel, each bounded, so one slow frame never stalls the read.
      stages.begin("collect");
      if (snap.html === "") snap = await race(this.snapshot(p));   // the looks in between took no HTML
      const isAdmin = (u: string): boolean => this.adminError(u, filtered) !== undefined;
      const [frames, meaningfulImages] = await race(Promise.all([
        collectFrames(p, isAdmin, () => deadlineAt - Date.now()),
        countMeaningfulImages(p, isAdmin, () => deadlineAt - Date.now()),
      ]));
      const size = Buffer.byteLength(snap.html) + frames.reduce((n, f) => n + Buffer.byteLength(f.html), 0);
      if (size > req.max_bytes) {
        throw new SonbalError("bad_request", `the rendered page (${mb(size)}) is larger than the limit (${mb(req.max_bytes)}, web.max_bytes)`, { setting: "web.max_bytes" });
      }
      const blocked = blockedHere();
      return {
        final_url: p.url(), status: main.status, ...(snap.title ? { title: snap.title } : {}), challenge, kind: "html", html: snap.html,
        ...(refused ? { refused: true } : {}),
        ...(frames.length > 0 ? { frames } : {}), meaningfulImages, ...(popups.length > 0 ? { popups: popups.length } : {}), stages: stages.end(),
        ...(blocked.length > 0 ? { blocked } : {}), ...(dialogs.length > 0 ? { dialogs } : {}), ...(certificate ? { certificate } : {}),
        ...(h.deferred ? { deferred: h.deferred } : {}),
      };
    } catch (e) {
      const err = failure ?? e;
      const blocked = blockedHere();
      if (err instanceof SonbalError && blocked.length > 0 && !err.extra.blocked) err.extra.blocked = blocked;
      if (err instanceof SonbalError && !err.extra.stages) { const done = stages.list(); if (done.length > 1) err.extra.stages = done; }
      throw err;
    } finally {
      clearTimeout(deadline);
      signal?.removeEventListener("abort", onAbort);
      if (handle && onDisconnect) handle.browser.off("disconnected", onDisconnect);
      if (downloads) {
        // The file was read (or not wanted): a download still running would go on uncapped after the tab closes.
        downloads.done = true;
        const d = downloads.download;
        if (d) await within(d.cancel().catch(() => {}).then(() => d.delete().catch(() => {})), CLOSE_WAIT_MS);
      }
      // Before the tab closes: the setting is the tab's own, but a tab that outlives this read must not keep it.
      if (ignoring) await within(ignoring.send("Security.setIgnoreCertificateErrors", { ignore: false }).catch(() => {}), CLOSE_WAIT_MS);
      await closePopups();
      await closePage();
      handle?.release?.();
    }
  }

  /**
   * Whether the site uses HSTS (cert-pass.ts hstsHost: a preloaded TLD, or the site's header), under this reader's admin
   * page and private-address guards. A probe that could not tell does not count (W6; reads have no strict setting).
   */
  private async hstsHost(url: URL, denyPrivate: boolean, signal?: AbortSignal): Promise<boolean> {
    return (await hstsHost(url, { isPrivateHost: (h) => this.core.isPrivateHost(h), adminError: (u) => this.adminError(u, "before"), denyPrivate }, signal)).hsts;
  }

  /** The page's HTML (none with `look`), title and visible text; retried while a navigation replaces the document. */
  private async snapshot(p: Page, tries = READ_TRIES, look = false): Promise<{ html: string; title: string; text: string; quietMs: number; loading: boolean; fetched?: number; framed?: number; signIn?: boolean }> {
    for (let i = 1; ; i++) {
      try {
        // The extension runs the same function. Its HTML, not Playwright's content(): it carries the marks of the
        // elements the browser did not render (HIDDEN_ATTR) and the open shadow roots.
        const page = await p.evaluate(snapshot, look ? null : HIDDEN_ATTR);
        const html = page.html;
        const title = page.title;
        const text = page.text;
        const quietMs = page.quietMs ?? 0;
        return { html, title, text, quietMs, loading: page.loading === true, fetched: page.fetched, framed: page.framed, signIn: page.signIn === true };
      } catch (e) {
        if (i >= tries || p.isClosed()) throw e;
        await p.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => {});
        await sleep(300);
      }
    }
  }

  /** Watches the page's downloads; one past max_bytes (by the browser's progress reports) is cancelled at once. */
  private watchDownloads(p: Page, cdp: CDPSession, maxBytes: number): DownloadWatch {
    let resolveFirst!: (d: Download) => void;
    const w: DownloadWatch = {
      first: new Promise<Download>((r) => { resolveFirst = r; }),
      download: undefined,
      tooBig: false,
      done: false,
      started: () => w.download !== undefined,
    };
    const drop = (d: Download): void => { void d.cancel().catch(() => {}).then(() => d.delete().catch(() => {})); };
    p.on("download", (d) => {
      if (w.download || w.done) { drop(d); return; }   // one file per read, and none after it
      w.download = d;
      if (w.tooBig) void d.cancel().catch(() => {});
      resolveFirst(d);
    });
    cdp.on("Page.downloadProgress", (e: { receivedBytes: number; totalBytes: number }) => {
      if (w.tooBig || (e.receivedBytes <= maxBytes && e.totalBytes <= maxBytes)) return;
      w.tooBig = true;
      void w.download?.cancel().catch(() => {});
    });
    return w;
  }

  /** The finished download's file. Waits as long as the read may (its caller races the read's end). */
  private async takeFile(d: Download, w: DownloadWatch, answers: Answers, req: RenderRequest, deferred?: string): Promise<RenderResult> {
    const tooBig = (): SonbalError => new SonbalError("bad_request", `the file the page downloads is larger than the limit (${mb(req.max_bytes)}, web.max_bytes)`, { setting: "web.max_bytes" });
    let path: string;
    try {
      path = await d.path();
    } catch (e) {
      if (w.tooBig) throw tooBig();
      throw new SonbalError("unreachable", `the download failed (${(await d.failure().catch(() => null)) ?? shortError(e)})`);
    }
    if (w.tooBig || (await stat(path)).size > req.max_bytes) throw tooBig();
    const bytes = new Uint8Array(await readFile(path));
    return {
      ...(deferred ? { deferred } : {}),
      final_url: d.url(), status: answers.get(d.url())?.status ?? 0, challenge: "none", kind: "file",
      file: { name: d.suggestedFilename(), mime: answers.get(d.url())?.mime ?? "application/octet-stream", bytes },
    };
  }
}
