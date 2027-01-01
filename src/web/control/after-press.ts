// What a press brought (design 2026-12-29-after-press). The engine answers a click with "clicked", whether it opened a
// question, failed with a message that is gone a second later, or did nothing. So the page's words are read before the
// press and after it, once it is at rest, and what came, went, or came and went again is told. The scripts run in a world
// of Sonbal's own: the page neither sees nor changes them.
// What keeps changing by itself (prices, a banner, a chat: design 2026-12-29-press-noise) is no answer to a press. Between
// calls the page is watched for it (watchNoise), so a press is not made slower; how much was left out is said.
import type { ToolSession } from "./tool-session.js";
import { evaluateIn, worldsOf, type World } from "./frame-worlds.js";

/** At rest: no new words for this long; a page that has shown none yet is given longer. */
const STILL_MS = 150, UNCHANGED_MS = 1_000, SETTLE_MAX_MS = 3_000, LOOK_EVERY_MS = 50;
const ASK_MS = 1_500;
/** Between calls the page is watched this long for what changes by itself. */
const NOISE_WATCH_MS = 20_000;
/** What changes this soon after an input may be its answer, not the page's own doing. */
const ANSWER_MS = 3_000;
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
  /** With nothing_seen, where every frame was watched: no press or key came to the page at all. */
  not_reached?: true;
  /** What was pressed is drawn where no change can be read. */
  cannot_see?: string;
  /** Places that keep changing by themselves and changed now too: nothing of them is above. */
  left_out?: string;
}

const INSTALL = `(function () {
  if (window.__sonbal_after) return;
  var one = function (s) { return String(s || "").replace(/\\s+/g, " ").trim(); };
  var vis = function (e) { return !e.checkVisibility || e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }); };
  var lines = function () { return String(document.body ? document.body.innerText : "").split("\\n").map(one).filter(function (x) { return /[\\p{L}\\p{N}]/u.test(x); }); };
  // The shown texts one by one: a line that only broke elsewhere is made of the same ones.
  var pieces = function (root) {
    var out = [], seen = new Map(), links = new Map(), w = document.createTreeWalker(root, 4), n;
    while ((n = w.nextNode())) {
      var x = one(n.data), e = n.parentElement;
      if (!x || !e || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(e.nodeName)) continue;
      if (!seen.has(e)) seen.set(e, vis(e));
      if (seen.get(e)) out.push({ x: x, at: link(e, links) });
    }
    return out;
  };
  var page = function () { return { lines: lines(), pieces: document.body ? pieces(document.body) : [] }; };
  var tally = function (a) { var m = new Map(); a.forEach(function (x) { m.set(x, (m.get(x) || 0) + 1); }); return m; };
  var words = function (ps) { return ps.map(function (p) { return p.x; }); };
  // Lines of a that hold a text b has not, or has fewer times (a message that stands elsewhere on the page too). What keeps
  // changing by itself is in neither.
  var only = function (a, b) {
    var more = function (x, y) { var n = tally(x), m = tally(y); return Array.from(n.keys()).filter(function (k) { return n.get(k) > (m.get(k) || 0); }); };
    var still = function (p) { return !moving(p.at, p.x); };
    var fresh = more(words(a.pieces.filter(still)), words(b.pieces.filter(still)));
    if (fresh.length === 0) return [];
    var loose = Array.from(new Set(words(a.pieces.filter(function (p) { return p.x.length > 1 && !still(p); })))).sort(function (x, y) { return y.length - x.length; });
    return more(a.lines, b.lines).filter(function (l) {
      var rest = loose.reduce(function (t, x) { return t.split(x).join(" "); }, l);
      return fresh.some(function (x) { return rest.indexOf(x) >= 0; });
    });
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
  // What changes by itself, by place: the text of an element (""), its look ("@"), or the children of one kind it is given.
  var places = new WeakMap(), own = new Set(), alone = new WeakSet(), O = null, off = 0, gap = 0, input = 0, timer = 0;
  // The time watched: what came while nobody looked is not known.
  var T = function () { return (off || performance.now()) - gap; };
  var kind = function (e) { return e.nodeName + "." + String((e.getAttribute && e.getAttribute("class")) || "").trim().split(/\\s+/)[0]; };
  // An element and those around it, kept for when it is gone from the page.
  var link = function (e, known) {
    if (!e || e === document.documentElement) return null;
    var l = known && known.get(e);
    if (!l) { l = { e: e, p: e.parentElement, k: kind(e), up: link(e.parentElement, known) }; if (known) known.set(e, l); }
    return l;
  };
  // The places of a text among its like: from each element some way around it, the way down to it (a cell of a list; at an exchange
  // seven deep).
  var alike = function (l, f) {
    if (!l || l.e.id) return;
    for (var way = "~", i = 0; i < 10 && l && l.p; i++, l = l.up) { way += "<" + l.k; if (f(l.p, way)) return true; }
  };
  var hit = function (e, s, swapped) {
    var m = places.get(e), t = T();
    if (!m) places.set(e, m = {});
    var k = m[s] || (m[s] = { n: 0, late: 0, swaps: 0, first: 0, last: 0, any: -1e9, input: 0 });
    if (t - k.any < 50) return false;
    // The first change after an input may be its late answer.
    var mine = !input || (t - input >= ${ANSWER_MS} && k.input === input);
    k.any = t; k.input = input;
    if (swapped) k.swaps++;
    if (mine) { if (!k.n++) k.first = t; k.last = t; } else if (k.n) { k.late++; k.last = t; }
    return mine;
  };
  // Changed by itself more than once, not long apart, and not only a while ago.
  var busy = function (e, s) {
    var m = places.get(e), k = m && m[s];
    if (!k || !(k.n >= 2 || (k.n === 1 && k.late >= 2))) return null;
    var times = k.n + k.late, every = (k.last - k.first) / (times - 1);
    // A price moves in bursts: one seen often is remembered over a pause.
    return every <= 10000 && T() - k.last <= (times >= 4 ? 20000 : 3 * every + 1000) ? k : null;
  };
  // A text is the page's own doing where its element keeps changing, or three of its like
  // in the same list do (a price that moves seldom), or where things of its kind keep coming: beside
  // others that came by themselves (a chat), in the place of the last one, or with words that came by themselves before (a banner).
  var moving = function (l, x) {
    if (l && (busy(l.e, "") || alike(l, function (p, way) { var k = busy(p, way); return k && k.of >= 3; }))) return true;
    for (; l && l.p; l = l.up) {
      var k = busy(l.p, l.k);
      if (k && (k.swaps >= 2 || own.has(x) || Array.prototype.filter.call(l.p.children, function (c) { return alone.has(c) && kind(c) === l.k; }).length >= 3)) return true;
    }
    return false;
  };
  var learn = function (ms) {
    var seen = new Map();
    var at = function (e, s, bit, n) {
      var m = seen.get(e); if (!m) seen.set(e, m = {});
      var c = m[s] || (m[s] = { bits: 0, came: [] });
      c.bits |= bit; if (n && c.came.length < 20) c.came.push(n);
    };
    ms.forEach(function (m) {
      if (m.type === "attributes") return at(m.target, "@", 3);
      if (m.type === "characterData") return m.target.parentElement && at(m.target.parentElement, "", 3);
      m.addedNodes.forEach(function (n) { if (n.nodeType === 1) at(m.target, kind(n), 1, n); else if (n.nodeType === 3) at(m.target, "", 1); });
      m.removedNodes.forEach(function (n) { if (n.nodeType === 1) at(m.target, kind(n), 2); else if (n.nodeType === 3) at(m.target, "", 2); });
    });
    seen.forEach(function (m, e) {
      Object.keys(m).forEach(function (s) {
        var mine = hit(e, s, m[s].bits === 3);
        if (s === "") alike(link(e), function (p, way) {
          var by = hit(p, way), k = places.get(p)[way];
          if ((by || mine) && !(k.els || (k.els = new WeakSet())).has(e)) { k.els.add(e); k.of = (k.of || 0) + 1; }
        });
        if (mine) m[s].came.forEach(function (n) { alone.add(n); if (own.size < 500) pieces(n).slice(0, 50).forEach(function (p) { own.add(p.x); }); });
      });
    });
  };
  var watch = function () {
    if (document.getElementsByTagName("*").length > 60000) return false;
    if (!O) O = new MutationObserver(saw);
    if (!timer || off) {
      if (off) { gap += performance.now() - off; off = 0; }
      O.observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["hidden", "open", "class", "style", "disabled", "aria-expanded", "aria-checked", "aria-selected", "aria-pressed", "aria-hidden", "aria-invalid"] });
    }
    clearTimeout(timer);
    timer = setTimeout(function () { saw(O.takeRecords()); O.disconnect(); off = performance.now(); W = null; }, ${NOISE_WATCH_MS});
    return true;
  };
  if (document.readyState !== "complete") { input = T(); window.addEventListener("load", function () { input = T(); }); }
  var text = function (n) { var e = n.nodeType === 1 ? n : n.parentElement; return !e || e.closest("script,style,noscript,template") || !vis(e) ? "" : one(n.nodeType === 1 ? n.innerText : n.data).slice(0, 200); };
  var clock = function (x) { return /^\\d{1,2}:\\d{2}(:\\d{2})?$/.test(x); };
  // Only words that were not there are an answer: a spinner, a colour or a clock is not, and what comes after them is waited for.
  var note = function (n, l) {
    var x = text(n);
    if (!x || clock(x) || W.words.length >= 200 || W.had.indexOf(x) >= 0 || W.words.some(function (w) { return w.x === x; })) return;
    if (moving(l, x)) { W.left.add(l.p || l.e); return; }
    W.words.push({ x: x, at: l }); W.n++;
  };
  var saw = function (ms) {
    learn(ms);
    if (!W || !W.pressed) return;
    ms.forEach(function (m) {
      var el = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      if (!el) return;
      if (m.type === "attributes") {
        if (busy(el, "@")) return;
        if (W.target && (el === W.target || el.contains(W.target)) && m.attributeName === "class") { W.near = 1; return; }
        W.looks = 1;
        if (el !== document.body && el !== document.documentElement) note(el, link(el));
        return;
      }
      if (moving(link(el), "") && !Array.prototype.some.call(m.addedNodes, function (n) { return n.nodeType === 1; })) { if (!clock(one(el.textContent).slice(0, 12))) W.left.add(el); return; }
      var came = Array.prototype.filter.call(m.addedNodes, function (n) { return n.nodeType === 1 || n.nodeType === 3; });
      var linked = function (n) { return n.nodeType === 1 ? { e: n, p: el, k: kind(n), up: link(el) } : link(el); };
      if (came.length > 0 && came.every(function (n) { return moving(linked(n), text(n)); })) { W.left.add(el); return; }
      if (came.length === 0 && m.removedNodes.length > 0 && Array.prototype.every.call(m.removedNodes, function (n) { return n.nodeType === 1 && busy(el, kind(n)); })) return;
      var t = W.turns.get(el) || 0; W.turns.set(el, t + 1);
      if (t + 1 >= 4) return;
      if (!clock(one(m.target.textContent).slice(0, 12))) W.looks = 1;
      if (m.type === "childList") came.forEach(function (n) { note(n, linked(n)); }); else note(m.target, link(el));
    });
  };
  var press = function (ev) {
    if (O && !off) saw(O.takeRecords());
    if (ev.isTrusted || W) input = T();
    if (!W) return;
    var e = ev.composedPath()[0];
    if (!e || e.nodeType !== 1) return;
    if (!W.pressed) {
      W.pressed = performance.now(); W.n = 0; W.looks = 0; W.words = []; W.before = page(); W.had = W.before.lines.join(" ");
      W.target = e.closest("a,button,label,input,select,summary,[role],[onclick]") || e;
      W.was = stateOf(W.target); W.shadow = e.getRootNode() !== document;
    }
  };
  ["pointerdown", "mousedown", "keydown", "click", "change"].forEach(function (k) { window.addEventListener(k, press, true); });
  window.addEventListener("input", function (ev) { if (ev.isTrusted) input = T(); }, true);
  window.__sonbal_after = {
    idle: function () { return watch(); },
    // What stands at a point, and where things of the name wanted are.
    at: function (x, y, want) {
      var d = document, dx = 0, dy = 0, e = d.elementFromPoint(x, y), i;
      while (e) {
        i = e.shadowRoot && e.shadowRoot.elementFromPoint(x - dx, y - dy);
        if (i && i !== e) { e = i; continue; }
        if (e.localName !== "iframe" || !e.contentDocument) break;
        var b = e.getBoundingClientRect(); dx += b.left + e.clientLeft; dy += b.top + e.clientTop;
        d = e.contentDocument; i = d.elementFromPoint(x - dx, y - dy);
        if (!i) break;
        e = i;
      }
      if (!e) return null;
      var CONTROL = "a[href],button,input,select,textarea,summary,label,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch],[onclick]";
      var named = function (c) {
        var by = c.getAttribute("aria-labelledby"), l = by && by.split(" ").map(function (n) { var q = c.ownerDocument.getElementById(n); return q ? q.textContent : ""; }).join(" ");
        var pic = c.querySelector("img[alt],svg title");
        return one(l || c.getAttribute("aria-label") || (c.localName === "input" && /^(submit|button|reset)$/.test(c.type) ? c.value : "") || (c.labels && c.labels[0] && c.labels[0].innerText) || (/^(input|textarea|select)$/.test(c.localName) ? "" : c.innerText) || c.alt || c.placeholder || c.title || (pic && (pic.getAttribute("alt") || pic.textContent)) || "");
      };
      var role = function (c) { return c.getAttribute("role") || { a: "link", summary: "button", select: "list", textarea: "field", label: "label", input: /^(checkbox|radio)$/.test(c.type) ? c.type : /^(submit|button|reset|image)$/.test(c.type) ? "button" : "field", img: "image" }[c.localName] || (c.localName === "button" ? "button" : c.localName); };
      var c = e.closest(CONTROL) || e, name = named(c), low = function (t) { return one(t).toLowerCase(); }, near = [];
      if (name.length > 200) name = "";
      if (want) Array.prototype.forEach.call(d.querySelectorAll(CONTROL), function (o) {
        var r = o.getBoundingClientRect(), n = low(named(o));
        if (near.length < 3 && n && (n === low(want) || n.indexOf(low(want)) >= 0) && r.width > 0 && r.height > 0 && r.top >= 0 && r.left >= 0 && dy + r.bottom <= innerHeight && dx + r.right <= innerWidth && vis(o)) near.push({ name: named(o).slice(0, 80), x: Math.round(dx + r.left + r.width / 2), y: Math.round(dy + r.top + r.height / 2) });
      });
      return { role: role(c), name: name.slice(0, 80), full: name, drawn: /^(canvas|video|embed|object|iframe)$/.test(e.localName), near: near };
    },
    start: function () {
      if (!watch()) return false;
      saw(O.takeRecords());
      W = { pressed: 0, n: 0, looks: 0, had: "", words: [], left: new Set(), turns: new WeakMap(), before: page(), open: dialogs(), href: location.href };
      return true;
    },
    look: function () { return W ? [W.n, W.pressed ? 1 : 0, document.readyState === "loading" ? 1 : 0] : null; },
    stop: function () { W = null; },
    tell: function () {
      if (!W) return null;
      saw(O.takeRecords());
      var now = page(), all = now.lines.join(" "), was = W.before.lines.join(" ");
      var open = dialogs().filter(function (e) { return W.open.indexOf(e) < 0; }), inside = new Set(words([].concat.apply([], open.map(pieces))));
      var once = function (x, i, a) { return a.indexOf(x) === i && !clock(x); };
      var came = only({ lines: now.lines, pieces: now.pieces.filter(function (p) { return !inside.has(p.x); }) }, W.before).filter(once);
      var st = W.target && W.target.isConnected ? stateOf(W.target) : undefined, moved = {}, changed = false;
      if (st) Object.keys(st).forEach(function (k) { if (st[k] !== W.was[k]) { moved[k] = st[k]; changed = true; } });
      var r = {
        dialog: open.map(function (e) { return words(pieces(e)).join(" / ").slice(0, 300); }).filter(Boolean).slice(0, 2),
        appeared: came.slice(0, 6).map(function (x) { return x.slice(0, 160); }), more: Math.max(0, came.length - 6),
        flashed: W.words.filter(function (w) { return all.indexOf(w.x) < 0 && was.indexOf(w.x) < 0 && !moving(w.at, w.x); }).map(function (w) { return w.x; }).slice(0, 3).map(function (x) { return x.slice(0, 160); }),
        gone: only(W.before, now).filter(once).slice(0, 4).map(function (x) { return x.slice(0, 80); }),
        state: changed ? moved : undefined, looks: W.looks > 0, left: W.left.size, moved: location.href !== W.href, pressed: W.pressed > 0, frames: window.length,
        blind: !W.target ? "" : /^(canvas|video|embed|object|iframe)$/.test(W.target.localName) ? W.target.localName : W.shadow ? "shadow tree" : "",
      };
      W = null;
      return r;
    }
  };
})()`;

interface Told { dialog: string[]; appeared: string[]; more: number; flashed: string[]; gone: string[]; state?: Record<string, unknown>; looks: boolean; left: number; moved: boolean; pressed: boolean; frames: number; blind: string }
const call = (f: string): string => `window.__sonbal_after && window.__sonbal_after.${f}()`;

export interface PressWatch {
  /** What came of the press; undefined when it could not be watched (the page left, or answers nothing). `now`: as it is, not once it is at rest. */
  tell(signal?: AbortSignal, now?: true): Promise<After | undefined>;
  stop(): void;
}

const NAME = "sonbal after a press";
/** The page's own world and those of a few frames. */
const looked = async (s: ToolSession["session"], tab: number): Promise<World[]> => {
  const all = await worldsOf(s, tab, NAME, INSTALL, ASK_MS);
  return [...all.filter((w) => w.root), ...all.filter((w) => !w.root).slice(0, FRAMES_MAX)];
};

/** Learns, until the next press or for a while, what of the page changes by itself. Never throws. */
export async function watchNoise(ts: ToolSession, tab: number): Promise<void> {
  try { await Promise.all((await looked(ts.session, tab)).map((w) => evaluateIn(ts.session, tab, w, call("idle"), ASK_MS))); } catch { /* the page is watched from the press on */ }
}

/** What a press at a point would hit (`drawn`: a picture, or another site's frame, which nothing of can be read). */
export interface Hit { role: string; name: string; full: string; drawn: boolean; near: Array<{ name: string; x: number; y: number }> }

/** What stands at a point of the tab's window, and where things named `want` are; undefined where it cannot be read. */
export async function hitAt(ts: ToolSession, tab: number, x: number, y: number, want?: string): Promise<Hit | undefined> {
  try {
    const root = (await looked(ts.session, tab)).find((w) => w.root);
    const args = [x, y, want ?? ""].map((v) => JSON.stringify(v)).join(",");
    const hit = root === undefined ? undefined : await evaluateIn(ts.session, tab, root, `window.__sonbal_after && window.__sonbal_after.at(${args})`, ASK_MS);
    return typeof hit === "object" && hit !== null ? hit as Hit : undefined;
  } catch { return undefined; }
}

/** Begins to watch the tab's page, right before a press. Never throws: a press goes on unwatched. */
export async function watchPress(ts: ToolSession, tab: number): Promise<PressWatch | undefined> {
  const s = ts.session;
  const tabs = new Set(s.ownedTabs().map((t) => t.tabId));
  let worlds: World[];
  try {
    const some = await looked(s, tab);
    const ready = await Promise.all(some.map(async (w) => { try { return await evaluateIn(s, tab, w, call("start"), ASK_MS) === true; } catch { return false; } }));
    worlds = some.filter((_, i) => ready[i]);
  } catch { return undefined; }
  if (!worlds.some((w) => w.root)) return undefined;
  const ask = (f: string): Promise<unknown[]> => Promise.all(worlds.map((w) => evaluateIn(s, tab, w, call(f), ASK_MS).catch(() => undefined)));
  let ended = false;
  const stop = (): void => { if (!ended) { ended = true; void ask("stop"); } };
  return {
    stop,
    async tell(signal, asItIs) {
      const from = s.clock.now();
      let last = "", since = from, still = true;
      while (asItIs !== true && s.clock.now() - from < SETTLE_MAX_MS && signal?.aborted !== true) {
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
      const left = told.reduce((n, t) => n + t.left, 0);
      // A press in a frame that is not watched is no lost one.
      const lost = told.length === worlds.length && told.every((t) => !t.pressed) && told.reduce((n, t) => n + t.frames, 0) === worlds.length - 1;
      const quiet = !words && opened === undefined && !told.some((t) => t.moved);
      return {
        ...(dialog.length > 0 ? { dialog } : {}), ...(appeared.length > 0 ? { appeared } : {}), ...(more > 0 ? { more_appeared: more } : {}),
        ...(flashed.length > 0 ? { flashed } : {}), ...(gone.length > 0 ? { gone } : {}), ...(state !== undefined ? { state } : {}),
        ...(opened !== undefined ? { new_tab: { tab: opened.tabId, url: s.owned().find((t) => t.tabId === opened.tabId)?.url ?? "" } } : {}),
        ...(still && asItIs !== true ? { still_changing: true as const } : {}),
        ...(quiet ? blind !== undefined ? { cannot_see: blind } : told.some((t) => t.looks) ? { looks_changed: true as const } : { nothing_seen: true as const, ...(lost ? { not_reached: true as const } : {}) } : {}),
        ...(left > 0 ? { left_out: `${left} ${left === 1 ? "place that keeps" : "places that keep"} changing by ${left === 1 ? "itself" : "themselves"}` } : {}),
      };
    },
  };
}
