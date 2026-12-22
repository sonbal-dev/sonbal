// The per-session event log (B1, design 5 6.6): what happened in the browser around a session's calls, kept in memory
// (the last EVENT_LOG_MAX), and its condensed form that every control tool result carries as `browser_events`.
import type { Config } from "../../core/config.js";
import type { Clock } from "../../core/types.js";
import { HSTS_UNCHECKED_HINT } from "../browser/cert-pass.js";
import { thinningHint } from "./event-thinning.js";

/** A file a page can hand over that runs when opened (an installer, a script). */
const PROGRAM_FILE = /\.(exe|msi|msix|appx|bat|cmd|com|scr|ps1|vbs|js|jse|wsf|hta|jar|dll|apk|dmg|pkg)$/i;
const PROGRAM_NOTE = "a program file (the page may have started this download itself): Sonbal never runs it; check it before anyone opens it, or delete it";

/** The log keeps this many events per session; the oldest go first. */
export const EVENT_LOG_MAX = 2000;

export type ControlEventKind =
  | "target.created" | "target.closed" | "navigation" | "dialog.opened" | "dialog.closed" | "dialog.loop" | "popup.blocked"
  | "tab.blocked" | "tab.taken" | "debugger.canceled" | "target.unattachable"
  // A session tab's download (7.5): begun, its file moved into Sonbal's file folder, or failed (in the browser, or the move).
  | "download.started" | "download.done" | "download.failed"
  | "interstitial" | "http_warning_passed" | "certificate_warning_passed" | "warning.not_passed" | "auth.cancelled" | "engine.restarted"
  // What the emulation and the tab checks report (session.report).
  | "cookies.cleared" | "window.minimized_untouched" | "tab.replaced" | "tab.gone"
  // The dedicated window launched visible for a session (J7: it comes up in front of the user's windows, without focus),
  // or launched and sent behind them at once (Task 26: front false, sent_behind true; moved but not verified: front "unknown").
  | "window.launched"
  // browser_tabs show: the AI brought a tab's window forward (a J7 moment it asked for).
  | "window.shown"
  // The tab guards (Task 16): a frame on a blocked local file (J15), and the user's pause of the session in the popup.
  | "local_file_blocked" | "admin_blocked" | "session.paused" | "session.resumed"
  // A call that answered needs_decision and then failed, with nobody waiting for it (queue.ts, F30).
  | "call.failed"
  // A secret the gate typed into a tab's focused field (B3): the names and the origin, never a value.
  | "secret.entered"
  // The sign-in flow (B3): each state it reaches (`detail`), and an account picked in Chrome's saved-account list (never the account).
  | "login.state" | "autofill.picked"
  // B4: mouse or keys sent to a tab (a count, never the text), a tab brought to the front, and the quiet mode switched on.
  // A press the user's context filter held back (design 2026-12-22): why, and the approval that lets it through.
  | "press.held"
  | "input.sent" | "tab.activated" | "quiet.entered"
  // An engine did not hear all of a page's chatty events (event-thinning.ts): the counts held back, by method.
  | "engine.events_thinned";

export interface ControlEvent { seq: number; t: number; kind: ControlEventKind; tab?: number; [field: string]: unknown }

const DEPTH_MAX = 8;

/** A copy of `v` with every string in it (nested arrays and objects too) redacted. */
function scrub(v: unknown, redact: (s: string) => string, depth: number): unknown {
  if (typeof v === "string") return redact(v);
  if (typeof v === "number") { const m = redact(String(v)); return m === String(v) ? v : m; }
  if (v === null || typeof v !== "object") return typeof v === "function" || typeof v === "symbol" || typeof v === "bigint" ? String(v) : v;
  if (depth >= DEPTH_MAX) return "(too deep)";
  if (Array.isArray(v)) return v.map((x) => scrub(x, redact, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) out[redact(k)] = scrub(x, redact, depth + 1);
  return out;
}

export class EventLog {
  private events: ControlEvent[] = [];
  private seq = 0;

  constructor(private readonly redact: (s: string) => string, private readonly clock: Clock) {}

  /** Adds an event: every string in `fields` is redacted, and `seq`, `t`, `kind` and `tab` are the log's own. */
  add(kind: ControlEventKind, tab: number | undefined, fields: Record<string, unknown>): ControlEvent {
    const copy = scrub(fields, this.redact, 0) as Record<string, unknown>;
    const e: ControlEvent = { ...copy, seq: ++this.seq, t: this.clock.now(), kind };
    if (tab !== undefined) e.tab = tab; else delete e.tab;
    this.events.push(e);
    if (this.events.length > EVENT_LOG_MAX) this.events.splice(0, this.events.length - EVENT_LOG_MAX);
    return e;
  }

  /** The events after `seq`, oldest first (those the log no longer holds are gone). */
  since(seq: number): ControlEvent[] {
    let lo = 0;
    let hi = this.events.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.events[mid]!.seq > seq) hi = mid; else lo = mid + 1; }
    return this.events.slice(lo).map((e) => ({ ...e }));
  }

  /** The seq of the newest event (0 before the first). */
  get last(): number { return this.seq; }
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const tabName = (n: number | undefined): string | undefined => (n === undefined ? undefined : `tab ${n}`);
/** The field a generic event leads with, in this order. */
const PRIMARY = ["url", "detail", "by", "dialog", "cause", "count", "windowId"] as const;
/**
 * A certificate pass's note. Another tab of the same host and port may reuse the passed tab's TLS connection (B1 Task 21
 * field note): no CDP command closes a socket, so B2 keeps it and says so.
 */
const CERT_NOTE = "the connection was not verified; other tabs of this host may reuse this unverified connection";

/** The fields of an event other than the log's own. */
function fieldsOf(e: ControlEvent): Record<string, unknown> {
  const { seq: _s, t: _t, kind: _k, tab: _tab, ...rest } = e;
  return rest;
}

function generic(e: ControlEvent): Record<string, unknown> {
  const rest = fieldsOf(e);
  const key = PRIMARY.find((k) => rest[k] !== undefined);
  let lead: unknown = true;
  if (key) { lead = rest[key]; delete rest[key]; }
  return { [e.kind]: lead, ...rest, ...(e.tab !== undefined ? { tab: e.tab } : {}) };
}

/**
 * The events in the shapes of design 6.6 for a tool result: a new window, a blocked pop-up, a dialog with how it was
 * answered, the two warning passes, a finished download (`{download: <name>, path, size, tab}`), and for the rest
 * `{<kind>: <url or detail>, tab}`.
 */
export function condense(events: ControlEvent[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  // Open dialogs per tab, in the order they opened: a close answers the oldest.
  const unanswered = new Map<number | undefined, Record<string, unknown>[]>();
  const thinned = new Map<string, Record<string, unknown>>();
  for (const e of events) {
    const f = fieldsOf(e);
    switch (e.kind) {
      case "target.created": {
        const opener = tabName(typeof f.opener === "number" ? f.opener : undefined);
        out.push({ new_window: str(f.url) ?? "", ...(opener ? { opened_by: opener } : {}), ...(e.tab !== undefined ? { tab: e.tab } : {}) });
        break;
      }
      case "popup.blocked": {
        const inTab = tabName(e.tab);
        out.push({ popup_blocked: str(f.url) ?? "", ...(inTab ? { in: inTab } : {}), user_gesture: f.userGesture === true });
        break;
      }
      case "dialog.opened": {
        const d: Record<string, unknown> = { dialog: str(f.dialog) ?? "dialog", message: str(f.message) ?? "", ...(e.tab !== undefined ? { tab: e.tab } : {}) };
        out.push(d);
        unanswered.set(e.tab, [...(unanswered.get(e.tab) ?? []), d]);
        break;
      }
      case "dialog.closed": {
        const open = unanswered.get(e.tab);
        const answered = str(f.answered);
        if (open?.length && answered !== undefined) { open.shift()!.answered = answered; break; }
        out.push({ dialog_closed: str(f.dialog) ?? "dialog", ...(e.tab !== undefined ? { tab: e.tab } : {}), ...(answered !== undefined ? { answered } : {}) });
        break;
      }
      case "window.launched":
        out.push({ window_launched: str(f.window) ?? "", front: f.front === "unknown" ? "unknown" : f.front === true, ...(f.sent_behind === true ? { sent_behind: true } : {}) });
        break;
      case "window.shown":
        out.push({ window_shown: e.tab ?? "", front: f.front === true });
        break;
      case "http_warning_passed":
        out.push({ http_warning_passed: str(f.host) ?? "", ...(e.tab !== undefined ? { tab: e.tab } : {}), front: f.front === true });
        break;
      case "download.done":
        out.push({
          download: str(f.name) ?? "", path: str(f.path) ?? "", size: typeof f.size === "number" ? f.size : 0, ...(e.tab !== undefined ? { tab: e.tab } : {}),
          ...(PROGRAM_FILE.test(str(f.name) ?? "") ? { program: true, note: PROGRAM_NOTE } : {}),
        });
        break;
      case "press.held":
        // An engine tries a press again until its time is up: the same notice once.
        if (out.some((x) => x.press_held === e.message && x.tab === e.tab)) break;
        out.push({ press_held: str(e.message) ?? "", ...(e.tab !== undefined ? { tab: e.tab } : {}) });
        break;
      case "certificate_warning_passed":
        out.push({ certificate_warning_passed: str(f.host) ?? "", cert: str(f.cert) ?? "", ...(e.tab !== undefined ? { tab: e.tab } : {}), front: f.front === true, note: CERT_NOTE, ...(f.hsts === "unchecked" ? { hsts: "unchecked" } : {}) });
        break;
      case "engine.events_thinned": {
        // One entry per tab and engine for the call, with the totals: a flood reports every second.
        const engine = str(f.engine) ?? "engine";
        const key = `${e.tab ?? ""}/${engine}`;
        let entry = thinned.get(key);
        if (!entry) { entry = { engine_events_thinned: engine, held: {}, ...(e.tab !== undefined ? { tab: e.tab } : {}) }; thinned.set(key, entry); out.push(entry); }
        const held = entry.held as Record<string, number>;
        if (typeof f.held === "object" && f.held !== null) for (const [m, n] of Object.entries(f.held as Record<string, unknown>)) if (typeof n === "number") held[m] = (held[m] ?? 0) + n;
        break;
      }
      default:
        out.push(generic(e));
    }
  }
  return out;
}

const hostOf = (url: string | undefined): string | undefined => {
  if (!url) return undefined;
  try { return new URL(url).hostname || undefined; } catch { return undefined; }
};

/** Causes the user can act on, and what a pass could not check, for the events of a call (design 6.6 `hints`). */
export function hintsFor(events: ControlEvent[], cfg: Config["browser"]): string[] {
  const hints: string[] = [];
  if (cfg.popups === "chrome_default") {
    const hosts = new Set<string>();
    for (const e of events) {
      if (e.kind !== "popup.blocked") continue;
      const h = hostOf(str(e.frameUrl)) ?? hostOf(str(e.url));
      if (h) hosts.add(h);
    }
    for (const h of hosts) hints.push(`Pop-ups are blocked for ${h}: browser.popups is chrome_default.`);
  }
  // RB12: a certificate pass whose HSTS probe could not tell (fail-open by default) says so, once per host.
  const unchecked = new Set<string>();
  for (const e of events) if (e.kind === "certificate_warning_passed" && e.hsts === "unchecked") unchecked.add(str(e.host) ?? "");
  for (const h of unchecked) hints.push(`${h}: ${HSTS_UNCHECKED_HINT}`);
  const held: Record<string, number> = {};
  for (const e of events) {
    if (e.kind !== "engine.events_thinned" || typeof e.held !== "object" || e.held === null) continue;
    for (const [m, n] of Object.entries(e.held as Record<string, unknown>)) if (typeof n === "number") held[m] = (held[m] ?? 0) + n;
  }
  const thinned = thinningHint(held);
  if (thinned) hints.push(thinned);
  return hints;
}
