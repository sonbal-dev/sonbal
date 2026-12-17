// The extension renderer: reads a page in the user's own browser through the browser extension (design 4, 5.3 and
// 5.4), with the user's own sign-ins. It is tried before the dedicated window and runs only when it can: a read it
// cannot take (web.browser.use: dedicated, no pairing, an excluded host, network.private_addresses: deny, a pairing
// that does not connect, one that waits for the user to accept it) is a SonbalError with `extra.skip`, so the reader
// goes on to the dedicated window. Its message is the step's detail. One read of a host at a time per paired browser:
// the daemon's line `extension|<pairing id>|<host>` (core.queue), which a read leaves at `deadline - MIN_RENDER_MS` as
// SAME_SITE_BUSY (a skip too). The tab limit is the extension's.
import { BRAND } from "../../brand.js";
import { adminPageRefusal, requestBlockedOrigins } from "../../core/admin-origin.js";
import type { Core } from "../../core/index.js";
import { SonbalError, type FailureExtra } from "../../core/types.js";
import { CHALLENGE_WAIT_MS } from "../browser/renderer.js";
import { asStages, asWarningPassed, MIN_RENDER_MS, NOTE_MAX_CHARS, NOTES_MAX, type PageDialog, type Renderer, type RenderRequest, type RenderResult } from "../render-types.js";
import { AFTER_LOAD_MS } from "../thin-page.js";
import type { Connection, ExtensionHub } from "./hub.js";
import { browserLabel, type Pairing } from "./pairings.js";
import { isExcludedHost, SAME_SITE_BUSY, type ReadReq } from "./wire.js";

// The extension applies the same host match to every navigation of its read tab.
export { isExcludedHost };

/** How long a read waits for a paired extension that is not connected (one reconnect alarm period). */
export const CONNECT_WAIT_MS = 35_000;
/** After a wait that failed, the same pairing is not waited for again for this long. */
export const MISS_MEMORY_MS = 120_000;
/** The request to the extension ends at the sum of the read's waits + this. */
const DEADLINE_MARGIN_MS = 10_000;
/** The extension ends its read this long before the deadline it is given; with no more time than this the read is not sent. */
export const EXTENSION_END_BEFORE_MS = 2_000;

const secs = (ms: number): string => `${Math.round(ms / 1000)} s`;
const mins = (ms: number): string => `${Math.round(ms / 60_000)} min`;

/** The step details of a read the user's browser did not take. */
export const SKIP_DETAIL = {
  dedicated: "skipped (web.browser.use is dedicated)",
  deny: "skipped (private addresses are denied; your own browser cannot be filtered)",
  excluded: "skipped (host in web.browser.exclude)",
  noTime: "skipped (no time left in the read budget)",
  notInstalled: "not installed",
  pending: `waiting for you to accept the extension (admin page or ${BRAND.cli} browser status)`,
  notLaunched: "not connected (browser not running; web.browser.launch is false)",
  recentMiss: `not connected (no wait: a ${secs(CONNECT_WAIT_MS)} wait less than ${mins(MISS_MEMORY_MS)} ago failed)`,
  waited: (started: boolean): string => `not connected after ${secs(CONNECT_WAIT_MS)} (browser started: ${started ? "yes" : "no"})`,
} as const;

/** What the renderer uses of the hub (a fake one in tests). */
export type ExtensionHubLike = Pick<ExtensionHub, "pick" | "pending" | "waitForConnection" | "request"> & Partial<Pick<ExtensionHub, "noteWait">> & {
  pairings: Pick<ExtensionHub["pairings"], "list" | "pinned">;
};

/**
 * Starts the pairing's browser when web.browser.launch allows it (a running one gets the start handed to it).
 * `running`: the browser runs now (its extension reconnects by itself); `started`: a start was made for this read.
 * Returns soon after `signal` aborts.
 */
export type LaunchIfNeeded = (pairing: Pairing, signal?: AbortSignal) => Promise<{ started: boolean; running: boolean }>;

/** What the renderer uses of the core. */
export type ExtensionRendererCore = Pick<Core, "config" | "clock" | "log" | "selfOrigins" | "queue"> & Partial<Pick<Core, "extension">>;

export interface ExtensionRendererOptions {
  /** Default: core.extension. */
  hub?: ExtensionHubLike;
  /** Default: assumes the browser runs and starts nothing, so a read waits for the reconnect (the core passes userBrowserLauncher). */
  launchIfNeeded?: LaunchIfNeeded;
}

const assumeRunning: LaunchIfNeeded = async () => ({ started: false, running: true });

/** The pairing a start and a wait are for: the pinned one, else the most recently seen one (reads and browser sessions). */
export function preferredPairing(pairings: Pick<ExtensionHub["pairings"], "list" | "pinned">): Pairing | undefined {
  const list = pairings.list();
  const pinned = pairings.pinned();
  return list.find((p) => p.id === pinned) ?? list.reduce<Pairing | undefined>((b, p) => (b === undefined || p.last_seen > b.last_seen ? p : b), undefined);
}
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const cancelled = (): SonbalError => new SonbalError("unreachable", "the read was cancelled by the caller");
const skip = (detail: string, extension: NonNullable<FailureExtra["extension"]>): SonbalError =>
  new SonbalError("unreachable", detail, { skip: true, extension });

/** The host of `url`, or undefined when it is not an address. */
function hostOf(url: string): string | undefined {
  try { return new URL(url).hostname; } catch { return undefined; }
}

/** The extension's read result as a RenderResult; an upstream_error when it is not one. */
function asRenderResult(v: unknown): RenderResult {
  const bad = (what: string): SonbalError => new SonbalError("upstream_error", `the browser extension sent a malformed read result (${what})`);
  if (!isObj(v)) throw bad("not an object");
  if (typeof v.final_url !== "string") throw bad("final_url");
  if (v.challenge !== "none" && v.challenge !== "waited" && v.challenge !== "unresolved") throw bad("challenge");
  const status = typeof v.status === "number" && Number.isInteger(v.status) && v.status >= 0 ? v.status : 0;
  const out: RenderResult = { final_url: v.final_url, status, challenge: v.challenge, kind: "html" };
  if (typeof v.title === "string") out.title = v.title;
  if (v.kind === "html") {
    if (typeof v.html !== "string") throw bad("html");
    out.html = v.html;
  } else if (v.kind === "file") {
    const f = v.file;
    if (!isObj(f) || typeof f.name !== "string" || typeof f.mime !== "string" || !(f.bytes instanceof Uint8Array)) throw bad("file");
    out.kind = "file";
    out.file = { name: f.name, mime: f.mime, bytes: f.bytes };
  } else throw bad("kind");
  if (Array.isArray(v.frames)) {
    const frames = v.frames.filter((x): x is { url: string; html: string } => isObj(x) && typeof x.url === "string" && typeof x.html === "string");
    if (frames.length > 0) out.frames = frames.map((x) => ({ url: x.url, html: x.html }));
  }
  if (typeof v.meaningfulImages === "number" && Number.isInteger(v.meaningfulImages) && v.meaningfulImages >= 0) out.meaningfulImages = v.meaningfulImages;
  if (typeof v.popups === "number" && Number.isInteger(v.popups) && v.popups > 0) out.popups = v.popups;
  if (Array.isArray(v.dialogs)) {
    const dialogs = v.dialogs.filter((x): x is PageDialog => isObj(x) && (x.type === "alert" || x.type === "confirm" || x.type === "prompt") && typeof x.message === "string");
    if (dialogs.length > 0) out.dialogs = dialogs.map((x) => ({ type: x.type, message: x.message }));
  }
  if (Array.isArray(v.notes)) {
    const notes = v.notes.filter((x): x is string => typeof x === "string").slice(0, NOTES_MAX).map((x) => x.slice(0, NOTE_MAX_CHARS));
    if (notes.length > 0) out.notes = notes;
  }
  if (v.refused === true && v.challenge === "unresolved") out.refused = true;
  // A warning the extension passed (W6 Task 20): only the two kinds that are passed, anything else is dropped.
  const passed = asWarningPassed(v.warningPassed);
  if (passed) out.warningPassed = passed;
  const stages = asStages(v.stages);
  if (stages) out.stages = stages;
  return out;
}

export class ExtensionRenderer implements Renderer {
  readonly id = "extension";
  readonly authoritative = true;
  readonly announcesRead = true;
  /** When a wait for each pairing last failed (in memory: a daemon restart forgets it). */
  private readonly misses = new Map<string, number>();
  private readonly launchIfNeeded: LaunchIfNeeded;

  constructor(private readonly core: ExtensionRendererCore, private readonly o: ExtensionRendererOptions = {}) {
    this.launchIfNeeded = o.launchIfNeeded ?? assumeRunning;
  }

  private get hub(): ExtensionHubLike {
    const hub = this.o.hub ?? this.core.extension;
    if (!hub) throw new SonbalError("unreachable", "the browser extension hub is not running");
    return hub;
  }

  /** "your Chrome": the connection in use, else the pairing that would be waited for. */
  get label(): string {
    const name = this.hub.pick()?.browser.name ?? this.preferred()?.browser.name;
    return name ? `your ${browserLabel(name)}` : "your browser";
  }

  async render(req: RenderRequest, signal?: AbortSignal): Promise<RenderResult> {
    let url: URL;
    try { url = new URL(req.url); } catch { throw new SonbalError("bad_request", "not a web address"); }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new SonbalError("bad_request", `only http and https addresses are read in the browser (got ${url.protocol})`);
    const refused = this.adminError(url.href, "before");
    if (refused) throw refused;

    const cfg = this.core.config.get().web.browser;
    if (cfg.use === "dedicated") throw skip(SKIP_DETAIL.dedicated, "dedicated");
    if (req.denyPrivate) throw skip(SKIP_DETAIL.deny, "deny");
    if (isExcludedHost(url.hostname, cfg.exclude)) throw skip(SKIP_DETAIL.excluded, "excluded");
    if (signal?.aborted) throw cancelled();
    const noTime = (): boolean => req.deadline !== undefined && req.deadline - Date.now() <= EXTENSION_END_BEFORE_MS;
    if (noTime()) throw new SonbalError("unreachable", SKIP_DETAIL.noTime, { skip: true });

    const conn = await this.connection({ ...(req.onProgress ? { onProgress: req.onProgress } : {}), ...(signal ? { signal } : {}) });
    if (noTime()) throw new SonbalError("unreachable", SKIP_DETAIL.noTime, { skip: true });   // the wait for the connection used it up
    // The current exclude list goes along: the extension refuses a navigation of the read's tab to one of those hosts.
    const read: ReadReq = {
      url: req.url, ...(req.wait ? { wait: { ...req.wait } } : {}), timeout_ms: req.timeout_ms, max_bytes: req.max_bytes,
      exclude: [...this.core.config.get().web.browser.exclude],
      // The read's own end (epoch ms): the extension stops a little before it. An older extension ignores the field.
      ...(req.deadline !== undefined ? { deadline_ms: req.deadline } : {}),
      // Whether a warning may be passed here (read.ts); the hub refuses an assist of a read that says skip.
      ...(req.warningPass !== undefined ? { warning_pass: req.warningPass } : {}),
    };
    const payload = { req: read };
    // One read of a host at a time in this browser: a read of the same host waits in the daemon's line, where nothing has
    // been sent for it yet. It leaves at deadline - MIN_RENDER_MS as a busy skip (the next renderer reads) or on abort.
    const host = url.hostname.toLowerCase().replace(/\.+$/, "");
    let sent = false;
    const lineKey = `extension|${conn.pairing.id}|${host}`;
    // Said once, only when the host is taken: "reading" is said when this read's own turn starts.
    if (this.core.queue.pending(lineKey).running !== undefined) req.onProgress?.(`waiting for another read of ${url.hostname}`);
    const answer: unknown = await this.core.queue.run(lineKey, {
      ...(req.deadline !== undefined ? { leaveAt: req.deadline - MIN_RENDER_MS } : {}),
      onLeave: () => skip(SAME_SITE_BUSY, "busy"), ...(signal ? { signal } : {}), label: host,
    }, () => {
      sent = true;
      req.onProgress?.(`reading ${url.hostname} in your ${browserLabel(conn.browser.name)}`);
      // The request's time counts from the turn: the wait in the line is not the extension's.
      const sum = req.timeout_ms + (req.wait?.extra_ms ?? 0) + CHALLENGE_WAIT_MS + AFTER_LOAD_MS + DEADLINE_MARGIN_MS;
      const timeoutMs = req.deadline === undefined ? sum : Math.min(sum, req.deadline - Date.now());
      // Every failure goes on as it is: an upstream_error that says HTTPS-First warned is a normal failure (the dedicated
      // window, which reads http pages, is tried next), and one with extra.final (Safe Browsing's warning) ends the read.
      // One exception: an older extension's own same-site line ran out of time for this read (SAME_SITE_BUSY): a skip.
      return this.hub.request(conn, "read", payload, { timeoutMs, ...(signal ? { signal } : {}) }).catch((e: unknown) => {
        throw e instanceof SonbalError && e.cause === "unreachable" && e.message === SAME_SITE_BUSY ? skip(SAME_SITE_BUSY, "busy") : e;
      });
    }).catch((e: unknown) => { throw !sent && signal?.aborted ? cancelled() : e; });   // an abort in the line: the read's own cancel
    const res = asRenderResult(answer);
    const after = this.adminError(res.final_url, "after");
    if (after) throw after;
    // A redirect may have ended on an excluded host: its signed-in page is not handed back (the dedicated window reads
    // it without the user's sign-ins). Frames of an excluded host or of the admin page are dropped.
    const exclude = this.core.config.get().web.browser.exclude;
    if (isExcludedHost(hostOf(res.final_url) ?? "", exclude)) throw skip(SKIP_DETAIL.excluded, "excluded");
    if (res.frames) {
      const frames = res.frames.filter((f) => {
        const host = hostOf(f.url);
        return host !== undefined && !isExcludedHost(host, exclude) && adminPageRefusal(requestBlockedOrigins(this.core), f.url, "the web reader") === undefined;
      });
      if (frames.length > 0) res.frames = frames; else delete res.frames;
    }
    return res;
  }

  /** The pinned pairing, else the most recently seen one. */
  private preferred(): Pairing | undefined { return preferredPairing(this.hub.pairings); }

  /**
   * The connection a read (or browser_open) uses: the one in use, else the paired browser is started if needed and
   * waited for, as a read does. Without one a SonbalError with `extra.skip` and `extra.extension` (why), its message the
   * step detail.
   */
  async connection(o: { onProgress?: (msg: string) => void; signal?: AbortSignal } = {}): Promise<Connection> {
    return this.hub.pick() ?? await this.connect(o.onProgress, o.signal);
  }

  /** No extension is connected: start its browser if needed and wait for it, unless that cannot help. */
  private async connect(onProgress: ((msg: string) => void) | undefined, signal?: AbortSignal): Promise<Connection> {
    const pairing = this.preferred();
    if (!pairing) throw this.notConnected(SKIP_DETAIL.notInstalled, "not_installed");
    const missed = this.misses.get(pairing.id);
    if (missed !== undefined && this.core.clock.now() - missed < MISS_MEMORY_MS) throw this.notConnected(SKIP_DETAIL.recentMiss, "not_connected");

    let launch: { started: boolean; running: boolean };
    try {
      launch = await this.launchIfNeeded(pairing, signal);
    } catch (e) {
      this.core.log.warn(`starting the browser of the extension (${pairing.name}) failed: ${errorText(e)}`);
      launch = { started: false, running: false };
    }
    if (signal?.aborted) throw cancelled();
    if (!launch.running && !launch.started && !this.core.config.get().web.browser.launch) {
      throw this.notConnected(SKIP_DETAIL.notLaunched, "not_connected");
    }

    onProgress?.(`waiting up to ${secs(CONNECT_WAIT_MS)} for the extension in ${this.label} to connect`);
    const conn = await this.hub.waitForConnection(CONNECT_WAIT_MS, signal);
    if (signal?.aborted) throw cancelled();
    this.hub.noteWait?.(pairing.id, launch.started, conn !== undefined);
    if (!conn) {
      this.misses.set(pairing.id, this.core.clock.now());
      throw this.notConnected(SKIP_DETAIL.waited(launch.started), "not_connected");
    }
    this.misses.delete(pairing.id);
    return conn;
  }

  /** The skip for no connection: an extension that waits for the user to accept it is the one to tell about. */
  private notConnected(detail: string, extension: "not_installed" | "not_connected"): SonbalError {
    return this.hub.pending().length > 0 ? skip(SKIP_DETAIL.pending, "pending") : skip(detail, extension);
  }

  /** `before`: nothing was sent. `after`: the read ended there, so the request may have reached it. */
  private adminError(url: string, when: "before" | "after"): SonbalError | undefined {
    const r = adminPageRefusal(requestBlockedOrigins(this.core), url, "the web reader");
    if (!r) return undefined;
    this.core.log.warn(`extension: a read of the admin page (${r.origin}) was refused`);
    const error = when === "after"
      ? `${r.origin} is this computer's ${BRAND.product} admin page; the page being read went there in your browser and the read was stopped (the request may have reached it).`
      : r.error;
    return new SonbalError("blocked_by_policy", error, { setting: "admin_page", next_steps: r.next_steps });
  }
}
