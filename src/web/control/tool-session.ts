// Tool sessions (B2, design 5 6.3 and 7): a ToolSession is what Sonbal's browser tools hold of one B1 ControlSession: its
// call line (SessionQueue), its current tab, its tabs' downloads (SessionDownloads, Task 14), the engine processes it runs
// (agent-browser's daemon, the browser_run child: Tasks 15 and 20) and the engine aliases they connect on. It closes with
// its control session, at every end (ControlSessions.onEnded): the idle sweep, `end`, and the daemon's stop.
import type { CallHandle, CallQueue } from "../../core/calls.js";
import { SonbalError } from "../../core/types.js";
import type { CallTracker } from "../../mcp/calls/tracker.js";
import type { EngineStatus } from "./diagnose.js";
import { AutofillWatch } from "./autofill.js";
import type { LoginAsk, LoginRequest } from "./login.js";
import { QuietState } from "./quiet.js";
import { SessionDownloads } from "./downloads.js";
import { SessionSecrets } from "./session-secrets.js";
import type { CdpGate, Control, EngineAliasName } from "./gate.js";
import { SessionQueue } from "./queue.js";
import { sessionId, type ControlCore, type ControlSession, type SessionKey } from "./session.js";
import { untilAborted, type DownloadDone } from "./types.js";
import { errorText } from "../../core/util.js";

/** One engine process of a tool session (agent-browser's daemon, the browser_run child). */
export interface EngineProc {
  name: string;
  alive(): boolean;
  /** When it last answered (epoch ms), if it has. */
  lastAnswer?: number;
  /** Restarts it (browser_tabs reset): a call it runs fails with `reason`, the tabs stay. */
  reset(reason?: string): Promise<void>;
  /** Stops it for good (the session's end, the daemon's stop). */
  close(): Promise<void>;
  /** Ends it at once, when its close did not settle within ENGINE_CLOSE_MS (an engine that can be killed has it). */
  kill?(): void;
  /** A tab left the session (closed, released, replaced): an engine that holds on to that tab lets go of it. */
  tabLeft?(tabId: number): void;
}

/** What browser_login keeps of a sign-in that is not finished (needs_user), so `wait` can judge it (B3, pre-flight Q5). */
export interface LoginContext { req: LoginRequest; site: string; url: string; origin: string; method: "chrome" | "vault"; asks?: LoginAsk }

/** How long one engine's close may take when the tool session closes: a close that never settles must not hold the session's end. */
export const ENGINE_CLOSE_MS = 10_000;
/** How long a pipe's Page.bringToFront may take. */
const SHOW_TIMEOUT_MS = 5_000;
/** What a running engine call fails with when browser_tabs reset restarts its engine. */
export const RESET_REASON = "reset by browser_tabs reset";

/**
 * The engine registry of a tool session. An engine added once the session has closed is refused (and closed): nothing of
 * an engine outlives its session.
 */
class EngineMap extends Map<string, EngineProc> {
  constructor(private readonly gone: () => SonbalError | undefined, private readonly dispose: (e: EngineProc) => void) { super(); }
  override set(key: string, e: EngineProc): this {
    const refused = this.gone();
    if (refused) { this.dispose(e); throw refused; }
    return super.set(key, e);
  }
}

/** The tool sessions' face of one control session: its line, its current tab, its engines and their aliases. */
export class ToolSession {
  /** The session's engine processes by name (Tasks 15 and 20 add theirs); diagnosis lists them (ToolSessions). */
  readonly engines: Map<string, EngineProc> = new EngineMap(
    () => (this.closing ? new SonbalError("bad_request", `the browser session "${this.session.label}" has ended`) : undefined),
    (e) => { void this.closeEngine(e); },
  );
  private currentTab: number | undefined;
  /** The tabs the tools used, the most recent last (each once): a closed current tab falls back along it. */
  private readonly used: number[] = [];
  /** The engine aliases given to this session's engines, by engine (one each). */
  private readonly aliases = new Map<EngineAliasName, { ws: string; http: string; drop(): void }>();
  private closing: Promise<void> | undefined;
  /** The downloads of the session's tabs: moved into the file folder as they finish, and waited for (7.5). */
  readonly downloads: SessionDownloads;
  /** The values this session holds (typed secrets, autofill, logins): masked until the session ends. */
  readonly secrets: SessionSecrets;
  /** The sign-in each tab was last given by browser_login. */
  readonly loginContext = new Map<number, LoginContext>();
  /** Reads the autofilled password fields after input and at a call's end, and holds their values in `secrets`. */
  readonly autofill: AutofillWatch;
  /** Quiet mode (B4 Task 7): which tabs are quiet, and entering them. */
  readonly quiet: QuietState;

  /** `o.gate`: where the engine aliases come from (the daemon's gate); without it, `alias` fails. */
  constructor(readonly session: ControlSession, readonly queue: SessionQueue, private readonly o: { core: ControlCore; gate?: Pick<CdpGate, "alias">; engineCloseMs?: number }) {
    this.downloads = new SessionDownloads(this, { core: o.core });
    this.secrets = new SessionSecrets(o.core.redactor, session.id);
    this.autofill = new AutofillWatch(this);
    this.quiet = new QuietState(this, o.core);
    session.quietCheck = (tab) => this.quiet.isQuiet(tab);
    session.quietAll = () => this.quiet.session;
    // A client's mouse press may reveal an autofilled value (F2): the watch looks again a moment later.
    session.mousePressed = (tab) => this.autofill.poke(tab);
    session.tabGone = (tab) => {
      void this.releaseHeld(tab);
      for (const e of this.engines.values()) {
        try { e.tabLeft?.(tab); } catch { /* one engine's failure does not stop the others */ }
      }
    };
    session.topNavigated = (tab, url) => { void this.quiet.navigated(tab, url); };
  }

  /** The daemon log. */
  get log(): ControlCore["log"] { return this.o.core.log; }

  /**
   * navigateTab's `waitDownload` (an address that was a file, Task 9b): the tab's next finished download, moved into the
   * file folder (SessionDownloads.waitFor).
   */
  readonly waitDownload = (tab: number, o: { since: number; deadline: number; signal?: AbortSignal }): Promise<DownloadDone> => this.downloads.waitFor(tab, o);

  /**
   * The mouse buttons a `down` left pressed, by tab and then by button: what lets go of each, and the dialog listener that
   * does so when one opens. Every button is kept on its own, so a second `down` (or an `up` of another button) forgets none.
   */
  private readonly heldMouse = new Map<number, Map<string, { release: Record<string, unknown>; unlisten: () => void }>>();

  /** Remembers a mouse button left down in `tab` (a `down` without an `up`); it is let go of at a dialog, a gone tab, the session's end or a later failed input call. */
  holdMouse(tab: number, release: Record<string, unknown>): void {
    const button = String(release.button ?? "left");
    this.forgetHeld(tab, button);
    let unlisten = (): void => {};
    try { unlisten = this.session.listen(tab, ["Page.javascriptDialogOpening"], () => { void this.releaseHeld(tab); }); } catch { /* the tab is gone: nothing to listen to */ }
    let held = this.heldMouse.get(tab);
    if (!held) { held = new Map(); this.heldMouse.set(tab, held); }
    held.set(button, { release, unlisten });
  }

  /** Forgets a held button of `tab` (every one when `button` is omitted) without sending anything (it was released). */
  forgetHeld(tab: number, button?: string): void {
    const held = this.heldMouse.get(tab);
    if (!held) return;
    for (const [b, h] of [...held]) {
      if (button !== undefined && b !== button) continue;
      h.unlisten();
      held.delete(b);
    }
    if (held.size === 0) this.heldMouse.delete(tab);
  }

  /** Lets go of the held buttons of `tab` (all tabs when omitted), straight on the backend: the stages may be refusing (a dialog). Never throws. */
  async releaseHeld(tab?: number): Promise<void> {
    for (const t of tab === undefined ? [...this.heldMouse.keys()] : [tab]) {
      const held = this.heldMouse.get(t);
      if (!held) continue;
      const all = [...held.values()].reverse();
      this.forgetHeld(t);
      for (const h of all) await this.session.backend.send(t, undefined, "Input.dispatchMouseEvent", h.release, { timeoutMs: 1_000 }).catch(() => undefined);
    }
  }

  /** Whether the tool session was closed (its control session ended): nothing of it works any more. */
  get closed(): boolean { return this.closing !== undefined; }

  /** The session's current tab (the last one the tools used, or set with `use`), while the session still holds it. */
  current(): number | undefined {
    return this.currentTab !== undefined && this.session.owns(this.currentTab) ? this.currentTab : undefined;
  }

  /** Makes `tab` the current tab (browser_tabs use). A tab the session does not hold is tab_not_owned. */
  use(tab: number): void {
    if (!this.session.owns(tab)) throw notOwned(tab, this.session.label, this.session.holderOf(tab));
    this.currentTab = tab;
    const i = this.used.indexOf(tab);
    if (i >= 0) this.used.splice(i, 1);
    this.used.push(tab);
  }

  /**
   * The tab a call acts on (Review Focus 4): an explicit one must be the session's (else tab_not_owned); none is the
   * current tab; a current tab that is gone (the user closed it) gives way to the most recently used remaining tab of the
   * session, said in `hint`; no tab left is bad_request. Never a tab the session does not hold. The tab it answers becomes
   * the current one.
   */
  resolveTab(tab: number | undefined): { tab: number; hint?: string } {
    if (tab !== undefined) {
      this.use(tab);
      return { tab };
    }
    const now = this.current();
    if (now !== undefined) { this.use(now); return { tab: now }; }
    const old = this.currentTab;
    const next = this.fallback();
    if (next === undefined) {
      throw new SonbalError("bad_request", "the session has no open tab", { next_steps: ["browser_tabs new <url> opens one."] });
    }
    this.use(next);
    return old === undefined ? { tab: next } : { tab: next, hint: `tab ${old} was closed; using tab ${next} (browser_tabs use <n> to choose)` };
  }

  /**
   * The tab to fall back on: the most recently used one the session still holds, else one it holds that the tools never
   * used (its own tabs before pop-ups: a pop-up does not become the current tab by itself while another tab is there).
   */
  private fallback(): number | undefined {
    for (let i = this.used.length - 1; i >= 0; i--) if (this.session.owns(this.used[i]!)) return this.used[i];
    const tabs = this.session.ownedTabs();
    return (tabs.find((t) => t.how !== "popup" && t.popup !== true) ?? tabs[0])?.tabId;
  }

  /**
   * Brings a tab's window forward (browser_tabs show, the AI's own ask). The extension activates the tab and focuses the
   * window the browser says the tab is in now (m7); only a minimized window is restored, so a maximized or full-screen one
   * keeps its state (I2). The dedicated window gets a real Page.bringToFront from the backend itself, not the client form
   * the relay turns into tab activation. Windows keeps the foreground app, so the window may stay behind: the caller says
   * so. `behind`: the tab is the open one of its window and the taskbar button flashes, but the window the user works in
   * stays in front (a step only they can do is waiting, and they may be typing elsewhere). `signal` (the running call's) ends the wait for the browser. A J7 moment: the event log gets `window.shown`.
   */
  async show(tab: number, o: { signal?: AbortSignal; behind?: true } = {}): Promise<void> {
    const s = this.session;
    if (!s.owns(tab)) throw notOwned(tab, s.label, s.holderOf(tab));
    const b = s.backend;
    if (b.kind === "pipe") await untilAborted(b.send(tab, undefined, "Page.bringToFront", {}, { timeoutMs: SHOW_TIMEOUT_MS }), o.signal);
    else {
      const info = await untilAborted(b.updateTab(tab, { active: true }), o.signal);
      const window = info.windowId ?? s.owned().find((t) => t.tabId === tab)?.windowId;
      if (window !== undefined) {
        if (o.behind === true) { await untilAborted(b.updateWindow(window, { attention: true }), o.signal); s.touch(); return; }
        const w = await untilAborted(b.window(window), o.signal);
        await untilAborted(b.updateWindow(window, { focused: true, ...(w?.state === "minimized" ? { state: "normal" as const } : {}) }), o.signal);
      }
    }
    s.touch();
    s.report("window.shown", { tabId: tab, front: true });
  }

  /**
   * Restarts this session's engine processes only (browser_tabs reset): a call an engine runs fails with `reason`; the tabs,
   * the other sessions and the engines' aliases stay. Each restart is logged as `engine.restarted`. The names it restarted.
   */
  async reset(reason = RESET_REASON): Promise<string[]> {
    if (this.closing) throw new SonbalError("bad_request", `the browser session "${this.session.label}" has ended`);
    const done: string[] = [];
    for (const e of [...this.engines.values()]) {
      await e.reset(reason);
      this.session.report("engine.restarted", { engine: e.name });
      done.push(e.name);
    }
    return done;
  }

  /**
   * The engine alias of `engine` for this session (S4, P7): one per engine, given once and kept until the tool session
   * closes. Engines connect on it so their traffic is told apart from the user's own scripts.
   */
  alias(engine: EngineAliasName): { ws: string; http: string } {
    if (this.closing) throw new SonbalError("bad_request", `the browser session "${this.session.label}" has ended`);
    const known = this.aliases.get(engine);
    if (known) return { ws: known.ws, http: known.http };
    if (!this.o.gate) throw new SonbalError("unreachable", "no CDP gate runs on this daemon, so no engine can connect");
    const a = this.o.gate.alias(this.session, engine);
    this.aliases.set(engine, a);
    return { ws: a.ws, http: a.http };
  }

  /** The engines as diagnosis lists them (`{name, alive, last_answer}`). */
  engineStatus(): EngineStatus[] {
    return [...this.engines.values()].map((e) => {
      let alive: boolean;
      try { alive = e.alive(); } catch { alive = false; }
      return { name: e.name, alive, ...(e.lastAnswer !== undefined ? { last_answer: e.lastAnswer } : {}) };
    });
  }

  /**
   * Closes the engines (each one's failure is logged, none keeps the others open), then drops the engine aliases and ends
   * the engine connections still open on them: nothing of an engine outlives its session. Once; later calls share it.
   */
  close(): Promise<void> {
    this.closing ??= this.closeNow();
    return this.closing;
  }

  /** Closes one engine within ENGINE_CLOSE_MS; its failure or its silence is logged, never thrown. */
  private async closeEngine(e: EngineProc): Promise<void> {
    const ms = this.o.engineCloseMs ?? ENGINE_CLOSE_MS;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((r) => { timer = setTimeout(() => r("late"), ms); timer.unref?.(); });
    try {
      if ((await Promise.race([e.close().then(() => "done" as const), late])) === "late") {
        let how = "it is left behind";
        if (e.kill !== undefined) {
          try { e.kill(); how = "it was killed"; } catch (x) { how = `killing it failed (${errorText(x)}), so it is left behind`; }
        }
        this.o.core.log.warn(`browser session ${this.session.id}: closing the engine ${e.name} took longer than ${ms} ms; ${how}`);
      }
    } catch (x) {
      this.o.core.log.warn(`browser session ${this.session.id}: closing the engine ${e.name} failed: ${errorText(x)}`);
    } finally { clearTimeout(timer); }
  }

  private async closeNow(): Promise<void> {
    try {
      await this.releaseHeld();
      // Its downloads are not heard any more (a wait fails at once); one that ends later stays in the browser's folder.
      this.downloads.close();
      const engines = [...this.engines.values()];
      this.engines.clear();
      await Promise.all(engines.map((e) => this.closeEngine(e)));
      const names = new Set<string>(this.aliases.keys());
      // The gate drops an alias with its session as well (P7); drop() is idempotent.
      for (const a of this.aliases.values()) a.drop();
      this.aliases.clear();
      // An alias's drop does not close the sockets already on it (gate.ts): they are closed here.
      if (names.size > 0) this.session.closeEngineClients(names, "the tool session closed");
    } finally {
      // Last, and always: what the engines printed while closing is still masked.
      this.autofill.close();
      this.secrets.release();
    }
  }
}

/**
 * tab_not_owned for a tab the session does not hold, with the step that takes it: `force` only when another session
 * (`holder`, its label) holds it (m8); a user's tab is taken without it.
 */
export function notOwned(tab: number, label: string, holder?: string): SonbalError {
  const take = holder !== undefined
    ? `browser_tabs take ${tab} force moves it here from the session "${holder}" (it is told)`
    : `browser_tabs take ${tab} takes the user's tab into this session`;
  return new SonbalError("tab_not_owned", `tab ${tab} is not held by the browser session "${label}"`, {
    next_steps: [`${take}, or use one of this session's tabs (browser_tabs list).`],
  });
}

/**
 * The tool sessions of a daemon, one per control session. Each closes when its control session ends (onEnded), and
 * their engines are listed in diagnosis through one registration (Control.registerEngineStatus). Local mode only: it
 * lives where core.control does.
 */
export class ToolSessions {
  private readonly byId = new Map<string, ToolSession>();

  constructor(private readonly control: Control, private readonly o: { queue: CallQueue; unreceived: CallTracker["unreceived"]; core: ControlCore }) {
    control.registerEngineStatus((s) => this.of(s)?.engineStatus() ?? []);
    control.sessions.onEnded((s) => this.ended(s));
  }

  /**
   * The tool session of `key`, its control session opened (or started) first: starting the user's browser reports its
   * progress on `call`.
   */
  async open(key: SessionKey, call?: CallHandle): Promise<ToolSession> {
    const s = await this.control.sessions.open(key, call ? { call } : {});
    const known = this.of(s);
    if (known) return known;
    // Ended between its open and now: its end was heard already, so a tool session made now would never close.
    if (!s.live) {
      throw new SonbalError("unreachable", `the browser session "${s.label}" ended while it was being opened`, { next_steps: ["Call the tool again: it opens the session anew."] });
    }
    const ts = new ToolSession(s, new SessionQueue(s, { queue: this.o.queue, unreceived: this.o.unreceived }), { core: this.o.core, gate: this.control.gate });
    this.byId.set(s.id, ts);
    return ts;
  }

  /** The tool session of `key` while its control session lives; none otherwise (nothing is started). */
  get(key: SessionKey): ToolSession | undefined {
    const ts = this.byId.get(sessionId(key));
    return ts && ts.session.live ? ts : undefined;
  }

  /** `key` has a session kept from before a daemon restart that no call has taken back yet (its tabs come back on open). */
  kept(key: SessionKey): boolean { return this.control.sessions.storedIds().includes(sessionId(key)); }

  list(): ToolSession[] { return [...this.byId.values()].filter((ts) => ts.session.live); }

  /** The tool session of exactly this control session (a newer one of the same key is another). */
  private of(s: ControlSession): ToolSession | undefined {
    const ts = this.byId.get(s.id);
    return ts?.session === s ? ts : undefined;
  }

  private async ended(s: ControlSession): Promise<void> {
    const ts = this.of(s);
    if (!ts) return;
    this.byId.delete(s.id);
    await ts.close();
  }
}
