// The user's own browser as a Backend (B1, design 5 section 6): each method is one control op to the extension, whose
// `chrome.debugger` and `chrome.tabs` do the work. Failures are SonbalErrors with the causes of design 5 section 11.
import { readSystemClipboard, writeSystemClipboard, type ClipboardContent } from "../../core/clipboard.js";
import { SonbalError } from "../../core/types.js";
import { findBrowserPid } from "./browser-pid.js";
import { ExtensionFailure, NoAnswerError, type ExtensionHub, type Connection } from "../extension/hub.js";
import { CONTROL_TIMEOUT_MS, PASS_REQUEST_MS, type AttachResult, type ControlOp, type DialogAnswers, type PassStartAnswer, type TabInfo, type WindowInfo } from "../extension/protocol.js";
import type { Snapshot } from "../page-snapshot.js";
import { isNotAllowed, uploadInPage } from "./page-upload.js";
import { CommandTimeoutError, type Backend, type BackendCaps, type BackendEvent, type BackendVersion, type LinkInfo, type PermissionSetting, type SendOptions, type SessionTabs, type SnapshotOptions } from "./types.js";

/** What the backend uses of the hub (a fake one works in tests). */
export type ExtensionHubLike = Pick<ExtensionHub, "request" | "onEvent" | "onStatus" | "connected" | "sendReload"> & Partial<Pick<ExtensionHub, "reload">>;

/** The text a build before the control ops answers a control op with (the extension's own: "does not know the request"). */
const UNKNOWN_OP = /does not know the request/;
/** The text the user sees when the extension must load newer files. */
export const OUTDATED = (op: string): string =>
  `the browser extension is older than this daemon and does not know ${op}; it was told to reload (if this keeps happening, load the newer extension files in chrome://extensions)`;

const NAMES: Record<string, string> = { chrome: "Chrome", edge: "Edge", chromium: "Chromium" };

/**
 * The timeout of every request: CONTROL_TIMEOUT_MS, but PASS_REQUEST_MS for `pass.start` (F5: a pass waits for its turn
 * in PASS_LINE, for UI Automation and for the page). A request takes its timeout from here, never from a literal.
 */
const requestMs = (op: ControlOp): number => (op === "pass.start" ? PASS_REQUEST_MS : CONTROL_TIMEOUT_MS);

/** The browser process lookup of one connection: its result, the lookup still out, and when it last ended. */
interface PidLookup { conn: Connection; value?: number; running?: Promise<void> | undefined; at: number }

/** How long a browser process lookup that found nothing waits before it is tried again. */
const PID_RETRY_MS = 1_000;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class ExtensionBackend implements Backend {
  readonly kind = "extension" as const;
  readonly caps: BackendCaps = { mute: true, popups: "per_site", pageHook: true, userTabs: true };
  /** The last sessions and dialog answers pushed: sent again when the link comes back (a push that failed, or an extension that restarted). */
  private lastPush: { list: SessionTabs[]; answers?: DialogAnswers } | undefined;
  private readonly offStatus: () => void;
  private readonly statusListeners = new Set<(e: BackendEvent) => void>();

  /**
   * `conn` is the extension's connection; when the same pairing connects again (the browser restarted, the extension
   * reloaded) the backend follows it to the new connection and pushes the last sessions again.
   */
  /**
   * `replayOnLinkUp: false` (ControlSessions) leaves the push after a link-up to the owner, which first checks its tabs
   * against the browser: the last list may name tab ids the browser gave to other tabs since.
   */
  constructor(private readonly hub: ExtensionHubLike, private conn: Connection, private readonly o: { log?: { warn(message: string): void }; replayOnLinkUp?: boolean; /** Tests only: the OS clipboard's reader and writer. */ os?: { write: typeof writeSystemClipboard; read: typeof readSystemClipboard }; /** Tests only: the browser process lookup. */ pid?: { find?: typeof findBrowserPid; retryMs?: number; platform?: NodeJS.Platform } } = {}) {
    this.offStatus = hub.onStatus((s) => {
      if (s.type === "connected" && s.connection.pairing.id === this.conn.pairing.id) {
        this.conn = s.connection;
        this.lookupPid();
        for (const l of [...this.statusListeners]) l({ kind: "link", up: true });
        if (this.lastPush && this.o.replayOnLinkUp !== false) this.push(this.lastPush);
      } else if (s.type === "disconnected" && s.connection === this.conn) {
        for (const l of [...this.statusListeners]) l({ kind: "link", up: false });
      }
    });
    this.lookupPid();
  }

  /** The browser's process id for the connection in `conn`: found once per connection, in the background (B5 task 3). */
  private pid: PidLookup | undefined;
  /** A lookup that found nothing (the browser's network service had not opened its socket yet) is tried again after this long. */
  private get pidRetryMs(): number { return this.o.pid?.retryMs ?? PID_RETRY_MS; }
  /** The lookup: Windows only (elsewhere there is none, and nothing to wait for). */
  private get findPid(): typeof findBrowserPid | undefined {
    return this.o.pid?.find ?? ((this.o.pid?.platform ?? process.platform) === "win32" ? findBrowserPid : undefined);
  }
  private lookupPid(): Promise<void> | undefined {
    const find = this.findPid;
    if (find === undefined) return undefined;
    const conn = this.conn;
    const cur = this.pid;
    if (cur?.conn === conn) {
      if (cur.value !== undefined || cur.running !== undefined) return cur.running;
      if (Date.now() - cur.at < this.pidRetryMs) return undefined;   // never again for a connection without a port: its `at` is infinite
    }
    const rec: PidLookup = { conn, at: conn.remotePort === undefined ? Number.POSITIVE_INFINITY : Date.now() };
    this.pid = rec;
    if (conn.remotePort === undefined) return undefined;
    rec.running = find(conn.remotePort).then((v) => { if (v !== undefined) rec.value = v; }, () => undefined).then(() => { rec.running = undefined; rec.at = Date.now(); });
    return rec.running;
  }

  /**
   * The browser's process id, waiting up to `ms` for a lookup that is out (the first 1 to 3 s after a connection) and for a
   * second try of one that found nothing. A hub's call that needs the id (the account picker) uses this, so a call right
   * after the extension connected is not told "pick the account yourself" for good.
   */
  async browserPidWithin(ms: number): Promise<number | undefined> {
    if (this.findPid === undefined) return undefined;
    const end = Date.now() + ms;
    for (;;) {
      const running = this.lookupPid();
      if (this.pid?.value !== undefined) return this.pid.value;
      const left = end - Date.now();
      if (left <= 0 || this.pid?.conn.remotePort === undefined) return undefined;
      const wait = running ?? new Promise<void>((r) => { setTimeout(r, Math.max(1, Math.min(left, this.pidRetryMs - (Date.now() - this.pid!.at)))); });
      await Promise.race([wait, new Promise<void>((r) => { setTimeout(r, left); })]);
    }
  }

  /** The user's browser's main process id (Windows; found in the background after the connection came), else undefined. */
  browserPid(): number | undefined {
    this.lookupPid();
    return this.pid?.value;
  }

  private isClosed = false;
  /** The connection whose extension answered that control passes are off, and its why (a newer one may pass them). */
  private passOff: { conn: Connection; why: string } | undefined;

  /** Stops following the hub's status (the backend is not used any more). */
  close(): void { this.isClosed = true; this.offStatus(); this.statusListeners.clear(); }

  /** `close` was called: whoever hands backends out makes a new one. */
  get closed(): boolean { return this.isClosed; }

  get label(): string {
    const { name, version } = this.conn.browser;
    const major = version.split(".")[0] ?? "";
    return `${NAMES[name] ?? name}${major !== "" ? ` ${major}` : ""} (your browser)`;
  }

  connected(): boolean { return this.hub.connected().includes(this.conn); }

  get browserId(): string { return this.conn.pairing.id; }

  /** Every control op goes through here; `timeoutMs` replaces the op's own limit (requestMs). */
  private async ask<T>(op: ControlOp, payload: Record<string, unknown>, timeoutMs?: number, onAnswer?: () => void): Promise<T> {
    const conn = this.conn;
    try {
      return await this.hub.request(conn, op, payload, { timeoutMs: timeoutMs ?? requestMs(op), ...(onAnswer ? { onAnswer } : {}) }) as T;
    } catch (e) {
      throw this.translate(op, e, conn);
    }
  }

  private translate(op: ControlOp, e: unknown, conn: Connection): SonbalError {
    if (!(e instanceof SonbalError)) return new SonbalError("unreachable", errorText(e));
    if (e.cause === "bad_request" && UNKNOWN_OP.test(e.message)) {
      // An older extension build: tell it to load the newer files (the hub does it once per connection).
      this.hub.sendReload(conn);
      return new SonbalError("extension_outdated", OUTDATED(op));
    }
    // A detach or a pause cancelled the attach while it was in flight: the tab could not be attached (the pause itself says paused_by_user).
    if (op === "dbg.attach" && e instanceof ExtensionFailure && e.extensionCause === "detached") return new SonbalError("unattachable", e.message);
    return e;
  }

  /**
   * A `dbg.attach` the extension did not answer in time (a slow arm) is detached: the extension must not keep a tab
   * attached and armed (or blocked) that the daemon counts as failed (GF round 1). Its detach also cancels an attach
   * still running there.
   */
  async attach(tabId: number): Promise<AttachResult> {
    try {
      return await this.ask("dbg.attach", { tabId });
    } catch (e) {
      if (e instanceof NoAnswerError) void this.ask("dbg.detach", { tabId }).catch(() => undefined);
      throw e;
    }
  }
  async detach(tabId: number): Promise<void> { await this.ask("dbg.detach", { tabId }); }
  /**
   * `o.timeoutMs` (Sonbal's own commands, P20) is the request's limit instead of CONTROL_TIMEOUT_MS; past it the command
   * fails with CommandTimeoutError, not the hub's NoAnswerError, so the tab is not marked unresponsive by it.
   * DOM.setFileInputFiles that Chrome refuses as "Not allowed" (file access off, F5) becomes the in-page upload
   * (page-upload.ts); every other command and answer passes as it is.
   */
  async send(tabId: number, sessionId: string | undefined, method: string, params?: object, o: SendOptions = {}): Promise<unknown> {
    if (method !== "DOM.setFileInputFiles") return this.sendNow(tabId, sessionId, method, params, o);
    // The upload's own answer is its last one: onAnswer is told then, not at each command the in-page upload sends.
    const { onAnswer, ...bound } = o;
    try {
      const r = await this.sendNow(tabId, sessionId, method, params, bound);
      onAnswer?.();
      return r;
    } catch (e) {
      // F5: with "Allow access to file URLs" off, Chrome refuses the command; the files then go through the page.
      if (!isNotAllowed(e)) { onAnswer?.(); throw e; }
      try {
        const r = await uploadInPage((m, p) => this.sendNow(tabId, sessionId, m, p, bound), (params ?? {}) as Record<string, unknown>);
        onAnswer?.();
        return r;
      } catch (x) { onAnswer?.(); throw x; }
    }
  }

  private async sendNow(tabId: number, sessionId: string | undefined, method: string, params?: object, o: SendOptions = {}): Promise<unknown> {
    const payload = { tabId, method, ...(sessionId !== undefined ? { sessionId } : {}), ...(params !== undefined ? { params } : {}) };
    if (o.timeoutMs === undefined) return this.ask("dbg.send", payload, undefined, o.onAnswer);
    try {
      return await this.ask("dbg.send", payload, o.timeoutMs, o.onAnswer);
    } catch (e) {
      throw e instanceof NoAnswerError ? new CommandTimeoutError(method, tabId, o.timeoutMs) : e;
    }
  }
  tabs(o: { all?: boolean } = {}): Promise<TabInfo[]> { return this.ask("tabs.list", o.all ? { all: true } : {}); }
  createTab(o: { url: string; windowId?: number; newWindow?: { focused: false }; attach: false }): Promise<TabInfo>;
  createTab(o: { url: string; windowId?: number; newWindow?: { focused: false }; attach?: true }): Promise<TabInfo & { armed: AttachResult }>;
  createTab(o: { url: string; windowId?: number; newWindow?: { focused: false }; attach?: boolean }): Promise<TabInfo> {
    return this.ask("tabs.create", { url: o.url, ...(o.windowId !== undefined ? { windowId: o.windowId } : {}), ...(o.newWindow !== undefined ? { newWindow: o.newWindow } : {}), ...(o.attach === false ? { attach: false } : {}) });
  }
  updateTab(tabId: number, o: { url?: string; active?: boolean; muted?: boolean }): Promise<TabInfo> { return this.ask("tabs.update", { tabId, ...o }); }
  async closeTab(tabId: number): Promise<void> { await this.ask("tabs.close", { tabId }); }
  /** `tab.snapshot`: executeScript in all frames of an owned tab; frames on file: addresses only with `allowFile`. */
  async snapshot(tabId: number, o: SnapshotOptions = {}): Promise<{ main: Snapshot; frames: Snapshot[] }> {
    const payload = { tabId, ...(o.allowFile === true ? { allowFile: true } : {}) };
    try {
      const r = await this.ask<{ main?: Snapshot; frames?: Snapshot[] }>("tab.snapshot", payload, o.timeoutMs);
      if (typeof r?.main?.url !== "string" || typeof r.main.html !== "string") throw new SonbalError("upstream_error", "the browser extension gave no page snapshot");
      return { main: r.main, frames: Array.isArray(r.frames) ? r.frames : [] };
    } catch (e) {
      throw e instanceof NoAnswerError && o.timeoutMs !== undefined ? new CommandTimeoutError("tab.snapshot", tabId, o.timeoutMs) : e;
    }
  }
  async reloadTab(tabId: number): Promise<void> { await this.ask("tabs.reload", { tabId }); }
  async window(windowId: number): Promise<WindowInfo | undefined> { return (await this.ask<WindowInfo | null>("windows.get", { windowId })) ?? undefined; }
  updateWindow(windowId: number, o: Partial<Pick<WindowInfo, "left" | "top" | "width" | "height">> & { focused?: boolean; state?: "normal" }): Promise<WindowInfo> {
    return this.ask("windows.update", { windowId, ...o });
  }
  async allowPopups(patterns: string[]): Promise<void> { await this.ask("popups.allow", { patterns }); }
  async clearPopups(patterns: string[], o: { all?: boolean } = {}): Promise<void> { await this.ask("popups.clear", { patterns, ...(o.all ? { all: true } : {}) }); }
  async setPermissions(origin: string, permissions: string[], setting: PermissionSetting): Promise<void> { await this.ask("perms.set", { origin, permissions, setting }); }
  async getPermissions(origin: string, permissions: string[]): Promise<Record<string, string>> { return this.ask("perms.get", { origin, permissions }); }
  async hookSites(sites: string[]): Promise<void> { await this.ask("hook.sites", { sites }); }
  async adminBlock(origins: string[]): Promise<void> { await this.ask("admin.block", { origins }); }

  /**
   * Passes the warning a control tab reported (`pass.start`, Task 17): the extension runs W6's pass flow for the tab and
   * the hub's UI Automation presses, in PASS_LINE. An answer of any other shape is not passed.
   */
  async passWarning(tabId: number, kind: string, host: string): Promise<{ passed: boolean; why?: string; pressed?: true }> {
    const r = await this.ask<PassStartAnswer | null>("pass.start", { tabId, kind, host });
    if (typeof r !== "object" || r === null || typeof r.passed !== "boolean") return { passed: false, why: "the browser extension gave no pass answer" };
    if (r.passed) return { passed: true };
    const why = typeof r.why === "string" ? r.why.slice(0, 300) : "not passed";
    if (r.off === true) this.passOff = { conn: this.conn, why };
    return { passed: false, why, ...(r.pressed === true ? { pressed: true as const } : {}) };
  }

  /** Whether this connection's extension said it passes no control tab's warning (an extension build from before 17b, or one with CONTROL_PASS_ENABLED false), and why. */
  passesOff(): string | undefined { return this.passOff?.conn === this.conn ? this.passOff.why : undefined; }

  /**
   * Fire and forget. The last list is kept: a push that failed (it is logged, never retried blindly, a timeout least of
   * all) is sent again when the link comes up, and so is the list after the extension reconnects.
   */
  pushSessions(list: SessionTabs[], answers?: DialogAnswers): void {
    this.lastPush = { list, ...(answers !== undefined ? { answers } : {}) };
    this.push(this.lastPush);
  }

  /**
   * The answer names the sessions the user paused in the popup: each listed one is told as a `paused` event, so a daemon
   * that started after the pause refuses that session's calls too, and every other listed one as `resumed` (the session
   * ignores a state it already has).
   */
  private push(p: { list: SessionTabs[]; answers?: DialogAnswers }): void {
    this.ask<unknown>("control.sessions", { sessions: p.list, ...(p.answers !== undefined ? { answers: p.answers } : {}) })
      .then((r) => {
        // Only a full answer counts: an older extension's (no array) says nothing about pauses.
        const paused = typeof r === "object" && r !== null && Array.isArray((r as { paused?: unknown }).paused) ? (r as { paused: unknown[] }).paused : undefined;
        if (!paused) return;
        for (const s of p.list) {
          // A listed session the answer does not name is not paused: a resume told while the daemon was away never sticks.
          const kind = paused.includes(s.sessionId) ? "paused" as const : "resumed" as const;
          for (const l of [...this.statusListeners]) l({ kind, sessionId: s.sessionId, label: s.label });
        }
      })
      .catch((e: unknown) => this.o.log?.warn(`could not tell the browser extension its sessions (${errorText(e)}); they are sent again when it reconnects`));
  }

  version(): BackendVersion {
    const { name, version } = this.conn.browser;
    return { product: `${NAMES[name] ?? name}/${version}`, version, userAgent: this.conn.userAgent ?? "" };
  }

  linkInfo(): LinkInfo {
    const c = this.conn;
    return { connected: this.connected(), browser: this.label, name: c.pairing.name, lastSignal: c.lastSignal, ...(c.fileAccess ? { fileAccess: true as const } : {}) };
  }

  /**
   * A plain text goes through the extension's offscreen document (`clipboard.write`); when it cannot (an extension that does
   * not know the op, a document that failed), through the OS writer of this PC (the daemon of an extension backend runs
   * there). A secret always goes by the OS writer: only it can keep the entry out of the clipboard history.
   */
  async writeClipboard(text: string, o: { timeoutMs: number; secret?: true }): Promise<void> {
    const os = this.o.os?.write ?? writeSystemClipboard;
    if (o.secret) return os(text, { timeoutMs: o.timeoutMs, secret: true });
    try {
      await this.ask("clipboard.write", { text }, o.timeoutMs);
    } catch (e) {
      // The extension may still write late: a second writer then could be overwritten by it, so a timeout fails the paste.
      if (e instanceof NoAnswerError) throw e;
      await os(text, { timeoutMs: o.timeoutMs });
    }
  }

  /** Read by the OS reader of this PC, not by the extension: the extension would need the `clipboardRead` permission (a new permission switches the extension off until the user allows it again). */
  readClipboard(o: { timeoutMs: number }): Promise<ClipboardContent> { return (this.o.os?.read ?? readSystemClipboard)({ timeoutMs: o.timeoutMs }); }

  reloadExtension(): boolean { return this.hub.reload?.(this.conn) ?? false; }

  on(listener: (e: BackendEvent) => void): () => void {
    const offEvent = this.hub.onEvent((conn, e) => {
      if (conn !== this.conn) return;
      const { op: _op, ...rest } = e;
      listener(rest as BackendEvent);
    });
    this.statusListeners.add(listener);
    return () => { offEvent(); this.statusListeners.delete(listener); };
  }
}
