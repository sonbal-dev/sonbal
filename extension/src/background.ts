// The extension's service worker: the link to the daemon, the daemon's requests, and the popup's questions. Chrome
// wakes it for the events registered here, so every listener is added at the top level, before anything is awaited.
import { isControlSessionId } from "../../src/web/extension/wire.js";
import { DaemonLink, type LinkState } from "./connection.js";
import { ControlOps, type PopupSession } from "./control.js";
import { answerControlRequest, CONTROL_REQUESTS } from "./control-requests.js";
import { answerDebuggerRequest, DebuggerOps } from "./debugger.js";
import { HOOK_MESSAGE, type HookMessage } from "./hook-channel.js";
import { Openers } from "./openers.js";
import { PassFlow } from "./pass.js";
import { Reader } from "./reader.js";

/** popup -> service worker. */
export type PopupMessage = { type: "status" } | { type: "close_work_window" } | { type: "pause"; sessionId: string } | { type: "resume"; sessionId: string };
/** service worker -> popup: the answer to `status`. */
export interface PopupStatus { state: LinkState; reading: string[]; sessions: PopupSession[] }

/** The reads in progress and the work window they run in (the reader). */
export interface Work {
  /** The addresses being read now. */
  reading(): string[];
  /** Closes the work window; the next read makes a new one. */
  closeWindow(): Promise<void>;
}

/**
 * The link to the daemon; it registers its own alarm and browser-start listeners. Its requests go to the debugger ops
 * (`dbg.*`), the control ops (tabs, windows, site settings, sessions) or the reader.
 */
export const link: DaemonLink = new DaemonLink({
  onRequest: (req) => {
    // A cancel may name a read, a control tab's pass.start or a tabs.create.
    if (req.op === "cancel") control.cancel(req.target);
    if (req.op.startsWith("dbg.")) void answerDebuggerRequest(debuggerOps, link, req);
    else if (CONTROL_REQUESTS.has(req.op)) void answerControlRequest(control, link, req);
    else reader.handle(req);
  },
  onDisconnect: () => { reader.stopAll(); control.stopPasses(); },
  onOnline: () => control.online(),
  onOffline: () => control.offline(),
  // A reload takes the extension's own page from the work window, and Chrome leaves an empty "new tab" window there.
  onReload: () => reader.closeWindow(),
});
/** The debugger ops (`dbg.*`); it registers its debugger listeners. `hookDialogs`: what the page hook last saw in a tab (control keeps it). */
export const debuggerOps = new DebuggerOps(link, (tabId) => control.hookDialog(tabId));
/** The one listener of tabs other tabs open, shared by the reader and the control ops. */
const openers = new Openers();
/** The warning passes, one at a time for reads and control tabs alike (pass.ts; "assist_done" reaches it through the reader). */
const passes = new PassFlow(link);
/** Control sessions' tabs, windows and site settings; it registers its tab, navigation and debugger listeners. */
export const control: ControlOps = new ControlOps(link, debuggerOps, openers, { owns: (id) => reader.owns(id), ownsWindow: (id) => reader.ownsWindow(id), tookDownload: (id) => reader.tookDownload(id) }, { passes });
/** Reads and opens; it registers its navigation, tab, window and download listeners. */
export const reader = new Reader(link, { openers, control, passes });
const work: Work = reader;

chrome.runtime.onMessage.addListener((msg: PopupMessage | HookMessage, sender, reply: (r: unknown) => void) => {
  // The page hook's bridge (a content script of this extension in a work site's page): control checks the sender.
  if (msg?.type === HOOK_MESSAGE) { control.onHookMessage(msg, sender); return false; }
  // Only the extension's own pages (the popup) ask; a page script could share this runtime only through content scripts.
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) return false;
  if (msg?.type === "status") {
    reply({ state: link.state, reading: work.reading(), sessions: control.popupSessions() } satisfies PopupStatus);
    return false;
  }
  if (msg?.type === "close_work_window") {
    void work.closeWindow().then(() => reply({ ok: true }), (e: unknown) => reply({ ok: false, error: String(e) }));
    return true;   // the answer comes later
  }
  if (msg?.type === "pause" || msg?.type === "resume") {
    if (!isControlSessionId(msg.sessionId)) { reply({ ok: false }); return false; }
    void (msg.type === "pause" ? control.pause(msg.sessionId) : control.resume(msg.sessionId)).then((ok) => reply({ ok }), () => reply({ ok: false }));
    return true;
  }
  return false;
});

void reader.restore();
void control.start();
void link.start();
