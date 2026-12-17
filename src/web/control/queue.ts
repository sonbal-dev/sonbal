// The per-session call line (B1, design 5 6.7 and 9.1): the calls of one browser session run one at a time on C1's
// core.queue under `control|<session id>`, so sessions never wait for each other, nor for reads' lines or PASS_LINE. While
// a call runs, the page operations the gate sees are its steps (`steps_started`, the oldest 50), each also sent as the
// call's progress; focus emulation is on in the session's tabs; and a dialog whose policy is `ask` hands the call back
// at once as needs_decision while the work goes on in the line.
import { randomBytes } from "node:crypto";
import type { CallHandle, CallQueue } from "../../core/calls.js";
import { SonbalError } from "../../core/types.js";
import type { CallTracker } from "../../mcp/calls/tracker.js";
import type { DialogPolicy, OpenDialog } from "./dialogs.js";
import { condense, type ControlEvent } from "./events.js";
import type { SendContext } from "./relay.js";
import type { ControlSession, OwnedHow } from "./session.js";

/** A call keeps at most this many steps, the oldest (design 5 6.7). */
export const STEPS_MAX = 50;
/** A step's text keeps this many characters at most (a data: URL may be megabytes). */
const STEP_TEXT_MAX = 300;
const FOCUS = "Emulation.setFocusEmulationEnabled";

export interface StepRecord { at: number; what: string }
export interface RunningCall {
  readonly id: string;
  readonly tab?: number;
  /** Aborted when the call's own signal is, when the session starts to end, or when the call's limit (limitMs) passes. */
  readonly signal: AbortSignal;
  /** A step of the work itself ("step 2/3: fill @e4"): recorded with the gate's and sent as progress. */
  step(text: string): void;
}
export type CallOutcome<T> =
  | { state: "done"; value: T; events: ControlEvent[]; open_dialogs: OpenDialog[] }
  | { state: "needs_decision"; dialog: OpenDialog; pending: Promise<T>; events: ControlEvent[] };
export interface SessionStatus {
  backend: string;
  queued: { label: string; since: number }[];
  running?: { label: string; started: number; step?: string; limit_ms?: number };
  unreceived: ReturnType<CallTracker["unreceived"]>;
  /**
   * A pop-up (`popup`, a taken tab's too) names the tab that opened it (`opener`). Here `popup` is derived from the tab's
   * `openerTabId`, not from OwnedTab.popup (which marks only a taken tab's pop-up, held as `taken`).
   */
  tabs: { tab: number; url: string; how: OwnedHow; popup?: true; opener?: number }[];
}
/** What a failed call had done: its steps and the session's events since it began (design 5 11: every failure carries them). */
export interface CallDetail { steps_started: StepRecord[]; steps_more?: number; browser_events: Record<string, unknown>[] }

/**
 * Steps of one kind in a row (clicking, pressing named keys): only the first is sent at once, the rest only update the
 * step (F15). Typed characters are one growing "type <n> chars" step.
 */
type Kind = "type" | "key" | "click" | "other";
interface Step { what: string; kind: Kind; chars?: number }

/** The keys a step names: none of them types a character the redactor would have to catch. */
const NAMED_KEY = /^(?:Enter|Tab|Escape|Backspace|Delete|Home|End|PageUp|PageDown|Arrow(?:Up|Down|Left|Right)|F(?:[1-9]|1[0-2]))$/;
/** Modifiers going down are part of the key that follows (Control+a), not steps of their own. */
const MODIFIER_KEYS: ReadonlySet<string> = new Set(["Shift", "Control", "Alt", "AltGraph", "Meta"]);
const typed = (chars: number): Step => ({ what: `type ${chars} chars`, kind: "type", chars });

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const coord = (v: unknown): string => (typeof v === "number" && Number.isFinite(v) ? String(Math.round(v)) : "?");
const clip = (s: string): string => ([...s].length > STEP_TEXT_MAX ? `${[...s].slice(0, STEP_TEXT_MAX).join("")}…` : s);
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * The step a command is, if it is one: a navigation (`Page.navigate`, `Target.createTarget`), a press of the mouse, a key
 * going down, inserted text (its length only, never the text) or a file upload (its count only). A key that types a
 * character (it carries text, or its key is one character) is counted, never named: single characters of a password
 * cannot be redacted. Only the keys in NAMED_KEY are named; any other non-printable key is "key (other)".
 */
export function stepOf(method: string, params: Record<string, unknown>): Step | undefined {
  switch (method) {
    case "Page.navigate": return { what: `navigate ${clip(str(params.url))}`, kind: "other" };
    case "Target.createTarget": return { what: `navigate ${clip(str(params.url) || "about:blank")}`, kind: "other" };
    case "Input.dispatchMouseEvent":
      return params.type === "mousePressed" ? { what: `click ${coord(params.x)},${coord(params.y)}`, kind: "click" } : undefined;
    case "Input.dispatchKeyEvent": {
      // Engines send a key with no text (an arrow, Tab) as rawKeyDown: it is a key going down as well.
      if (params.type !== "keyDown" && params.type !== "rawKeyDown") return undefined;
      const key = str(params.key);
      // Enter carries text ("\r") but is named: it submits, which is what "how far did it get" needs to show.
      if (NAMED_KEY.test(key)) return { what: `key ${key}`, kind: "key" };
      const text = str(params.text);
      if (text !== "") return typed([...text].length);
      if ([...key].length === 1) return typed(1);
      if (MODIFIER_KEYS.has(key)) return undefined;
      return { what: "key (other)", kind: "key" };
    }
    case "Input.insertText": return { what: `insert text (${[...str(params.text)].length} chars)`, kind: "other" };
    case "DOM.setFileInputFiles": return { what: `upload ${Array.isArray(params.files) ? params.files.length : 0} file(s)`, kind: "other" };
    default: return undefined;
  }
}

/**
 * A signal that aborts `ms` after now with the time-limit failure (unreachable), and the function that stops its timer.
 * The timer is a plain setTimeout (fake timers drive it in tests) and never keeps the daemon alive.
 */
export function limitSignal(ms: number): { signal: AbortSignal; clear: () => void } {
  const c = new AbortController();
  const timer = setTimeout(() => {
    c.abort(new SonbalError("unreachable", `the call's time limit of ${Math.round(ms / 100) / 10} s passed`, {
      next_steps: ["browser_tabs status shows the session's line and tabs; call again with a longer timeout_ms if the page is slow."],
    }));
  }, ms);
  timer.unref?.();
  return { signal: c.signal, clear: () => clearTimeout(timer) };
}

/** The property (a symbol, not enumerable: never spread, serialized or audited) SessionQueue.run puts its call's detail under. */
export const CALL_DETAIL = Symbol("callDetail");

/** The steps and events of the call that failed with `e` (SessionQueue.run rejected with it); undefined for any other error. */
export function callDetail(e: unknown): CallDetail | undefined {
  return typeof e === "object" && e !== null ? (e as { [CALL_DETAIL]?: CallDetail })[CALL_DETAIL] : undefined;
}

/**
 * The error a failed call rejects with, carrying `detail` under CALL_DETAIL (set again when it has one: the later detail
 * wins). A thrown non-object becomes engine_failed with its text; an object that cannot take the property (frozen) is
 * copied: a SonbalError keeps its cause, anything else becomes engine_failed.
 */
function withDetail(e: unknown, detail: CallDetail): object {
  const err = typeof e === "object" && e !== null && Object.isExtensible(e) ? e
    : e instanceof SonbalError ? new SonbalError(e.cause, e.message, e.extra) : new SonbalError("engine_failed", errorText(e));
  Object.defineProperty(err, CALL_DETAIL, { value: detail, enumerable: false, configurable: true, writable: false });
  return err;
}

interface Current {
  label: string;
  started: number;
  limitMs?: number;
  step?: string;
  steps: StepRecord[];
  /** Steps past STEPS_MAX (counted, not kept). */
  more: number;
  lastKind?: Kind;
  /** The characters of the type step in progress, and its record (undefined when it came past STEPS_MAX). */
  typed: number;
  typedRec?: StepRecord;
  /** The session's last event seq when the call began: its events are the later ones. */
  startSeq: number;
  call?: CallHandle;
}

/** The call line of one browser session (one per session: the daemon makes it with `core.queue` and the tracker's `unreceived`). */
export class SessionQueue {
  private current: Current | undefined;

  constructor(
    readonly session: ControlSession,
    private readonly o: { queue: CallQueue; unreceived: (clientKey: string) => ReturnType<CallTracker["unreceived"]> },
  ) {}

  /** The session's key on core.queue. */
  get key(): string { return `control|${this.session.id}`; }

  /**
   * Runs `fn` in the session's line. With a handle, waiting past `call.budget.waitMs` since `call.startedAt` refuses the
   * call with not_executed and `fn` never runs; without one (the CLI, tests) the wait has no bound. A dialog whose policy
   * is `ask` (`onDialog` or the session's) opening while it runs answers needs_decision at once; `fn` goes on (`pending`)
   * and holds the line until it ends.
   */
  run<T>(call: CallHandle | undefined, o: { label: string; tab?: number; onDialog?: DialogPolicy; limitMs?: number }, fn: (running: RunningCall) => Promise<T>): Promise<CallOutcome<T>> {
    const s = this.session;
    // The user paused the session in the extension's popup: no call of it runs until they resume it.
    const paused = s.pausedError();
    if (paused) return Promise.reject(paused);
    const cur: Current = {
      label: o.label, started: s.clock.now(), steps: [], more: 0, typed: 0, startSeq: s.events.last,
      ...(o.limitMs !== undefined ? { limitMs: o.limitMs } : {}), ...(call ? { call } : {}),
    };
    let began = false;
    // Registered at once: a still_running answer while the call waits in line says it has done nothing yet.
    call?.extras(() => ({ ...this.detailOf(cur, began) }));
    return new Promise<CallOutcome<T>>((resolve, reject) => {
      let decided = false;
      let done!: (v: T) => void;
      let failed!: (e: unknown) => void;
      const pending = new Promise<T>((res, rej) => { done = res; failed = rej; });
      // F30: after needs_decision nobody may wait for `pending`; its failure goes to the events, never unhandled.
      pending.catch((e: unknown) => { if (decided) this.failedLater(cur, e); });
      // The session's end lets a waiting call leave the line (with the end's reason): nothing of it ran.
      const lined = this.o.queue.run(this.key, { ...(call ? { call } : {}), label: o.label, what: `browser session ${s.key.name}`, signal: s.endSignal }, async () => {
        // Paused while it waited in line: it leaves without running.
        const pausedNow = s.pausedError();
        if (pausedNow) { failed(pausedNow); return; }
        began = true;
        cur.started = s.clock.now();
        cur.startSeq = s.events.last;
        this.current = cur;
        const offSteps = s.pipeline.add("steps", (c) => this.observe(cur, c));
        const offAsk = s.dialogs.onAsk((d) => {
          if (decided || this.current !== cur) return;
          decided = true;
          resolve({ state: "needs_decision", dialog: d, pending, events: s.events.since(cur.startSeq) });
        });
        // The call's limit counts from the start of its work (m1): take, release, show and the like end with it.
        const limit = o.limitMs !== undefined ? limitSignal(o.limitMs) : undefined;
        const running: RunningCall = {
          id: call?.id ?? `run_${randomBytes(6).toString("hex")}`,
          ...(o.tab !== undefined ? { tab: o.tab } : {}),
          signal: AbortSignal.any([...(call ? [call.signal] : []), s.endSignal, ...(limit ? [limit.signal] : [])]),
          step: (text) => this.record(cur, { what: clip(text), kind: "other" }),
        };
        try {
          done(await s.dialogs.withCallPolicy(o.onDialog, async () => {
            // Tabs that join while the call runs (opened, created by a client, pop-ups, taken) get it too (9.1).
            const on: number[] = [];
            const joining: Promise<void>[] = [];
            // After the adopting code ran on: a block found at the attach is known by then.
            const offAdopt = s.onTabAdopted((t) => { joining.push(Promise.resolve().then(() => this.focusTab(t, on))); });
            try {
              await Promise.all(s.ownedTabs().map((t) => this.focusTab(t.tabId, on)));
              return await fn(running);
            } finally {
              offAdopt();
              await Promise.all(joining);
              await this.focusOff(on);
            }
          }));
        } catch (e) {
          // The detail goes on at once, so `pending` (awaited after needs_decision) rejects with it too.
          failed(withDetail(e, this.detailOf(cur, true)));
        } finally {
          limit?.clear();
          offSteps();
          offAsk();
          if (this.current === cur) this.current = undefined;
        }
      });
      lined.then(() => {
        if (decided) return;
        pending.then(
          (value) => resolve({ state: "done", value, events: s.events.since(cur.startSeq), open_dialogs: s.dialogs.open() }),
          (e: unknown) => reject(withDetail(e, this.detailOf(cur, true))),
        );
      }, (e: unknown) => { if (!decided) reject(e); });
    });
  }

  /** The session's line and calls, answered outside the line (design 5 6.7: status before anything is sent again). */
  status(): SessionStatus {
    const s = this.session;
    const cur = this.current;
    // Both lists are read from the session's held tabs at the same moment: every owned tab has its address.
    const urls = new Map(s.owned().map((t) => [t.tabId, t.url]));
    return {
      backend: s.backend.label,
      queued: this.o.queue.pending(this.key).waiters.map((w) => ({ label: w.label ?? "", since: w.since })),
      ...(cur ? {
        running: {
          label: cur.label, started: cur.started,
          ...(cur.step !== undefined ? { step: cur.step } : {}), ...(cur.limitMs !== undefined ? { limit_ms: cur.limitMs } : {}),
        },
      } : {}),
      unreceived: this.o.unreceived(s.key.client),
      tabs: s.ownedTabs().map((t) => ({
        tab: t.tabId, url: urls.get(t.tabId)!, how: t.how,
        ...(t.openerTabId !== undefined ? { popup: true as const, opener: t.openerTabId } : {}),
      })),
    };
  }

  private detailOf(cur: Current, began: boolean): CallDetail {
    return {
      steps_started: cur.steps.map((x) => ({ ...x })),
      ...(cur.more > 0 ? { steps_more: cur.more } : {}),
      browser_events: began ? condense(this.session.events.since(cur.startSeq)) : [],
    };
  }

  /** The "steps" stage while the call runs: only commands every earlier stage let through get here (F29). */
  private observe(cur: Current, c: SendContext): void {
    // A recorder that fails must never refuse the command.
    try {
      // A command the guards held for a warning pass (F4): the hold is a step of its own, before the command's.
      if (c.held) this.record(cur, { what: `held ${Math.round(c.held.ms)} ms in tab ${c.tabId ?? "?"} (${c.held.why})`, kind: "other" });
      const st = stepOf(c.method, c.params);
      if (st) this.record(cur, st);
    } catch (e) {
      this.session.log.warn(`browser session ${this.session.id}: recording a step failed: ${errorText(e)}`);
    }
  }

  private record(cur: Current, st: Step): void {
    const send = (what: string, quiet: boolean): void => {
      cur.step = what;
      try { cur.call?.step(what, quiet); } catch { /* the tracker reports its own sender's failures */ }
    };
    if (st.kind === "type" && cur.lastKind === "type") {
      // The same typing goes on: its one step counts up (a step dropped past the cap stays counted once in `more`).
      cur.typed += st.chars ?? 1;
      const what = typed(cur.typed).what;
      if (cur.typedRec) cur.typedRec.what = what;
      send(what, true);
      return;
    }
    let rec: StepRecord | undefined;
    if (cur.steps.length < STEPS_MAX) { rec = { at: this.session.clock.now(), what: st.what }; cur.steps.push(rec); } else cur.more++;
    if (st.kind === "type") { cur.typed = st.chars ?? 1; cur.typedRec = rec; }
    const quiet = st.kind !== "other" && cur.lastKind === st.kind;
    cur.lastKind = st.kind;
    send(st.what, quiet);
  }

  /**
   * Focus emulation on in a tab of the session a dialog does not block (9.1: a hidden tab paints only with it); a tab it
   * went on in is added to `on`. A failure is logged and never fails the call.
   */
  private async focusTab(t: number, on: number[]): Promise<void> {
    const s = this.session;
    if (on.includes(t) || !s.owns(t) || s.dialogs.blockFor(t) !== undefined) return;
    on.push(t);
    try {
      await s.backend.send(t, undefined, FOCUS, { enabled: true });
    } catch (e) {
      on.splice(on.indexOf(t), 1);
      s.log.warn(`browser session ${s.id}: focus emulation in tab ${t} failed: ${errorText(e)}`);
    }
  }

  /** Off again where it went on, except in tabs a client turned it on in itself (Review Focus 4) and tabs no longer held. */
  private async focusOff(tabs: number[]): Promise<void> {
    const s = this.session;
    const off = tabs.filter((t) => s.owns(t) && !s.clientWantsFocus(t) && s.dialogs.blockFor(t) === undefined);
    await Promise.all(off.map((t) => s.backend.send(t, undefined, FOCUS, { enabled: false }).then(
      () => {},
      (e: unknown) => s.log.warn(`browser session ${s.id}: ending focus emulation in tab ${t} failed: ${errorText(e)}`),
    )));
  }

  private failedLater(cur: Current, e: unknown): void {
    this.session.report("call.failed", { label: cur.label, error: errorText(e), ...(e instanceof SonbalError ? { cause: e.cause } : {}) });
  }
}
