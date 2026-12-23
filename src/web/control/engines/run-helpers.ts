// browser_run's helpers, the child's side (B2 Task 21, design 7.2): the `sonbal` object a call's code gets. setEditorText
// and collectScroll work in the page through Playwright (their page functions are self-contained, as page.evaluate
// needs); goto, fetchFile, events, dialog and screenshot are the daemon's (run-protocol.ts DAEMON_HELPERS), asked over
// IPC. run-child.ts binds each method to its call: one step per helper, the call's abort, and nothing once the call ended.
import { EDITOR_HINT, sameEditorText, setEditorTextInPage, type EditorPageResult, type KnownEditor } from "../editor.js";
import { isRecord } from "../../../core/util.js";

// Playwright's page, reached through the module loaded at run time (see run-child.ts).
type Pw = any;

export interface SonbalDeps {
  page: Pw;
  /** Asks the daemon for helper `name` (its answer, or its refusal as an error). */
  ask(name: string, args: unknown): Promise<unknown>;
  /** The CDP target id of `page` (the child finds it once per page), or undefined when it cannot be found. */
  targetOf(page: Pw): Promise<string | undefined>;
  /** A refusal of Sonbal's own (a bad argument: bad_request), as the code sees it. */
  fail(cause: string, message: string, next?: string[]): Error;
}

export interface EditorTextResult { editor: KnownEditor | "insertText" | "paste"; length: number; verified: boolean; hint?: string; /** A secret paste: the clipboard was given back its earlier text, or cleared. */ clipboard?: "restored" | "cleared"; hints?: string[] }
export interface CollectOptions { key: string; max?: number; step?: number }
export interface CollectedItem { key: string; text: string }

// A copy: the child bundle cannot import secret-input.ts (vault, totp, node:util). Must match EntryMode there.
export type EntryMode = "insert" | "keys";
export interface FillResult { entered: string[]; origin: string; verified: boolean; hints?: string[]; cert_unverified?: true }

/** A copy of input.ts's KeysInput (the child bundle cannot import it); the daemon checks every field. */
export interface KeysInput { text?: string; combo?: string | string[]; mode: "text" | "physical"; korean?: "2beolsik"; assume?: "english" | "korean"; delay_ms?: number; commands?: string[] }

export interface SonbalHelpers {
  fill(locator: Pw, text: string, o?: { mode?: EntryMode }): Promise<FillResult>;
  setEditorText(text: string, o?: { selector?: string }): Promise<EditorTextResult>;
  collectScroll(selector: string, o?: CollectOptions): Promise<CollectedItem[]>;
  keys(o: KeysInput): Promise<unknown>;
  paste(text: string): Promise<unknown>;
  holdClick(x: number, y: number, ms?: number): Promise<unknown>;
  goto(url: string, o?: { waitForChallenge?: boolean }): Promise<unknown>;
  fetchFile(url: string): Promise<unknown>;
  events(): Promise<unknown>;
  dialog(policy: Record<string, unknown>): Promise<unknown>;
  screenshot(o?: Record<string, unknown>): Promise<unknown>;
}

/** collectScroll's defaults: at most this many items, each scroll this share of the visible height. */
export const COLLECT_MAX = 5_000;
export const COLLECT_STEP = 0.8;
/** collectScroll stops after this many scrolls in a row that added nothing. */
const COLLECT_IDLE_STEPS = 2;
/** A scroll that shows no new item is waited on in place this long: a page may render its rows late. */
const COLLECT_RENDER_WAIT_MS = 2_000;
/** The longest item text collectScroll keeps. */
const ITEM_TEXT_MAX = 2_000;

const str = (v: unknown): string => (typeof v === "string" ? v : "");
/** The names of the `{{secret:<name>}}` placeholders in `text` (the step shows these, never a value). */
const secretNames = (text: unknown): string[] => (typeof text === "string" ? [...new Set([...text.matchAll(/\{\{\s*secret\s*:\s*([^}\s]*)\s*\}\}/gi)].map((m) => m[1] || "?"))] : []);
/**
 * Whether `text` holds something that looks like a placeholder (a near miss counts: the daemon refuses it by name). A copy:
 * the child bundle cannot import secret-text.ts (vault, totp, node:util). Must match LOOSE_START / hasPlaceholder there.
 */
export const hasPlaceholder = (text: string): boolean => /\{\{\s*secret\s*:/i.test(text);
const chars = (t: unknown): string => {
  const n = typeof t === "string" ? t.length : 0;
  return `(${n} char${n === 1 ? "" : "s"})`;
};

const count = (t: unknown): string => {
  const n = typeof t === "string" ? t.length : 0;
  return `${n} character${n === 1 ? "" : "s"}`;
};
/** holdClick's default hold: long enough for a page that reads the press time. */
export const HOLD_CLICK_MS = 120;

/** The step each helper reports (never the text it types). */
export const HELPER_STEPS: Record<keyof SonbalHelpers, (a: unknown[]) => string> = {
  fill: (a) => `sonbal.fill ${(() => { try { return String(a[0]); } catch { return "element"; } })()} (secret ${secretNames(a[1]).join(", ")})`,
  setEditorText: (a) => `sonbal.setEditorText${isRecord(a[1]) && typeof a[1].selector === "string" ? ` ${a[1].selector}` : ""} ${chars(a[0])}`,
  collectScroll: (a) => `sonbal.collectScroll ${str(a[0])}`,
  keys: (a) => `sonbal.keys (${isRecord(a[0]) && a[0].mode === "physical" ? "physical" : "text"}, ${isRecord(a[0]) && a[0].combo !== undefined ? "combo" : count(isRecord(a[0]) ? a[0].text : "")})`,
  paste: (a) => `sonbal.paste (${count(a[0])})`,
  holdClick: (a) => `sonbal.holdClick ${typeof a[2] === "number" ? a[2] : HOLD_CLICK_MS} ms`,
  goto: (a) => `sonbal.goto ${str(a[0])}`,
  fetchFile: (a) => `sonbal.fetchFile ${str(a[0])}`,
  events: () => "sonbal.events",
  dialog: () => "sonbal.dialog",
  screenshot: () => "sonbal.screenshot",
};

/**
 * One collectScroll step in the page: from the top (`top`), or one `step` of the visible height further down, of the
 * scroll box the items are in (the nearest scrollable ancestor of the first item, else the page); then, once the page had
 * a moment to render, the items under `selector` with their key (the `key` attribute, or their text). Self-contained.
 */
export async function collectStepInPage(a: { selector: string; key: string; step: number; top: boolean; stay?: boolean; textMax: number }): Promise<{ items: { key: string; text: string }[]; moved: boolean; shown: boolean; end: boolean }> {
  const first = document.querySelector(a.selector);
  const page = (document.scrollingElement ?? document.documentElement) as HTMLElement;
  let box: HTMLElement = page;
  for (let el = first?.parentElement ?? null; el !== null && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    const oy = getComputedStyle(el).overflowY;
    if ((oy === "auto" || oy === "scroll" || oy === "overlay") && el.scrollHeight > el.clientHeight + 1) { box = el; break; }
  }
  const visible = box === page ? window.innerHeight : box.clientHeight;
  const before = box.scrollTop;
  if (a.top) box.scrollTop = 0;
  else if (a.stay !== true) box.scrollTop = before + Math.max(1, Math.floor(visible * a.step));
  const moved = box.scrollTop !== before;
  // The list renders on its scroll event, which the browser fires in the next frame, before that frame's animation
  // callbacks: two frames, then a moment for a list that renders a little later (bounded: a hidden tab may not paint).
  for (let i = 0; i < 2; i++) await Promise.race([new Promise((r) => requestAnimationFrame(() => r(undefined))), new Promise((r) => setTimeout(r, 1_000))]);
  await new Promise((r) => setTimeout(r, 50));
  const items: { key: string; text: string }[] = [];
  const view = box === page ? { top: 0, bottom: window.innerHeight } : box.getBoundingClientRect();
  let shown = false;
  for (const el of Array.from(document.querySelectorAll(a.selector))) {
    // Down to the lower edge: rows left from before a scroll fill only the upper part of a list that draws late.
    if (!shown) { const r = el.getBoundingClientRect(); shown = r.height > 0 && r.top < view.bottom && r.bottom > view.bottom - 1.5 * r.height; }
    const text = ((el instanceof HTMLElement ? el.innerText : el.textContent) ?? "").trim().slice(0, a.textMax);
    const attr = a.key === "text" ? null : el.getAttribute(a.key);
    items.push({ key: attr ?? text, text });
  }
  return { items, moved, shown, end: box.scrollTop + visible >= box.scrollHeight - 2 };
}

/** The `sonbal` object of one call (see the file head). */
export function makeSonbal(d: SonbalDeps): SonbalHelpers {
  const { page } = d;
  const bad = (message: string): Error => d.fail("bad_request", `${message}; nothing was done.`);
  const needUrl = (name: string, url: unknown): string => {
    if (typeof url !== "string" || url === "") throw bad(`sonbal.${name} needs an address (a string)`);
    return url;
  };
  const target = async (name: string): Promise<string> => {
    const id = await d.targetOf(page);
    if (id === undefined) throw bad(`${name} could not find the page's target`);
    return id;
  };
  return {
    async fill(locator, text, o = {}) {
      if (typeof locator?.fill !== "function" || typeof locator?.page !== "function") throw bad("sonbal.fill needs a locator as its first argument");
      if (typeof text !== "string" || !hasPlaceholder(text)) throw bad("sonbal.fill types secrets: write {{secret:<name>}} in the text (use locator.fill for plain text)");
      if (!isRecord(o) || (o.mode !== undefined && o.mode !== "insert" && o.mode !== "keys")) throw bad('sonbal.fill\'s options are {mode?: "insert" | "keys"}');
      // Focuses the field and clears it (the wrapped fill); the daemon then types the names' values into the focused field.
      await locator.fill("");
      const targetId = await d.targetOf(locator.page());
      if (targetId === undefined) throw bad("sonbal.fill could not find the page's target");
      return (await d.ask("fill", { text, targetId, ...(o.mode !== undefined ? { mode: o.mode } : {}) })) as FillResult;
    },

    async setEditorText(text, o = {}) {
      if (typeof text !== "string") throw bad("sonbal.setEditorText needs the text as a string");
      if (!isRecord(o) || (o.selector !== undefined && typeof o.selector !== "string")) throw bad("sonbal.setEditorText's options are {selector?: string}");
      const selector = o.selector ?? null;
      // A secret never goes through the page here: the daemon resolves it, judges its origin and sets the editor itself.
      if (hasPlaceholder(text)) {
        const a = (await d.ask("editorText", { text, selector, targetId: await target("sonbal.setEditorText") })) as EditorTextResult;
        return a.verified ? a : { ...a, hint: EDITOR_HINT };
      }
      const r = (await page.evaluate(setEditorTextInPage, { text, selector })) as EditorPageResult;
      if ("error" in r) throw d.fail("bad_request", r.error);
      let editor: EditorTextResult["editor"];
      let length: number;
      let verified: boolean;
      let hints: string[] | undefined;
      if (r.editor === "unknown") {
        // An editor of its own: the daemon focuses it, selects all and pastes through the clipboard, then reads it back.
        const a = (await d.ask("editorText", { mode: "paste", text, selector, focused: r.focused, targetId: await target("sonbal.setEditorText") })) as EditorTextResult;
        ({ editor, length, verified, hints } = a);
      } else {
        editor = r.editor;
        length = r.back.length;
        verified = sameEditorText(r.back, text);
      }
      return { editor, length, verified, ...(verified ? {} : { hint: EDITOR_HINT }), ...(hints !== undefined && hints.length > 0 ? { hints } : {}) };
    },

    async collectScroll(selector, o) {
      if (typeof selector !== "string" || selector === "") throw bad("sonbal.collectScroll needs a selector (a string)");
      o = { key: "text", ...(isRecord(o) ? o : {}) };
      if (typeof o.key !== "string" || o.key === "") throw bad('sonbal.collectScroll\'s key is an attribute name, or "text" (the default); each item comes as {key, text}');
      const max = o.max ?? COLLECT_MAX;
      if (typeof max !== "number" || !Number.isInteger(max) || max < 1) throw bad("collectScroll's max must be a whole number above 0");
      const step = o.step ?? COLLECT_STEP;
      if (typeof step !== "number" || !(step > 0 && step <= 1)) throw bad("collectScroll's step is a share of the visible height, above 0 and at most 1");
      const seen = new Set<string>();
      const out: CollectedItem[] = [];
      let idle = 0;
      let stay = false;
      let waitSince = 0;
      for (let top = true; out.length < max; top = false) {
        const r = (await page.evaluate(collectStepInPage, { selector, key: o.key, step, top, stay, textMax: ITEM_TEXT_MAX })) as { items: CollectedItem[]; moved: boolean; shown: boolean; end: boolean };
        let added = 0;
        for (const it of r.items) {
          if (seen.has(it.key)) continue;
          seen.add(it.key);
          out.push(it);
          added++;
          if (out.length >= max) break;
        }
        if (added > 0) { idle = 0; stay = false; waitSince = 0; continue; }
        // Rows that are there and known already (a list that keeps its rows, longer than the window): on to the next part.
        // Counted as nothing new, two of these ended a list of 137 at the 40 it had loaded.
        if (r.moved && r.shown && !r.end) { idle = 0; stay = false; waitSince = 0; continue; }
        if (r.moved || stay) {
          // Scrolled, nothing new yet: read again in place until the page has rendered (bounded), then scroll on.
          if (waitSince === 0) waitSince = Date.now();
          stay = Date.now() - waitSince < COLLECT_RENDER_WAIT_MS;
          if (stay) continue;
          waitSince = 0;
        }
        if (++idle >= COLLECT_IDLE_STEPS) break;
      }
      return out;
    },

    async keys(o) {
      if (!isRecord(o)) throw bad("sonbal.keys needs an object {text or combo, mode}");
      return d.ask("input", { tab: await target("sonbal.keys"), keys: o });
    },

    async paste(text) {
      if (typeof text !== "string") throw bad("sonbal.paste needs the text as a string");
      return d.ask("input", { tab: await target("sonbal.paste"), paste: { text } });
    },

    async holdClick(x, y, ms = HOLD_CLICK_MS) {
      if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) throw bad("sonbal.holdClick needs the point's x and y (numbers, CSS px)");
      if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) throw bad("sonbal.holdClick's ms is a number of milliseconds, 0 or more");
      return d.ask("input", { tab: await target("sonbal.holdClick"), mouse: { x, y, action: "click", hold_ms: ms } });
    },

    goto(url, o = {}) {
      const u = needUrl("goto", url);
      if (!isRecord(o) || (o.waitForChallenge !== undefined && typeof o.waitForChallenge !== "boolean")) throw bad("sonbal.goto's options are {waitForChallenge?: boolean}");
      return d.ask("goto", { url: u, ...(o.waitForChallenge !== undefined ? { waitForChallenge: o.waitForChallenge } : {}) });
    },

    fetchFile(url) {
      return d.ask("fetchFile", { url: needUrl("fetchFile", url) });
    },

    events() {
      return d.ask("events", {});
    },

    dialog(policy) {
      if (!isRecord(policy)) throw bad('sonbal.dialog needs a policy per dialog kind, e.g. {alert: "accept", confirm: "dismiss"}');
      return d.ask("dialog", { policy });
    },

    screenshot(o = {}) {
      if (!isRecord(o)) throw bad("sonbal.screenshot's options are {fullPage?, clip?, format?, scale?}");
      return d.ask("screenshot", { ...o });
    },
  };
}
