// The wire format between the daemon and the browser extension (design 4, 5.2): the constants and message shapes both
// ends use. It imports nothing that needs Node (only brand.ts, which imports nothing), so the extension's browser bundle
// can take it as is; the daemon reaches it through protocol.ts, which re-exports it.
import { BRAND } from "../../brand.js";
import type { CertKind, WarningKind } from "../render-types.js";

/**
 * The title of the work window's first tab (extension/src/work.html, its __PRODUCT__ filled in by the build). The tab
 * stays while the window is open and no read navigates it, so it marks the work window for the daemon's warning pass.
 */
export const WORK_WINDOW_TITLE = `${BRAND.product} work window`;
/**
 * The work page's query parameter that carries a warning pass's nonce (W6 Task 20): the page puts it into its title,
 * which marks the work window for that pass only. A page in any other tab cannot know it.
 */
export const WORK_NONCE_PARAM = "n";
/** A pass's nonce: 96 random bits in lowercase hex. */
export const isWorkNonce = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{24}$/.test(v);
/** The work window's first tab's title during a pass with nonce `nonce`. */
export const workWindowTitle = (nonce: string): string => `${WORK_WINDOW_TITLE} (${nonce})`;
/**
 * The step detail and error message of a read that left a same-site line because its time ran short (W6 Task 21): the
 * site was being read by another read for so long that less than the minimum render time was left. A skip, not a failure.
 */
export const SAME_SITE_BUSY = "skipped (the same site was busy)";
/** The admin server's WebSocket path for the extension (local mode only). */
export const EXTENSION_PATH = "/extension";
/**
 * The file the daemon writes into the installed extension's folder at every start: `{port, secret}`, its admin port and
 * this run's handshake secret (user-only; not a web-accessible resource, so no web page can read it). The extension
 * reads it again before every connect.
 */
export const DAEMON_FILE = `${BRAND.cli}.json`;
/** The file the build writes into the extension's folder: `{build}`, the id of exactly those extension files. */
export const BUILD_FILE = "build.json";
export { DIALOG_KEY_SLOT, DIALOG_TOKEN_SLOT, dialogKeyOf, isDialogToken } from "./dialog-token.js";
/** The whole handshake (hello, challenge, prove) must be done within this time. */
export const HELLO_TIMEOUT_MS = 5_000;
/** How often the extension sends its ping (it keeps the MV3 service worker alive). */
export const PING_INTERVAL_MS = 20_000;
/** The largest frame accepted. */
export const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
/** The most raw bytes one file chunk carries (its base64 is about a third larger). */
export const CHUNK_MAX_BYTES = 1024 * 1024;

/** WebSocket close codes the daemon uses (4000-4999 is the range for applications). */
export const CLOSE = {
  /** The first message was not a valid hello, or the second not a valid prove. */
  badHello: 4400,
  /** The token is not one of a pairing (or the pairing was removed): pair again without it. */
  badToken: 4401,
  /** The extension's proof was wrong: it does not hold this run's secret (or read an older port file). */
  badProof: 4402,
  /** The user rejected the pending pairing. */
  rejected: 4403,
  /** The handshake did not finish within HELLO_TIMEOUT_MS. */
  helloTimeout: 4408,
  /** A newer connection of the same pairing took over. */
  replaced: 4409,
  /** Too many extensions waited for the user to accept them: the oldest one is closed (it asks again later). */
  tooManyPending: 4429,
  /** The daemon is stopping. */
  stopping: 1001,
} as const;

export const BROWSER_NAMES = ["chrome", "edge", "chromium"] as const;
export type BrowserName = (typeof BROWSER_NAMES)[number];
export interface BrowserInfo { name: BrowserName; version: string }

/**
 * The handshake (design 4, 5.2; changed after approval, final review ruling R28): each side proves it holds this run's
 * secret from DAEMON_FILE before anything else is said, and the daemon proves it first, so the pairing token never goes
 * to a program that merely listens on the port while the daemon is down.
 * 1. extension -> daemon: Hello, with a fresh nonce and no token;
 * 2. daemon -> extension: Challenge, its own nonce and its proof;
 * 3. the extension checks that proof, then sends Prove, its proof and the token it has, if any;
 * 4. the daemon checks it and answers Welcome, Pending or Reload (or closes: badProof, badToken).
 * A proof is the HMAC-SHA256, keyed with the secret's text, of proofInput(role, extension nonce, daemon nonce), in base64url.
 */
export interface Hello {
  op: "hello"; nonce: string; build: string; browser: BrowserInfo;
  /** The browser's `navigator.userAgent` (B1): the daemon keeps it on the connection. An older extension sends none. */
  userAgent?: string;
  /**
   * Chrome lets the extension into file: pages ("Allow access to file URLs" is on for it). Chrome and Edge turn it on
   * for an unpacked extension (B2 F5), so it is the usual case: the gate's local-file rule (J15) is then the barrier
   * between a control tab and the Sonbal home's file: pages.
   */
  fileAccess?: true;
}

/**
 * What "Allow access to file URLs" means for browser control (design 5 9.5 as corrected by B2 F5, gap 30): on by default
 * for an unpacked extension, what the gate still refuses with it on, and what turning it off changes.
 */
export const FILE_ACCESS_FACTS = `Chrome and Edge turn "Allow access to file URLs" on for an unpacked extension (one loaded with "Load unpacked"). With it on, the extension can open and drive file: pages, and ${BRAND.product}'s gate still refuses the ${BRAND.product} home, /proc and the master key file. Turning it off on the browser's extensions page keeps every file: page away from the extension; uploads then go through the page (50 MB in all).`;
/** The longest userAgent a hello may carry. */
export const USER_AGENT_MAX = 500;
/** daemon -> extension: the daemon's nonce and its proof (role "daemon"). */
export interface Challenge { op: "challenge"; nonce: string; proof: string }
/** extension -> daemon: its proof (role "extension"), and the token a welcome gave it, when it has one. */
export interface Prove { op: "prove"; proof: string; token?: string }

/** The roles a proof is made for: the daemon's and the extension's proofs of one handshake differ. */
export type ProofRole = "daemon" | "extension";
/** The text a proof is the HMAC of. */
export const proofInput = (role: ProofRole, extensionNonce: string, daemonNonce: string): string => `${role}|${extensionNonce}|${daemonNonce}`;
/** A nonce, a secret and a proof are each 32 bytes in base64url (43 characters). */
const B64URL_32 = /^[A-Za-z0-9_-]{43}$/;
export const isNonce = (v: unknown): v is string => typeof v === "string" && B64URL_32.test(v);
export const isProof = isNonce;
export const isSecret = isNonce;
/** daemon -> extension: accepted. `token` only when a pairing was just made; `tabs` is web.browser.tabs (its tab pool). */
export interface Welcome { op: "welcome"; token?: string; admin_origins: string[]; build: string; tabs: number }
/** daemon -> extension: a new extension waits for the user to accept it. */
export interface Pending { op: "pending" }
/** daemon -> extension: load the newer files that were installed. */
export interface Reload { op: "reload" }
/** extension -> daemon heartbeat, every PING_INTERVAL_MS; the daemon answers Pong. */
export interface Ping { op: "ping" }
export interface Pong { op: "pong" }

/** The control ops (B1, design 5): what the CDP gate asks of the extension's `chrome.debugger` and `chrome.tabs`. */
export const CONTROL_OPS = ["dbg.attach", "dbg.detach", "dbg.send", "tabs.list", "tabs.create", "tabs.update", "tabs.close", "tabs.reload", "tab.snapshot", "windows.get", "windows.update", "popups.allow", "popups.clear", "perms.set", "perms.get", "hook.sites", "admin.block", "control.sessions", "pass.start", "clipboard.write"] as const;
export type ControlOp = (typeof CONTROL_OPS)[number];
/** The control ops as a set, for `isControlOp`. */
const CONTROL_OP_SET: ReadonlySet<string> = new Set(CONTROL_OPS);
export const isControlOp = (op: string): op is ControlOp => CONTROL_OP_SET.has(op);
/** How long a control op may take before the daemon gives up on it (the extension's command timeout). */
export const CONTROL_TIMEOUT_MS = 10_000;
/**
 * The one control op with a timeout of its own (F5): `pass.start` waits for its asks' turns in PASS_LINE, for UI
 * Automation (UIA_TIMEOUT_MS) and for the page's load after the press.
 */
export const PASS_REQUEST_MS = 30_000;
/** The largest control answer (its UTF-8 JSON bytes, summed over its chunks). */
export const CONTROL_ANSWER_MAX_BYTES = 256 * 1024 * 1024;
/** At most this many chunked events are assembled at once on one link; a newer one drops the oldest. */
export const EVENT_ASSEMBLIES_MAX = 8;
/** The bytes held by all of one link's event assemblies together. */
export const EVENT_CHUNKS_TOTAL_MAX_BYTES = CONTROL_ANSWER_MAX_BYTES;
/** The most chunks one answer or event may have (CONTROL_ANSWER_MAX_BYTES / CHUNK_MAX_BYTES); a larger seq is refused. */
export const MAX_CHUNKS_PER_JSON = Math.ceil(CONTROL_ANSWER_MAX_BYTES / CHUNK_MAX_BYTES);
/** An incomplete chunked event is dropped after this long. */
export const EVENT_CHUNKS_TTL_MS = 30_000;

/** A tab as the extension reports it. */
export interface TabInfo {
  tabId: number; windowId: number; targetId?: string; url: string; title: string; openerTabId?: number; muted: boolean; active: boolean; attachable: boolean;
}
/**
 * Pages no extension may attach to: the browser's own, extensions', DevTools' and the Web Store's (TabInfo.attachable).
 * The daemon's tab guards use it too: a control tab that goes to one of them is unattachable.
 */
export function isAttachable(url: string | undefined): boolean {
  if (url === undefined || url === "") return true;
  let u: URL;
  try { u = new URL(url); } catch { return true; }
  if (["chrome:", "chrome-extension:", "chrome-untrusted:", "chrome-search:", "devtools:", "edge:"].includes(u.protocol)) return false;
  const host = u.hostname.toLowerCase();
  if (host === "chromewebstore.google.com") return false;
  if (host === "chrome.google.com" && (u.pathname === "/webstore" || u.pathname.startsWith("/webstore/"))) return false;
  if (host === "microsoftedge.microsoft.com" && u.pathname.startsWith("/addons")) return false;
  return true;
}

export interface WindowInfo { windowId: number; left: number; top: number; width: number; height: number; state: string; focused: boolean }
/**
 * How a dialog kind is answered while the daemon is away (design 5, 6.3 "as the policy says"): accept, dismiss, or, for a
 * prompt, accept with the page's own default text ("default" accepts the other kinds).
 */
export type DialogAnswer = "accept" | "dismiss" | "default";
/** The answer per dialog kind, as the daemon's policy has it (sent with `control.sessions`). */
export interface DialogAnswers { alert: DialogAnswer; confirm: DialogAnswer; beforeunload: DialogAnswer; prompt: DialogAnswer }
export const DIALOG_ANSWERS: readonly DialogAnswer[] = ["accept", "dismiss", "default"];
/** A control session's id: 12 lowercase hex. */
export const isControlSessionId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{12}$/.test(v);
/** The longest session label the extension keeps. */
export const SESSION_LABEL_MAX = 200;
/**
 * A control session as `control.sessions` names it: its id (the key: two clients may both name a session "default"),
 * its label for display ("<client> / <name>") and the tabs it holds.
 */
export interface ControlSession { sessionId: string; label: string; tabs: number[] }
/**
 * daemon -> extension, `admin.block` (browser.block_admin, 9.4): the origins of the daemon's admin page that the control tabs'
 * main frames and sub frames may not request (a declarativeNetRequest session rule); none removes the rule. The extension
 * works out the control tabs itself, as they join and leave. The answer: `{}`.
 */
export interface AdminBlockRequest { id: string; op: "admin.block"; origins: string[] }
/**
 * daemon -> extension, `control.sessions`: every control session and its tabs (the whole list, each time it changes),
 * and the dialog answers the extension uses when the daemon is gone for OFFLINE_DETACH_MS. The answer: `{paused}`, the
 * ids of the sessions the user paused in the popup.
 */
export interface SessionsRequest { id: string; op: "control.sessions"; sessions: ControlSession[]; answers?: DialogAnswers }

const isIpHost = (host: string): boolean => host.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host === "localhost" || host.endsWith(".localhost");

/**
 * The match patterns of the page hook for `sites`: a registrable domain (`example.com`, or an origin of one) gives
 * `*://example.com/*` and `*://*.example.com/*`; a loopback or IP origin (`http://127.0.0.1:8731`) gives its own origin
 * only. What is neither is left out. The page hook's registration and the daemon's pop-up permission (one site each) both
 * use it.
 */
export function sitePatterns(sites: string[]): string[] {
  const out = new Set<string>();
  for (const site of sites) {
    const s = site.trim().toLowerCase();
    if (s === "") continue;
    let u: URL;
    try { u = new URL(s.includes("://") ? s : `https://${s}`); } catch { continue; }
    if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    if (isIpHost(u.hostname)) { out.add(`${u.protocol}//${u.host}/*`); continue; }
    if (!u.hostname.includes(".") || u.hostname.startsWith(".")) continue;
    out.add(`*://${u.hostname}/*`);
    out.add(`*://*.${u.hostname}/*`);
  }
  return [...out];
}

/** A JavaScript dialog the page called (seen by the extension's hook). */
export interface HookDialog { type: "alert" | "confirm" | "prompt" | "beforeunload"; message: string; frameUrl: string }
/**
 * The answer of `dbg.attach`: attached and armed, or why the tab was left alone. `unanswered`: the page answered nothing
 * while it was armed and the browser did not answer either, so no dialog was confirmed (gate fix G3): checked again later.
 */
export type AttachResult = { targetId: string; armed: true } | { targetId: string; blocked: { dialog?: HookDialog; unanswered?: true } };

/**
 * An event the extension sends on its own (`op: "ev"`), by `kind`. `paused` and `resumed` name the session by its id (12
 * hex), never by its name: two clients may both name one "default"; `label` is "<client> / <name>" for display.
 */
export type ExtEvent =
  | { op: "ev"; kind: "cdp"; tabId: number; sessionId?: string; method: string; params: unknown }
  | { op: "ev"; kind: "detached"; tabId: number; reason: string }
  /**
   * `what: "updated"` is reserved: nothing sends it yet (Task 16 decides whether a tab's address or title changes are
   * reported), so no daemon code may wait for it. "created" and "removed" are sent by the extension's ControlOps.
   */
  | { op: "ev"; kind: "tab"; what: "created" | "updated" | "removed"; tab: TabInfo; via?: "tabs.onCreated" | "webNavigation"; armed?: AttachResult; armedInMs?: number }
  | { op: "ev"; kind: "nav_error"; tabId: number; frameId: number; url: string; error: string }
  /**
   * A control tab shows Chrome's HTTPS-First warning or a passable certificate warning (Task 17), told apart by the shared
   * classifier (warning-kind.ts); sent at most once per navigation of the tab, after its `nav_error`. Safe Browsing's and
   * every other warning page go as `nav_error` only. `type` is the warning's kind (`kind` is the event's own). `url` is
   * the address the tab's navigation started for (what a read's request address is to a read; the daemon passes only a
   * navigation it started), `host` the warning's host, `redirects` the hosts that navigation reached through server
   * redirects, and `title` the tab's title then.
   */
  | { op: "ev"; kind: "warning"; tabId: number; type: WarningKind; cert?: CertKind; host: string; title: string; url: string; redirects: string[] }
  // What the page hook reports. Only `tabId` and `frameUrl` come from the browser (the sender of the message; an about:blank,
  // srcdoc or data: frame is named by its site). `url`, `target`, `userGesture` and the dialog text are what the page said: a page can send
  // such a report for itself only (never for another tab), but its content is not verified.
  | { op: "ev"; kind: "hook"; tabId: number; frameUrl: string; what: "popup.blocked"; url: string; target: string; userGesture: boolean }
  | { op: "ev"; kind: "hook"; tabId: number; frameUrl: string; what: "dialog.called"; dialog: HookDialog }
  | { op: "ev"; kind: "paused"; sessionId: string; label: string }
  | { op: "ev"; kind: "resumed"; sessionId: string; label: string }
  /**
   * A download of a control tab (Task 14, design 5 7.5), tied to the tab by its own Page.downloadWillBegin (F3). `id` is the
   * browser's id of the download, the same for its `started` and its end; `sessionId` the session the tab was listed in
   * when the download began (its folder is that session's; absent for a tab no list named yet); `name` the file's name;
   * `path` the absolute path of the finished file (`done`); `error` the browser's reason (`failed`). A download no
   * control tab began is never sent.
   */
  | { op: "ev"; kind: "download"; tabId: number; id: string; sessionId?: string; state: DownloadState; url: string; name: string; mime?: string; size?: number; path?: string; error?: string };
/** Where a control tab's download is (ExtEvent kind `download`). */
export type DownloadState = "started" | "done" | "failed";
export const DOWNLOAD_STATES: readonly DownloadState[] = ["started", "done", "failed"];
/**
 * A large answer or event is sent as chunk frames first (the UTF-8 JSON in pieces of CHUNK_MAX_BYTES, base64), then the
 * answer with `result: { json_chunks }`, or the event as `{ op: "ev", eid, json_chunks }`. The chunks of an answer are
 * `{ id, op: "chunk", seq, data }`; those of an event are `{ eid, op: "ev_chunk", seq, data }` and hold the event
 * without its `op` and `eid`.
 */
export interface JsonChunked { json_chunks: number }
/** The marker frame of a chunked event. */
export type ChunkedEvent = { op: "ev"; eid: string } & JsonChunked;
/**
 * extension -> daemon, events that came together (FC-08: a page logging thousands of times a second): each item is an
 * event without its `op`, in the order they came. The extension sends what is queued before any other frame, so an
 * answer never overtakes an event that came before it. At most EVENT_BATCH_MAX_BYTES of JSON per frame.
 */
export interface EventBatch { op: "evs"; list: unknown[] }
export const EVENT_BATCH_MAX_BYTES = 512 * 1024;
/** The most events one batch frame may hold. */
export const EVENT_BATCH_MAX_ITEMS = 5000;
/** extension -> daemon, one piece of a large event. */
export interface EventChunk { eid: string; op: "ev_chunk"; seq: number; data: string }

/** The request ops the daemon sends. */
export type RequestOp = "read" | "open" | "status" | ControlOp;
/**
 * daemon -> extension: what to read (design 3 RenderRequest's fields that cross the wire). `exclude` is
 * web.browser.exclude: the read's tab must not go to these hosts (or their subdomains), not even through a redirect.
 */
export interface ReadReq {
  url: string;
  wait?: { until: "load" | "domcontentloaded" | "networkidle"; extra_ms?: number };
  timeout_ms: number;
  max_bytes: number;
  exclude: string[];
  /** Epoch ms by which the browser step must end (the read budget's end); the extension stops 2 s before. Absent from an older daemon. */
  deadline_ms?: number;
  /**
   * Whether the extension may pass Chrome's HTTPS-First or certificate warning with the daemon's UI Automation (which
   * takes the focus for a moment): "skip" leaves the page to the dedicated window (read.ts warningPassFor). Absent: allow.
   */
  warning_pass?: WarningPassChoice;
}
/** ReadReq.warning_pass. */
export type WarningPassChoice = "allow" | "skip";
/** daemon -> extension: read a page in a work tab. */
export interface ReadRequest { id: string; op: "read"; req: ReadReq }
/** daemon -> extension: open `url` in a focused tab of the user's own window. */
export interface OpenRequest { id: string; op: "open"; url: string }
/** daemon -> extension: stop request `target`. */
export interface Cancel { id: string; op: "cancel"; target: string }
/**
 * extension -> daemon, during read `id` (its request id): pass the warning `kind` its work tab shows (W6 Task 20). The tab
 * is the active tab of the work window, titled `title`; `host` is the warning's. `redirects`: the hosts the read's main
 * navigation reached through server redirects (the warning's host must be the request's or one of them). `wait_ms`: how
 * long the extension waits for the answer. The daemon passes it with UI Automation (Windows) at most once per read and
 * answers AssistDone; any other assist is refused (ok false).
 */
export interface Assist {
  id: string; op: "assist"; kind: WarningKind; title: string; host: string; redirects: string[]; wait_ms: number;
  /** The pass's nonce, which the work window's first tab shows in its title (workWindowTitle). */
  nonce: string;
  /** The second ask of the same pass: HTTPS-First's dialog did not come back, and the extension loaded its tab again. */
  retry?: true;
  /**
   * HTTPS-First's first ask: only prove the work window by its marker tab (the answer is NO_DIALOG with its handle);
   * nothing is selected or pressed. The extension then loads the read's tab again there, active, and asks with retry.
   */
  prove?: true;
}
/**
 * extension -> daemon, when a read's warning pass ended: how many times a tab that was not the pass's own became the work
 * window's active tab during it (a popup, another read's tab) and the extension put the pass's tab back. For the log.
 */
export interface AssistNote { id: string; op: "assist_note"; put_back: number; /** The page loaded when the extension loaded its warning again: nothing was pressed. */ loaded?: true }
/** A note's put_back above this is not believed. */
export const PUT_BACK_MAX = 10_000;
/** The assist_done `why` when the work window was proven and the read's tab selected, but Chrome showed no HTTPS-First dialog in it. */
export const NO_DIALOG = "no_dialog";
/** The assist_done `why` when UI Automation found Chrome's Safe Browsing warning: the read ends there, final (never passed). */
export const DANGER = "danger";
/**
 * daemon -> extension: whether the warning was passed; `why` when it was not. `pressed`: not seen passed, but the
 * warning's button was pressed (it may take effect late: the extension waits for the page a little).
 */
export interface AssistDone { id: string; op: "assist_done"; ok: boolean; why?: string; pressed?: true }
/** Why a warning was not passed (the daemon's own causes come as it says them: "only on Windows", ...). */
export const PASS_WHY = {
  again: "a warning showed again after the pass, and a read passes one warning at most",
  noTime: "not enough of the read's time was left to pass it",
  noAnswer: "the daemon did not answer in time",
  noLink: "the link to the daemon closed",
  noLoad: "the page did not load after the warning was passed",
  otherSite: "the warning was for another site than the one being read",
  noMarker: "the pass window's first tab, which marks the window for the pass, did not take the pass's mark",
  noReturn: "the warning did not show again when the page was loaded again for the pass",
  noPark: "the read's tab could not wait at about:blank for its pass",
  noPassWindow: "the browser did not make the pass's own window, or did not move the read's tab into it",
  leftToWindow: "left to the dedicated window (the site is not a signed-in one)",
  noDialog: "Chrome did not show its HTTPS-First dialog in the work window, also after the page was loaded again",
} as const;
/** The next step when a warning was not passed. */
export const PASS_ADVICE = "open the address once in your own browser and pass the warning there (Chrome then remembers it for the site), then read again";
/** PASS_ADVICE as the next step of a control tab's warning that was not passed (the agent calls again, it does not read). */
export const CONTROL_PASS_ADVICE = "Ask the user to open the address once in their own browser and pass the warning there (Chrome then remembers it for the site), then call again.";
/** The warning kinds an assist may ask for. */
export const ASSIST_KINDS: readonly WarningKind[] = ["https_first", "certificate"];

/**
 * daemon -> extension, `pass.start {tabId, kind, host}` (Task 17, RB2): pass the warning a control tab reported (`ev
 * warning`) with W6's pass flow; the extension's asks refer to this request, so the hub's assist checks apply. The
 * answer: `{passed: true}`, or `{passed: false, why, pressed?}`.
 */
export type PassStartAnswer = { passed: true } | { passed: false; why: string; pressed?: true; /** The extension does not pass control tabs' warnings (CONTROL_PASS_ENABLED false, as before 17b): the daemon need not ask again. */ off?: true };

/** extension -> daemon: one piece of a file, sent before the answer that names it. `data` is base64. */
export interface Chunk { id: string; op: "chunk"; seq: number; data: string }
/** extension -> daemon: the answer to request `id`. */
export type Answer =
  | { id: string; ok: true; result: unknown }
  | { id: string; ok: false; error: { cause: string; message: string; /** The read's stage timings so far (a StageTiming[]). */ stages?: unknown; /** The failure is final for the whole read (FailureExtra.final). */ final?: true } };
/** A read answer's file, before its chunks are put together. */
export interface FileHeader { name: string; mime: string; size: number; chunks: number }
/**
 * A read answer whose HTML would make its frame too large (over INLINE_ANSWER_MAX_BYTES) says `html_chunks` instead of
 * `html`, and each frame `html_chunks` instead of `html`: the UTF-8 bytes of the page's HTML, then of each frame's in
 * order, came first as chunk frames, in one run of seq numbers.
 */
export interface HtmlChunks { html_chunks: number; frames?: { url: string; html_chunks: number }[] }
/** The largest read answer (in UTF-8 bytes of its JSON) that carries its HTML inline. */
export const INLINE_ANSWER_MAX_BYTES = CHUNK_MAX_BYTES;

/** Whether `host` is one of `exclude` (web.browser.exclude) or a subdomain of one. */
export function isExcludedHost(host: string, exclude: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.+$/, "");
  return exclude.some((entry) => {
    const e = entry.toLowerCase().replace(/\.+$/, "");
    return e !== "" && (h === e || h.endsWith(`.${e}`));
  });
}
