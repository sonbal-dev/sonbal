// The gate-side writer (B3): types a secret into the page's focused field. The gate resolves the names, finds the focused
// field (in the page, a same-origin frame or a cross-origin child session), checks the origin rule, holds the values so
// every answer masks them, types through Input.*, and reads the field back to check the text landed. Probes are constant
// expressions: a value is never part of one, and the read-back is compared here and never returned.
import { BRAND } from "../../brand.js";
import type { Core } from "../../core/index.js";
import { PAGE_ENTRY_NS, siteOrigins, SITE_NS } from "../../core/site.js";
import { parseTotp, totpWait } from "../../core/totp.js";
import { SonbalError } from "../../core/types.js";
import { Pad, PHYSICAL_DELAY_MS, pressChar, pressKey, pressPhysical } from "./input.js";
import { keyOfChar, splitChars, toPhysical } from "./keymap.js";
import { originAllowed, PLACEHOLDER, refOf, resolveText, ResolvedText } from "./secret-text.js";
import type { ToolSession } from "./tool-session.js";
import { untilAborted } from "./types.js";

export interface FocusedField { child?: string; /** The frame the field is in (of the tab's root, or of `child`). */ frameId?: string; /** From the browser (frame tree, target), never from page JS. */ origin: string; tag: string; type?: string; editable: boolean; /** Whether the field's frame had the focus when it was found. */ hasFocus?: boolean }
/** "insert": one Input.insertText; "keys": a key event per character with its text; "physical": the keys of the US layout, with no text (a canvas, a remote desktop). */
export type EntryMode = "insert" | "keys" | "physical";
/** Spec 6.2: a secret typed, or a sign-in made, in a tab whose certificate warning was passed. */
export const CERT_SECRET_NOTE = "a secret was entered on a site whose certificate could not be verified";
export interface Entered { names: string[]; origin: string; verified: boolean; /** "none": the field was not read back (field "any"). */ readback?: "none"; hints: string[]; cert_unverified?: true }

// The probes run in an isolated world of the frame (Page.createIsolatedWorld), never in the page's own world: there the
// page could redefine activeElement, contentDocument or hasFocus and claim another frame's field (I1). They read the DOM
// through the isolated world's own, untouched prototypes (document named properties can shadow even those names, so the
// getters are called directly). A probe reads only its own frame; the daemon walks the frame tree, and every origin it
// judges comes from the browser (the frame tree's securityOrigin, or the target's address), never from page JS.

/** The frame's own active element, read through the prototype getters (a named element cannot shadow them). */
const ACTIVE = `var d = document, D = Document.prototype, E = Element.prototype;
  var a = Object.getOwnPropertyDescriptor(D, "activeElement").get.call(d);
  var has = D.hasFocus.call(d);
  var tag = a ? String(Object.getOwnPropertyDescriptor(E, "tagName").get.call(a)) : "BODY";
  if (tag === "IFRAME" || tag === "FRAME") {
    var w = null, index = -1;
    try { w = a.contentWindow; } catch (e) { w = null; }
    for (var i = 0; w && i < window.length; i++) if (window[i] === w) { index = i; break; }
    return { frame: true, index: index, hasFocus: has, tag: "IFRAME", editable: false, value: "" };
  }`;

const TEXT_TYPES = `["text", "search", "email", "tel", "url", "password", "number", ""]`;

/**
 * The probe of the frame's focused element: what it is, whether this frame has the focus, and (when `clear`) a selection of
 * its content. At a frame element it answers `frame: true` and the frame's index in this window's `frames` (-1: none).
 */
const focusProbe = (clear: boolean): string => `(function () {
  ${ACTIVE}
  var type = tag === "INPUT" ? String(a.type || "text").toLowerCase() : undefined;
  var editable = !!a && !a.disabled && !a.readOnly && ((tag === "INPUT" && ${TEXT_TYPES}.indexOf(type) >= 0) || tag === "TEXTAREA" || a.isContentEditable === true);
  var cleared = false;
  if (${clear ? "true" : "false"} && editable) {
    try {
      if (tag === "INPUT" || tag === "TEXTAREA") a.select();
      else { var s = window.getSelection(), g = d.createRange(); g.selectNodeContents(a); s.removeAllRanges(); s.addRange(g); }
      cleared = true;
    } catch (e) { cleared = false; }
  }
  return { frame: false, hasFocus: has, tag: tag, type: type, editable: editable, cleared: cleared };
})()`;

/** What the frame's focused element is, and whether this frame has the focus. */
export const FOCUS_PROBE = focusProbe(false);
/** The same, after selecting the field's content so the text typed next replaces it. */
export const FOCUS_CLEAR_PROBE = focusProbe(true);

/** The frame's focused field's value, for the daemon to compare with what it typed, and whether the frame still has the focus. */
export const VERIFY_PROBE = `(function () {
  ${ACTIVE}
  if (!a) return { frame: false, hasFocus: has, value: "" };
  if (tag === "INPUT" || tag === "TEXTAREA") return { frame: false, hasFocus: has, value: String(a.value) };
  return { frame: false, hasFocus: has, value: String(a.textContent || "") };
})()`;

/** This frame's index in its parent's `frames` (-1 at a top frame or when not found): matches a frame element to a frame of the tree. */
export const INDEX_PROBE = `(function () {
  var p = window.parent;
  if (p === window) return -1;
  for (var i = 0; i < p.length; i++) if (p[i] === window) return i;
  return -1;
})()`;

/**
 * The frame's active element itself (a remote object, not a value): at a frame element of another process, the browser
 * names its frame (DOM.describeNode), which is the child target's id (R1).
 */
export const FRAME_ELEMENT_PROBE = `(function () {
  return Object.getOwnPropertyDescriptor(Document.prototype, "activeElement").get.call(document);
})()`;

interface Walked { a: ProbeAnswer; frameId: string; loaderId: string; origin: string }
interface ProbeAnswer { frame?: boolean; index?: number; hasFocus?: boolean; tag?: string; type?: string; editable?: boolean; cleared?: boolean; value?: string }
interface FrameNode { frame?: { id?: unknown; loaderId?: unknown; securityOrigin?: unknown; url?: unknown }; childFrames?: FrameNode[] }

const originOf = (s: unknown): string | undefined => {
  if (typeof s !== "string" || s === "") return undefined;
  try { return new URL(s).origin; } catch { return "null"; }
};

/**
 * The probes of one call: the isolated worlds it made (per session, frame and document, so a frame that navigates gets a
 * new one), and the children it turned focus emulation on in (turned off again by `done`, spec 9.1).
 */
class Prober {
  private readonly worlds = new Map<string, number>();
  private readonly emulated = new Set<string>();
  constructor(private readonly ts: ToolSession, private readonly tab: number) {}

  private send(method: string, params: Record<string, unknown>, child: string | undefined, timeoutMs: number): Promise<unknown> {
    return this.ts.session.command(this.tab, method, params, { ...(child !== undefined ? { child } : {}), timeoutMs });
  }

  /** The session's frame tree, or undefined when the browser gives none. */
  private async tree(child: string | undefined, timeoutMs: number): Promise<FrameNode | undefined> {
    try {
      const t = ((await this.send("Page.getFrameTree", {}, child, timeoutMs)) as { frameTree?: FrameNode } | undefined)?.frameTree;
      return typeof t?.frame?.id === "string" ? t : undefined;
    } catch { return undefined; }
  }

  /** The session's main frame when the tree does not name it: the target's id and address, as the browser reported them. */
  target(child: string | undefined): { id?: string; origin?: string } {
    if (child === undefined) {
      const own = this.ts.session.ownedTabs().find((t) => t.tabId === this.tab);
      const info = this.ts.session.owned().find((t) => t.tabId === this.tab);
      return { ...(own?.targetId ? { id: own.targetId } : {}), ...(info?.url !== undefined ? { origin: originOf(info.url) ?? "null" } : {}) };
    }
    const f = this.ts.session.frames(this.tab).find((x) => x.child === child);
    return { ...(f?.targetId ? { id: f.targetId } : {}), ...(f?.url !== undefined ? { origin: originOf(f.url) ?? "null" } : {}) };
  }

  /** Evaluates `expression` in the frame's isolated world (made once per document). */
  async eval(expression: string, child: string | undefined, frameId: string, loaderId: string, timeoutMs: number): Promise<unknown> {
    const key = `${child ?? ""}|${frameId}|${loaderId}`;
    for (let attempt = 0; ; attempt++) {
      let contextId = this.worlds.get(key);
      if (contextId === undefined) {
        const w = (await this.send("Page.createIsolatedWorld", { frameId, worldName: `${BRAND.cli}-secret`, grantUniveralAccess: false }, child, timeoutMs)) as { executionContextId?: unknown } | undefined;
        if (typeof w?.executionContextId !== "number") throw new SonbalError("bad_request", "the page could not be probed (no isolated world)");
        contextId = w.executionContextId;
        this.worlds.set(key, contextId);
      }
      let r: { result?: { value?: unknown }; exceptionDetails?: unknown };
      try {
        r = (await this.send("Runtime.evaluate", { expression, contextId, returnByValue: true }, child, timeoutMs)) as typeof r;
      } catch (e) {
        // A world of a document that is gone: make a new one, once.
        this.worlds.delete(key);
        if (attempt > 0) throw e;
        continue;
      }
      if (r.exceptionDetails !== undefined) throw new SonbalError("bad_request", "the page could not be probed");
      return r.result?.value;
    }
  }

  /**
   * The focused element of a session (the tab's root, or a child): from its main frame down through the frames of its tree
   * whose element has the focus. `frame: true` in the answer: the focus is in a frame this session does not hold.
   */
  async walk(child: string | undefined, expression: string, timeoutMs: number): Promise<Walked> {
    let node = await this.tree(child, timeoutMs);
    const target = this.target(child);
    let frameId = typeof node?.frame?.id === "string" ? node.frame.id : target.id;
    if (frameId === undefined) throw new SonbalError("bad_request", "the page could not be probed (its frame is not known)");
    let loaderId = typeof node?.frame?.loaderId === "string" ? node.frame.loaderId : "";
    let origin = originOf(node?.frame?.securityOrigin) ?? target.origin ?? "null";
    for (let depth = 0; ; depth++) {
      const v = await this.eval(expression, child, frameId, loaderId, timeoutMs);
      const a = typeof v === "object" && v !== null ? (v as ProbeAnswer) : {};
      if (a.frame !== true || depth >= 8 || typeof a.index !== "number" || a.index < 0) return { a, frameId, loaderId, origin };
      let next: FrameNode | undefined;
      for (const c of node?.childFrames ?? []) {
        const id = c.frame?.id, lid = c.frame?.loaderId;
        if (typeof id !== "string") continue;
        const i = await this.eval(INDEX_PROBE, child, id, typeof lid === "string" ? lid : "", timeoutMs).catch(() => undefined);
        if (i === a.index) { next = c; break; }
      }
      if (!next) return { a, frameId, loaderId, origin };   // a frame of another process: one of the tab's child sessions
      node = next;
      frameId = next.frame!.id as string;
      loaderId = typeof next.frame?.loaderId === "string" ? next.frame.loaderId : "";
      origin = originOf(next.frame?.securityOrigin) ?? "null";
    }
  }

  /**
   * The child session the root's focus points to: the walk ended at a frame element of another process; the browser names
   * that element's frame, and only the child whose target is that frame qualifies. Undefined when the browser names none
   * or no child matches: never a guess (R1).
   */
  async boundChild(root: Walked, timeoutMs: number): Promise<string | undefined> {
    const key = `|${root.frameId}|${root.loaderId}`;
    let contextId = this.worlds.get(key);
    if (contextId === undefined) {
      await this.eval("0", undefined, root.frameId, root.loaderId, timeoutMs);
      contextId = this.worlds.get(key);
    }
    if (contextId === undefined) return undefined;
    const r = (await this.send("Runtime.evaluate", { expression: FRAME_ELEMENT_PROBE, contextId, returnByValue: false }, undefined, timeoutMs).catch(() => undefined)) as
      { result?: { objectId?: unknown } } | undefined;
    const objectId = r?.result?.objectId;
    if (typeof objectId !== "string") return undefined;
    const d = (await this.send("DOM.describeNode", { objectId }, undefined, timeoutMs).catch(() => undefined)) as { node?: { frameId?: unknown } } | undefined;
    await this.send("Runtime.releaseObject", { objectId }, undefined, timeoutMs).catch(() => undefined);
    const frameId = d?.node?.frameId;
    if (typeof frameId !== "string" || frameId === "") return undefined;
    return this.ts.session.frames(this.tab).find((f) => f.child !== undefined && f.targetId === frameId)?.child;
  }

  async emulateFocus(child: string, timeoutMs: number): Promise<void> {
    this.emulated.add(child);
    await this.send(FOCUS_EMULATION, { enabled: true }, child, timeoutMs).catch(() => undefined);
  }

  /** Turns off the focus emulation this call turned on (spec 9.1: only for the call). */
  async done(): Promise<void> {
    for (const child of this.emulated) await this.send(FOCUS_EMULATION, { enabled: false }, child, 5_000).catch(() => undefined);
    this.emulated.clear();
  }
}

const labelOf = (f: { tag: string; type?: string }): string => f.tag.toLowerCase() + (f.tag === "INPUT" && f.type ? ` ${f.type}` : "");

const FRAME_NOT_NAMED = "the browser did not tell which frame holds the focus, so no frame is guessed";
const FOCUS_EMULATION = "Emulation.setFocusEmulationEnabled";

/**
 * The element that has the focus in the tab: in the page, or in a frame of it, or (at a frame of another process) in the
 * child session whose document has the focus. In a window without OS focus no child reports the focus; when exactly one
 * child has a field as its active element, focus emulation is turned on in that child for the call and it is asked again.
 */
export async function focusedField(ts: ToolSession, tab: number, o: { signal?: AbortSignal; timeoutMs: number; prober?: Prober }): Promise<FocusedField> {
  const p = o.prober ?? new Prober(ts, tab);
  const asField = (w: { a: ProbeAnswer; frameId: string; origin: string }, child?: string): FocusedField => ({
    ...(child !== undefined ? { child } : {}), frameId: w.frameId, origin: w.origin, tag: w.a.tag ?? "BODY", ...(w.a.type !== undefined ? { type: w.a.type } : {}),
    editable: w.a.editable === true, ...(w.a.hasFocus !== undefined ? { hasFocus: w.a.hasFocus } : {}),
  });
  try {
    const root = await p.walk(undefined, FOCUS_PROBE, o.timeoutMs);
    if (!root.a.frame) return asField(root);
    // Only the child whose frame the root's focus is on (R1): another frame's autofocused field is never taken.
    const child = await p.boundChild(root, o.timeoutMs);
    o.signal?.throwIfAborted();
    if (child !== undefined) {
      let w = await p.walk(child, FOCUS_PROBE, o.timeoutMs).catch(() => undefined);
      // A window without OS focus: no frame reports the focus. Emulated in that one child, for the call.
      if (w && !w.a.frame && w.a.hasFocus !== true) {
        await p.emulateFocus(child, o.timeoutMs);
        w = await p.walk(child, FOCUS_PROBE, o.timeoutMs).catch(() => undefined);
      }
      if (w && !w.a.frame && w.a.hasFocus === true) return asField(w, child);
    }
    throw new SonbalError("bad_request", "the focus is inside a frame whose field Sonbal cannot find", {
      next_steps: ["focus the field first (browser focus <ref>), then enter the secret"],
      hints: [FRAME_NOT_NAMED],
    });
  } finally {
    if (o.prober === undefined) await p.done();
  }
}

/** Whether `field` is still the element that has the focus (asking again, selecting its content when `clear`). */
async function stillFocused(p: Prober, field: FocusedField, clear: boolean, timeoutMs: number, any: boolean): Promise<{ same: boolean; cleared: boolean }> {
  const w = await p.walk(field.child, clear ? FOCUS_CLEAR_PROBE : FOCUS_PROBE, timeoutMs).catch(() => undefined);
  const a = w?.a;
  // A field in a child: the root's focus must still be on that child's frame (an emulated focus says nothing of it).
  if (w && field.child !== undefined) {
    const root = await p.walk(undefined, FOCUS_PROBE, timeoutMs).catch(() => undefined);
    const bound = root?.a.frame === true ? await p.boundChild(root, timeoutMs).catch(() => undefined) : undefined;
    if (bound !== field.child) return { same: false, cleared: a?.cleared === true };
  }
  const same = !!w && !a!.frame && (any || a!.editable === true) && w.frameId === field.frameId && w.origin === field.origin && (field.hasFocus !== true || a!.hasFocus === true);
  return { same, cleared: a?.cleared === true };
}

/**
 * The focus judged once and asked again later through the same prober (a focus emulated for the first look stays on), for
 * a caller that sends the secret some time after judging it (a paste: the lock, the activation and the clipboard write
 * come between). `still` is true only while the same element of the same frame and origin has the focus.
 */
export function focusWatch(ts: ToolSession, tab: number): {
  field(o: { signal?: AbortSignal; timeoutMs: number }): Promise<FocusedField>;
  still(field: FocusedField, timeoutMs: number): Promise<boolean>;
  done(): Promise<void>;
} {
  const prober = new Prober(ts, tab);
  return {
    field: (o) => focusedField(ts, tab, { ...o, prober }),
    still: async (field, timeoutMs) => (await stillFocused(prober, field, false, timeoutMs, true)).same,
    done: () => prober.done(),
  };
}

/**
 * The text of the focused text field, for a caller that only compares it before and after (a paste on a platform where the
 * paste may do nothing). Undefined when the focus is not on an editable field of the page or a frame the tab holds, or the
 * probe fails. The value is never returned to a client.
 */
export async function focusedValue(ts: ToolSession, tab: number, o: { signal?: AbortSignal; timeoutMs: number }): Promise<string | undefined> {
  const prober = new Prober(ts, tab);
  try {
    const f = await focusedField(ts, tab, { ...o, prober });
    if (!f.editable) return undefined;
    const w = await prober.walk(f.child, VERIFY_PROBE, o.timeoutMs);
    return w.a.frame === true ? undefined : String(w.a.value ?? "");
  } catch {
    return undefined;
  } finally {
    await prober.done();
  }
}

/** Resolves the placeholders of `text`, first waiting for the next TOTP period when a code would have too little time left. */
export async function resolveFresh(text: string, core: Pick<Core, "vault" | "clock">, signal: AbortSignal | undefined): Promise<ResolvedText> {
  let wait = 0;
  for (const m of text.matchAll(PLACEHOLDER)) {
    try {
      const ref = refOf(m[1]!);
      if (ref.field !== "totp") continue;
      const [connector, profile] = ref.kind === "site" ? [SITE_NS, ref.site!] : ref.id.split(".");
      const entry = core.vault.resolveField(connector!, profile, "totp");
      if (entry) wait = Math.max(wait, totpWait(parseTotp(entry.value), core.clock.now()));
    } catch { /* resolveText reports it */ }
  }
  if (wait > 0) await untilAborted(core.clock.sleep(wait), signal);
  return resolveText(text, { vault: core.vault, now: core.clock.now() });
}

/**
 * Where a secret is typed: a call that runs in a hub's own browser (B5) may use the hub vault's site entries (10.2: no
 * other off-device path does); everywhere else a site entry is refused off the device.
 */
export function siteWhere(core: object): "device" | "hub_browser" {
  return (core as Pick<Core, "hubBrowsers">).hubBrowsers !== undefined ? "hub_browser" : "device";
}

/**
 * J16: a site sign-in stays on the PC whose browser uses it, so a hub (`remote`) or relayed (`attached`) route never types
 * one. The one check, for the browser tool (before it resolves anything) and for enterSecret (every other path in).
 * B5: the hub's own browser may type the hub vault's site entries for a hub (`remote`) session (10.2). An `attached`
 * session never runs in the hub's browser (10.1), so it is refused even there: this is the second layer.
 */
export function refuseSiteOffDevice(route: string | undefined, text: string | ResolvedText, where: "device" | "hub_browser" = "device"): void {
  const off = route === "attached" || (route === "remote" && where === "device");
  if (!off) return;
  const refs = typeof text === "string" ? [...text.matchAll(PLACEHOLDER)].map((m) => refOf(m[1]!)) : text.refs;
  if (refs.some((r) => r.kind === "site")) {
    throw new SonbalError("bad_request", "site sign-ins are kept on the PC whose browser uses them (J16); call from a client on that PC", { next_steps: ["Use a client on that PC directly (not through the hub)."] });
  }
}

/**
 * The origin rule for every secret in `resolved` against the origin the keys (or the paste) go to, then holds the values so
 * every answer masks them: nothing is held when a secret may not go there. A TOTP code is not held (it is not a secret to
 * mask after use). Hints are added to `hints`.
 */
export function judgeAndHold(ts: ToolSession, resolved: ResolvedText, origin: string, core: Pick<Core, "vault" | "config">, hints: string[]): void {
  const checkOrigin = core.config.get().browser.secrets.check_origin;
  for (const ref of resolved.refs) {
    const r = originAllowed(origin, ref, {
      checkOrigin, origins: ref.kind === "site" ? siteOrigins(core.vault, ref.site!) : [],
      pageEntry: ref.kind === "connector" && core.vault.kvGet(PAGE_ENTRY_NS, ref.id.split(".")[0]!)?.value === "on",
    });
    if (!r.ok) throw r.error;
    if (r.hint && !hints.includes(r.hint)) hints.push(r.hint);
  }
  // Held before anything can echo them.
  for (const p of resolved.parts) {
    if (!("ref" in p) || p.ref.field === "totp") continue;
    if (!ts.secrets.hold(p.value, "entered").masked) hints.push(`${p.ref.name} is shorter than 6 characters and is not masked in answers`);
  }
}

/**
 * Types `text` (placeholders resolved here, or already resolved) into the tab's focused field. Nothing is typed, and
 * nothing held, unless the field is a text field and every secret may go to its origin. TOTP codes are typed but not held.
 */
export async function enterSecret(
  ts: ToolSession, tab: number, text: string | ResolvedText,
  o: {
    mode: EntryMode; /** The calling session's route: a site entry is refused from `remote` and `attached` (J16). Required, so a caller cannot leave it out. */ route: string | undefined;
    clear?: boolean; signal?: AbortSignal; deadline: number; core: Pick<Core, "vault" | "config" | "clock">;
    /**
     * "text" (default): the focused element must be a text field, and the typed text is read back. "any": a canvas, a remote
     * desktop or anything else that takes keys: no text-field check and no read-back (`verified: false`, `readback: "none"`);
     * the origin rule, holding and J16 stay.
     */
    field?: "text" | "any"; /** Physical mode: Hangul as two-set keys (see toPhysical). */ korean?: "2beolsik"; assume?: "english" | "korean";
    /** "password": refused unless the focused field is a password input (a sign-in's password never goes to a visible field). */
    expect?: "password";
  },
): Promise<Entered> {
  const prober = new Prober(ts, tab);
  try {
    // J16 first; its refusal, too, lets go of a held button (final review M8).
    refuseSiteOffDevice(o.route, text, siteWhere(o.core));
    return await enterWith(prober, ts, tab, text, o);
  } catch (e) {
    // As an input call does: a failure lets go of a mouse button an earlier call left down.
    await ts.releaseHeld(tab);
    throw e;
  } finally {
    await prober.done();
  }
}

async function enterWith(prober: Prober, ts: ToolSession, tab: number, text: string | ResolvedText, o: Parameters<typeof enterSecret>[3]): Promise<Entered> {
  const { core } = o;
  const left = (): number => {
    o.signal?.throwIfAborted();
    const ms = o.deadline - core.clock.now();
    if (ms <= 0) throw new SonbalError("unreachable", "the secret was not entered: the call's time ran out");
    return ms;
  };
  const resolved = typeof text === "string" ? await resolveFresh(text, core, o.signal) : text;
  const any = o.field === "any";
  const hints: string[] = [];
  let field: FocusedField;
  try {
    field = await focusedField(ts, tab, { ...(o.signal ? { signal: o.signal } : {}), timeoutMs: left(), prober });
  } catch (e) {
    // No frame is guessed (R1), field "any" included: the origin rule must judge the frame the keys go to.
    if (any && e instanceof SonbalError && e.extra.hints?.includes(FRAME_NOT_NAMED)) {
      throw new SonbalError("bad_request", e.message, { ...e.extra, next_steps: ["click into the canvas (or field) first so the browser names its frame, then enter the secret"] });
    }
    throw e;
  }
  if (!any && !field.editable) {
    throw new SonbalError("bad_request", `the focused element is not a text field (${labelOf(field)})`, { next_steps: ["focus the field first (browser focus <ref> or click it), then enter the secret"] });
  }
  if (o.expect === "password" && !(field.tag === "INPUT" && field.type === "password")) {
    throw new SonbalError("bad_request", `the focused element is not a password field (${labelOf(field)}); the password was not typed`, { next_steps: ["something covered the password field or moved the focus: look at the page (browser screenshot) and sign in again"] });
  }
  judgeAndHold(ts, resolved, field.origin, core, hints);
  const full = resolved.text();
  // The check and the typing are not atomic over CDP: ask again right before the first input (selecting the content when
  // asked to) and before every key, and stop at once when the focus is anywhere else.
  const gone = new SonbalError("bad_request", "the focus moved before the secret was typed; nothing was typed", { next_steps: ["focus the field again and retry"] });
  let typedAll = true;
  if (o.mode === "insert") {
    const f = await stillFocused(prober, field, o.clear === true, left(), any);
    if (!f.same) throw gone;
    if (o.clear && !f.cleared) hints.push("the field's content could not be selected first");
    await ts.session.command(tab, "Input.insertText", { text: full }, { timeoutMs: left() });
  } else {
    // Every unit of typing is a key press (or a Hangul toggle): the refusal of one with no key comes before the first key and names none of the value.
    let units: ((pad: Pad) => Promise<void>)[];
    if (o.mode === "physical") {
      try {
        units = toPhysical(full, { ...(o.korean ? { korean: o.korean } : {}), ...(o.assume ? { assume: o.assume } : {}) }).map((st) => (pad) => pressPhysical(pad, st));
      } catch {
        throw new SonbalError("bad_request", `a character of the secret has no key on the US layout (or it is Hangul and korean: "2beolsik" is not set); nothing was typed`, { next_steps: ['use mode "keys" or "insert"'] });
      }
    } else {
      units = splitChars(full).map((ch) => { const d = keyOfChar(ch); return d ? (pad) => pressKey(pad, d, d.text !== undefined ? { text: d.text } : {}) : (pad) => pressChar(pad, ch); });
    }
    // Keys go through Sonbal's own commands, which the gate trace does not record (Q12), and the session's step record only counts them.
    const pad = new Pad(ts, tab, o.deadline, o.signal);
    let failed = true;
    try {
      let first = true;
      for (const [i, unit] of units.entries()) {
        // Once a key is in, running out of time ends the typing with what was typed said (M5), not "not entered".
        if (!first && o.deadline - core.clock.now() <= 0) {
          typedAll = false;
          hints.push("the call's time ran out while the secret was typed; typing stopped (part of it is in the field)");
          break;
        }
        const f = await stillFocused(prober, field, first && o.clear === true, left(), any);
        if (!f.same) {
          if (first) throw gone;
          typedAll = false;
          hints.push("the focus moved while the secret was typed; typing stopped");
          break;
        }
        if (first && o.clear && !f.cleared) hints.push("the field's content could not be selected first");
        first = false;
        try {
          await unit(pad);
        } catch (e) {
          // Out of time inside a unit, after keys went in: the typing ends with what was typed said (M5).
          // Only the call's own deadline: a gone browser or an ending session (also unreachable) is the real failure and is not hidden.
          if (!(e instanceof SonbalError) || e.cause !== "unreachable" || o.deadline - core.clock.now() > 0) throw e;
          typedAll = false;
          hints.push("the call's time ran out while the secret was typed; typing stopped (part of it is in the field)");
          break;
        }
        if (o.mode === "physical" && i < units.length - 1) await untilAborted(core.clock.sleep(PHYSICAL_DELAY_MS), o.signal);
      }
      failed = false;
    } finally {
      // A key that went down always gets its key up, even past the deadline, a refusal or an abort (Q1).
      await pad.releaseAll(failed);
    }
  }
  let verified = false;
  if (any) hints.push("the text was not read back (field any): check the page (browser screenshot)");
  else try {
    const w = await prober.walk(field.child, VERIFY_PROBE, Math.max(1_000, o.deadline - core.clock.now()));
    const r = w.a;
    const back = r.value ?? "";
    const moved = r.frame === true || w.frameId !== field.frameId || (field.hasFocus === true && r.hasFocus !== true);
    verified = typedAll && !moved && (o.clear ? back === full : back.endsWith(full));
    if (moved && typedAll) hints.push("the focus moved while the secret was typed");
    if (!verified && typedAll && !moved) {
      hints.push(back.length < full.length ? "the field holds fewer characters than were typed (maxlength?)"
        : o.clear ? "the field's value is not exactly the typed text" : "the field's value does not end with the typed text");
    }
  } catch {
    hints.push("the field could not be read back to check the text");
  }
  const cert = ts.session.certificatePassed(tab);
  if (cert) hints.push(CERT_SECRET_NOTE);
  const names = [...new Set(resolved.refs.map((r) => r.name))];
  ts.session.report("secret.entered", { tabId: tab, names, origin: field.origin, verified, ...(any ? { readback: "none" } : {}) });
  return { names, origin: field.origin, verified, ...(any ? { readback: "none" as const } : {}), hints, ...(cert ? { cert_unverified: true as const } : {}) };
}
