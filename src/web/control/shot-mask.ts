// The context filter on a screenshot: right before the capture, the words that fit a rule are painted transparent (the
// CSS Custom Highlight API: the page's elements, layout and listeners are not touched) and pictures that belong to them
// are hidden by a constructed style sheet; right after it both are taken away. The scripts run in an isolated world of
// each frame, so the page's own scripts neither see nor change them.
import { BRAND } from "../../brand.js";
import { evaluateIn, worldsOf, type World } from "./frame-worlds.js";
import type { ToolSession } from "./tool-session.js";
import { CommandTimeoutError, untilAborted } from "./types.js";

const STEP_TIMEOUT_MS = 10_000;
/** A page that keeps changing is looked at again this often; what is new after that stays as it is. */
const ROUNDS = 4;

/**
 * The page's texts by the block they stand in, each letter with its text node (`scan(region)`: what is in the region or the
 * window; `scan(null, true)`: the whole page, shown or not, but what the user may be writing). Shared with erase.ts.
 */
export const SCAN = `  var SKIP = /^(?:script|style|noscript|template|textarea|option|select|title)$/;
  var words = function (s) { var m = s.match(/\\p{L}/gu); return !!m && m.length >= 2; };
  function scan(region, whole) {
    var view = region ? { l: region.x - scrollX, t: region.y - scrollY, r: region.x - scrollX + region.width, b: region.y - scrollY + region.height }
      : { l: 0, t: 0, r: innerWidth, b: innerHeight };
    var inside = whole ? function () { return true; } : function (r) { return r.width > 0 && r.height > 0 && r.right > view.l && r.left < view.r && r.bottom > view.t && r.top < view.b; };
    var groups = [], media = [], spaces = [], roots = [document], inline = new Map(), range = document.createRange();
    var blockOf = function (e) {
      for (;;) {
        var v = inline.get(e);
        if (v === undefined) { var d = getComputedStyle(e).display; v = d === "inline" || d === "contents" || d.indexOf("ruby") === 0; inline.set(e, v); }
        if (!v || !e.parentElement) return e;
        e = e.parentElement;
      }
    };
    for (var k = 0; k < roots.length; k++) {
      var root = roots[k], w = document.createTreeWalker(root, 5), n, cur = null;
      var gap = function () { if (cur && cur.text && !cur.text.endsWith(" ")) { cur.text += " "; cur.n.push(-1); cur.o.push(0); } };
      while ((n = w.nextNode())) {
        if (n.nodeType === 1) {
          if (n.shadowRoot) roots.push(n.shadowRoot);
          var tag = n.localName;
          if (tag === "br") gap();
          else if ((tag === "img" || tag === "video" || tag === "canvas" || tag === "svg") && (whole || inside(n.getBoundingClientRect()))) {
            media.push({ el: n, root: root });
            var alt = tag === "img" ? (n.getAttribute("alt") || "").replace(/\\s+/g, " ").trim() : "";
            if (words(alt)) groups.push({ el: n, root: root, text: alt, alt: true });
          }
          continue;
        }
        var p = n.parentElement || root.host;
        if (!p || SKIP.test(p.localName) || (whole && p.isContentEditable)) continue;
        if (!/\\S/.test(n.data)) { gap(); spaces.push(n); continue; }
        if (!whole) { range.selectNodeContents(n); if (!inside(range.getBoundingClientRect())) continue; }
        var b = blockOf(p);
        if (!cur || cur.el !== b) { cur = { el: b, root: root, text: "", nodes: [], n: [], o: [] }; groups.push(cur); }
        var at = cur.nodes.push(n) - 1, d = n.data;
        for (var i = 0; i < d.length; i++) {
          if (/\\s/.test(d[i])) { if (cur.text && !cur.text.endsWith(" ")) { cur.text += " "; cur.n.push(at); cur.o.push(i); } }
          else { cur.text += d[i]; cur.n.push(at); cur.o.push(i); }
        }
      }
    }
    groups.forEach(function (g) { g.text = g.text.trimEnd(); });
    return { groups: groups.filter(function (g) { return words(g.text); }), media: media, spaces: spaces, roots: roots, blockOf: blockOf };
  }`;

/** `S.hide(region, add)`: paints over what is known to go; answers the texts in the region that are not judged yet. */
const SCRIPT = `(function () {
  var S = globalThis.__shotMask;
  if (S) { S.show(); S.known = new Map(); return true; }   // another screenshot: the rules may have changed since
  S = globalThis.__shotMask = { known: new Map(), sheets: [] };
  var NAME = "${BRAND.cli}-filter";
  ${SCAN}
  function pathOf(el, root) {
    var out = [];
    for (var e = el; e && e !== root; e = e.parentElement) {
      if (!e.parentElement && root === document) { out.unshift(":root"); return out.join(">"); }
      out.unshift(":nth-child(" + (Array.prototype.indexOf.call(e.parentNode.children, e) + 1) + ")");
      if (!e.parentElement) break;
    }
    return (root === document ? "" : ":host>") + out.join(">");
  }
  S.show = function () {
    CSS.highlights.delete(NAME);
    S.sheets.forEach(function (x) { try { x.root.adoptedStyleSheets = Array.from(x.root.adoptedStyleSheets).filter(function (y) { return y !== x.sheet; }); } catch (e) {} });
    S.sheets = [];
  };
  S.hide = function (region, add) {
    S.show();
    add.forEach(function (x) { S.known.set(x[0], x[1]); });
    var seen = scan(region), unknown = new Set(), ranges = [], hidden = new Map();
    var hide = function (el, root) { var l = hidden.get(root); if (!l) hidden.set(root, l = []); l.push(el); };
    seen.groups.forEach(function (g) {
      var cuts = S.known.get(g.text);
      if (!cuts) { unknown.add(g.text); return; }
      if (!cuts.length) return;
      var left = "", from = 0;
      cuts.forEach(function (c) { left += g.text.slice(from, c[0]); from = c[1]; });
      g.whole = !words(left + g.text.slice(from));
      if (!hidden.has(g.root)) hidden.set(g.root, []);
      if (g.alt) { if (g.whole) hide(g.el, g.root); return; }
      if (g.el.namespaceURI === "http://www.w3.org/2000/svg") { hide(g.el, g.root); return; }
      if (g.whole) {   // the spaces around go too: an underline would show them
        g.nodes.concat(seen.spaces.filter(function (n) { return n.parentElement && g.el.contains(n) && seen.blockOf(n.parentElement) === g.el; }))
          .forEach(function (n) { var r = document.createRange(); r.selectNodeContents(n); ranges.push(r); });
        return;
      }
      cuts.forEach(function (c) {
        for (var i = c[0]; i < c[1];) {
          if (g.n[i] < 0) { i++; continue; }
          var j = i;
          while (j + 1 < c[1] && g.n[j + 1] === g.n[i]) j++;
          var r = document.createRange();
          r.setStart(g.nodes[g.n[i]], g.o[i]); r.setEnd(g.nodes[g.n[i]], g.o[j] + 1);
          ranges.push(r); i = j + 1;
        }
      });
    });
    // A picture goes when every text beside it, in the nearest element that has any, went.
    seen.media.forEach(function (m) {
      for (var e = m.el.parentElement, up = 0; e && up < 8; e = e.parentElement, up++) {
        var near = seen.groups.filter(function (g) { return !g.alt && e.contains(g.el) || (!g.alt && g.el.contains(e) && g.nodes.some(function (n) { return e.contains(n); })); });
        if (near.length) { if (near.every(function (g) { return g.whole; })) hide(m.el, m.root); return; }
      }
    });
    if (ranges.length) CSS.highlights.set(NAME, new Highlight(...ranges));
    hidden.forEach(function (els, root) {
      var sheet = new CSSStyleSheet(), css = "::highlight(" + NAME + "){color:transparent!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important;text-decoration:none!important}";
      els.forEach(function (el) { css += "\\n" + pathOf(el, root) + "{visibility:hidden!important;transition:none!important;animation:none!important}"; });
      sheet.replaceSync(css);
      root.adoptedStyleSheets = Array.from(root.adoptedStyleSheets).concat(sheet);
      S.sheets.push({ root: root, sheet: sheet });
    });
    return Array.from(unknown);
  };
  return true;
})()`;

/** The script and its two calls, for a test that runs them in a page of its own. */
export const maskScript = {
  install: SCRIPT,
  hide: (region: Region | undefined, add: ReadonlyArray<readonly [string, ReadonlyArray<readonly [number, number]>]>): string => `__shotMask.hide(${JSON.stringify(region ?? null)}, ${JSON.stringify(add)})`,
  show: "__shotMask.show()",
};

/** Page coordinates in CSS px. */
export interface Region { x: number; y: number; width: number; height: number }
export interface Mask {
  notes: string[];
  /** Whether the page is still the one that was painted over: false when it went to another one meanwhile. */
  held(): Promise<boolean>;
  restore(): Promise<void>;
}

/** A page just opened often goes on to another one (a redirect), and what was begun in it is gone: how often it is begun anew. */
const MASK_TRIES = 5;
const MASK_AGAIN_MS = 300;

/** Paints over what the user's rules take out of the tab's `region`; nothing is done (undefined) where no rule applies. */
export async function maskTab(ts: ToolSession, tab: number, region: Region, signal?: AbortSignal): Promise<Mask | undefined> {
  for (let n = 1; ; n++) {
    const r = await maskOnce(ts, tab, region, signal);
    if (r === undefined || "held" in r) return r;
    if (n < MASK_TRIES && !(r.failed instanceof CommandTimeoutError)) {
      await untilAborted(new Promise((done) => setTimeout(done, MASK_AGAIN_MS)), signal);
      continue;
    }
    return { notes: [unmasked(ts, r.failed instanceof Error ? r.failed.message : String(r.failed))], held: async () => true, restore: async () => undefined };
  }
}

/** What is said with a picture the filter could not look at; it throws where the user wants no picture then. */
export function unmasked(ts: ToolSession, reason: string): string {
  const why = `the context filter could not look at this page (${reason})`;
  if (ts.session.filterHides) throw new Error(`${why}; no image is given (filters.on_error: hide)`);
  return `${why}; the image is given as it is`;
}

async function maskOnce(ts: ToolSession, tab: number, region: Region, signal?: AbortSignal): Promise<Mask | { failed: unknown } | undefined> {
  const s = ts.session;
  const run = s.textFilter(tab, signal);
  if (run === undefined) return undefined;
  const evaluate = (w: World, expression: string): Promise<unknown> => evaluateIn(s, tab, w, expression, STEP_TIMEOUT_MS);
  let worlds: World[] = [];
  const notes = new Set<string>();
  const restore = async (): Promise<void> => {
    await Promise.all(worlds.map((w) => evaluate(w, maskScript.show).catch(() => undefined)));   // a frame that is gone needs nothing
  };
  try {
    worlds = await untilAborted(worldsOf(s, tab, `${BRAND.cli}-filter`, maskScript.install, STEP_TIMEOUT_MS), signal);
    if (!worlds.some((w) => w.root)) throw new Error("its frame is not known");
    let add: Array<[string, Array<[number, number]>]> = [];
    for (let round = 0; round < ROUNDS; round++) {
      const answers = await untilAborted(Promise.all(worlds.map((w) => evaluate(w, maskScript.hide(w.root ? region : undefined, add))
        .catch((e: unknown) => { if (w.root) throw e; return []; }))), signal);
      const unknown = [...new Set(answers.flatMap((a) => (Array.isArray(a) ? a.filter((x): x is string => typeof x === "string") : [])))];
      if (unknown.length === 0 || round === ROUNDS - 1) break;
      const r = await run(unknown);
      if (r.failed !== undefined) notes.add(r.failed);
      add = unknown.map((t, i) => [t, (r.cuts[i] ?? []).map((c): [number, number] => [c.start, c.end]).sort((a, b) => a[0] - b[0])]);
    }
    const root = worlds.find((w) => w.root)!;
    return { notes: [...notes], restore, held: () => evaluate(root, "1").then(() => true, (e: unknown) => e instanceof CommandTimeoutError) };
  } catch (e) {
    await restore();
    if (signal?.aborted) throw e;
    return { failed: e };
  }
}
