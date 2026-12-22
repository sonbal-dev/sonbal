// Mouse and key dispatch (B4 Task 3). Every event goes through ts.session.command on the tab's root session, so the
// session's stages (ownership, guards, dialogs, step records) see it. Whatever a call pressed and did not release is
// released when the call ends in a failure or an abort (Q1: through the stages first, and directly on the backend when
// they refuse, so a button or modifier is never left down on the remote machine). One `input.sent` event per call:
// the device and a count, never the text.
import { SonbalError } from "../../core/types.js";
import { CLIPBOARD_LOCK, lockWait } from "./clipboard-state.js";
import { keyOfChar, parseCombo, splitChars, toPhysical, LANG1, type KeyDef, type Mod, type PhysicalStep } from "./keymap.js";
import { PLACEHOLDER } from "./secret-text.js";
import type { ToolSession } from "./tool-session.js";
import { untilAborted } from "./types.js";

/** The most characters one `text` send takes; more goes through paste. */
export const KEYS_MAX = 5_000;
/** The pause between physical key presses (ms): fast enough for a password, slow enough for a remote desktop to keep up (F1). */
export const PHYSICAL_DELAY_MS = 10;
/** Time between the moves of a drag (ms). */
const DRAG_STEP_MS = 16;
/** A release always gets at least this long, even past the call's deadline. */
const RELEASE_FLOOR_MS = 1_000;

export interface MouseInput {
  x: number; y: number;
  action: "click" | "down" | "up" | "move" | "wheel" | "drag";
  hold_ms?: number;
  to?: { x: number; y: number };
  button?: "left" | "right" | "middle";
  clicks?: number;
  dx?: number; dy?: number;
  steps?: number;
}
export interface KeysInput { text?: string; combo?: string | string[]; mode: "text" | "physical"; korean?: "2beolsik"; assume?: "english" | "korean"; delay_ms?: number; /** Editing commands the key down carries (`["paste"]`): Chrome on macOS runs no editing shortcut for a synthesized key without them. Combo only. */ commands?: string[] }
/** `typed` counts the characters (text mode) or key presses (physical mode) that went in. */
export interface Sent { events: number; typed?: number; hints: string[] }
/** `unreported`: the keys are how a command types, which its own answer says: no `input.sent` event. */
export interface SendOptions { signal?: AbortSignal; deadline: number; unreported?: true }
/** `lockHeld`: the caller (a paste) already holds CLIPBOARD_LOCK, so a paste-shaped combo does not wait for it again. */
export interface KeysOptions extends SendOptions { lockHeld?: true }

const bad = (message: string): SonbalError => new SonbalError("bad_request", message);
const BUTTONS = { left: 1, right: 2, middle: 4 } as const;
const MODIFIER_BITS: Record<Mod, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const MODIFIER_KEYS: Record<Mod, { code: string; keyCode: number }> = {
  Control: { code: "ControlLeft", keyCode: 17 }, Shift: { code: "ShiftLeft", keyCode: 16 }, Alt: { code: "AltLeft", keyCode: 18 }, Meta: { code: "MetaLeft", keyCode: 91 },
};
const modifierBits = (mods: Iterable<Mod>): number => { let n = 0; for (const m of mods) n |= MODIFIER_BITS[m]; return n; };

type Params = Record<string, unknown>;
interface Pending { method: string; release: Params; /** Stays down after a good call (a mouse `down`). */ keep: boolean }

/**
 * What one call has pressed: sends events (counting them) and remembers each button or key still down with the event that
 * lets go of it. `releaseAll` lets go of what is left, past the deadline and past an abort.
 */
export class Pad {
  events = 0;
  private readonly down = new Map<string, Pending>();

  constructor(private readonly ts: ToolSession, private readonly tab: number, private readonly deadline: number, private readonly signal?: AbortSignal) {}

  /** Time left for the next event; the call stops (abort, or `unreachable` past the deadline) when there is none. */
  left(): number {
    this.signal?.throwIfAborted();
    const ms = this.deadline - this.ts.session.clock.now();
    if (ms <= 0) throw new SonbalError("unreachable", "the call's time ran out while input was being sent");
    return ms;
  }

  async send(method: string, params: Params): Promise<void> {
    await this.ts.session.command(this.tab, method, params, { timeoutMs: this.left() });
    this.events++;
  }

  /** Sends the press, then remembers `release` under `id` until `up(id)`. */
  async press(id: string, method: string, params: Params, release: Params, keep = false): Promise<void> {
    await this.send(method, params);
    this.down.set(id, { method, release, keep });
  }

  /** Sends the release of `id` (with the release floor, never stopped by the deadline or an abort) and forgets it. */
  async up(id: string): Promise<void> {
    const p = this.down.get(id);
    if (!p) return;
    await this.sendRelease(p);
    this.down.delete(id);
  }

  private async sendRelease(p: Pending): Promise<void> {
    const timeoutMs = Math.max(RELEASE_FLOOR_MS, this.deadline - this.ts.session.clock.now());
    let sent = true;
    try {
      await this.ts.session.command(this.tab, p.method, p.release, { timeoutMs });
    } catch {
      // The stages refused it (a dialog, a guard): the thing is down, so let go of it directly (Q1). Only what this call pressed.
      sent = await this.ts.session.backend.send(this.tab, undefined, p.method, p.release, { timeoutMs }).then(() => true, () => false);
    }
    if (sent) this.events++;
  }

  /** At a call's end: lets go of everything still down (after a failure) or of what is not meant to stay (after a good call). */
  async releaseAll(failed: boolean): Promise<void> {
    for (const [id, p] of [...this.down].reverse()) {
      // A button meant to stay down is kept on the tool session, which lets go of it at the session's end, a dialog, a closed tab or a later failure.
      if (!failed && p.keep) { this.ts.holdMouse(this.tab, p.release); continue; }
      await this.sendRelease(p);
      this.down.delete(id);
    }
  }

  async sleep(ms: number): Promise<void> {
    if (ms > 0) await untilAborted(this.ts.session.clock.sleep(ms), this.signal);
    this.left();
  }
}

/** Runs `body` with a pad, then lets go of what is left, reports `input.sent` once, and adds `typed` to a failure. */
async function run(ts: ToolSession, tab: number, device: "mouse" | "keys", o: SendOptions, body: (pad: Pad, typed: { n: number }) => Promise<string[]>): Promise<Sent> {
  const pad = new Pad(ts, tab, o.deadline, o.signal);
  const typed = { n: 0 };
  let failed = true;
  try {
    const hints = await body(pad, typed);
    failed = false;
    return { events: pad.events, ...(device === "keys" ? { typed: typed.n } : {}), hints };
  } catch (e) {
    // A later failure (an abort too) lets go of a button an earlier call left down.
    await ts.releaseHeld(tab);
    if (device !== "keys") throw e;
    if (e instanceof SonbalError) throw new SonbalError(e.cause, e.message, { ...e.extra, typed: typed.n });
    if (e instanceof Error) (e as Error & { typed?: number }).typed = typed.n;
    throw e;
  } finally {
    await pad.releaseAll(failed);
    if (o.unreported !== true) ts.session.report("input.sent", { tabId: tab, device, events: pad.events });
  }
}

const mousePoint = (m: { x: number; y: number }): Params => ({ x: m.x, y: m.y });

export async function sendMouse(ts: ToolSession, tab: number, m: MouseInput, o: SendOptions): Promise<Sent> {
  for (const [name, v] of [["x", m.x], ["y", m.y]] as const) if (!Number.isFinite(v)) throw bad(`${name} must be a number`);
  const button = m.button ?? "left", buttons = BUTTONS[button];
  const holdMs = m.hold_ms ?? 120;
  if (!(holdMs >= 0)) throw bad("hold_ms cannot be negative");
  const clicks = m.clicks ?? 1;
  if (!Number.isInteger(clicks) || clicks < 1 || clicks > 3) throw bad("clicks must be 1, 2 or 3");
  const steps = m.steps ?? 10;
  if (!Number.isInteger(steps) || steps < 1 || steps > 200) throw bad("steps must be a whole number from 1 to 200");
  if (m.action === "drag" && !m.to) throw bad("a drag needs `to`: where to let go");
  const press = (at: { x: number; y: number }, clickCount: number): Params => ({ type: "mousePressed", ...mousePoint(at), button, buttons, clickCount });
  const release = (at: { x: number; y: number }, clickCount: number): Params => ({ type: "mouseReleased", ...mousePoint(at), button, buttons: 0, clickCount });
  return run(ts, tab, "mouse", o, async (pad) => {
    const M = "Input.dispatchMouseEvent";
    switch (m.action) {
      case "click":
        for (let i = 1; i <= clicks; i++) {
          await pad.press("mouse", M, press(m, i), release(m, i));
          await pad.sleep(holdMs);
          await pad.up("mouse");
        }
        break;
      case "down": await pad.press("mouse", M, press(m, 1), release(m, 1), true); break;
      case "up": await pad.send(M, release(m, 1)); ts.forgetHeld(tab, button); break;
      case "move": await pad.send(M, { type: "mouseMoved", ...mousePoint(m), buttons: 0 }); break;
      case "wheel": await pad.send(M, { type: "mouseWheel", ...mousePoint(m), deltaX: m.dx ?? 0, deltaY: m.dy ?? 0 }); break;
      case "drag": {
        const to = m.to!;
        await pad.press("mouse", M, press(m, 1), release(to, 1));
        await pad.sleep(holdMs);
        for (let i = 1; i <= steps; i++) {
          const f = i / steps;
          await pad.send(M, { type: "mouseMoved", x: Math.round(m.x + (to.x - m.x) * f), y: Math.round(m.y + (to.y - m.y) * f), button, buttons });
          if (i < steps) await pad.sleep(DRAG_STEP_MS);
        }
        await pad.up("mouse");
        break;
      }
      default: throw bad(`unknown mouse action ${String(m.action)}`);
    }
    return [];
  });
}

const K = "Input.dispatchKeyEvent";

/** The key-down and key-up events of one key. `text`: the character it types (text mode); undefined: a raw key with no text. */
export function keyEvents(def: Pick<KeyDef, "key" | "code" | "keyCode">, o: { text?: string; modifiers?: number; commands?: string[] }): { down: Params; up: Params } {
  const base = { key: def.key, code: def.code, ...(def.keyCode ? { windowsVirtualKeyCode: def.keyCode } : {}) };
  const mod = o.modifiers ? { modifiers: o.modifiers } : {};
  const cmd = o.commands?.length ? { commands: o.commands } : {};
  return {
    down: o.text !== undefined ? { type: "keyDown", ...base, text: o.text, unmodifiedText: o.text, ...mod, ...cmd } : { type: "rawKeyDown", ...base, ...mod, ...cmd },
    up: { type: "keyUp", ...base, ...mod },
  };
}

/** A modifier's own key events (they carry no `modifiers`: the keys between them do). */
export function modifierEvents(mod: Mod): { down: Params; up: Params } {
  return keyEvents({ key: mod, ...MODIFIER_KEYS[mod] }, {});
}

/** Presses and releases one key, holding the `mods` (as their own key events) around it. */
export async function pressKey(pad: Pad, def: KeyDef, o: { mods?: Mod[]; text?: string; commands?: string[] }): Promise<void> {
  const mods = o.mods ?? [];
  const bits = modifierBits(mods);
  for (const m of mods) { const e = modifierEvents(m); await pad.press(`mod:${m}`, K, e.down, e.up); }
  const e = keyEvents(def, { ...(o.text !== undefined ? { text: o.text } : {}), modifiers: bits, ...(o.commands ? { commands: o.commands } : {}) });
  await pad.press(`key:${def.code}`, K, e.down, e.up);
  await pad.up(`key:${def.code}`);
  for (const m of [...mods].reverse()) await pad.up(`mod:${m}`);
}

/** One step of physical typing: a key (with Shift around it when it is a shifted character) or the Hangul toggle. */
export async function pressPhysical(pad: Pad, step: PhysicalStep): Promise<void> {
  const def = step.kind === "toggle" ? LANG1 : step.def;
  await pressKey(pad, def, { mods: step.kind === "key" && step.def.shift ? ["Shift"] : [] });
}

/** A character with no key of its own (Hangul in a canvas, any non-US character): one key event that carries it as text (F1). */
export async function pressChar(pad: Pad, ch: string): Promise<void> {
  const base = { key: ch, code: "" };
  await pad.press("char", K, { type: "keyDown", ...base, text: ch, unmodifiedText: ch }, { type: "keyUp", ...base });
  await pad.up("char");
}

/** Text mode: a key with its own text (and the modifiers other than Shift, when there are some, take the text away). */
function textOf(def: KeyDef, mods: Mod[]): string | undefined {
  if (def.text === undefined || mods.some((m) => m !== "Shift")) return undefined;
  return mods.includes("Shift") && /^[a-z]$/.test(def.text) ? def.text.toUpperCase() : def.text;
}

/**
 * Whether a keys send would paste (final review I2): a combo of V with Ctrl or Meta, Shift+Insert, or the `paste` command.
 * Such a send runs under CLIPBOARD_LOCK, so it never lands while another call's secret is on the clipboard.
 */
export function pasteShapedCombo(k: Partial<KeysInput>): boolean {
  if (k.combo === undefined) return false;
  if (k.commands?.some((c) => c.toLowerCase() === "paste")) return true;
  return (Array.isArray(k.combo) ? k.combo : [k.combo]).some((c) => {
    try {
      const { mods, key } = parseCombo(c);
      return (key.code === "KeyV" && (mods.includes("Control") || mods.includes("Meta"))) || (key.code === "Insert" && mods.includes("Shift"));
    } catch {
      return false;
    }
  });
}

export async function sendKeys(ts: ToolSession, tab: number, k: KeysInput, o: KeysOptions): Promise<Sent> {
  if ((k.text === undefined) === (k.combo === undefined)) throw bad("give exactly one of `text` and `combo`");
  if (k.mode !== "text" && k.mode !== "physical") throw bad('mode must be "text" or "physical"');
  const physical = k.mode === "physical";
  const delay = k.delay_ms ?? (physical ? PHYSICAL_DELAY_MS : 0);
  if (!(delay >= 0)) throw bad("delay_ms cannot be negative");
  // Everything that can be refused is refused before the first event.
  const units: ((pad: Pad) => Promise<void>)[] = [];
  if (k.text !== undefined) {
    const chars = splitChars(k.text);
    if (chars.length > KEYS_MAX) throw bad(`text is limited to ${KEYS_MAX} characters here; use paste for longer text`);
    if (new RegExp(PLACEHOLDER.source).test(k.text)) throw bad("a secret placeholder is not typed through browser keys; it goes through the secret entry");
    if (physical) {
      for (const s of toPhysical(k.text, { ...(k.korean ? { korean: k.korean } : {}), ...(k.assume ? { assume: k.assume } : {}) })) units.push((pad) => pressPhysical(pad, s));
    } else {
      for (const ch of chars) {
        const def = keyOfChar(ch);
        units.push(def ? (pad) => pressKey(pad, def, def.text !== undefined ? { text: def.text } : {}) : (pad) => pressChar(pad, ch));
      }
    }
  } else {
    for (const c of Array.isArray(k.combo) ? k.combo : [k.combo!]) {
      const { mods, key } = parseCombo(c);
      const text = physical ? undefined : textOf(key, mods);
      units.push((pad) => pressKey(pad, key, { mods, ...(text !== undefined ? { text } : {}), ...(k.commands ? { commands: k.commands } : {}) }));
    }
  }
  const go = (): Promise<Sent> => run(ts, tab, "keys", o, async (pad, typed) => {
    for (let i = 0; i < units.length; i++) {
      pad.left();
      await units[i]!(pad);
      typed.n = i + 1;
      if (i < units.length - 1) await pad.sleep(delay);
    }
    return [];
  });
  if (o.lockHeld || !pasteShapedCombo(k)) return go();
  const wait = lockWait(o.deadline - ts.session.clock.now(), o.signal, "the keys were not sent: a paste held the clipboard until the call's time ran out");
  try {
    return await CLIPBOARD_LOCK.run(go, wait.promise);
  } finally {
    wait.stop();
  }
}
