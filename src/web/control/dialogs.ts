// Gate-owned dialogs (B1, design 5 6.4, spike cdp-relay-3): every JavaScript dialog in a session's tab is recorded, and
// the gate answers it by policy when nobody else does within `browser.dialogs.timeout_ms`, so no call hangs behind a dialog
// an engine does not handle. The policy has layers (config kind default < config site < site rule < session < call); `ask` hands the
// dialog to the AI for up to `ask_timeout_ms`. A tab that loops dialogs stops being answered; a tab whose dialog opened
// before the debugger attached (CDP cannot answer it) is blocked, and its commands fail at once. Only tabs a session owns
// are tracked here: the user's tabs and the reader's are never answered by the gate (RB3).
import type { Config } from "../../core/config.js";
import { SonbalError, type Clock } from "../../core/types.js";
import type { HookDialog, TabInfo } from "../extension/protocol.js";
import { registrableDomain } from "../login-hosts.js";
import { CdpError, SERVER_ERROR } from "./cdp.js";
import type { ControlEventKind } from "./events.js";
import type { SendContext } from "./relay.js";
import type { AttachResult, Backend, BackendEvent } from "./types.js";

/** This many dialogs in one tab within LOOP_WINDOW_MS is a dialog loop: auto-answers stop for the tab. */
export const LOOP_COUNT = 5;
export const LOOP_WINDOW_MS = 5_000;
/** A page hook's `dialog.called` with no CDP dialog within this long is a dialog CDP did not see (F28). */
export const HOOK_WAIT_MS = 500;
/** How long the renderer has to answer `Runtime.evaluate("1")` before a page-hook report counts as a real, blocking dialog. */
export const PROBE_MS = 300;
/** A page-hook report is probed twice, this long apart, before it blocks the tab. */
export const PROBE_GAP_MS = 300;
/** A gate answer that failed is sent again after these delays (the last one repeats) while the tab is the session's. */
export const RETRY_MS: readonly number[] = [500, 1_000, 2_000];
/** After this many failed gate answers the tab is blocked, so its commands fail at once instead of hanging. */
export const ANSWER_TRIES_BEFORE_BLOCK = 3;
/** browser.dialogs.timeout_ms as it is by default, and the wait instead of it when the call has no client that could answer. */
export const DIALOG_TIMEOUT_DEFAULT_MS = 3_000;
export const NO_CLIENT_MS = 150;
/** After a client answers, the dialog has this long to close before the gate answers it itself. */
export const CLIENT_GRACE_MS = 1_000;
/** A blocked tab is checked again (attached afresh) at most this often, when a command to it is refused. */
export const RECHECK_MS = 1_000;
/**
 * A tab blocked as unanswered (its arm heard nothing, so no dialog was confirmed: gate fix G3) is also attached again on
 * a timer this often, at most UNANSWERED_RECHECKS times: a false block under load ends once the page answers.
 */
export const UNANSWERED_RECHECK_MS = 3_000;
export const UNANSWERED_RECHECKS = 10;
/**
 * A dialog that opened on a tab's root session before the tab joined the session (a pop-up armed while it loads: its
 * dialog event reaches the daemon before the tab's own report) is kept this long, and taken up if the tab joins.
 */
export const EARLY_DIALOG_MS = 5_000;
/** At most this many tabs' early dialogs are kept (the oldest go first). */
const EARLY_TABS_MAX = 50;

export type DialogType = "alert" | "confirm" | "prompt" | "beforeunload";
export type DialogPolicy = "accept" | "dismiss" | { text: string } | "ask";
export interface OpenDialog {
  id: string; tab: number; type: DialogType; message: string; frameUrl: string; defaultPrompt: string; openedAt: number;
  via: "cdp" | "page-hook" | "pre-attach";
}
/** Why commands to a tab fail at once; `tab` is the tab the dialog is in (a same-site pop-up blocks its opener too). */
/** `unanswered`: no dialog was confirmed, the page only answered nothing while it was armed (gate fix G3). */
export type TabBlock = { kind: "blocked_by_dialog"; dialog?: HookDialog; tab: number; unanswered?: true } | { kind: "dialog_loop"; message: string; tab: number };
/** How a dialog ended, as `dialog.closed` records it. */
export interface DialogClosed { id: string; answeredBy: string; result?: boolean | "reloaded" | "blanked"; afterMs: number }
export type AskListener = (d: OpenDialog, closed: Promise<DialogClosed>) => void;

/** What the tracker uses of its session (ControlSession implements it). */
export interface DialogScope {
  readonly id: string;
  readonly backend: Backend;
  /** False once the session is ending: nobody can answer a dialog then, so the gate answers at once. */
  readonly live: boolean;
  readonly log: { info(m: string): void; warn(m: string): void };
  owns(tabId: number): boolean;
  owned(): TabInfo[];
  ownedTabs(): { tabId: number; how: string; openerTabId?: number }[];
  report(kind: ControlEventKind, detail: Record<string, unknown>): void;
}

type Answer = { accept: boolean; text?: string };
/**
 * Why a tab is blocked_by_dialog: its attach came back blocked (it is not attached, so attaching again checks it), or an
 * attached tab whose renderer stopped (a page-hook dialog, gate answers that kept failing: probing checks it).
 */
export type BlockVia = "pre-attach" | "page-hook" | "answer-failed";
type Timer = ReturnType<typeof setTimeout>;

interface Rec extends OpenDialog {
  /** The CDP sessions that reported it (undefined: the tab's root, kept first): it is answered on the first. */
  sessions: (string | undefined)[];
  timer?: Timer;
  /** Who is answering it now (the gate, a client through the tool), until it closes. */
  by?: string;
  inflight?: Promise<void>;
  /** A client's `Page.handleJavaScriptDialog` the relay passed on. */
  client?: { by: string; accept?: boolean };
  /** When the gate answers it (the timer's end). */
  deadline?: number;
  /** The policy of the call that was running when it opened (the top layer, kept after the call ends). */
  callPolicy?: DialogPolicy;
  /** The gate's answers that failed (not "No dialog is showing"). */
  fails?: number;
  closed: boolean;
  done: Promise<DialogClosed>;
  resolve(c: DialogClosed): void;
  reject(e: Error): void;
}

const DIALOG_TYPES: readonly DialogType[] = ["alert", "confirm", "prompt", "beforeunload"];
const NO_DIALOG = /No dialog is showing/i;
/** Commands that still pass to a blocked tab: answering, closing it, or showing it to the user. */
const PASS_BLOCKED: ReadonlySet<string> = new Set(["Page.handleJavaScriptDialog", "Target.closeTarget", "Target.activateTarget", "Page.bringToFront"]);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const secs = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
const unref = (t: Timer): Timer => { (t as { unref?: () => void }).unref?.(); return t; };

/** `scheme://registrable-domain` of a web (http, https) address; undefined for any other (about:, data:, file:, chrome-error:). */
function siteOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? `${u.protocol}//${registrableDomain(u.hostname)}` : undefined;
  } catch { return undefined; }
}

function answeredText(by: string, result: DialogClosed["result"], afterMs: number): string {
  const after = `after ${secs(afterMs)}`;
  if (result === "reloaded") return `automatically: the tab was reloaded ${after}`;
  if (result === "blanked") return `automatically: the tab was sent to about:blank (a dialog loop) ${after}`;
  const verb = result === undefined ? "" : ` (${result ? "accept" : "dismiss"})`;
  if (by === "automatically") return `automatically${verb} ${after}, no client answered`;
  if (by === "page or user") return `by the page or the user ${after}`;
  if (by === "browser_dialog") return `by the AI (browser_dialog)${verb} ${after}`;
  return `by client ${by}${verb} ${after}`;
}

export class DialogTracker {
  private readonly recs = new Map<string, Rec>();
  private seq = 0;
  private sessionPolicy: Partial<Record<DialogType, DialogPolicy>> = {};
  /** The running call's `onDialog` (one call runs per session at a time: the session's line). */
  private callPolicy: DialogPolicy | undefined;
  private atOnce = false;

  /** Runs a call that has nothing to answer a dialog with: one that opens meanwhile gets its policy's answer almost at once. */
  async prompt<T>(fn: () => Promise<T>): Promise<T> {
    this.atOnce = true;
    try { return await fn(); } finally { this.atOnce = false; }
  }
  private readonly askListeners = new Set<AskListener>();
  private readonly blocks = new Map<number, TabBlock>();
  private readonly blockVia = new Map<number, BlockVia>();
  /** The timed checks of unanswered blocks (G3), and how many ran. */
  private readonly unansweredTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly unansweredTries = new Map<number, number>();
  /** Dialog openings per tab in the last LOOP_WINDOW_MS. */
  private readonly loopTimes = new Map<number, number[]>();
  /** Tabs being sent to about:blank after a loop. */
  private readonly blanking = new Set<number>();
  /** How many dialog loops were caught per tab while the session holds it (a forced take watches it grow). */
  private readonly loopsCaught = new Map<number, number>();
  private readonly reloads = new Map<number, Timer>();
  private readonly hookNotes = new Map<number, { d: HookDialog; timer: Timer }>();
  /** Root-session dialogs of tabs not (yet) the session's, by tab, with when they came (EARLY_DIALOG_MS). */
  private readonly early = new Map<number, { at: number; params: Record<string, unknown> }[]>();
  private readonly lastCdp = new Map<number, number>();
  private readonly lastRecheck = new Map<number, number>();
  private readonly rechecking = new Set<number>();
  private disposed = false;

  /** `rules`: the dialog policies of the site rule that matches an address (a rule's `browser.dialogs`), if any. */
  constructor(
    private readonly session: DialogScope, private readonly cfg: () => Config["browser"]["dialogs"], private readonly clock: Clock,
    private readonly rules: (url: string) => Partial<Record<DialogType, DialogPolicy>> | undefined = () => undefined,
  ) {}

  // Policy

  /** The policy for a dialog of `type` in a frame at `url`: config kind default < config site < site rule < session policy < call (`call`, else the running call's). */
  policyFor(type: DialogType, url: string, call?: DialogPolicy): DialogPolicy {
    return this.layered(type, url, call ?? this.callPolicy);
  }

  private layered(type: DialogType, url: string, call: DialogPolicy | undefined): DialogPolicy {
    const cfg = this.cfg();
    let p: DialogPolicy = cfg[type];
    const site = this.siteRule(url);
    const forSite = site === undefined ? undefined : cfg.sites[site]?.[type];
    if (forSite !== undefined) p = forSite;
    const forRule = this.rules(url)?.[type];
    if (forRule !== undefined) p = forRule;
    const s = this.sessionPolicy[type];
    if (s !== undefined) p = s;
    if (call !== undefined) p = call;
    return p;
  }

  /** Sets the session's policy per kind (`browser_dialog policy`); a kind given as undefined goes back to the config. */
  setSessionPolicy(p: Partial<Record<DialogType, DialogPolicy>>): void {
    const next = { ...this.sessionPolicy };
    for (const [k, v] of Object.entries(p) as [DialogType, DialogPolicy | undefined][]) {
      if (!DIALOG_TYPES.includes(k)) continue;
      if (v === undefined) delete next[k]; else next[k] = v;
    }
    this.sessionPolicy = next;
  }

  /**
   * Runs a call with its `onDialog` as the top policy layer: a dialog that opens while `fn` runs takes it (and keeps it
   * for its timer, also after the call ended). The layer below comes back when `fn` settles, however it settles.
   */
  async withCallPolicy<T>(p: DialogPolicy | undefined, fn: () => Promise<T>): Promise<T> {
    if (p === undefined) return fn();
    const before = this.callPolicy;
    this.callPolicy = p;
    try {
      return await fn();
    } finally {
      this.callPolicy = before;
    }
  }

  /** The most specific `browser.dialogs.sites` host that `url` is on (the host itself or a subdomain). */
  private siteRule(url: string): string | undefined {
    let host: string;
    try { host = new URL(url).hostname.toLowerCase(); } catch { return undefined; }
    let best: string | undefined;
    for (const k of Object.keys(this.cfg().sites)) {
      if ((host === k || host.endsWith(`.${k}`)) && (best === undefined || k.length > best.length)) best = k;
    }
    return best;
  }

  /** The kind's own default, for an `ask` nobody answered (and while nobody can be asked): `ask` there means accept. */
  private kindDefault(type: DialogType): Exclude<DialogPolicy, "ask"> {
    const p = this.cfg()[type];
    return p === "ask" ? "accept" : p;
  }

  /** The answer the gate gives now: an `ask` becomes the kind's default. */
  private autoAnswerOf(r: Rec): Answer {
    // The call layer is the one of the call it opened in, not of whatever call runs now.
    const p = this.layered(r.type, r.frameUrl, r.callPolicy);
    const pol = p === "ask" ? this.kindDefault(r.type) : p;
    if (pol === "dismiss") return { accept: false };
    // A prompt keeps the page's own default text, as the extension's offline answers do.
    if (pol === "accept") return r.type === "prompt" ? { accept: true, text: r.defaultPrompt } : { accept: true };
    return r.type === "prompt" ? { accept: true, text: pol.text } : { accept: true };
  }

  // Reading

  /** Whether a CDP dialog is open in the tab (one the gate can answer). */
  hasOpen(tabId: number): boolean {
    return this.openOn(tabId).some((r) => r.via === "cdp");
  }

  /**
   * Whether the tab is in a dialog loop now: being sent to about:blank, or blocked by a loop whose page still raised a
   * dialog within LOOP_WINDOW_MS. A block whose page went quiet (it has not navigated since) is not a loop any more.
   */
  inLoop(tabId: number): boolean {
    if (this.blanking.has(tabId)) return true;
    if (this.blocks.get(tabId)?.kind !== "dialog_loop") return false;
    const now = this.clock.now();
    return (this.loopTimes.get(tabId) ?? []).some((t) => now - t <= LOOP_WINDOW_MS);
  }

  /** How many dialog loops were caught in the tab while the session holds it (0 for none). */
  loopsIn(tabId: number): number { return this.loopsCaught.get(tabId) ?? 0; }

  /** The dialogs open now, oldest first. */
  open(): OpenDialog[] {
    return [...this.recs.values()].filter((r) => !r.closed).sort((a, b) => a.openedAt - b.openedAt).map((r) => this.publicOf(r));
  }

  /**
   * Why commands to `tabId` fail at once, if they do: its own block, or that of any session tab on the same site (Chrome
   * gives a site one renderer process, so a dialog in a pop-up stops its opener and siblings too; spike 3, consequence 7).
   */
  blockFor(tabId: number): TabBlock | undefined {
    if (this.blocks.size === 0) return undefined;
    const own = this.blocks.get(tabId);
    if (own) return { ...own };
    const site = this.siteOfTab(tabId);
    if (site === undefined) return undefined;
    for (const [t, b] of this.blocks) if (this.siteOfTab(t) === site) return { ...b };
    return undefined;
  }

  /** How a blocked_by_dialog block came about (a dialog that stood open at the attach, a page-hook report, answers that failed). */
  blockSource(tabId: number): BlockVia | undefined { return this.blockVia.get(tabId); }

  /** Listens for dialogs whose policy is `ask`: called at once with the dialog and a promise of how it ended (never unhandled). */
  onAsk(l: AskListener): () => void {
    this.askListeners.add(l);
    return () => { this.askListeners.delete(l); };
  }

  // Answering

  /** Answers an open dialog (`browser_dialog answer`); "No dialog is showing" closes its record. */
  async answer(id: string, a: { accept: boolean; text?: string; by?: string }): Promise<void> {
    const r = this.recs.get(id);
    if (!r || r.closed) throw new SonbalError("bad_request", `no dialog ${id} is open in this browser session`);
    if (r.via !== "cdp") {
      throw new SonbalError("blocked_by_dialog", `dialog ${id} in tab ${r.tab} opened before the debugger attached: the debugger cannot answer it`, {
        next_steps: [`Close it in the browser (browser_tabs show ${r.tab}), or reload the tab (browser_tabs reload ${r.tab}; the page's state is lost).`],
      });
    }
    const by = a.by ?? "browser_dialog";
    if (r.inflight && r.by !== by) {
      throw new SonbalError("bad_request", `dialog ${id} is being answered already (${r.by === "automatically" ? "by the gate, by policy" : `by ${r.by ?? "another answer"}`})`, {
        next_steps: ["Read the events: dialog.closed tells how it was answered."],
      });
    }
    await this.send(r, { accept: a.accept, ...(a.text !== undefined ? { text: a.text } : {}) }, by);
  }

  /**
   * Before a tab is let go (release, end; the end order's step 1): its open dialogs are answered by policy (an `ask` by the
   * kind's default), and the answers are waited for, at most the dialog timeout.
   */
  async beforeDetach(tabId: number): Promise<void> {
    const open = this.openOn(tabId).filter((r) => r.via === "cdp");
    if (open.length === 0) return;
    const work = Promise.allSettled(open.map((r) => this.send(r, this.autoAnswerOf(r), "automatically")));
    let t: Timer | undefined;
    const cap = new Promise<void>((resolve) => { t = unref(setTimeout(resolve, this.cfg().timeout_ms)); });
    try { await Promise.race([work, cap]); } finally { clearTimeout(t); }
  }

  /** Sends one answer; the record closes when it was taken, or when Chrome says no dialog is showing. */
  private send(r: Rec, a: Answer, by: string): Promise<void> {
    if (r.closed) return Promise.resolve();
    if (r.inflight) return r.inflight;
    this.clearTimer(r);
    r.by = by;
    const params = { accept: a.accept, ...(a.text !== undefined ? { promptText: a.text } : {}) };
    const p = (async () => {
      try {
        await this.session.backend.send(r.tab, r.sessions[0], "Page.handleJavaScriptDialog", params);
        this.close(r, by, a.accept);
        // The answer went through after failing: the tab answers again.
        if (this.blockVia.get(r.tab) === "answer-failed") this.unblock(r.tab, by, undefined, false);
      } catch (e) {
        if (NO_DIALOG.test(errorText(e))) {
          // Somebody else closed it first: a client whose answer we saw, else the page or the user.
          this.close(r, r.client?.by ?? "page or user", r.client?.accept);
          return;
        }
        r.by = undefined;
        if (by === "automatically") this.answerFailed(r, e);
        // Another answer that failed leaves the dialog to the gate at its own deadline: never later (repeated failures
        // must not postpone it), never earlier (an ask keeps its window).
        else if (!this.disposed && this.session.owns(r.tab) && r.deadline !== undefined) this.schedule(r, Math.max(0, r.deadline - this.clock.now()));
        throw e;
      } finally {
        r.inflight = undefined;
      }
    })();
    r.inflight = p;
    return p;
  }

  // Hooks of the session

  /** The "dialogs" stage of the session's pipeline: a client's answer is noted; a command to a blocked tab fails at once. */
  check(c: SendContext): void {
    if (c.tabId === undefined) return;
    if (c.method === "Page.handleJavaScriptDialog") { this.clientAnswer(c); return; }
    if (PASS_BLOCKED.has(c.method)) return;
    const b = this.blockFor(c.tabId);
    if (!b) return;
    if (b.kind === "blocked_by_dialog") this.recheck(b.tab);
    throw new CdpError(SERVER_ERROR, this.blockMessage(b, c.tabId), { cause: b.kind });
  }

  private blockMessage(b: TabBlock, tabId: number): string {
    const head = b.tab === tabId ? `tab ${tabId} is blocked` : `tab ${tabId} is blocked through tab ${b.tab} (the same site, so one renderer for both)`;
    if (b.kind === "dialog_loop") {
      return `${head}: ${LOOP_COUNT} dialogs opened within ${LOOP_WINDOW_MS / 1000} s (a dialog loop), so they are not answered automatically any more: reload tab ${b.tab} (browser_tabs reload) or close it`;
    }
    if (b.unanswered) {
      return `${head}: the page did not answer while it was being attached, so a JavaScript dialog may be open (none was confirmed); the gate checks the tab again on each command and lifts the block once the page answers: try again shortly, close a dialog in the browser (browser_tabs show ${b.tab}), or reload tab ${b.tab} (browser_tabs reload; the page's state is lost)`;
    }
    if (this.reloads.has(b.tab)) {
      return `${head} by a JavaScript dialog the debugger cannot answer; the gate reloads tab ${b.tab} shortly (browser.dialogs.pre_attach is reload): try again in a few seconds`;
    }
    return `${head} by a JavaScript dialog the debugger cannot answer: close it in the browser (browser_tabs show ${b.tab}), or reload tab ${b.tab} (browser_tabs reload; the page's state is lost)`;
  }

  /** A backend event of the session (cdp events of owned tabs only, from the relay). */
  onEvent(e: BackendEvent): void {
    if (this.disposed) return;
    if (e.kind === "cdp") {
      if (!this.session.owns(e.tabId)) return;
      const p = isObj(e.params) ? e.params : {};
      if (e.method === "Page.javascriptDialogOpening") this.opened(e.tabId, e.sessionId, p);
      else if (e.method === "Page.javascriptDialogClosed") this.closedByChrome(e.tabId, e.sessionId, p);
      else if (e.method === "Page.frameNavigated" && e.sessionId === undefined && isObj(p.frame) && p.frame.parentId === undefined) {
        // A new document (a reload, a navigation) ends a dialog loop's block; a loop that goes on is caught again.
        if (this.blocks.get(e.tabId)?.kind === "dialog_loop") this.blocks.delete(e.tabId);
      }
    } else if (e.kind === "tab" && e.what === "removed") this.tabGone(e.tab.tabId);
    else if (e.kind === "detached" && e.reason === "target_closed") this.tabGone(e.tabId);
  }

  /**
   * How a tab of the session was attached (opened, taken, armed again): a `blocked` attach (a dialog stood open, so the
   * renderer took no command) blocks the tab and logs tab.blocked with what the page hook saw; an armed one ends a block.
   * `o.popup`: the tab is a pop-up joining the session now, whose arm may have seen its load dialog before it joined.
   */
  attached(tabId: number, armed: AttachResult, o: { popup?: boolean } = {}): void {
    if (this.disposed || !this.session.owns(tabId)) return;
    const early = this.early.get(tabId);
    this.early.delete(tabId);
    if ("blocked" in armed) { this.block(tabId, armed.blocked.dialog, "pre-attach", true, armed.blocked.unanswered === true); return; }
    // An attached tab answers "armed" at once whatever its renderer does: only a pre-attach block lifts here.
    if (this.blockVia.get(tabId) === "pre-attach") this.unblock(tabId, "page or user");
    // A dialog its arm saw before the tab was the session's: tracked now, and answered by policy like any other. Its timer
    // starts here, when the tab joins, so the answer can come up to EARLY_DIALOG_MS later than for a dialog seen at once
    // (in practice the pop-up joins right after its arm saw the dialog: the e2e answer still came at 3.0 s).
    const now = this.clock.now();
    if (o.popup) for (const x of early ?? []) if (now - x.at <= EARLY_DIALOG_MS) this.opened(tabId, undefined, x.params);
  }

  /**
   * A command to the tab failed blocked_by_dialog in the backend: its attachment was gone (Chrome let go, or the service
   * worker restarted) and attaching again met a dialog that opened meanwhile. The tab is attached afresh once, so the block
   * is recorded with what the page hook saw (tab.blocked), its commands fail at once and pre_attach applies.
   */
  sendBlocked(tabId: number): void {
    if (this.disposed || !this.session.owns(tabId) || this.blocks.has(tabId) || this.rechecking.has(tabId)) return;
    this.rechecking.add(tabId);
    void this.session.backend.attach(tabId).then((r) => this.attached(tabId, r), (e: unknown) => this.warn(`attaching tab ${tabId} again after a command found a dialog`, e))
      .finally(() => { this.rechecking.delete(tabId); });
  }

  /** A root-session dialog event of a tab the session does not own (yet), from the relay: kept for a moment (EARLY_DIALOG_MS). */
  unownedDialog(e: Extract<BackendEvent, { kind: "cdp" }>): void {
    if (this.disposed || e.sessionId !== undefined || this.session.owns(e.tabId)) return;
    if (e.method === "Page.javascriptDialogClosed") { this.early.delete(e.tabId); return; }
    if (e.method !== "Page.javascriptDialogOpening" || !isObj(e.params)) return;
    const now = this.clock.now();
    const kept = (this.early.get(e.tabId) ?? []).filter((x) => now - x.at <= EARLY_DIALOG_MS);
    kept.push({ at: now, params: e.params });
    this.early.delete(e.tabId);
    this.early.set(e.tabId, kept);
    while (this.early.size > EARLY_TABS_MAX) this.early.delete(this.early.keys().next().value!);
  }

  /**
   * F28: what the page hook saw (`dialog.called`) in an attached tab. With no CDP dialog in the tab (or its same-renderer
   * tabs) within HOOK_WAIT_MS, the renderer is probed: a real modal does not answer, a forged report does (it is dropped).
   */
  noteHook(tabId: number, d: HookDialog): void {
    if (this.disposed || !this.session.owns(tabId)) return;
    if (this.blocks.get(tabId)?.kind === "blocked_by_dialog") { this.block(tabId, d, "page-hook"); return; }
    if (this.cdpSeen(tabId)) return;
    const old = this.hookNotes.get(tabId);
    if (old) clearTimeout(old.timer);
    this.hookNotes.set(tabId, { d, timer: unref(setTimeout(() => { void this.hookExpired(tabId, d); }, HOOK_WAIT_MS)) });
  }

  /** The tab left the session (released, taken by another, closed): nothing of it is kept. */
  forget(tabId: number): void {
    for (const r of this.openOn(tabId)) {
      this.clearTimer(r);
      r.closed = true;
      this.recs.delete(r.id);
      r.reject(new SonbalError("bad_request", `tab ${tabId} left the browser session`));
    }
    this.stopUnanswered(tabId);
    this.blocks.delete(tabId);
    this.blockVia.delete(tabId);
    this.loopTimes.delete(tabId);
    this.blanking.delete(tabId);
    this.loopsCaught.delete(tabId);
    const reload = this.reloads.get(tabId);
    if (reload) clearTimeout(reload);
    this.reloads.delete(tabId);
    const note = this.hookNotes.get(tabId);
    if (note) clearTimeout(note.timer);
    this.hookNotes.delete(tabId);
    this.lastCdp.delete(tabId);
    this.lastRecheck.delete(tabId);
  }

  /** The session ended: every timer stops, and what still waited on an open dialog is told so. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const tab of new Set([...[...this.recs.values()].map((r) => r.tab), ...this.blocks.keys(), ...this.reloads.keys(), ...this.hookNotes.keys()])) {
      for (const r of this.openOn(tab)) {
        this.clearTimer(r);
        r.closed = true;
        r.reject(new SonbalError("unreachable", "the browser session ended before the dialog was answered"));
      }
      this.forget(tab);
    }
    this.recs.clear();
    this.askListeners.clear();
  }

  // Inside

  private publicOf(r: Rec): OpenDialog {
    return { id: r.id, tab: r.tab, type: r.type, message: r.message, frameUrl: r.frameUrl, defaultPrompt: r.defaultPrompt, openedAt: r.openedAt, via: r.via };
  }

  private openOn(tabId: number): Rec[] {
    return [...this.recs.values()].filter((r) => r.tab === tabId && !r.closed).sort((a, b) => a.openedAt - b.openedAt);
  }

  private clearTimer(r: Rec): void {
    if (r.timer !== undefined) clearTimeout(r.timer);
    r.timer = undefined;
  }

  private schedule(r: Rec, ms: number): void {
    this.clearTimer(r);
    r.deadline = this.clock.now() + ms;
    r.timer = unref(setTimeout(() => this.expired(r), ms));
  }

  private add(tab: number, f: Pick<OpenDialog, "type" | "message" | "frameUrl" | "defaultPrompt" | "via">, sessions: (string | undefined)[], extra: Record<string, unknown> = {}): Rec {
    let resolve!: (c: DialogClosed) => void;
    let reject!: (e: Error) => void;
    const done = new Promise<DialogClosed>((res, rej) => { resolve = res; reject = rej; });
    // F30: a listener may drop the promise; its rejection (the session ended first) must never be unhandled.
    done.catch(() => {});
    const r: Rec = { ...f, id: `d${++this.seq}`, tab, openedAt: this.clock.now(), sessions, closed: false, done, resolve, reject };
    this.recs.set(r.id, r);
    this.session.report("dialog.opened", { tabId: tab, id: r.id, dialog: r.type, message: r.message, frameUrl: r.frameUrl, via: r.via, ...extra });
    return r;
  }

  private close(r: Rec, by: string, result?: DialogClosed["result"], how?: string): void {
    if (r.closed) return;
    r.closed = true;
    this.clearTimer(r);
    this.recs.delete(r.id);
    const afterMs = this.clock.now() - r.openedAt;
    const decision = by === "automatically" && r.type === "confirm" && result === true ? { decision: "accepted confirm automatically" } : {};
    this.session.report("dialog.closed", {
      tabId: r.tab, id: r.id, dialog: r.type, answered: how ?? answeredText(by, result, afterMs), answeredBy: by,
      ...(result !== undefined ? { result } : {}), afterMs, ...decision,
    });
    r.resolve({ id: r.id, answeredBy: by, ...(result !== undefined ? { result } : {}), afterMs });
  }

  /** `Page.javascriptDialogOpening` on the tab's root or a child session. */
  private opened(tab: number, sid: string | undefined, p: Record<string, unknown>): void {
    const type = DIALOG_TYPES.includes(p.type as DialogType) ? p.type as DialogType : "alert";
    const message = str(p.message);
    const frameUrl = str(p.url);
    // One dialog reported on the root and on a child session is one record.
    const same = this.openOn(tab).find((r) => r.via === "cdp" && r.type === type && r.message === message && r.frameUrl === frameUrl && !r.sessions.includes(sid));
    if (same) {
      if (sid === undefined) same.sessions.unshift(sid); else same.sessions.push(sid);
      return;
    }
    this.lastCdp.set(tab, this.clock.now());
    for (const t of [tab, ...this.sameRenderer(tab)]) {
      const n = this.hookNotes.get(t);
      if (n) { clearTimeout(n.timer); this.hookNotes.delete(t); }
    }
    const policy = this.policyFor(type, frameUrl);
    const r = this.add(tab, { type, message, frameUrl, defaultPrompt: str(p.defaultPrompt), via: "cdp" }, [sid], { policy: typeof policy === "string" ? policy : "text" });
    if (this.callPolicy !== undefined) r.callPolicy = this.callPolicy;
    if (this.looping(tab, r)) return;
    if (!this.session.live) {
      // The session is ending: no client can answer any more (a beforeunload of a tab it closes, say).
      void this.send(r, this.autoAnswerOf(r), "automatically").catch((e: unknown) => this.warn(`answering a dialog in tab ${tab}`, e));
      return;
    }
    if (policy === "ask") {
      this.schedule(r, this.cfg().ask_timeout_ms);
      const d = this.publicOf(r);
      for (const l of [...this.askListeners]) {
        try { l(d, r.done); } catch (e) { this.warn("a dialog listener", e); }
      }
      return;
    }
    // A time the user set is kept; the default only leaves room for a client, and a call that has none does without it.
    const ms = this.cfg().timeout_ms;
    this.schedule(r, this.atOnce && ms === DIALOG_TIMEOUT_DEFAULT_MS ? NO_CLIENT_MS : ms);
  }

  /** Counts the opening; true when the tab is in a dialog loop (now or already): its dialogs are not answered automatically. */
  private looping(tab: number, r: Rec): boolean {
    const now = this.clock.now();
    const times = (this.loopTimes.get(tab) ?? []).filter((t) => now - t <= LOOP_WINDOW_MS);
    times.push(now);
    this.loopTimes.set(tab, times);
    if (this.blanking.has(tab) || this.blocks.get(tab)?.kind === "dialog_loop") return true;
    if (times.length < LOOP_COUNT) return false;
    this.loopsCaught.set(tab, this.loopsIn(tab) + 1);
    for (const o of this.openOn(tab)) this.clearTimer(o);
    // A taken tab is the user's: it is never sent away, only reported.
    const taken = this.session.ownedTabs().find((t) => t.tabId === tab)?.how === "taken";
    const then = this.cfg().loop === "blank" && !taken ? "blank" : "report";
    this.session.report("dialog.loop", { tabId: tab, dialog: r.type, message: r.message, count: times.length, then });
    if (then === "report") {
      this.blocks.set(tab, { kind: "dialog_loop", message: r.message, tab });
      return true;
    }
    this.blanking.add(tab);
    this.session.backend.updateTab(tab, { url: "about:blank" }).then(() => {
      this.blanking.delete(tab);
      this.loopTimes.delete(tab);
      for (const o of this.openOn(tab)) this.close(o, "automatically", "blanked");
    }, (e: unknown) => {
      this.blanking.delete(tab);
      this.warn(`sending tab ${tab} to about:blank after a dialog loop`, e);
      // Not blanked: the tab is blocked instead, so its commands fail rather than hang.
      if (this.session.owns(tab)) this.blocks.set(tab, { kind: "dialog_loop", message: r.message, tab });
    });
    return true;
  }

  /** `Page.javascriptDialogClosed`: whoever was answering it, else the page or the user. */
  private closedByChrome(tab: number, sid: string | undefined, p: Record<string, unknown>): void {
    const r = this.openOn(tab).find((x) => x.via === "cdp" && x.sessions.includes(sid));
    if (!r) return;
    const by = r.by ?? r.client?.by ?? "page or user";
    this.close(r, by, typeof p.result === "boolean" ? p.result : undefined);
  }

  /** A client's `Page.handleJavaScriptDialog`: the gate waits CLIENT_GRACE_MS for the dialog to close, then answers itself. */
  private clientAnswer(c: SendContext): void {
    const open = this.openOn(c.tabId!).filter((r) => r.via === "cdp");
    const r = open.find((x) => x.sessions.includes(c.child)) ?? open[0];
    if (!r) return;
    r.client = { by: c.clientId, ...(typeof c.params.accept === "boolean" ? { accept: c.params.accept } : {}) };
    if (r.timer === undefined || r.deadline === undefined) return;
    // Never later than it was: min(deadline, now + grace), so answers cannot push the gate's answer back again and again.
    const now = this.clock.now();
    const at = Math.min(r.deadline, now + CLIENT_GRACE_MS);
    if (at < r.deadline) this.schedule(r, at - now);
  }

  /**
   * The gate's own answer failed: it is sent again with backoff while the tab is the session's; after
   * ANSWER_TRIES_BEFORE_BLOCK failures the tab is blocked, so its commands fail at once instead of hanging.
   */
  private answerFailed(r: Rec, e: unknown): void {
    const fails = (r.fails ?? 0) + 1;
    r.fails = fails;
    if (this.disposed || r.closed || !this.session.owns(r.tab)) return;
    if (fails === 1) this.warn(`answering a dialog in tab ${r.tab} (it is tried again)`, e);
    if (fails === ANSWER_TRIES_BEFORE_BLOCK) {
      this.warn(`answering a dialog in tab ${r.tab} ${fails} times (the tab is blocked until it answers)`, e);
      this.block(r.tab, { type: r.type, message: r.message, frameUrl: r.frameUrl }, "answer-failed", false);
    }
    this.schedule(r, RETRY_MS[Math.min(fails, RETRY_MS.length) - 1]!);
  }

  /** The timer of a dialog ran out: the gate answers it by policy (an `ask` by the kind's default). */
  private expired(r: Rec): void {
    r.timer = undefined;
    if (r.closed || r.inflight || this.disposed || !this.session.owns(r.tab)) return;
    if (this.blanking.has(r.tab) || this.blocks.get(r.tab)?.kind === "dialog_loop") return;
    void this.send(r, this.autoAnswerOf(r), "automatically").catch(() => { /* logged and retried by answerFailed */ });
  }

  private tabGone(tabId: number): void {
    this.early.delete(tabId);
    for (const r of this.openOn(tabId)) {
      const by = r.by ?? r.client?.by ?? "page or user";
      this.close(r, by, undefined, `the tab closed after ${secs(this.clock.now() - r.openedAt)}`);
    }
    this.forget(tabId);
  }

  /** The tab's renderer is stuck on a dialog CDP cannot answer: commands to it fail at once (blocked_by_dialog). */
  private block(tabId: number, d: HookDialog | undefined, via: BlockVia, addRecord = true, unanswered = false): void {
    const recordVia = via === "pre-attach" ? "pre-attach" : "page-hook";
    const cur = this.blocks.get(tabId);
    if (cur?.kind === "blocked_by_dialog") {
      // A block confirmed since (a dialog, the browser answering) is not unanswered any more; an unanswered one stays checked.
      if (!unanswered && cur.unanswered) { delete cur.unanswered; this.stopUnanswered(tabId); }
      else if (unanswered && cur.unanswered) this.scheduleUnanswered(tabId);
      // Known already (an attach checked again, a hook report on a blocked tab): only a dialog not known yet is added.
      if (!cur.dialog && d) {
        cur.dialog = d;
        if (addRecord) this.add(tabId, { type: d.type, message: d.message, frameUrl: d.frameUrl, defaultPrompt: "", via: recordVia }, []);
      }
      return;
    }
    this.blocks.set(tabId, { kind: "blocked_by_dialog", ...(d ? { dialog: d } : {}), tab: tabId, ...(unanswered ? { unanswered: true as const } : {}) });
    this.blockVia.set(tabId, via);
    this.session.report("tab.blocked", { tabId, ...(d ? { dialog: d.type, message: d.message } : {}), via, ...(unanswered ? { unanswered: true } : {}) });
    if (unanswered) { this.unansweredTries.set(tabId, 0); this.scheduleUnanswered(tabId); }
    if (d && addRecord) this.add(tabId, { type: d.type, message: d.message, frameUrl: d.frameUrl, defaultPrompt: "", via: recordVia }, []);
    // A tab Sonbal opened may be reloaded (its state is the AI's); a taken tab is the user's and is only reported.
    const how = this.session.ownedTabs().find((t) => t.tabId === tabId)?.how;
    if (this.cfg().pre_attach === "reload" && how !== undefined && how !== "taken" && !this.reloads.has(tabId)) {
      this.reloads.set(tabId, unref(setTimeout(() => { void this.reload(tabId); }, this.cfg().timeout_ms)));
    }
  }

  /** Lifts a blocked_by_dialog: its page-hook and pre-attach records close; with `closeCdp`, its CDP records too (none can be showing). */
  /** The next timed check of an unanswered block (at most UNANSWERED_RECHECKS). */
  private scheduleUnanswered(tabId: number): void {
    const tries = this.unansweredTries.get(tabId) ?? 0;
    if (this.disposed || this.unansweredTimers.has(tabId) || tries >= UNANSWERED_RECHECKS) return;
    this.unansweredTries.set(tabId, tries + 1);
    this.unansweredTimers.set(tabId, unref(setTimeout(() => {
      this.unansweredTimers.delete(tabId);
      const b = this.blocks.get(tabId);
      if (this.disposed || !this.session.owns(tabId) || b?.kind !== "blocked_by_dialog" || !b.unanswered || this.rechecking.has(tabId)) return;
      this.rechecking.add(tabId);
      void this.session.backend.attach(tabId).then((r) => this.attached(tabId, r), (e: unknown) => this.warn(`checking tab ${tabId} again (it answered nothing while it was armed)`, e))
        .finally(() => { this.rechecking.delete(tabId); });
    }, UNANSWERED_RECHECK_MS)));
  }

  private stopUnanswered(tabId: number): void {
    const t = this.unansweredTimers.get(tabId);
    if (t) clearTimeout(t);
    this.unansweredTimers.delete(tabId);
    this.unansweredTries.delete(tabId);
  }

  private unblock(tabId: number, by: string, result?: DialogClosed["result"], closeCdp = false): void {
    if (this.blocks.get(tabId)?.kind !== "blocked_by_dialog") return;
    this.stopUnanswered(tabId);
    this.blocks.delete(tabId);
    this.blockVia.delete(tabId);
    const t = this.reloads.get(tabId);
    if (t) clearTimeout(t);
    this.reloads.delete(tabId);
    for (const r of this.openOn(tabId)) if (r.via !== "cdp" || closeCdp) this.close(r, r.via === "cdp" ? r.client?.by ?? by : by, r.via === "cdp" ? r.client?.accept : result);
  }

  /** pre_attach: reload. The page's state is lost; the tab is attached again, and a dialog that comes back is a CDP one. */
  private async reload(tabId: number): Promise<void> {
    this.reloads.delete(tabId);
    if (this.disposed || !this.session.owns(tabId) || this.blocks.get(tabId)?.kind !== "blocked_by_dialog") return;
    try {
      await this.session.backend.reloadTab(tabId);
      const r = await this.session.backend.attach(tabId);
      if (this.disposed || !this.session.owns(tabId)) return;
      if ("blocked" in r) { this.session.log.warn(`browser session ${this.session.id}: tab ${tabId} is still blocked by a dialog after its reload`); return; }
      this.unblock(tabId, "automatically", "reloaded");
    } catch (e) {
      this.warn(`reloading tab ${tabId}, which a dialog blocked`, e);
    }
  }

  /**
   * A refused command checks a blocked tab again (at most once per RECHECK_MS): the user may have closed the dialog. A tab
   * whose attach came back blocked is attached again; an attached tab is probed (its attach answers armed whatever the
   * renderer does), and its block lifts only when the renderer answers.
   */
  private recheck(tabId: number): void {
    const now = this.clock.now();
    const last = this.lastRecheck.get(tabId);
    if (this.rechecking.has(tabId) || (last !== undefined && now - last < RECHECK_MS)) return;
    this.lastRecheck.set(tabId, now);
    this.rechecking.add(tabId);
    const done = (): void => { this.rechecking.delete(tabId); };
    if (this.blockVia.get(tabId) === "pre-attach") {
      void this.session.backend.attach(tabId).then((r) => this.attached(tabId, r), () => {}).finally(done);
      return;
    }
    void this.probe(tabId).then((answered) => {
      if (answered && !this.disposed && this.session.owns(tabId) && this.blockVia.get(tabId) !== "pre-attach") this.unblock(tabId, "page or user", undefined, true);
    }).finally(done);
  }

  private async hookExpired(tabId: number, d: HookDialog): Promise<void> {
    this.hookNotes.delete(tabId);
    if (this.disposed || !this.session.owns(tabId) || this.cdpSeen(tabId)) return;
    const gone = (): boolean => this.disposed || !this.session.owns(tabId) || this.cdpSeen(tabId);
    const dropped = (): void => {
      // A real modal stops the renderer; this one answers, so the report was the page's own. Its text is not logged.
      this.session.log.info(`browser session ${this.session.id}: a page-reported dialog.called in tab ${tabId} was dropped: the page still answers`);
    };
    // Twice, PROBE_GAP_MS apart: one slow answer (a busy page) does not block the tab.
    if (await this.probe(tabId)) { if (!gone()) dropped(); return; }
    await new Promise<void>((resolve) => { unref(setTimeout(resolve, PROBE_GAP_MS)); });
    if (gone()) return;
    if (await this.probe(tabId)) { if (!gone()) dropped(); return; }
    if (gone()) return;
    this.block(tabId, d, "page-hook");
  }

  /** True when the renderer answers `Runtime.evaluate("1")` within PROBE_MS. */
  private probe(tabId: number): Promise<boolean> {
    return new Promise((resolve) => {
      const t = unref(setTimeout(() => resolve(false), PROBE_MS));
      this.session.backend.send(tabId, undefined, "Runtime.evaluate", { expression: "1" })
        .then(() => { clearTimeout(t); resolve(true); }, () => { clearTimeout(t); resolve(false); });
    });
  }

  /** A CDP dialog opened in the tab or a same-renderer tab within HOOK_WAIT_MS, or one is open there. */
  private cdpSeen(tabId: number): boolean {
    const now = this.clock.now();
    for (const t of [tabId, ...this.sameRenderer(tabId)]) {
      const last = this.lastCdp.get(t);
      if (last !== undefined && now - last <= HOOK_WAIT_MS) return true;
      if (this.openOn(t).some((r) => r.via === "cdp")) return true;
    }
    return false;
  }

  /** The tab's opener and pop-ups among the session's tabs. */
  private related(tabId: number): number[] {
    const own = this.session.ownedTabs();
    const opener = own.find((t) => t.tabId === tabId)?.openerTabId;
    const out = own.filter((t) => t.openerTabId === tabId).map((t) => t.tabId);
    if (opener !== undefined && own.some((t) => t.tabId === opener)) out.unshift(opener);
    return out.filter((t) => t !== tabId);
  }

  /** The tabs that may share `tabId`'s renderer: its opener and pop-ups, and every session tab on its site. */
  private sameRenderer(tabId: number): number[] {
    const site = this.siteOfTab(tabId);
    const out = new Set(this.related(tabId));
    if (site !== undefined) for (const t of this.session.owned()) if (t.tabId !== tabId && siteOf(t.url) === site) out.add(t.tabId);
    return [...out];
  }

  /** The site of a session tab's address; undefined for a non-web address, which is never same-site with anything. */
  private siteOfTab(tabId: number): string | undefined {
    return siteOf(this.session.owned().find((t) => t.tabId === tabId)?.url);
  }

  private warn(what: string, e: unknown): void {
    this.session.log.warn(`browser session ${this.session.id}: ${what} failed: ${errorText(e)}`);
  }
}
