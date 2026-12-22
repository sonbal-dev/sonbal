// browser_input (B4 Task 5, design 9): real mouse and key events, a secret typed key by key, and a paste, into a tab of the
// browser session. It is for what the page's DOM does not offer: a canvas, a remote desktop in a tab, an editor that takes
// only keys. `runInput` is shared with browser_run's sonbal.keys / sonbal.paste / sonbal.holdClick so both give one answer.
import { SonbalError } from "../../../core/types.js";
import type { Core } from "../../../core/index.js";
import { pasteText } from "../../../web/control/clipboard.js";
import { shotsOf } from "../../../web/control/shot.js";
import { sendKeys, sendMouse, type KeysInput, type MouseInput } from "../../../web/control/input.js";
import { hasPlaceholder } from "../../../web/control/secret-text.js";
import { enterSecret } from "../../../web/control/secret-input.js";
import type { ToolSpec } from "../../toolset.js";
import { BROWSER_COMMON_INPUT, noSessionError, runBrowserCall, type BrowserCallCtx, type BrowserResult } from "./common.js";

const bad = (message: string): SonbalError => new SonbalError("bad_request", `${message}; nothing was done.`);
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export const REMOTE_NOTE = "on a remote desktop this arrives as real input on that PC";

export interface InputArgs { mouse?: unknown; keys?: unknown; paste?: unknown }

/** What the call's own arguments must satisfy before a session is opened: exactly one of mouse, keys and paste, and no placeholder in a combo. */
export function checkInput(a: InputArgs): void {
  const given = (["mouse", "keys", "paste"] as const).filter((k) => a[k] !== undefined);
  if (given.length !== 1) throw bad(`give exactly one of mouse, keys and paste (got ${given.length === 0 ? "none" : given.join(" and ")})`);
  if (given[0] === "mouse" && !isPlain(a.mouse)) throw bad("mouse must be an object {x, y, action}");
  if (given[0] === "keys") {
    if (!isPlain(a.keys)) throw bad("keys must be an object {text or combo, mode}");
    const combo = a.keys.combo;
    const parts = typeof combo === "string" ? [combo] : Array.isArray(combo) ? combo : [];
    if (parts.some((p) => typeof p === "string" && hasPlaceholder(p))) throw bad("a secret placeholder is not a key combination; type it with keys text");
  }
  if (given[0] === "paste") {
    if (!isPlain(a.paste) || typeof a.paste.text !== "string") throw bad("paste must be an object {text}");
  }
}

/** A mouse input given in px of the tab's last screenshot, in CSS px of the window: right also when the page was scrolled since. */
async function fromImage(x: BrowserCallCtx, tab: number, m: MouseInput, deadline: number): Promise<MouseInput> {
  const shot = shotsOf(x.ts).get(tab);
  if (shot === undefined) throw new SonbalError("bad_request", "this session has no screenshot of the tab to take the point from; nothing was done.", { next_steps: ["Take browser_shot first, or give CSS px."] });
  const l = await x.ts.session.command(tab, "Page.getLayoutMetrics", {}, { timeoutMs: Math.max(1, deadline - x.ts.session.clock.now()) }) as { cssVisualViewport?: { pageX?: number; pageY?: number; clientWidth?: number; clientHeight?: number } };
  const v = l.cssVisualViewport ?? {};
  const at = (p: { x: number; y: number }): { x: number; y: number } => {
    const q = { x: Math.round((shot.x + p.x / shot.perPx - (v.pageX ?? 0)) * 10) / 10, y: Math.round((shot.y + p.y / shot.perPx - (v.pageY ?? 0)) * 10) / 10 };
    if (q.x < 0 || q.y < 0 || q.x > (v.clientWidth ?? Infinity) || q.y > (v.clientHeight ?? Infinity)) {
      throw new SonbalError("bad_request", `the point ${p.x}, ${p.y} of the last screenshot is not in the visible part of the page now; nothing was done.`, { next_steps: ["Scroll it into view, take browser_shot again and use its px."] });
    }
    return q;
  };
  return { ...m, ...at(m), ...(m.to !== undefined ? { to: at(m.to) } : {}) };
}

/**
 * One input send on `tab`, the answer both browser_input and browser_run's helpers give. Errors are the gate's own
 * (the caller maps them with toolError); the arguments are checked here as well, so a helper cannot skip the rules.
 */
export async function runInput(core: Core, x: BrowserCallCtx, tab: number, args: InputArgs, cx: { signal?: AbortSignal; deadline: number }): Promise<BrowserResult> {
  checkInput(args);
  const ts = x.ts;
  const route = x.t.session.info.route;
  const opts = { ...(cx.signal ? { signal: cx.signal } : {}), deadline: cx.deadline };
  const hints: string[] = [];
  let data: Record<string, unknown>;
  if (args.mouse !== undefined) {
    const { in: space, ...given } = args.mouse as unknown as MouseInput & { in?: unknown };
    if (space !== undefined && space !== "image" && space !== "css") throw bad('mouse.in must be "image" (px of the last screenshot) or "css"');
    const m = space === "image" ? await fromImage(x, tab, given, cx.deadline) : given;
    const r = await sendMouse(ts, tab, m, opts);
    hints.push(...r.hints);
    data = { sent: "mouse", action: m.action, ...(space === "image" ? { at: { x: m.x, y: m.y } } : {}), events: r.events };
  } else if (args.keys !== undefined) {
    const k = args.keys as unknown as KeysInput;
    if (typeof k.text === "string" && hasPlaceholder(k.text)) {
      const e = await enterSecret(ts, tab, k.text, {
        mode: k.mode === "physical" ? "physical" : "keys", field: "any", route, core, ...opts,
        ...(k.korean ? { korean: k.korean } : {}), ...(k.assume ? { assume: k.assume } : {}),
      });
      hints.push(...e.hints);
      // The call's counts are not in Entered: a secret answer names what went in and where, never its length.
      data = { sent: "keys", mode: k.mode, entered: e.names, origin: e.origin, verified: e.verified, readback: e.readback ?? "none", ...(e.cert_unverified ? { cert_unverified: true } : {}) };
    } else {
      const r = await sendKeys(ts, tab, k, opts);
      hints.push(...r.hints);
      data = { sent: "keys", mode: k.mode, events: r.events, ...(r.typed !== undefined ? { typed: r.typed } : {}) };
    }
    if (k.korean) hints.push(`the remote PC's input state is assumed ${k.assume ?? "english"}; take browser_shot after the first characters to check`);
  } else {
    const text = (args.paste as { text: string }).text;
    const r = await pasteText(ts, tab, text, { route, core, ...opts });
    hints.push(...r.hints);
    data = {
      sent: "paste", length: r.length, activated: r.activated,
      ...(r.entered ? { entered: r.entered } : {}), ...(r.origin !== undefined ? { origin: r.origin } : {}),
      // A secret paste says verified false and readback none (never true, Review Focus 3).
      ...(r.verified !== undefined ? { verified: r.verified } : {}), ...(r.readback !== undefined ? { readback: r.readback } : {}),
      // After a secret paste the clipboard was given back its earlier text or cleared (the hint says why, when it was cleared for a format).
      ...(r.clipboard !== undefined ? { clipboard: r.clipboard } : {}),
    };
  }
  return { data, ...(hints.length > 0 ? { hints } : {}), note: REMOTE_NOTE, audit: { sent: args } };
}

export function inputSpec(core: Core): ToolSpec {
  return {
    name: "browser_input",
    description: "Send real mouse or keyboard input, or a paste, to a tab of the browser session, for what the page's own elements do not offer: "
      + "a canvas, a remote desktop in a tab, an editor that takes only keys. Give exactly one of mouse, keys and paste. "
      + "mouse x, y are CSS px of the window, or with in: \"image\" px of the last screenshot as you see them. "
      + "keys mode text types characters as the page's text input; physical presses US-layout keys one by one "
      + "(a remote desktop; korean: 2beolsik types Hangul as two-set keys; assume: the remote input state). combo e.g. Ctrl+A. "
      + "A {{secret:<name>}} in keys text is typed by the daemon into the focused element (origin rule applies; the value is never in an answer). "
      + "paste puts the text on the PC's clipboard and pastes it (long text; after a secret paste the earlier clipboard text is put back, "
      + "or the clipboard is cleared and the answer says so). On a remote desktop the input arrives as real input on that PC.",
    readOnly: false,
    input: {
      ...BROWSER_COMMON_INPUT,
      mouse: { type: "object", description: "{x, y, in?: image|css, action: click|down|up|move|wheel|drag, button?, clicks?, hold_ms?, to?: {x, y}, dx?, dy?, steps?}" },
      keys: { type: "object", description: "{text | combo, mode: text|physical, korean?: 2beolsik, assume?: english|korean, delay_ms?, commands?}" },
      paste: { type: "object", description: "{text}: pasted through the clipboard." },
    },
    handler: (a, t) => runBrowserCall(core, t, a, {
      label: "browser_input", line: true, needsTab: true,
      check: () => checkInput(a),
      whenMissing: () => { throw noSessionError("browser_input"); },
    }, (x) => runInput(core, x, x.tab!, a, { signal: x.running.signal, deadline: x.deadline })),
  };
}
