// The page reader's base: its arguments and result, its limits, the texts of notes and advice, and the checks of an address.
import { BRAND } from "../../brand.js";
import { adminPageRefusal, requestBlockedOrigins } from "../../core/admin-origin.js";
import type { Core } from "../../core/index.js";
import { SonbalError, type ReadStep } from "../../core/types.js";
import { errorText } from "../direct-failure.js";
import type { RawResponse } from "../fetch.js";
import { isPcSideUrl as pcSide } from "../pc-address.js";
import { MIN_RENDER_MS, type Renderer } from "../render-types.js";
import type { WebFormat } from "../sniff.js";

export const MAX_URL_CHARS = 4096;

export const MAX_RESULT_CHARS = 3_000_000;

export type Step = ReadStep;

export interface ReadArgs {
  url: string;
  render: "auto" | "always" | "never";
  via: string;
  mode: "article" | "full";
  images: "links" | "none" | "attach";
  max_images: number;
  fresh: boolean;
  /** Keep the received bytes in `original`. The cache never holds them, so such a call always fetches. */
  save_original?: boolean;
  /** The page as its tab shows it now (browser_read): a form's steps not shown are left out. */
  as_shown?: boolean;
}

export interface ReadResult {
  markdown: string;
  title?: string;
  final_url: string;
  format: WebFormat;
  /** The route that produced the result: "direct", or the renderer's id ("extension", "local"). */
  via: string;
  steps: Step[];
  notes: string[];
  images?: string[];
  /** The received file, only when `save_original` was asked. */
  original?: { bytes: Uint8Array; name: string; mime: string };
  /** When the page was fetched (epoch ms); for a cached result, the time of the read that filled the cache. */
  fetchedAt: number;
  /** True when the result came from the cache (its first step says so). */
  cached?: boolean;
  /** What to do instead when the text was read but is of no use (an all-garbled PDF), or when the browser read failed. */
  next_steps?: string[];
  /** A server-HTML fallback whose browser read may work later: when to try again (seconds). */
  retry_in_s?: number;
}

/**
 * A PC-side address (localhost, a private IP, a local name) that the hub does not read on its own network: the session's
 * PC cannot fetch it now (not connected, or a version without web.fetch), or the hub's own read was sent there.
 */
export const PC_SIDE_REFUSAL = "this address is on your PC, which the hub does not read on its own network; your PC fetches it when it is connected to the hub (and you give the address itself, or via \"pc\"), or read it on this PC directly";

/** The vias that read in a browser at once, without a direct fetch first. */
export const RENDER_VIAS = new Set(["browser", "local", "server"]);

/** A hub without a browser of its own, asked to read in it (via "local" or "server"). */
export const HUB_NO_BROWSER = "this hub has no browser";

export const HUB_BROWSER_ADVICE = `Use the hub's :browser image, set web.browser.path, or leave via out: an attached PC with ${BRAND.product} reads the page in its browser.`;

/** A renderer's navigation limit (a bot check adds its own wait of at most 30 s). */
export const RENDER_TIMEOUT_MS = 30_000;

/**
 * A whole read's time budget (design 4, 5.4). A renderer still running when it ends is stopped through its signal;
 * one with less than MIN_RENDER_MS left is not started. The direct fetch keeps its own limits.
 */
export const READ_BUDGET_MS = 90_000;

/**
 * A renderer's time on a site this network could not even connect to (10 s without an answer): a browser meets the same
 * silence, so each route waits half as long and the read fails in under a minute, not after a minute and a half.
 */
export const NO_CONNECT_RENDER_MS = 15_000;

/**
 * What the user's own browser (the extension) leaves of its deadline for the renderer after it (P2): that renderer's
 * minimum. The hub and an attached PC apply the same rule to their own renderer lists.
 */
export const extensionReserve = (isExtension: boolean, laterRenderer: boolean): number => (isExtension && laterRenderer ? MIN_RENDER_MS : 0);

/**
 * Whether the user's own browser may pass Chrome's HTTPS-First or certificate warning with UI Automation, which takes
 * the focus for a moment: only for a signed-in site (a rule with login: true, or a recorded login host), or when no
 * dedicated window could read the page next (none in this read's renderers after it, or none available). Otherwise the
 * extension leaves the page to the dedicated window. Safe Browsing stays final either way.
 */
export function warningPassFor(signedIn: boolean, later: readonly Renderer[]): "allow" | "skip" {
  return signedIn || !later.some((n) => n.id === "local" && (n.available?.() ?? true)) ? "allow" : "skip";
}

/** A render's navigation limit leaves this much of the budget for what follows the navigation. */
export const RENDER_MARGIN_MS = 5_000;

export const BUDGET_SKIPPED = "skipped (time budget)";

export const BUDGET_STOPPED = "stopped (time budget)";

export const NO_RENDERER = "no renderer is set up";

export const BOT_CHECK_UNRESOLVED = "bot check unresolved after 30 s";

/** A static block page ("Access Denied" from an edge server): nothing waited, and waiting would not clear it. */
export const SITE_REFUSED = "the site refused access (a static block page; waiting does not clear it)";

/** SITE_REFUSED's advice: there is no check to pass, and the browser does not rest on the site (no cooldown). */
export const SITE_REFUSED_ADVICE = "the site refuses access to this page: try again later, or read the same content from another source (say so)";

/** The advice after a bot check (design 6.5) and after a sign-in page (design 6.3). */
export const passCheckAdvice = (url: string): string =>
  `open it with browser_open(${JSON.stringify(url)}), pass the check in the dedicated window, then read again`;

export const signInAdvice = (url: string): string =>
  `sign in with browser_open(${JSON.stringify(url)}) (choose "keep me signed in" or similar), then read again`;

/** The same advice when the user's own browser (the extension) loaded the page: the user acts in that browser. */
export const ownSignInAdvice = (url: string): string =>
  `call browser_login({url: ${JSON.stringify(url)}}): it signs in with the login saved in the user's browser (do not ask the user to sign in first), then read again; if it has none, the user signs in with \`browser_open(${JSON.stringify(url)})\``;

export const ownPassCheckAdvice = (url: string): string =>
  `pass the check with \`browser_open(${JSON.stringify(url)})\` in your own browser, then read again`;

/** Given at most once per MCP session (design 4, 6), also when the dedicated window read the page. */
export const INSTALL_EXTENSION_ADVICE = `install the ${BRAND.product} extension in your everyday browser: \`${BRAND.cli} browser extension install\``;

export const ACCEPT_EXTENSION_ADVICE = `accept the extension connection on the admin page or with ${BRAND.cli} browser status`;

export const COOLDOWN_ADVICE = "after passing the check, call again with fresh: true (it tries the browser before the cooldown ends)";

export const RENDER_RETRY_ADVICE = "Call again in a moment: the browser read failed (steps say why); if it fails again, read the same content from another source (say so).";

export const VIA_VALUES = "auto, direct, browser, pc, local, server or plugin:<id>";

export const CACHE_STEP: Step = { step: "cache", via: "cache", ok: true, detail: "served from the cache (read in the last 5 minutes)" };

/** A browser's own word for a name that resolves nowhere: only then is "Host not found" the cause of a DNS failure (W5). */
export const NAME_NOT_RESOLVED = /ERR_NAME_NOT_RESOLVED/;
/**
 * A direct read that never reached the site: its name was not found, or nothing answered in time. With a browser that
 * could not resolve the name either, the address does not exist (a slow name server shows as a time-out here).
 */
export const NEVER_REACHED: ReadonlySet<string | undefined> = new Set(["dns", "connect_timeout"]);

/** The advice for a file that cannot be read as text here (an unknown binary, a damaged or locked PDF, a size cap). */
export const KEEP_FILE_ADVICE = 'Call again with save_original: "name" to keep the file as is (its text cannot be read here).';

export const CONVERTER_FAILED_ADVICE = 'Try again later; if it fails again, call with save_original: "name" to keep the file as is.';

/** next_steps of a failed conversion, unless the error brought its own (a time limit, a busy converter). */
export function convertAdvice(format: WebFormat, e: SonbalError): string[] {
  if (e.extra.next_steps?.length) return e.extra.next_steps;
  return [e.cause === "bad_request" ? KEEP_FILE_ADVICE : CONVERTER_FAILED_ADVICE];
}

/** An HTML read whose pages show no text, no content image (W2, W9). */
export const NO_TEXT = "the page shows no text";

/** What a renderer's page with no text and no content image is called when the server HTML answers instead. */
export const EMPTY_RENDER = "the browser showed an empty page";

/** A page with no text but with content images (a comic, a scanned notice, a gallery): a success with this note. */
export const IMAGES_NO_TEXT = "the page has images but no text";

/** An HTML result with fewer visible characters than this carries a note on top. */
export const SHORT_TEXT_CHARS = 200;

export const shortTextNote = (n: number, cause?: string): string => `very little text (${n} chars)${cause ? `; likely ${cause}` : ""}`;

/** Why a page may show no (or little) text, most specific first (spec 2.3). */
export type EmptyCause = "frameset" | "javascript only" | "sign-in" | "a bot check" | "a block page" | "time ran out";

/**
 * The likely causes of a page without text, in this order. `renderReason`: the page needed a browser; it is a cause only
 * when no renderer produced the page (`rendered` false: rendering was not allowed, or every renderer failed).
 */
export function emptyCauses(g: { frameset: boolean; renderReason?: string; login: boolean; botCheck: boolean; refused?: boolean; budgetOver: boolean; rendered: boolean }): EmptyCause[] {
  return [
    ...(g.frameset ? ["frameset" as const] : []),
    ...(g.renderReason !== undefined && !g.rendered ? ["javascript only" as const] : []),
    ...(g.login ? ["sign-in" as const] : []),
    ...(g.botCheck ? ["a bot check" as const] : []),
    ...(g.refused ? ["a block page" as const] : []),
    ...(g.budgetOver ? ["time ran out" as const] : []),
  ];
}

export const thousands = (n: number): string => n.toLocaleString("en-US");

export const noteLine = (n: string): string => `> Note: ${n}.`;

export const bad = (message: string, steps: Step[] = []): SonbalError => new SonbalError("bad_request", message, { steps });

export function sizeText(n: number): string {
  if (n < 1024) return `${n} bytes`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

/** Refuses `url` when it is this daemon's admin page (the same refusal the pipeline gives connectors). */
export function refuseAdminPage(core: Core, url: string, steps: Step[]): void {
  const r = adminPageRefusal(requestBlockedOrigins(core), url, "the web reader");
  if (!r) return;
  core.log.warn(`web reader: a request to the admin page (${r.origin}) was refused`);
  throw new SonbalError("blocked_by_policy", r.error, { setting: "admin_page", next_steps: r.next_steps, steps });
}

/** The host name as the private-address check takes it (IPv6 without brackets); "" when not an address. */
export const hostOf = (url: string): string => { try { return new URL(url).hostname.replace(/^\[(.*)\]$/, "$1"); } catch { return ""; } };

/** The check made before each redirect is followed: the admin page, and for an attached session a PC-side address. */
export function hopCheck(core: Core, attached: boolean, steps: Step[]): (next: string) => void {
  return (next) => {
    refuseAdminPage(core, next, steps);
    if (attached && pcSide(next)) throw bad(`${PC_SIDE_REFUSAL} (the site redirected to ${new URL(next).hostname})`, steps);
  };
}

/** The failure for an HTTP error answer (status 400 or more), its step pushed: rate_limited when the site asked to wait. */
export function statusFailure(raw: RawResponse, steps: Step[], via = "direct"): SonbalError {
  const text = errorText(raw);
  const detail = `${raw.status}${text ? `: ${text}` : ""}`;
  if (raw.retryInS !== undefined) {
    steps.push({ step: "fetch", via, ok: false, cause: "rate_limited", detail, code: String(raw.status) });
    return new SonbalError("rate_limited", `the site answered ${detail}; it asks to wait ${raw.retryInS} s`, { retry_in_s: raw.retryInS, http_status: raw.status, steps });
  }
  steps.push({ step: "fetch", via, ok: false, cause: "upstream_error", detail, code: String(raw.status) });
  return new SonbalError("upstream_error", `the site answered ${detail}`, { http_status: raw.status, steps });
}

/** The address checked and normalized (fragment dropped); throws bad_request. Both the given and the normalized form must fit 4096 characters. */
export function parseAddress(raw: unknown): URL {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) throw bad("url is required: an http(s) address");
  if (s.length > MAX_URL_CHARS) throw bad(`the address is longer than ${MAX_URL_CHARS} characters`);
  let u: URL;
  // naver.com/news, as people write it.
  const full = /^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}(?::\d+)?(?:[/?#]|$)/u.test(s) ? `https://${s}` : s;
  try { u = new URL(full); } catch { throw bad(`not a valid address: ${s.slice(0, 200)}`); }
  // A path of this computer (C:\\a.xlsx reads as a scheme "c:"): what can be done with one, since "c is not http" says nothing.
  if (u.protocol === "file:" || /^[a-z]:$/i.test(u.protocol)) {
    throw new SonbalError("bad_request", "read_url reads web addresses, not files on this computer", {
      next_steps: ["If you have a file tool of your own (Read, a shell), read the file with that.", "Else ask the user to attach the file to the chat.", "browser_open with the path shows a page or PDF to the user on their screen."],
    });
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw bad(`only http and https addresses are read (this one is ${u.protocol.replace(/:$/, "")})`);
  if (u.username || u.password) throw bad("addresses with a user name or password in them (user:password@host) are not read");
  u.hash = ""; // never sent, and the same page either way
  // Percent-encoding (spaces, Korean paths, IDN hosts) can make the normalized address longer than the given one.
  if (u.href.length > MAX_URL_CHARS) throw bad(`the address is longer than ${MAX_URL_CHARS} characters once encoded (${u.href.length})`);
  return u;
}

export function copy(r: ReadResult): ReadResult {
  return {
    ...r, steps: r.steps.map((s) => ({ ...s })), notes: [...r.notes], ...(r.images ? { images: [...r.images] } : {}),
    ...(r.next_steps ? { next_steps: [...r.next_steps] } : {}),
  };
}

export function asSonbal(e: unknown): SonbalError {
  if (e instanceof SonbalError) return e;
  if (e instanceof Error && e.name === "AbortError") return new SonbalError("unreachable", "the read was cancelled");
  return new SonbalError("upstream_error", e instanceof Error ? e.message : String(e));
}

export const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();

export const NOT_FOUND_NOTE = "the site answered with its \"page not found\" page (with status 200)";

export const NOT_FOUND_ADVICE = "the address may be wrong or may have moved; look for the page from the site's home or search";

/** A soft 404 can be a real page whose title says "not found": render: "never" returns it with the note. */
export const NOT_FOUND_KEEP = 'if this is the page you meant all the same, read it again with render: "never": it comes back with a note';

export interface ReadOptions {
  signal?: AbortSignal;
  /** Told what takes long (a browser read, the browser module's download), for the caller's progress reports. */
  onProgress?: (msg: string) => void;
  /** The list the read's steps are appended to, so the caller can show them while the read is still running. */
  steps?: Step[];
}

/** What else is known about a page that shows little or no text, beyond its own body (see emptyCauses). */
export interface EmptyWhy { frameset?: boolean; login?: boolean; botCheck?: boolean; refused?: boolean; budgetOver?: boolean }
