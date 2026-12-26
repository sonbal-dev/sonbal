// Autofilled passwords (B3): the browser fills a saved login into the page, and the value then sits in the DOM where a
// `get value` or a script can read it into an answer. The watch reads the autofilled password fields after input and at
// the end of a call, and holds each value for the session so every answer masks it (SessionSecrets). F2: on load the value
// is hidden from scripts until one real click, so the moments that matter are right after a click. The probe is a constant
// expression and answers values only; a probe that fails is logged and never fails a call.
import type { ToolSession } from "./tool-session.js";
import { errorText } from "../../core/util.js";

/** Lists the values of the autofilled password fields of the document and of its same-origin frames (values only). */
export const AUTOFILL_PROBE = `(function () {
  var out = [];
  function autofilled(el) {
    try { return el.matches(":autofill"); } catch (e) {
      try { return el.matches(":-webkit-autofill"); } catch (e2) { return false; }
    }
  }
  function scan(doc, depth) {
    var pw = doc.querySelectorAll("input[type=password]");
    for (var i = 0; i < pw.length; i++) if (autofilled(pw[i])) out.push(String(pw[i].value));
    if (depth >= 6) return;
    var fr = doc.querySelectorAll("iframe,frame");
    for (var j = 0; j < fr.length; j++) {
      var d = null;
      try { d = fr[j].contentDocument; } catch (e) { d = null; }
      if (d) scan(d, depth + 1);
    }
  }
  scan(document, 0);
  return out;
})()`;

/** Whether the page shows exactly one password field. */
export const ONE_PASSWORD_PROBE = `(function () {
  var n = 0, pw = document.querySelectorAll("input[type=password]");
  for (var i = 0; i < pw.length; i++) { var r = pw[i].getBoundingClientRect(); if (r.width > 0 && r.height > 0) n++; }
  return n === 1;
})()`;

/** The agent-browser verbs that can click, focus or fill a field (and so reveal an autofilled value or move it). */
export const INPUT_VERBS: ReadonlySet<string> = new Set(["click", "dblclick", "fill", "type", "press", "keyboard", "focus", "check", "uncheck", "select", "tap", "drag"]);

/** The names browser_run's steps start with when they act on a field (the Playwright methods the child reports). */
const INPUT_STEPS: ReadonlySet<string> = new Set([
  "click", "dblclick", "tap", "fill", "press", "pressSequentially", "type", "focus", "check", "uncheck", "setChecked", "selectOption",
  "dragAndDrop", "dragTo", "keyboard.type", "keyboard.press", "keyboard.insertText", "mouse.click", "mouse.dblclick", "mouse.down", "mouse.up",
]);

/** Whether a step text of browser_run ("click #p", "selectOption ...", "keyboard.press ...") names an input action. */
export function isInputStep(what: string): boolean {
  return INPUT_STEPS.has(what.split(/\s/, 1)[0] ?? "");
}

/** A mouse press is followed by a probe this long after it (the page fills the field in on the click). */
export const POKE_DELAY_MS = 150;
/** How long a call waits for the probe at its end. */
export const PROBE_WAIT_MS = 1_000;
/** The least a probe may be given when the call's limit is nearly spent (a value left unread is a value left unmasked). */
const MIN_PROBE_MS = 100;

export class AutofillWatch {
  private readonly held = new Set<string>();
  private readonly found = new Set<number>();
  private readonly told = new Set<string>();
  private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();

  constructor(private readonly ts: ToolSession) {}

  /** Reads the tab's root and every child session; the count is the new values held. Never throws. */
  async probe(tab: number, o: { signal?: AbortSignal } = {}): Promise<number> {
    let added = 0;
    // A scheduled probe of the tab is this one: it must not run again, and an answer never waits for it to fire.
    const pending = this.timers.get(tab);
    if (pending !== undefined) { clearTimeout(pending); this.timers.delete(tab); }
    try {
      const s = this.ts.session;
      if (!s.live || !s.owns(tab)) return 0;
      // A dialog blocks the page's script: nothing can be read (or is worth a log line) until it is answered.
      if (s.dialogs.blockFor(tab) !== undefined) return 0;
      let any = false;
      for (const f of s.frames(tab)) {
        if (o.signal?.aborted) break;
        const r = (await s.command(tab, "Runtime.evaluate", { expression: AUTOFILL_PROBE, returnByValue: true }, { ...(f.child !== undefined ? { child: f.child } : {}), timeoutMs: PROBE_WAIT_MS }).catch((e: unknown) => {
          // A frame that went away between listing and asking is not worth a line; the root failing is.
          if (f.child === undefined) throw e;
          return undefined;
        })) as { result?: { value?: unknown } } | undefined;
        const v = r?.result?.value;
        if (!Array.isArray(v)) continue;
        const values = v.filter((x): x is string => typeof x === "string");
        if (values.length > 0) any = true;
        for (const x of values) {
          if (x === "" || this.held.has(x)) continue;
          this.held.add(x);
          if (this.ts.secrets.hold(x, "autofill").masked) added++;
        }
      }
      if (any) this.found.add(tab); else if (o.signal?.aborted !== true) this.found.delete(tab);
    } catch (e) {
      this.ts.log.warn(`browser session ${this.ts.session.id}: the autofill probe failed: ${errorText(e)}`);
    }
    return added;
  }

  /** Schedules a probe of `tab` shortly after (a mouse press); a burst of presses on one tab makes one probe. */
  poke(tab: number): void {
    if (this.ts.closed) return;
    const old = this.timers.get(tab);
    if (old !== undefined) clearTimeout(old);
    const t = setTimeout(() => {
      this.timers.delete(tab);
      if (!this.ts.closed) void this.probe(tab);
    }, POKE_DELAY_MS);
    t.unref?.();
    this.timers.set(tab, t);
  }

  /** Whether the last probe found autofilled password fields on the tab (their value may still have been hidden). */
  seen(tab: number): boolean { return this.found.has(tab); }

  /**
   * Whether the tab shows a sign-in form Chrome filled with the user's saved login (one password field: a page that changes
   * a password has more), said once for a tab and a site. Never throws.
   */
  async signInWaits(tab: number, host: string): Promise<boolean> {
    const key = `${tab} ${host}`;
    if (!this.found.has(tab) || this.told.has(key)) return false;
    try {
      const r = (await this.ts.session.command(tab, "Runtime.evaluate", { expression: ONE_PASSWORD_PROBE, returnByValue: true }, { timeoutMs: PROBE_WAIT_MS })) as { result?: { value?: unknown } };
      if (r.result?.value !== true) return false;
    } catch { return false; }
    this.told.add(key);
    return true;
  }

  /**
   * The probe, waited for at most `ms` (a call's end must not hang on it) and not once `o.signal` (the call's cancel) has
   * fired. `o.leftMs` is what the call's limit has left: the wait shrinks to it, but never below MIN_PROBE_MS. Never throws.
   */
  async probeWithin(tab: number | undefined, o: { signal?: AbortSignal; leftMs?: number } = {}): Promise<void> {
    if (tab === undefined || o.signal?.aborted) return;
    const ms = Math.min(PROBE_WAIT_MS, Math.max(MIN_PROBE_MS, o.leftMs ?? PROBE_WAIT_MS));
    const c = new AbortController();
    const stop = (): void => c.abort();
    o.signal?.addEventListener("abort", stop, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((r) => { timer = setTimeout(() => { c.abort(); r(); }, ms); });
    try { await Promise.race([this.probe(tab, { signal: c.signal }), limit]); } finally { clearTimeout(timer); o.signal?.removeEventListener("abort", stop); }
  }

  /** Stops the pending probes (the session's end). */
  close(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.held.clear();
    this.found.clear();
    this.told.clear();
  }
}
