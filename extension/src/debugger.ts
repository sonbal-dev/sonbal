// The extension's debugger ops (B1): attach a tab through `chrome.debugger`, arm it, send commands, forward events.
// Arming is the extension's job: a tab (and each child session) gets `Page.enable` and auto-attach that waits for the
// debugger before anything in it runs, so a pop-up's first script and a cross-origin frame's dialog are not missed.
import { ARM_STALL_MS, awaitEnable } from "../../src/web/control/arm.js";
import type { AttachResult, ExtEvent, HookDialog } from "../../src/web/extension/wire.js";

/**
 * `Page.enable` silent for this long with the page hook's record of a dialog means a dialog stands open in the tab (the
 * renderer answers nothing); without one, the stall is confirmed first (gate fix G3, src/web/control/arm.ts).
 */
export { ARM_CONFIRM_MS, ARM_GIVE_UP_MS, ARM_STALL_MS } from "../../src/web/control/arm.js";
/** The debugging protocol version asked for on attach. */
const PROTOCOL_VERSION = "1.3";
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };

/** A failure answered as `{cause, message}`. */
export class DebuggerError extends Error {
  constructor(readonly cause: string, message: string) { super(message); }
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isNotAttached = (e: unknown): boolean => /not attached/i.test(messageOf(e));
const isOtherDebugger = (e: unknown): boolean => /another debugger is already attached/i.test(messageOf(e));

export class DebuggerOps {
  /** The tabs this worker attached and armed (Chrome may lose one without telling: a send finds out). */
  private readonly tabs = new Set<number>();
  /** The tabs being attached now: concurrent attaches of one tab share the work. */
  private readonly attaching = new Map<number, Promise<AttachResult>>();
  /** Counts the detaches of each tab: an attach that started before one is cancelled. */
  private readonly gens = new Map<number, number>();
  /** The tabs the user paused (Task 4): nothing attaches to them. */
  private readonly refused = new Map<number, string>();
  /** Arms waiting for Page.enable, by tab: told when a dialog opens on the tab's root session meanwhile. */
  private readonly dialogWaits = new Map<number, () => void>();

  /**
   * `link` carries the events. `hookDialogs(tabId)`: the last dialog the page hook saw in the tab in the last 30 s, even
   * for a tab not attached yet.
   */
  constructor(private readonly link: { sendLarge(m: unknown): boolean }, private readonly hookDialogs: (tabId: number) => HookDialog | undefined) {
    // Registered at the top level of the service worker (the constructor runs there), so Chrome wakes it for them.
    chrome.debugger.onEvent.addListener((source, method, params) => this.onEvent(source, method, params));
    chrome.debugger.onDetach.addListener((source, reason) => this.onDetach(source, reason));
  }

  /** Attaches `tabId` and arms it; `blocked` when a dialog stands open in it (the tab is then left alone). */
  attach(tabId: number): Promise<AttachResult> {
    const refused = this.refused.get(tabId);
    if (refused !== undefined) return Promise.reject(new DebuggerError(refused, "the user paused this session's control of the tab"));
    if (this.tabs.has(tabId)) return this.targetIdOf(tabId).then((targetId) => ({ targetId, armed: true as const }));
    const running = this.attaching.get(tabId);
    if (running) return running;
    const run = this.attachNow(tabId).finally(() => this.attaching.delete(tabId));
    this.attaching.set(tabId, run);
    return run;
  }

  async detach(tabId: number): Promise<void> {
    this.gens.set(tabId, this.gen(tabId) + 1);   // an attach still running ends detached
    await this.release(tabId);
  }

  /**
   * Sends a command to the tab's root session, or to the child session `sessionId`. It attaches first when the tab is
   * not (J8), and once more when Chrome had let go without telling. It has no timeout: the daemon's applies.
   */
  async send(tabId: number, sessionId: string | undefined, method: string, params?: object): Promise<unknown> {
    if (this.refused.has(tabId)) throw new DebuggerError(this.refused.get(tabId)!, "the user paused this session's control of the tab");
    let attachedNow = false;
    if (!this.tabs.has(tabId)) { await this.attachForSend(tabId); attachedNow = true; }
    try {
      return await this.sendCommand(tabId, sessionId, method, params);
    } catch (e) {
      if (!isNotAttached(e)) throw e;
      this.tabs.delete(tabId);
      if (attachedNow) throw new DebuggerError("unattachable", `the tab's debugger attachment was lost again right after attaching (${messageOf(e)})`);
    }
    await this.attachForSend(tabId);
    try {
      return await this.sendCommand(tabId, sessionId, method, params);
    } catch (e) {
      if (!isNotAttached(e)) throw e;
      this.tabs.delete(tabId);
      throw new DebuggerError("unattachable", `the tab's debugger attachment keeps getting lost (${messageOf(e)})`);
    }
  }

  /** The tabs attached and armed now. */
  attached(): number[] {
    return [...this.tabs];
  }

  /** The user paused control: lets these tabs go and fails every attach and send to them with `cause` until `allow`. */
  refuse(tabIds: number[], cause: "paused_by_user"): void {
    for (const tabId of tabIds) {
      this.refused.set(tabId, cause);
      void this.detach(tabId);
    }
  }

  /** Lifts `refuse` for these tabs. */
  allow(tabIds: number[]): void {
    for (const tabId of tabIds) this.refused.delete(tabId);
  }

  private async attachForSend(tabId: number): Promise<void> {
    const r = await this.attach(tabId);
    if (!("blocked" in r)) return;
    throw new DebuggerError("blocked_by_dialog", r.blocked.unanswered === true
      ? "the page does not answer yet: it is slow, or a dialog no one saw stands open in it. Try again shortly"
      : "a dialog stands open in the tab: close it, or reload the tab");
  }

  private async attachNow(tabId: number): Promise<AttachResult> {
    const gen = this.gen(tabId);
    try {
      await this.attachChrome(tabId);
      await this.checkNotCancelled(tabId, gen);
      // Page.enable goes out at once and the target id is looked up meanwhile: a pop-up is armed as early as it can be
      // (its own load script runs at once). The arm's failure is awaited below.
      const arming = this.armRoot(tabId);
      arming.catch(() => {});
      const targetId = await this.targetIdOf(tabId);
      await this.checkNotCancelled(tabId, gen);
      const armed = await arming;
      await this.checkNotCancelled(tabId, gen);
      if (armed !== "armed") {
        // A dialog stands open (or may: nothing answered): the renderer takes no command. Let the tab go so the next attach
        // tries afresh.
        await this.release(tabId);
        const dialog = this.hookDialogs(tabId);
        return { targetId, blocked: { ...(dialog ? { dialog } : {}), ...(armed === "unanswered" ? { unanswered: true as const } : {}) } };
      }
      this.tabs.add(tabId);
      return { targetId, armed: true };
    } catch (e) {
      // A detach or refuse that arrived meanwhile wins, whatever failed on the way (its detach cancels pending commands).
      if (this.gen(tabId) !== gen) { await this.release(tabId); throw this.cancelled(tabId); }
      throw e;
    }
  }

  private async attachChrome(tabId: number): Promise<void> {
    try {
      await chrome.debugger.attach({ tabId }, PROTOCOL_VERSION);
    } catch (e) {
      if (!isOtherDebugger(e)) throw new DebuggerError("unattachable", messageOf(e));
      // Chrome lets other clients (DevTools, other extensions) attach alongside, so this can only be the extension's own
      // earlier attachment (from before this worker restarted): let go once and attach again.
      await chrome.debugger.detach({ tabId }).catch(() => undefined);
      try {
        await chrome.debugger.attach({ tabId }, PROTOCOL_VERSION);
      } catch (again) {
        throw new DebuggerError("unattachable", isOtherDebugger(again) ? `the extension's own earlier attachment could not be released (${messageOf(again)})` : messageOf(again));
      }
    }
  }

  private gen(tabId: number): number { return this.gens.get(tabId) ?? 0; }
  private cancelled(tabId: number): DebuggerError {
    const cause = this.refused.get(tabId);
    return cause !== undefined ? new DebuggerError(cause, "the user paused this session's control of the tab") : new DebuggerError("detached", "the tab was detached while it was being attached");
  }
  private async checkNotCancelled(tabId: number, gen: number): Promise<void> {
    if (this.gen(tabId) === gen) return;
    await this.release(tabId);
    throw this.cancelled(tabId);
  }
  /** Lets the tab go and forgets it. */
  private async release(tabId: number): Promise<void> {
    this.tabs.delete(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => undefined);
  }

  private async targetIdOf(tabId: number): Promise<string> {
    let targets: chrome.debugger.TargetInfo[];
    try {
      targets = await chrome.debugger.getTargets();
    } catch (e) {
      // Only the listing failed: the attachment stands.
      throw new DebuggerError("unattachable", `Chrome could not list the debugging targets (${messageOf(e)})`);
    }
    const t = targets.find((x) => x.tabId === tabId && x.type === "page");
    if (!t) {
      await this.release(tabId);
      throw new DebuggerError("unattachable", "Chrome lists no debugging target for this tab");
    }
    return t.id;
  }

  /**
   * Turns `Page.enable`, then auto-attach, on for the tab's root session. "blocked" when a dialog holds the tab (nothing
   * more is asked then): `Page.enable` silent for ARM_STALL_MS with the page hook's record of a dialog, while the browser
   * answers its target list (G3: a slow renderer under load is not a dialog).
   * "unanswered" when the page answered nothing until ARM_GIVE_UP_MS (a dialog may be open; the daemon checks again).
   */
  private async armRoot(tabId: number): Promise<"armed" | "blocked" | "unanswered"> {
    // A dialog that opens after the attach comes through CDP even while Page.enable waits behind it (a pop-up of an
    // unfocused window that alerts as it loads: Chrome answers Page.enable only once the dialog closes). The tab is armed
    // then, not blocked: the dialog is seen and can be answered.
    const dialog = new Promise<void>((r) => { this.dialogWaits.set(tabId, () => r()); });
    let how: Awaited<ReturnType<typeof awaitEnable>>;
    try {
      how = await awaitEnable(this.sendCommand(tabId, undefined, "Page.enable"), {
        dialogOpened: dialog,
        dialogSeen: () => this.hookDialogs(tabId) !== undefined,
        // The browser process answers the target list whatever the tab's renderer does.
        heartbeat: () => chrome.debugger.getTargets(),
      });
    } catch (e) {
      this.dialogWaits.delete(tabId);
      throw new DebuggerError("unattachable", messageOf(e));
    }
    if (how === "blocked" || how === "unknown") { this.dialogWaits.delete(tabId); return how === "blocked" ? "blocked" : "unanswered"; }
    const auto = this.sendCommand(tabId, undefined, "Target.setAutoAttach", AUTO_ATTACH);
    // Behind an open dialog the answer waits for the dialog too: CDP keeps the session's order, so it is sent, not awaited.
    // The dialog may also open between the two commands, so it is listened for until this one answered.
    const opened = how === "dialog" ? true : await Promise.race([auto.then(() => false, () => false), dialog.then(() => true)]);
    this.dialogWaits.delete(tabId);
    if (opened) {
      // Its frames would then go unattached: said in the worker's log (there is no other channel before the arm answers).
      auto.catch((e: unknown) => { console.warn(`tab ${tabId}: auto-attach behind an open dialog failed: ${messageOf(e)}`); });
      return "armed";
    }
    await auto.catch((e: unknown) => { throw new DebuggerError("unattachable", messageOf(e)); });
    return "armed";
  }

  private sendCommand(tabId: number, sessionId: string | undefined, method: string, params?: object): Promise<unknown> {
    const target = sessionId === undefined ? { tabId } : { tabId, sessionId };
    return chrome.debugger.sendCommand(target, method, params).catch((e: unknown) => {
      if (isNotAttached(e)) throw e;
      throw new DebuggerError("cdp_error", messageOf(e));
    });
  }

  private onEvent(source: chrome.debugger.DebuggerSession, method: string, params?: object): void {
    const tabId = source.tabId;
    if (tabId === undefined || this.refused.has(tabId)) return;
    const ev: ExtEvent = { op: "ev", kind: "cdp", tabId, ...(source.sessionId ? { sessionId: source.sessionId } : {}), method, params };
    this.link.sendLarge(ev);
    if (method === "Page.javascriptDialogOpening" && !source.sessionId) this.dialogWaits.get(tabId)?.();
    const p = params as { sessionId?: unknown; waitingForDebugger?: unknown } | undefined;
    if (method === "Target.attachedToTarget" && typeof p?.sessionId === "string") void this.armChild(tabId, p.sessionId, p.waitingForDebugger === true);
  }

  /**
   * A child session is armed before it runs. Page.enable and auto-attach go out back to back (CDP keeps a session's
   * command order, so a client's own run command cannot overtake them); only Page.enable's answer is raced against the
   * stall time. A child that waits is always run, even when arming failed.
   */
  private async armChild(tabId: number, sessionId: string, waiting: boolean): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stalled = new Promise<void>((r) => { timer = setTimeout(r, ARM_STALL_MS); });
    const enabled = this.sendCommand(tabId, sessionId, "Page.enable").catch(() => undefined);   // a worker has no Page domain
    void this.sendCommand(tabId, sessionId, "Target.setAutoAttach", AUTO_ATTACH).catch(() => undefined);
    await Promise.race([enabled, stalled]);
    clearTimeout(timer);
    if (waiting && !this.refused.has(tabId)) await this.sendCommand(tabId, sessionId, "Runtime.runIfWaitingForDebugger").catch(() => undefined);
  }

  private onDetach(source: chrome.debugger.Debuggee, reason: string): void {
    if (source.tabId === undefined) return;
    this.tabs.delete(source.tabId);
    this.link.sendLarge({ op: "ev", kind: "detached", tabId: source.tabId, reason } satisfies ExtEvent);
  }
}

const isTabId = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

/**
 * Runs a `dbg.attach`, `dbg.detach` or `dbg.send` request of the daemon and answers it (a large result in chunks). The
 * request's fields: `tabId`; for `dbg.send` also `method`, `params` and `sessionId`.
 */
export async function answerDebuggerRequest(ops: DebuggerOps, link: { sendLarge(m: unknown): boolean }, req: { id: string; op: string } & Record<string, unknown>): Promise<void> {
  try {
    if (!isTabId(req.tabId)) throw new DebuggerError("bad_request", `${req.op} needs a tabId`);
    let result: unknown;
    if (req.op === "dbg.attach") result = await ops.attach(req.tabId);
    else if (req.op === "dbg.detach") { await ops.detach(req.tabId); result = {}; }
    else if (req.op === "dbg.send") {
      if (typeof req.method !== "string") throw new DebuggerError("bad_request", "dbg.send needs a method");
      const sessionId = typeof req.sessionId === "string" ? req.sessionId : undefined;
      const params = typeof req.params === "object" && req.params !== null ? req.params : undefined;
      result = (await ops.send(req.tabId, sessionId, req.method, params)) ?? {};
    } else throw new DebuggerError("bad_request", `the extension does not know the request ${req.op}`);
    link.sendLarge({ id: req.id, ok: true, result });
  } catch (e) {
    link.sendLarge({ id: req.id, ok: false, error: { cause: e instanceof DebuggerError ? e.cause : "cdp_error", message: messageOf(e) } });
  }
}
