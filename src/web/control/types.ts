// The control layer's one interface to the user's browser (B1, design 5): everything the CDP gate asks of a browser goes
// through `Backend`. ExtensionBackend (ext-backend.ts) is the user's own Chrome through the extension; a pipe backend for
// the dedicated window follows in a later bundle.
import { BRAND } from "../../brand.js";
import type { ClipboardContent } from "../../core/clipboard.js";
import { SonbalError } from "../../core/types.js";
import type { Snapshot } from "../page-snapshot.js";
import type { AttachResult, DialogAnswers, ExtEvent, TabInfo, WindowInfo } from "../extension/protocol.js";

export type { AttachResult, DialogAnswers, TabInfo, WindowInfo };

/**
 * The kv namespace of browser control: `session:<id>` (ownership), `grants:<id>` (permissions to restore) and
 * `popups:<browser id>` (the sites Sonbal allowed pop-ups on in that browser).
 */
export const KV_NS = `${BRAND.cli}.browser.control`;

/** What `Backend.setPermissions` sets: a rule of Sonbal's, or `default` to take it away. */
export type PermissionSetting = "allow" | "block" | "ask" | "default";

export interface BackendCaps {
  /** Tabs can be muted. */
  mute: boolean;
  /** How pop-ups are let through: per site (a content setting) or by a browser launch flag. */
  popups: "per_site" | "launch_flag";
  /** A page hook reports blocked pop-ups and dialogs. */
  pageHook: boolean;
  /** The user's own tabs exist (the backend is the user's everyday browser). */
  userTabs: boolean;
}

/** A control session as the backend is told about it: its id (the key), its display label and the tabs it holds. */
export interface SessionTabs { sessionId: string; label: string; tabs: number[] }

/** The browser's identity, from its hello (no round trip). */
export interface BackendVersion {
  /** As the DevTools protocol's Browser.getVersion has it: "Chrome/157.0.7000.12". */
  product: string;
  version: string;
  /** The browser's `navigator.userAgent`; an empty string when an older extension did not send it. */
  userAgent: string;
}

/** What diagnosis shows of a backend's link to its browser (the extension's connection). */
export interface LinkInfo {
  connected: boolean;
  /** The browser as the label has it ("Chrome 157 (your browser)"). */
  browser: string;
  /** The pairing's name, for the file-URL warning. */
  name: string;
  /** When the extension last sent anything (epoch ms). */
  lastSignal: number;
  /** Chrome lets the extension into file: pages. */
  fileAccess?: true;
}

export interface Backend {
  readonly kind: "extension" | "pipe";
  /** For results and status: "Chrome 157 (your browser)" or "dedicated window". */
  readonly label: string;
  /**
   * Which browser this is, the key of what is kept per browser (the pop-up permission given there): the extension's
   * pairing id, so a reconnect of the same browser profile is the same browser.
   */
  readonly browserId: string;
  readonly caps: BackendCaps;
  /**
   * The browser's main process id, when this backend knows it (B3: Chrome's own UI is driven through UI Automation on a
   * window of that process). Without it, account picking in Chrome's list is the user's.
   */
  browserPid?(): number | undefined;
  /** The same, waiting up to `ms` for a lookup that is still out (a backend that finds it in the background). */
  browserPidWithin?(ms: number): Promise<number | undefined>;
  connected(): boolean;
  attach(tabId: number): Promise<AttachResult>;
  detach(tabId: number): Promise<void>;
  /**
   * Sends a CDP command to the tab's root session or one of its child sessions. `o.timeoutMs` (Sonbal's own commands, P20)
   * bounds the answer instead of the backend's own limit; past it the command fails with CommandTimeoutError, which marks
   * nothing (the tab is not taken for unresponsive, as an extension request the hub gave up on is).
   */
  send(tabId: number, sessionId: string | undefined, method: string, params?: object, o?: SendOptions): Promise<unknown>;
  /**
   * The tab's page as `snapshot` (page-snapshot.ts) sees it: the main frame's and each child frame's. A raw backend call:
   * no pipeline and no guards (snapshotTab in snapshot.ts runs them first). The extension runs it with
   * chrome.scripting.executeScript in all frames (no CDP); the pipe in an isolated world of each frame. `o.allowFile`:
   * frames on file: addresses are read too (the extension drops them otherwise, J15); `o.timeoutMs` bounds each request.
   */
  snapshot(tabId: number, o?: SnapshotOptions): Promise<{ main: Snapshot; frames: Snapshot[] }>;
  tabs(o?: { all?: boolean }): Promise<TabInfo[]>;
  /**
   * `attach: false` (the quiet-mode comparison, B4 Task 8): a tab the debugger is never attached to, read with `snapshot` (no CDP).
   * Only the extension backend has one; the dedicated window refuses it.
   */
  createTab(o: { url: string; windowId?: number; newWindow?: { focused: false }; attach: false }): Promise<TabInfo>;
  createTab(o: { url: string; windowId?: number; newWindow?: { focused: false }; attach?: true }): Promise<TabInfo & { armed: AttachResult }>;
  updateTab(tabId: number, o: { url?: string; active?: boolean; muted?: boolean }): Promise<TabInfo>;
  closeTab(tabId: number): Promise<void>;
  reloadTab(tabId: number): Promise<void>;
  window(windowId: number): Promise<WindowInfo | undefined>;
  updateWindow(windowId: number, o: Partial<Pick<WindowInfo, "left" | "top" | "width" | "height">> & { focused?: boolean; attention?: boolean; state?: "normal" }): Promise<WindowInfo>;
  allowPopups(patterns: string[]): Promise<void>;
  /** Gives these patterns' pop-ups back to the browser's own setting; `all`: every pattern this backend ever set, named or not. */
  clearPopups(patterns: string[], o?: { all?: boolean }): Promise<void>;
  /**
   * Sets permissions for an origin as Sonbal's own rule. `default` takes Sonbal's rule away again (a grant given back,
   * I2): the user's own setting, or the browser's default, applies as it did before.
   */
  setPermissions(origin: string, permissions: string[], setting: PermissionSetting): Promise<void>;
  /** The content setting in force for an origin, per permission ("allow", "block", "ask", or another the browser has). */
  getPermissions(origin: string, permissions: string[]): Promise<Record<string, string>>;
  hookSites(sites: string[]): Promise<void>;
  /**
   * browser.block_admin (9.4): the browser blocks its control tabs' requests to these origins (none: the block is off). A
   * backend that blocks them some other way leaves it out (the pipe: Fetch, through the session's tab owner).
   */
  adminBlock?(origins: string[]): Promise<void>;
  /** Tells the browser every control session and its tabs (the whole list), and the dialog answers to use while the daemon is away. */
  pushSessions(list: SessionTabs[], answers?: DialogAnswers): void;
  version(): BackendVersion;
  /** The state of the link to the browser, for diagnosis; a backend with no link of its own leaves it out. */
  linkInfo?(): LinkInfo;
  /**
   * Puts `text` on the clipboard of the PC the browser runs on (`""` clears it). `o.secret`: the text is a secret, so it goes
   * by the OS writer that keeps it out of the clipboard history. A backend without it cannot paste.
   */
  writeClipboard?(text: string, o: { timeoutMs: number; secret?: true }): Promise<void>;
  /** What that clipboard holds now, never failing (a read that cannot be done is `unreadable`). Without it a secret paste clears instead of restoring. */
  readClipboard?(o: { timeoutMs: number }): Promise<ClipboardContent>;
  /** Tells the browser's extension to reload itself (`browser restart --extension`); whether it was told. */
  reloadExtension?(): boolean;
  /**
   * Passes Chrome's HTTPS-First or certificate warning in tab `tabId` (Task 17); a backend that cannot leaves it out.
   * `passed: false` carries `why`; `pressed`: the button was pressed but the pass was not seen.
   */
  passWarning?(tabId: number, kind: string, host: string): Promise<{ passed: boolean; why?: string; pressed?: true }>;
  /** The browser said it passes no control tab's warning now (its why), learned from a pass answer; undefined otherwise. */
  passesOff?(): string | undefined;
  on(listener: (e: BackendEvent) => void): () => void;
}

/** A download of a session tab, finished and moved to Sonbal's file folder (design 5 7.5: `download.done`). */
export interface DownloadDone { path: string; name: string; size: number; mime: string }

/** What a caller may ask of `Backend.snapshot`. */
export interface SnapshotOptions {
  allowFile?: boolean; timeoutMs?: number;
  /** A quiet tab (B4, design 5 9.3): the page is read with a Runtime.evaluate without a context, not in an isolated world; frames of other sessions are left out. */
  quiet?: boolean;
}

/** What a caller may ask of one `Backend.send`. */
export interface SendOptions {
  timeoutMs?: number;
  /**
   * Called synchronously when the browser's answer (a result or an error) is read, before any event read after it reaches
   * the listeners. A promise's settling comes some turns later, while an event read in the same chunk is heard at once:
   * the relay keeps each client's order of answers and events with this (Task 27, ruling F9). Never called for a timeout.
   */
  onAnswer?: () => void;
}

/** As the hub words a request's limit (hub.ts noAnswer). */
const duration = (ms: number): string => (ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`);

/**
 * A command with its own bound (`SendOptions.timeoutMs`) got no answer within it (P20): only that command fails. It is
 * `unreachable`, like an answer the extension did not give in time, but it is not a NoAnswerError: the tab is not marked
 * unresponsive by it.
 */
export class CommandTimeoutError extends SonbalError {
  constructor(readonly method: string, readonly tabId: number, readonly ms: number) {
    super("unreachable", `the browser did not answer ${method} within ${duration(ms)} (tab ${tabId})`);
  }
}

/**
 * Settles as `p` does, or fails with CommandTimeoutError after `ms` (the pipe's bound for one command; the timer is
 * cleared as soon as `p` settles and never keeps the daemon alive).
 */
export function withCommandTimeout<T>(p: Promise<T>, ms: number, method: string, tabId: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CommandTimeoutError(method, tabId, ms)), ms);
    timer.unref();
  });
  // A command that fails after the bound fails nobody: its rejection is handled here.
  p.catch(() => {});
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/**
 * Settles as `p` does, or fails with the signal's reason once `signal` aborts (a running call's limit or end, m1). `p`
 * goes on; its later failure fails nobody.
 */
export function untilAborted<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return p;
  p.catch(() => {});
  if (signal.aborted) return Promise.reject(signal.reason as unknown);
  let off = (): void => {};
  const stopped = new Promise<never>((_, reject) => {
    const on = (): void => reject(signal.reason as unknown);
    signal.addEventListener("abort", on, { once: true });
    off = () => signal.removeEventListener("abort", on);
  });
  return Promise.race([p, stopped]).finally(off);
}

/** `Omit` over each member of a union (a plain `Omit` would merge the members and lose their fields). */
type OmitEach<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type BackendEvent = OmitEach<ExtEvent, "op"> | { kind: "link"; up: boolean };
/** A control tab's warning as the extension reported it (`ev warning`, Task 17). */
export type WarningEvent = Extract<BackendEvent, { kind: "warning" }>;
