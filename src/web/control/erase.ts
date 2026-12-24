// The context filter on the page itself (filters.cover.page): what the user's rules take out is emptied in the tab before the
// AI's code or command looks at it, so a length, a count or a yes/no of its own agrees with the text it is given. It is not
// put back (a reload brings the page as the site sends it). What the user may be writing (a field, an editor) is left alone:
// an editor would save the hole. Elements stay, only their words go, so the page's own scripts keep working.
import { BRAND } from "../../brand.js";
import type { PiecesAnswer } from "../../filter/filter.js";
import { evaluateIn, worldsOf, type World, type WorldCache } from "./frame-worlds.js";
import type { ControlSession } from "./session.js";
import { SCAN } from "./shot-mask.js";

const STEP_MS = 3_000;
/** A command waits at most this long for the page to be looked at; what is not judged by then is filtered in the answer only. */
const LIMIT_MS = 6_000;
/** A page that keeps changing is looked at again this often for one command. */
const ROUNDS = 3;

/** `E.sweep(add)`: empties what is known to go; answers the texts not judged yet, none when nothing changed since. */
const SCRIPT = `(function () {
  if (globalThis.__erase) return true;
  ${SCAN}
  var E = globalThis.__erase = { known: new Map(), dirty: true, roots: new WeakSet() };
  var ATTRS = ["alt", "title", "aria-label", "placeholder"];
  var seenBy = new MutationObserver(function () { E.dirty = true; });
  var watch = function (root) { if (!E.roots.has(root)) { E.roots.add(root); seenBy.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS }); } };
  var flat = function (s) { return s.replace(/\\s+/g, " ").trim(); };
  var without = function (t, cuts) { var left = "", from = 0; cuts.forEach(function (c) { left += t.slice(from, c[0]); from = c[1]; }); return left + t.slice(from); };
  E.sweep = function (add, pictures) {
    (add || []).forEach(function (x) { E.known.set(x[0], x[1]); });
    if (seenBy.takeRecords().length) E.dirty = true;
    if (!E.dirty || document.designMode === "on") return [];
    var seen = scan(null, true), unknown = new Set(), gone = [];
    seen.roots.forEach(watch);
    seen.groups.forEach(function (g) {
      if (g.alt) return;
      var cuts = E.known.get(g.text);
      if (!cuts) { unknown.add(g.text); return; }
      if (!cuts.length) return;
      var left = without(g.text, cuts), drop = new Map();
      g.whole = !words(left);
      cuts.forEach(function (c) { for (var i = c[0]; i < c[1]; i++) if (g.n[i] >= 0) { var d = drop.get(g.n[i]); if (!d) drop.set(g.n[i], d = new Set()); d.add(g.o[i]); } });
      drop.forEach(function (at, k) { var n = g.nodes[k], d = n.data, out = ""; for (var i = 0; i < d.length; i++) if (!at.has(i)) out += d[i]; n.data = /\\S/.test(out) ? out : ""; });
      // What is left was judged with the whole: it is not asked about again.
      if (!g.whole) E.known.set(flat(left), []);
      gone.push(g);
    });
    seen.roots.forEach(function (root) {
      root.querySelectorAll("[alt],[title],[aria-label],[placeholder]").forEach(function (e) {
        ATTRS.forEach(function (a) {
          var v = e.getAttribute(a), t = v ? flat(v) : "";
          if (!words(t)) return;
          var cuts = E.known.get(t);
          if (!cuts) unknown.add(t); else if (cuts.length) { t = flat(without(t, cuts)); E.known.set(t, []); e.setAttribute(a, t); }
        });
      });
    });
    // A picture goes when every text beside it, in the nearest element that has any, went.
    if (pictures && gone.length) seen.media.forEach(function (m) {
      for (var e = m.el.parentElement, up = 0; e && up < 8; e = e.parentElement, up++) {
        var near = seen.groups.filter(function (g) { return !g.alt && (e.contains(g.el) || (g.el.contains(e) && g.nodes.some(function (n) { return e.contains(n); }))); });
        if (near.length) { if (near.every(function (g) { return g.whole; })) m.el.style.setProperty("visibility", "hidden", "important"); return; }
      }
    });
    seenBy.takeRecords();
    E.dirty = unknown.size > 0;
    return Array.from(unknown);
  };
  return true;
})()`;

/** Commands that read the page: a client's one waits until the page is looked at. */
export const READS = new Set(["Runtime.evaluate", "Runtime.callFunctionOn", "Accessibility.getFullAXTree", "Accessibility.queryAXTree", "DOM.getOuterHTML", "DOM.getDocument", "DOM.performSearch", "DOMSnapshot.captureSnapshot",
  "Page.captureSnapshot", "Page.captureScreenshot", "Page.printToPDF"]);

type Judge = (texts: string[]) => Promise<PiecesAnswer>;

export class Eraser {
  private readonly worlds = new Map<number, WorldCache>();
  private readonly running = new Map<number, Promise<void>>();
  private readonly waiting = new Map<number, Promise<void>>();
  constructor(private readonly session: Pick<ControlSession, "command" | "frames">) {}

  forget(tab: number): void { this.worlds.delete(tab); }

  /**
   * The tab's page without what the rules take out. Never fails: where it cannot be done the answer is filtered as before.
   * A call that comes while a look is under way waits for it and looks once more: the page may have changed since. Calls that
   * wait together share that second look.
   */
  ready(tab: number, judge: Judge, o: { pictures: boolean }): Promise<void> {
    const now = this.running.get(tab);
    if (now === undefined) return this.look(tab, judge, o.pictures);
    let then = this.waiting.get(tab);
    if (then === undefined) {
      then = now.then(() => { this.waiting.delete(tab); return this.look(tab, judge, o.pictures); });
      this.waiting.set(tab, then);
    }
    return then;
  }

  private look(tab: number, judge: Judge, pictures: boolean): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((done) => { timer = setTimeout(done, LIMIT_MS); timer.unref?.(); });
    const work = this.sweep(tab, judge, pictures).catch(() => { this.forget(tab); });
    const p = Promise.race([work, limit]).finally(() => { clearTimeout(timer); if (this.running.get(tab) === p) this.running.delete(tab); });
    this.running.set(tab, p);
    return p;
  }

  private async sweep(tab: number, judge: Judge, pictures: boolean): Promise<void> {
    let cache = this.worlds.get(tab);
    if (cache === undefined) this.worlds.set(tab, cache = new Map());
    const worlds = await worldsOf(this.session, tab, `${BRAND.cli}-erase`, SCRIPT, STEP_MS, cache);
    let add: Array<[string, Array<[number, number]>]> = [];
    for (let round = 0; round <= ROUNDS; round++) {
      const call = `__erase.sweep(${JSON.stringify(add)}, ${pictures})`;
      const answers = await Promise.all(worlds.map((w: World) => evaluateIn(this.session, tab, w, call, STEP_MS).catch((e: unknown) => { if (w.root) throw e; return []; })));
      const unknown = [...new Set(answers.flatMap((a) => (Array.isArray(a) ? a.filter((x): x is string => typeof x === "string") : [])))];
      if (unknown.length === 0 || round === ROUNDS) return;
      const r = await judge(unknown);
      add = unknown.map((t, i) => [t, (r.cuts[i] ?? []).map((c): [number, number] => [c.start, c.end]).sort((a, b) => a[0] - b[0])]);
    }
  }
}

/** The script, for a test that runs it in a page of its own. */
export const eraseScript = SCRIPT;
