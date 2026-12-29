// What a press brought (design 2026-12-29-after-press). The engine answers a click with "clicked", whether it opened a
// question, failed with a message that is gone a second later, or did nothing. So the page's words are read before the
// press and after it, once it is at rest, and what came, went, or came and went again is told. The scripts run in a world
// of Sonbal's own: the page neither sees nor changes them.
import type { ToolSession } from "./tool-session.js";
import { evaluateIn, worldsOf, type World } from "./frame-worlds.js";

/** At rest: no new words for this long; a page that has shown none yet is given longer. */
const STILL_MS = 150, UNCHANGED_MS = 1_000, SETTLE_MAX_MS = 3_000, LOOK_EVERY_MS = 50;
const ASK_MS = 1_500;
/** Frames looked at beside the main one. */
const FRAMES_MAX = 5;

export interface After {
  /** Dialogs of the page that are open now and were not before. */
  dialog?: string[];
  appeared?: string[]; more_appeared?: number;
  /** Came and went again before the answer. */
  flashed?: string[];
  gone?: string[];
  /** Of what was pressed, as it is now. */
  state?: Record<string, unknown>;
  new_tab?: { tab: number; url: string };
  still_changing?: true;
  /** Something changed its look, and no words did. */
  looks_changed?: true;
  nothing_seen?: true;
  /** What was pressed is drawn where no change can be read. */
  cannot_see?: string;
}

const INSTALL = `(function () {
  var one = function (s) { return String(s || "").replace(/\\s+/g, " ").trim(); };
  var vis = function (e) { return !e.checkVisibility || e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }); };
  var lines = function () { return String(document.body ? document.body.innerText : "").split("\\n").map(one).filter(function (x) { return /[\\p{L}\\p{N}]/u.test(x); }); };
  // The shown texts one by one: a line that only broke elsewhere is made of the same ones.
  var pieces = function (root) {
    var out = [], seen = new Map(), w = document.createTreeWalker(root, 4), n;
    while ((n = w.nextNode())) {
      var x = one(n.data), e = n.parentElement;
      if (!x || !e || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(e.nodeName)) continue;
      if (!seen.has(e)) seen.set(e, vis(e));
      if (seen.get(e)) out.push(x);
    }
    return out;
  };
  var page = function () { return { lines: lines(), pieces: document.body ? pieces(document.body) : [] }; };
  var tally = function (a) { var m = new Map(); a.forEach(function (x) { m.set(x, (m.get(x) || 0) + 1); }); return m; };
  // Lines of a that hold a text b has not, or has fewer times (a message that stands elsewhere on the page too).
  var only = function (a, b) {
    var more = function (x, y) { var n = tally(x), m = tally(y); return Array.from(n.keys()).filter(function (k) { return n.get(k) > (m.get(k) || 0); }); };
    var fresh = more(a.pieces, b.pieces);
    return fresh.length === 0 ? [] : more(a.lines, b.lines).filter(function (l) { return fresh.some(function (x) { return l.indexOf(x) >= 0; }); });
  };
  var DIALOG = "dialog[open],[role=dialog],[role=alertdialog]";
  var dialogs = function () { return Array.prototype.filter.call(document.querySelectorAll(DIALOG), function (e) { return vis(e) && e.getBoundingClientRect().height > 1 && !(e.parentElement && e.parentElement.closest(DIALOG)); }); };
  var stateOf = function (e) {
    var r = {}, c = e.closest("label") ? e.closest("label").control || e : e;
    if (/^(checkbox|radio)$/.test(c.type || "")) r.checked = c.checked;
    if (c.localName === "select") r.chosen = one((c.selectedOptions[0] || {}).text);
    ["expanded", "pressed", "selected", "checked", "invalid"].forEach(function (k) { var v = c.getAttribute("aria-" + k); if (v !== null) r[k] = v === "true" ? true : v === "false" ? false : v; });
    if ("disabled" in c) r.disabled = c.disabled;
    return r;
  };
  var W = null;
  var text = function (n) { var e = n.nodeType === 1 ? n : n.parentElement; return !e || e.closest("script,style,noscript,template") || !vis(e) ? "" : one(n.nodeType === 1 ? n.innerText : n.data).slice(0, 200); };
  var clock = function (x) { return /^\\d{1,2}:\\d{2}(:\\d{2})?$/.test(x); };
  // Only words that were not there are an answer: a spinner, a colour or a clock is not, and what comes after them is waited for.
  var note = function (n) {
    var x = text(n);
    if (!x || clock(x) || W.words.length >= 200 || W.words.indexOf(x) >= 0 || W.had.indexOf(x) >= 0) return;
    W.words.push(x); W.n++;
  };
  var saw = function (ms) {
    if (!W) return;
    ms.forEach(function (m) {
      var el = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      if (m.type !== "attributes" && el) {
        var t = W.turns.get(el) || 0; W.turns.set(el, W.pressed ? t + 1 : t + 9);
        if (t + 1 >= 4) return;
      }
      if (m.type === "attributes" && W.pressed && el && W.target && (el === W.target || el.contains(W.target)) && m.attributeName === "class") { W.near = 1; return; }
      if (!W.pressed) return;
      if (m.type === "attributes" || !clock(one(m.target.textContent).slice(0, 12))) W.looks = 1;
      if (m.type === "childList") m.addedNodes.forEach(note); else if (m.type === "characterData") note(m.target); else if (el && el !== document.body && el !== document.documentElement) note(el);
    });
  };
  var press = function (ev) {
    if (!W) return;
    var e = ev.composedPath()[0];
    if (!e || e.nodeType !== 1) return;
    if (!W.pressed) {
      if (W.o) saw(W.o.takeRecords());
      W.pressed = performance.now(); W.n = 0; W.looks = 0; W.words = []; W.before = page(); W.had = W.before.lines.join(" ");
      W.target = e.closest("a,button,label,input,select,summary,[role],[onclick]") || e;
      W.was = stateOf(W.target); W.shadow = e.getRootNode() !== document;
    }
  };
  ["pointerdown", "mousedown", "keydown", "click", "change"].forEach(function (k) { window.addEventListener(k, press, true); });
  window.__sonbal_after = {
    start: function () {
      if (document.getElementsByTagName("*").length > 60000) return false;
      if (W && W.o) W.o.disconnect();
      W = { pressed: 0, n: 0, looks: 0, had: "", words: [], turns: new WeakMap(), before: page(), open: dialogs(), href: location.href };
      W.o = new MutationObserver(saw);
      W.o.observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["hidden", "open", "class", "style", "disabled", "aria-expanded", "aria-checked", "aria-selected", "aria-pressed", "aria-hidden", "aria-invalid"] });
      return true;
    },
    look: function () { return W ? [W.n, W.pressed ? 1 : 0, document.readyState === "loading" ? 1 : 0] : null; },
    stop: function () { if (W && W.o) W.o.disconnect(); W = null; },
    tell: function () {
      if (!W) return null;
      saw(W.o.takeRecords()); W.o.disconnect();
      var now = page(), all = now.lines.join(" "), was = W.before.lines.join(" ");
      var open = dialogs().filter(function (e) { return W.open.indexOf(e) < 0; }), inside = new Set([].concat.apply([], open.map(pieces)));
      var once = function (x, i, a) { return a.indexOf(x) === i && !clock(x); };
      var came = only({ lines: now.lines, pieces: now.pieces.filter(function (x) { return !inside.has(x); }) }, W.before).filter(once);
      var st = W.target && W.target.isConnected ? stateOf(W.target) : undefined, moved = {}, changed = false;
      if (st) Object.keys(st).forEach(function (k) { if (st[k] !== W.was[k]) { moved[k] = st[k]; changed = true; } });
      var r = {
        dialog: open.map(function (e) { return pieces(e).join(" / ").slice(0, 300); }).filter(Boolean).slice(0, 2),
        appeared: came.slice(0, 6).map(function (x) { return x.slice(0, 160); }), more: Math.max(0, came.length - 6),
        flashed: W.words.filter(function (x) { return !clock(x) && all.indexOf(x) < 0 && was.indexOf(x) < 0; }).slice(0, 3).map(function (x) { return x.slice(0, 160); }),
        gone: only(W.before, now).filter(once).slice(0, 4).map(function (x) { return x.slice(0, 80); }),
        state: changed ? moved : undefined, looks: W.looks > 0, moved: location.href !== W.href, pressed: W.pressed > 0,
        blind: !W.target ? "" : /^(canvas|video|embed|object|iframe)$/.test(W.target.localName) ? W.target.localName : W.shadow ? "shadow tree" : "",
      };
      W = null;
      return r;
    }
  };
})()`;

interface Told { dialog: string[]; appeared: string[]; more: number; flashed: string[]; gone: string[]; state?: Record<string, unknown>; looks: boolean; moved: boolean; pressed: boolean; blind: string }
const call = (f: string): string => `window.__sonbal_after && window.__sonbal_after.${f}()`;

export interface PressWatch {
  /** What came of the press; undefined when it could not be watched (the page left, or answers nothing). */
  tell(signal?: AbortSignal): Promise<After | undefined>;
  stop(): void;
}

/** Begins to watch the tab's page, right before a press. Never throws: a press goes on unwatched. */
export async function watchPress(ts: ToolSession, tab: number): Promise<PressWatch | undefined> {
  const s = ts.session;
  const tabs = new Set(s.ownedTabs().map((t) => t.tabId));
  let worlds: World[];
  try {
    const all = await worldsOf(s, tab, "sonbal after a press", INSTALL, ASK_MS);
    const some = [...all.filter((w) => w.root), ...all.filter((w) => !w.root).slice(0, FRAMES_MAX)];
    const ready = await Promise.all(some.map(async (w) => { try { return await evaluateIn(s, tab, w, call("start"), ASK_MS) === true; } catch { return false; } }));
    worlds = some.filter((_, i) => ready[i]);
  } catch { return undefined; }
  if (!worlds.some((w) => w.root)) return undefined;
  const ask = (f: string): Promise<unknown[]> => Promise.all(worlds.map((w) => evaluateIn(s, tab, w, call(f), ASK_MS).catch(() => undefined)));
  let ended = false;
  const stop = (): void => { if (!ended) { ended = true; void ask("stop"); } };
  return {
    stop,
    async tell(signal) {
      const from = s.clock.now();
      let last = "", since = from, still = true;
      while (s.clock.now() - from < SETTLE_MAX_MS && signal?.aborted !== true) {
        const seen = await ask("look");
        if (!Array.isArray(seen[worlds.findIndex((w) => w.root)])) return undefined;
        const now = JSON.stringify(seen), t = s.clock.now();
        if (now !== last) { last = now; since = t; }
        const changed = seen.some((x) => Array.isArray(x) && Number(x[0]) > 0), loading = seen.some((x) => Array.isArray(x) && x[2] === 1);
        if (!loading && t - (changed ? since : from) >= (changed ? STILL_MS : UNCHANGED_MS)) { still = false; break; }
        await s.clock.sleep(LOOK_EVERY_MS);
      }
      if (signal?.aborted === true) return undefined;
      ended = true;
      const told = (await ask("tell")).filter((x): x is Told => typeof x === "object" && x !== null);
      const opened = s.ownedTabs().find((t) => !tabs.has(t.tabId) && t.openerTabId === tab);
      if (told.length === 0) return undefined;
      const all = <K extends "dialog" | "appeared" | "flashed" | "gone">(k: K, max: number): string[] => told.flatMap((t) => t[k]).slice(0, max);
      const dialog = all("dialog", 2), appeared = all("appeared", 6), flashed = all("flashed", 3), gone = all("gone", 4);
      const state = told.find((t) => t.state !== undefined)?.state, more = told.reduce((n, t) => n + t.more, 0);
      const words = dialog.length + appeared.length + flashed.length + gone.length > 0 || state !== undefined;
      const blind = told.map((t) => t.blind).find((b) => b !== "");
      const quiet = !words && opened === undefined && !told.some((t) => t.moved);
      return {
        ...(dialog.length > 0 ? { dialog } : {}), ...(appeared.length > 0 ? { appeared } : {}), ...(more > 0 ? { more_appeared: more } : {}),
        ...(flashed.length > 0 ? { flashed } : {}), ...(gone.length > 0 ? { gone } : {}), ...(state !== undefined ? { state } : {}),
        ...(opened !== undefined ? { new_tab: { tab: opened.tabId, url: s.owned().find((t) => t.tabId === opened.tabId)?.url ?? "" } } : {}),
        ...(still ? { still_changing: true as const } : {}),
        ...(quiet ? blind !== undefined ? { cannot_see: blind } : told.some((t) => t.looks) ? { looks_changed: true as const } : { nothing_seen: true as const } : {}),
      };
    },
  };
}
