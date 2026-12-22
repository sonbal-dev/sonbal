// Page opening (B2, design 5 6.9): a navigation of Sonbal's own in a session tab, waited for until the page loads, with one
// deadline from end to end (a slow server counts).
// - A PDF address is not opened (S14): the main frame's response is stopped before the PDF viewer comes up (a frame the
//   extension's debugger may not attach to), and the tab stays on its page. The stop is a Fetch owner of the tab
//   (fetch-mux.ts, P8), on only for the navigation, so the clients' own Fetch patterns stay as they are.
// - A bot check is waited for (never clicked) up to CHALLENGE_WAIT_MS; one still there is the user's to pass (needs_user).
// - An address that is a file is told by the tab's own Page.downloadWillBegin (P9, F3), and its file is waited for through
//   the caller's `waitDownload` (Task 14 supplies it).
import { SonbalError } from "../../core/types.js";
import { isBotCheckText } from "../bot-check.js";
import { CdpError } from "./cdp.js";
import type { FetchPattern, PausedRequest } from "./fetch-mux.js";
import type { RunningCall } from "./queue.js";
import type { ControlSession } from "./session.js";
import { captureTab, type ShotResult } from "./shot.js";
import type { ToolSession } from "./tool-session.js";
import { CommandTimeoutError, type DownloadDone } from "./types.js";

/** The PDF stop's name among the tab's Fetch owners (each navigation's stop adds "#<n>": one owner per navigation). */
export const PDF_STOP_OWNER = "pdf-stop";
/** Documents at the response stage: the main frame's Content-Type is known there, before anything is shown. */
export const PDF_STOP_PATTERN: FetchPattern = { urlPattern: "*", resourceType: "Document", requestStage: "Response" };
/** What the answer says of a PDF address. */
export const PDF_ADVICE = "PDF pages are not driven: read it with read_url, or fetch it with sonbal.fetchFile in browser_run";
/** A bot check is waited for this long at most (6.9), within the navigation's deadline. */
export const CHALLENGE_WAIT_MS = 30_000;
/** A bot check is looked at again this often while it is waited for. */
export const CHALLENGE_PROBE_MS = 1_000;
/** The call's step while a bot check is waited for. */
export const CHALLENGE_STEP = "waiting for the bot check to clear (up to 30 s)";
/** A page that is read in and shows this much text is given over after this long, though its load event has not come (a map's
 * tiles, a slow ad: one request that hangs holds the event back for good). */
export const LOAD_PATIENCE_MS = 10_000;
const USABLE_TEXT = 200;
/** After net::ERR_ABORTED, a download of the tab that begins within this long makes the address a file. */
export const FILE_WAIT_MS = 2_000;
/** What the answer says of an address that was a file. */
export const FILE_NOTE = "the address was a file, not a page";
/** The next step of a bot check that did not clear. */
export const needsUserStep = (tab: number): string => `the user passes the check in the browser (browser_tabs show ${tab}), then call again`;

/** The longest a wait sleeps before it looks again (an event wakes it sooner). */
const SLICE_MS = 250;
/** A probe of the page (title, text) gets this long at most. */
const PROBE_TIMEOUT_MS = 5_000;
/** How much of the page's text the bot-check test reads (it reads the first 2500 characters, and the length). */
const PROBE_TEXT = 2_500;

/** The outcome of navigateTab. Each kind carries the words its answer gives (`advice`, `note`, `next_step`). */
export type NavigateOutcome =
  | { kind: "page"; url: string; title: string; status: number; challenge: "none" | "waited"; still_loading?: true }
  | { kind: "file"; download: DownloadDone; note: string }
  | { kind: "pdf"; url: string; advice: string }
  | { kind: "needs_user"; url: string; shot?: ShotResult; shot_note?: string; next_step: string };

/** Whether a response's headers say it is a PDF (Content-Type application/pdf, in any case, with or without parameters). */
export function isPdfResponse(headers: { name: string; value: string }[] | undefined): boolean {
  const type = headers?.find((h) => h.name.toLowerCase() === "content-type")?.value;
  return type !== undefined && type.split(";")[0]!.trim().toLowerCase() === "application/pdf";
}

/** The PDF stop of one navigation: what it stopped, the main frame's last response status, and its removal. */
export interface PdfStop {
  /** The address of the PDF it stopped, once it has. */
  stopped(): string | undefined;
  /** The status of the main frame's last response it saw and let through. */
  status(): number | undefined;
  remove(): Promise<void>;
}

interface StopState { stopped?: string }
/** The live PDF stops of each session's tabs: a PDF one of them stops is the stop of every navigation in the tab. */
const liveStops = new WeakMap<ControlSession, Map<number, Set<StopState>>>();
let stopSeq = 0;

/**
 * Turns a PDF stop on in the tab (it resolves once the browser holds the pattern). A main-frame response that is a PDF gets
 * Fetch.failRequest Aborted; every other response is passed on (a client's pattern may want it, else it is continued). A
 * PDF in a frame of the page is the page's own and is let through. `mainFrame` undefined (not known): a PDF in any frame
 * of the tab is stopped, and the log says so.
 */
export async function pdfStop(session: ControlSession, tab: number, mainFrame: string | undefined): Promise<PdfStop> {
  const state: StopState = {};
  let status: number | undefined;
  let byTab = liveStops.get(session);
  if (!byTab) { byTab = new Map(); liveStops.set(session, byTab); }
  let peers = byTab.get(tab);
  if (!peers) { peers = new Set(); byTab.set(tab, peers); }
  const all = peers;
  if (mainFrame === undefined) session.log.warn(`browser session ${session.id}: the main frame of tab ${tab} is not known: a PDF in any of its frames is stopped`);
  const off = await session.fetch.register(tab, `${PDF_STOP_OWNER}#${++stopSeq}`, {
    patterns: [PDF_STOP_PATTERN],
    onPaused: (p: PausedRequest) => {
      if (mainFrame !== undefined && p.frameId !== mainFrame) return "pass";
      if (isPdfResponse(p.headers)) {
        // The navigations under way in the tab all ended in this PDF (only one of them answers the browser).
        for (const s of all) s.stopped = p.url;
        state.stopped = p.url;
        return { method: "Fetch.failRequest", params: { errorReason: "Aborted" } };
      }
      if (p.status !== undefined) status = p.status;
      return "pass";
    },
  });
  all.add(state);
  return {
    stopped: () => state.stopped,
    status: () => status,
    remove: async () => {
      all.delete(state);
      if (all.size === 0 && byTab.get(tab) === all) byTab.delete(tab);
      await off();
    },
  };
}

/**
 * The tab's main frame id: its target's id when the session knows it, else the root of Page.getFrameTree; undefined when
 * neither tells.
 */
async function mainFrameOf(s: ControlSession, tab: number): Promise<string | undefined> {
  const known = s.ownedTabs().find((t) => t.tabId === tab)?.targetId;
  if (known !== undefined && known !== "") return known;
  try {
    const r = await s.command(tab, "Page.getFrameTree", {}, { timeoutMs: PROBE_TIMEOUT_MS }) as { frameTree?: { frame?: { id?: unknown } } } | undefined;
    const id = r?.frameTree?.frame?.id;
    return typeof id === "string" && id !== "" ? id : undefined;
  } catch {
    return undefined;
  }
}

/** What the navigation heard of the tab's root session (every event once, in order). */
class Heard {
  private seq = 0;
  /** Root frame commits: their loader and when they came. */
  readonly commits: { loaderId: string | undefined; at: number }[] = [];
  readonly loads: number[] = [];
  readonly lifecycleLoads = new Set<string>();
  readonly downloads: { frameId: string | undefined; at: number }[] = [];
  private wake: (() => void) | undefined;

  hear(method: string, p: Record<string, unknown>): void {
    const at = ++this.seq;
    const frame = typeof p.frame === "object" && p.frame !== null ? p.frame as Record<string, unknown> : undefined;
    if (method === "Page.frameNavigated" && frame && frame.parentId === undefined) this.commits.push({ loaderId: typeof frame.loaderId === "string" ? frame.loaderId : undefined, at });
    else if (method === "Page.loadEventFired") this.loads.push(at);
    else if (method === "Page.lifecycleEvent" && p.name === "load" && typeof p.loaderId === "string") this.lifecycleLoads.add(p.loaderId);
    else if (method === "Page.downloadWillBegin") this.downloads.push({ frameId: typeof p.frameId === "string" ? p.frameId : undefined, at });
    const w = this.wake;
    this.wake = undefined;
    w?.();
  }

  /** Resolves at the next event. */
  next(): Promise<void> { return new Promise((resolve) => { this.wake = resolve; }); }

  /** The page of `loaderId` committed and loaded (a load event after its commit, or its own lifecycle load). */
  loaded(loaderId: string): boolean {
    if (this.lifecycleLoads.has(loaderId)) return true;
    const commit = this.commits.find((c) => c.loaderId === loaderId);
    return commit !== undefined && this.loads.some((l) => l > commit.at);
  }

  committed(loaderId: string): boolean { return this.commits.some((c) => c.loaderId === loaderId); }

  /** The tab's last root commit has not loaded yet (a page a bot check sent the tab on to). */
  loadPending(): boolean {
    const c = this.commits.at(-1);
    if (!c) return false;
    if (c.loaderId !== undefined && this.lifecycleLoads.has(c.loaderId)) return false;
    return !this.loads.some((l) => l > c.at);
  }

  /** A download of the main frame (or of any frame, when the main frame is not known) began. */
  downloaded(mainFrame: string | undefined): boolean {
    return this.downloads.some((d) => mainFrame === undefined || d.frameId === undefined || d.frameId === mainFrame);
  }
}

const WATCHED = ["Page.frameNavigated", "Page.loadEventFired", "Page.lifecycleEvent", "Page.downloadWillBegin"] as const;

interface Probe { title: string; url: string; text: string; length: number; ready: boolean }
const PROBE_EXPRESSION = `(() => { const t = (document.body && document.body.innerText) || ""; return { title: document.title, url: location.href, text: t.slice(0, ${PROBE_TEXT}), length: t.length, ready: document.readyState !== "loading" }; })()`;

/**
 * A failure of one of Sonbal's own commands that is the answer, as a SonbalError: anything with a cause (a dialog blocking
 * the tab, a guard's refusal, the link down), whether the session's stages gave it as a CdpError or a SonbalError. A
 * failure without a cause (the browser's own "context destroyed": the page is changing) and a command that ran out of its
 * own bound (the page is busy) are not: undefined.
 */
function decisive(e: unknown): SonbalError | undefined {
  if (e instanceof CommandTimeoutError) return undefined;
  if (e instanceof SonbalError) return e;
  if (e instanceof CdpError && e.data?.cause !== undefined) return new SonbalError(e.data.cause, e.message);
  return undefined;
}

/** The page's title, address and the start of its text; undefined when the page does not answer (it is changing). */
async function probe(s: ControlSession, tab: number, ms: number): Promise<Probe | undefined> {
  try {
    const r = await s.command(tab, "Runtime.evaluate", { expression: PROBE_EXPRESSION, returnByValue: true }, { timeoutMs: Math.max(1, ms) }) as
      { result?: { value?: Record<string, unknown> }; exceptionDetails?: unknown } | undefined;
    const v = r?.result?.value;
    if (r?.exceptionDetails !== undefined || typeof v !== "object" || v === null) return undefined;
    const text = typeof v.text === "string" ? v.text : "";
    return { title: typeof v.title === "string" ? v.title : "", url: typeof v.url === "string" ? v.url : "", text, length: typeof v.length === "number" ? v.length : text.length, ready: v.ready === true };
  } catch (e) {
    // A dialog, a guard's refusal or the link going down is the answer; only a page that is changing (or busy) is asked again.
    const answer = decisive(e);
    if (answer) throw answer;
    return undefined;
  }
}

const isBotCheck = (p: Probe): boolean => isBotCheckText(p.text, p.title, p.url, p.length);

/** Whether the tab shows a bot check now, asked for at most `ms`. */
export async function showsBotCheck(s: ControlSession, tab: number, ms: number): Promise<boolean> {
  const p = await probe(s, tab, ms).catch(() => undefined);
  return p !== undefined && isBotCheck(p);
}
const seconds = (ms: number): number => Math.max(1, Math.round(ms / 1000));

export interface NavigateOptions {
  /** Epoch ms: the whole navigation (the server's answer, the load, a bot-check wait) ends by then. */
  deadline: number;
  /** false: a bot check is the user's at once (no wait). Default true. */
  waitForChallenge?: boolean;
  /** The running call: its steps get the bot-check wait, and its abort stops the wait. */
  running?: RunningCall;
  /** Called once, when a bot check is first seen on the page (the quiet-mode comparison starts then, beside the wait). */
  onBotCheck?: (url: string) => void;
  /** Waits for the download the tab began (Task 14), until the deadline or the running call's abort; without it a file address is bad_request. */
  waitDownload?: (tab: number, o: { since: number; deadline: number; signal?: AbortSignal }) => Promise<DownloadDone>;
}

/**
 * Navigates a session tab to `url` with Sonbal's own Page.navigate (ControlSession.command: the guards and the page-route
 * rules apply) and waits for its load until `o.deadline`. The PDF stop is on for the navigation and removed after it,
 * whatever its end. A load that does not come by the deadline is `unreachable`.
 */
export async function navigateTab(ts: ToolSession, tab: number, url: string, o: NavigateOptions): Promise<NavigateOutcome> {
  const s = ts.session;
  const clock = s.clock;
  const start = clock.now();
  if (!s.owns(tab)) throw new SonbalError("tab_not_owned", `tab ${tab} is not held by the browser session "${s.label}"`);
  // A tab its guards refuse (a pause, a warning page, a blocked file) gets no pattern either.
  const refused = s.guardError(tab);
  if (refused) throw refused;
  // Quiet mode (B4): an address on a quiet site makes the tab quiet before the page loads (the engines stop, Runtime is disabled).
  await ts.quiet.beforeNavigate(tab, url);
  const signals = [o.running?.signal, s.endSignal].filter((x): x is AbortSignal => x !== undefined);
  const checkAbort = (): void => { for (const sig of signals) sig.throwIfAborted(); };
  const late = (): SonbalError => new SonbalError("unreachable", `tab ${tab} did not finish loading ${url} within ${seconds(o.deadline - start)} s`, {
    next_steps: ["Check the tab (browser_tabs status), then call again with a longer time limit if the site is slow."],
  });
  const left = (): number => o.deadline - clock.now();

  const main = await mainFrameOf(s, tab);
  const heard = new Heard();
  const unlisten = s.listen(tab, WATCHED, (method, params, child) => { if (child === undefined) heard.hear(method, params); });
  /** Waits until `done` holds or `until` (epoch ms) passes; whether it holds. */
  const waitFor = async (done: () => boolean, until: number): Promise<boolean> => {
    for (;;) {
      if (done()) return true;
      checkAbort();
      const ms = until - clock.now();
      if (ms <= 0) return false;
      await Promise.race([heard.next(), clock.sleep(Math.min(SLICE_MS, ms))]);
    }
  };
  const asFile = async (): Promise<NavigateOutcome> => {
    if (!o.waitDownload) {
      throw new SonbalError("bad_request", "the address is a file", { next_steps: ["Fetch it with sonbal.fetchFile in browser_run, or read it with read_url."] });
    }
    return { kind: "file", download: await o.waitDownload(tab, { since: start, deadline: o.deadline, ...(o.running ? { signal: o.running.signal } : {}) }), note: FILE_NOTE };
  };

  let stop: PdfStop | undefined;
  try {
    stop = await pdfStop(s, tab, main);
    const pdf = (): NavigateOutcome | undefined => {
      const at = stop!.stopped();
      return at === undefined ? undefined : { kind: "pdf", url: at, advice: PDF_ADVICE };
    };
    let r: { errorText?: unknown; loaderId?: unknown } | undefined;
    try {
      r = (await s.command(tab, "Page.navigate", { url }, { timeoutMs: Math.max(1, left()) })) as typeof r;
    } catch (e) {
      // A browser that reports the stopped navigation as a failure of the command: the stop is the answer.
      const stopped = pdf();
      if (stopped) return stopped;
      if (e instanceof CommandTimeoutError && left() <= 0) throw late();
      throw decisive(e) ?? e;
    }
    const stopped = pdf();
    if (stopped) return stopped;

    if (typeof r?.errorText === "string" && r.errorText !== "") {
      // A file: the navigation is aborted and the tab's download begins (P9: its own Page.downloadWillBegin).
      if (r.errorText.includes("ERR_ABORTED") && await waitFor(() => heard.downloaded(main), Math.min(clock.now() + FILE_WAIT_MS, o.deadline))) return await asFile();
      throw new SonbalError("bad_request", `the page did not open: ${r.errorText}`, { next_steps: ["Check the address, then call again."] });
    }

    let stillLoading = false;
    const loaderId = typeof r?.loaderId === "string" && r.loaderId !== "" ? r.loaderId : undefined;
    // No loader: a navigation within the document (an anchor), which has no load of its own.
    if (loaderId !== undefined) {
      const fileInstead = (): boolean => !heard.committed(loaderId) && heard.downloaded(main);
      const ended = (): boolean => heard.loaded(loaderId) || fileInstead() || stop!.stopped() !== undefined;
      // The last look comes a little before the deadline, so a short time limit gets the page too.
      const patience = Math.min(clock.now() + LOAD_PATIENCE_MS, o.deadline - Math.min(1_000, left() / 4));
      if (!await waitFor(ended, patience)) {
        const p = heard.committed(loaderId) ? await probe(s, tab, Math.min(PROBE_TIMEOUT_MS, Math.max(1, left()))) : undefined;
        if (!ended() && p?.ready === true && p.length >= USABLE_TEXT) stillLoading = true;
        else if (!await waitFor(ended, o.deadline)) throw late();
      }
      const after = pdf();
      if (after) return after;
      if (!stillLoading && !heard.loaded(loaderId) && fileInstead()) return await asFile();
    }

    // The bot check (6.9): waited for, never clicked.
    let page = await probe(s, tab, Math.min(PROBE_TIMEOUT_MS, left()));
    let challenge: "none" | "waited" = "none";
    if (page && isBotCheck(page)) {
      o.onBotCheck?.(page.url || url);
      if (o.waitForChallenge !== false) {
        o.running?.step(CHALLENGE_STEP);
        const until = Math.min(clock.now() + CHALLENGE_WAIT_MS, o.deadline);
        while (clock.now() < until) {
          checkAbort();
          await clock.sleep(Math.min(CHALLENGE_PROBE_MS, until - clock.now()));
          // The check sent the tab on to a PDF: stopped like any other.
          const stoppedNow = pdf();
          if (stoppedNow) return stoppedNow;
          const now = await probe(s, tab, Math.min(PROBE_TIMEOUT_MS, Math.max(1, until - clock.now())));
          if (!now) continue;
          page = now;
          if (!isBotCheck(now)) { challenge = "waited"; break; }
        }
      }
      if (challenge === "waited" && heard.loadPending()) {
        // The check sent the tab on to another page: that page's load is waited for too, within the same deadline.
        if (!await waitFor(() => !heard.loadPending() || stop!.stopped() !== undefined, o.deadline)) throw late();
        const after = pdf();
        if (after) return after;
        page = (await probe(s, tab, Math.min(PROBE_TIMEOUT_MS, left()))) ?? page;
      }
      if (isBotCheck(page)) {
        try {
          return { kind: "needs_user", url: page.url || url, shot: await captureTab(ts, tab, {}), next_step: needsUserStep(tab) };
        } catch (e) {
          // The user's step is the answer still; a capture that failed for a dialog or a guard is not.
          const answer = decisive(e);
          if (answer && answer.cause !== "unreachable" && answer.cause !== "engine_failed") throw answer;
          return { kind: "needs_user", url: page.url || url, shot_note: `the screenshot failed: ${e instanceof Error ? e.message : String(e)}`, next_step: needsUserStep(tab) };
        }
      }
    }
    const info = s.owned().find((t) => t.tabId === tab);
    return {
      kind: "page", url: page?.url || info?.url || url, title: page ? page.title : info?.title ?? "", status: stop.status() ?? 0, challenge, ...(stillLoading ? { still_loading: true as const } : {}),
    };
  } finally {
    unlisten();
    await stop?.remove().catch((e: unknown) => s.log.warn(`browser session ${s.id}: taking the PDF stop off tab ${tab} failed: ${e instanceof Error ? e.message : String(e)}`));
  }
}
