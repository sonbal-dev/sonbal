/**
 * What `find role|text|label|placeholder|alt|title` acts on. The engine takes the first element whose name or text
 * contains the words, so "Save" clicked "Save as draft" and "Submit" clicked the sentence that mentions it, both as a
 * success. Here the one meant is chosen first: the same words before more words, shown before hidden, for a click a
 * control before plain text; then the engine is told exactly that one.
 */
import type { ToolSession } from "./tool-session.js";

type Locator = "role" | "text" | "label" | "placeholder" | "alt" | "title";
const LOCATORS = new Set<string>(["role", "text", "label", "placeholder", "alt", "title"]);
const ACTIONS = new Set(["click", "fill", "check", "hover", "text"]);
/** Elements that take a pointer: for them a control is meant before plain text. */
const POINTS = new Set(["click", "check", "hover"]);

export interface FindCall { locator: Locator; value: string; action: string; text?: string; name?: string; exact: boolean }

/**
 * A `find` line as it is meant: words without quotes are one text (find text Opening hours click), and words after a role
 * are its name (find role link "Fees" click). Any other line is left as it is.
 */
export function asMeant(argv: readonly string[]): string[] {
  const at = argv.findIndex((a, i) => i > 2 && ACTIONS.has(a));
  if (argv[0] !== "find" || !LOCATORS.has(argv[1] ?? "") || at < 4 || argv.slice(2, at).some((a) => a.startsWith("--"))) return [...argv];
  return argv[1] === "role" ? (argv.includes("--name") ? [...argv] : [...argv.slice(0, 3), ...argv.slice(at), "--name", argv.slice(3, at).join(" ")]) : ["find", argv[1]!, argv.slice(2, at).join(" "), ...argv.slice(at)];
}

/** The parts of a `find` line; undefined for one that is not chosen here (testid, first, last, nth, an unknown flag). */
export function parseFind(argv: readonly string[]): FindCall | undefined {
  if (argv[0] !== "find" || !LOCATORS.has(argv[1] ?? "") || argv[2] === undefined) return undefined;
  let name: string | undefined, exact = false;
  const rest: string[] = [];
  for (let i = 3; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--exact") exact = true;
    else if (a === "--name" && argv[i + 1] !== undefined) name = argv[++i]!;
    else if (a.startsWith("--")) return undefined;
    else rest.push(a);
  }
  const action = rest[0] ?? "click";
  if (!ACTIONS.has(action)) return undefined;
  return { locator: argv[1] as Locator, value: argv[2], action, ...(rest.length > 1 ? { text: rest.slice(1).join(" ") } : {}), ...(name !== undefined ? { name } : {}), exact };
}

/** The line with the exact name first, then as it was given: for a place that is not asked which element is meant. */
export function exactFirst(argv: string[]): string[][] {
  const c = parseFind(argv);
  return c === undefined || c.exact || (c.locator === "role" && c.name === undefined) ? [argv] : [line(c, { ...(c.name !== undefined ? { name: c.name } : {}), exact: true }), argv];
}

const line = (c: FindCall, over: { name?: string; exact: boolean }): string[] => [
  "find", c.locator, c.value, c.action, ...(c.text !== undefined ? [c.text] : []),
  ...(over.name !== undefined ? ["--name", over.name] : []), ...(over.exact ? ["--exact"] : []),
];

export interface Target {
  /** What the engine is told. */
  argv: string[];
  /** Tried when the first finds nothing. */
  otherwise?: string[];
  /** What was chosen, in words: `button "Save"`. */
  chosen?: string;
  hint?: string;
}

const squash = (s: string): string => s.replace(/\s+/g, " ").trim();
const NAMED_MAX = 4;
const cut = (s: string): string => (s.length > 60 ? `${s.slice(0, 57)}...` : s);

/** A number is meant as a whole one: page "2" is not in "52 results". */
const NUMBER = /^\d+$/;
const holds = (text: string, want: string): boolean => (NUMBER.test(want) ? new RegExp(`(?<!\\d)${want}(?!\\d)`).test(text) : text.includes(want));

/** Which of the named elements is meant: the same words (whatever their case) first, else the first that holds them. */
export function chooseName(names: readonly string[], want: string): { name: string; same: number; others: string[] } | undefined {
  const w = squash(want).toLowerCase();
  const exact = names.filter((n) => squash(n) === squash(want));
  const same = exact.length > 0 ? exact : names.filter((n) => squash(n).toLowerCase() === w);
  if (same.length > 0) return { name: same[0]!, same: same.length, others: [] };
  const part = names.filter((n) => holds(squash(n).toLowerCase(), w));
  // "관람 안내" and "관람안내", "Log in" and "Login" are one name: spacing is the last thing to be strict about.
  if (part.length === 0) {
    const bare = (t: string): string => t.replace(/\s+/g, "").toLowerCase(), b = bare(want), loose = b.length < 2 || NUMBER.test(b) ? [] : names.filter((n) => bare(n) === b);
    return loose.length === 0 ? undefined : { name: loose[0]!, same: loose.filter((n) => n === loose[0]).length, others: [] };
  }
  return { name: part[0]!, same: part.filter((n) => n === part[0]).length, others: [...new Set(part)].filter((n) => n !== part[0]) };
}

/** Shared by the page's scripts below: words without their spacing, whether an element is shown and on top, its CSS path. */
const IN_PAGE = `
  var sq = function (s) { return String(s || "").replace(/\\s+/g, " ").trim(); };
  var shown = function (el) {
    if (el.checkVisibility && !el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: false })) return false;
    var r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
    return Array.prototype.some.call(el.querySelectorAll("*"), function (d) { var q = d.getBoundingClientRect(); return q.width > 0 && q.height > 0; });
  };
  var onTop = function (el, control) {
    var r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (!(r.width > 0 && x >= 0 && y >= 0 && x < innerWidth && y < innerHeight)) return 0;
    var at = document.elementFromPoint(x, y);
    while (at && at.shadowRoot && at.shadowRoot.elementFromPoint(x, y) && at.shadowRoot.elementFromPoint(x, y) !== at) at = at.shadowRoot.elementFromPoint(x, y);
    return at && (el.contains(at) || at.contains(el) || (control && control.contains(at))) ? 1 : -1;
  };
  var holds = function (t, w) { return /^\\d+$/.test(w) ? new RegExp("(^|\\\\D)" + w + "(\\\\D|$)").test(t) : t.toLowerCase().indexOf(w.toLowerCase()) >= 0; };
  var same = function (t, w) { return t === w ? 9 : t.toLowerCase() === w.toLowerCase() ? 8 : 0; };
  var pathOf = function (el) {
    var path = [];
    for (var e = el; e && e !== document.documentElement; e = e.parentElement) {
      if (e.id && /^[A-Za-z][\\w-]*$/.test(e.id) && document.querySelectorAll("#" + e.id).length === 1) { path.unshift("#" + e.id); break; }
      var n = 1; for (var p = e.previousElementSibling; p; p = p.previousElementSibling) if (p.tagName === e.tagName) n++;
      path.unshift(CSS.escape(e.localName) + ":nth-of-type(" + n + ")");
    }
    var css = path.join(" > ");
    return document.querySelector(css) === el ? css : undefined;
  };
  var kindOf = function (k) { return k.getAttribute("role") || ({ A: "link", INPUT: /^(submit|button|reset|image)$/.test(k.type) ? "button" : "field", TEXTAREA: "field" })[k.tagName] || k.localName; };
  var bestOf = function (all) {
    var best = null, ties = 0;
    all.forEach(function (c) { if (!best || c.score > best.score) { best = c; ties = 1; } else if (c.score === best.score) ties++; });
    if (best) best.ties = ties;
    return best;
  };`;

/**
 * In the page: the best element for the text, with a CSS path the engine takes (none in a shadow tree); null when nothing shown has it.
 */
const PICK = `(function (want, exact, points) {${IN_PAGE}
  var w = sq(want);
  if (!w) return null;
  var has = function (t) { t = sq(t); return exact ? t === w : holds(t, w); };
  // An element's own words: no script's, and an open shadow tree's with them. A long block is not "the element".
  var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1 }, LONG = 2000, found = [];
  (function walk(el, shadow) {
    var said = "", inner = false;
    var take = function (nodes, inShadow) {
      for (var n = 0; n < nodes.length; n++) {
        var c = nodes[n];
        if (c.nodeType === 3) said += c.nodeValue;
        else if (c.nodeType === 1 && !SKIP[c.tagName]) { var r = walk(c, inShadow); said += r.said; inner = inner || r.inner; }
      }
    };
    if (el.shadowRoot) take(el.shadowRoot.childNodes, true);
    take(el.childNodes, shadow);
    if (!inner && el !== document.body && said.length <= LONG && has(said)) { inner = true; found.push({ el: el, text: said, shadow: shadow }); }
    return { said: said, inner: inner };
  })(document.body, false);
  document.querySelectorAll("input[type=submit],input[type=button],input[type=reset]").forEach(function (el) { if (has(el.value)) found.push({ el: el, text: el.value, shadow: false }); });
  var CONTROL = "a[href],button,input,select,textarea,summary,label,option,[onclick],[role=button],[role=link],[role=tab],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=option],[role=checkbox],[role=radio],[role=switch],[role=gridcell],[role=treeitem]";
  // Words moved off the page inside a shown control (an icon button's label for screen readers): the control is meant.
  var aside = function (f) {
    var control = points && f.el.closest(CONTROL);
    if (!control || control === f.el || !shown(control) || (f.el.checkVisibility && !f.el.checkVisibility({ visibilityProperty: true }))) return false;
    var r = f.el.getBoundingClientRect();
    if (r.width > 1 && r.height > 1 && r.right + scrollX > 0 && r.bottom + scrollY > 0) return false;
    f.el = control;
    return true;
  };
  var best = bestOf(found.filter(function (f) { return aside(f) || shown(f.el); }).map(function (f) {
    var t = sq(f.text), control = f.el.closest(CONTROL);
    return { el: f.el, control: control, text: t, shadow: f.shadow, score: same(t, w) + (points && (control || getComputedStyle(f.el).cursor === "pointer") ? 4 : 0) + onTop(f.el, control) };
  }));
  if (!best) return null;
  var kind = kindOf(best.control || best.el);
  if (best.shadow) return { kind: kind, text: best.text, same: best.ties };
  var css = pathOf(best.el);
  return css ? { css: css, kind: kind, text: best.text, same: best.ties } : null;
})`;

/** PICK with spacing left out of the comparison. */
const PICK_LOOSE = PICK.replace('replace(/\\s+/g, " ").trim()', 'replace(/\\s+/g, "").toLowerCase()');

/** In the page: the best element for a label, placeholder, alt or title; as PICK, null when it is not one the engine can be sent to. */
const PICK_BY = `(function (by, want, exact) {${IN_PAGE}
  var w = sq(want), all = [];
  if (!w) return null;
  var add = function (el, t) {
    t = sq(t);
    if (el && shown(el) && (exact ? t === w : holds(t, w)) && !all.some(function (a) { return a.el === el; })) all.push({ el: el, text: t, score: same(t, w) + onTop(el, null) });
  };
  if (by === "label") {
    document.querySelectorAll("label").forEach(function (l) {
      // Of a label around its field, the label's own words: not the field's (a select's options).
      var t = Array.prototype.map.call(l.childNodes, function (n) { return n.nodeType === 3 ? n.nodeValue : n.nodeType === 1 && n !== l.control && !(l.control && n.contains(l.control)) ? n.textContent : ""; }).join("");
      add(l.control, sq(t) || l.textContent);
    });
    document.querySelectorAll("[aria-label]").forEach(function (e) { add(e, e.getAttribute("aria-label")); });
    document.querySelectorAll("[aria-labelledby]").forEach(function (e) {
      add(e, e.getAttribute("aria-labelledby").split(/\\s+/).map(function (id) { var n = document.getElementById(id); return n ? n.textContent : ""; }).join(" "));
    });
  } else document.querySelectorAll("[" + by + "]").forEach(function (e) { add(e, e.getAttribute(by)); });
  var best = bestOf(all);
  var css = best && pathOf(best.el);
  return css ? { css: css, kind: kindOf(best.el), text: best.text, same: best.ties } : null;
})`;

const SHADOW_KINDS = new Set(["button", "link", "tab", "menuitem", "option", "checkbox", "radio", "switch"]);

/** The shown frames of the page as CSS paths, the largest first. */
const FRAMES = `(function (max) {${IN_PAGE}
  return Array.prototype.map.call(document.querySelectorAll("iframe,frame"), function (f, i) { var r = f.getBoundingClientRect(); return { f: f, area: r.width * r.height }; })
    .filter(function (x) { return x.area > 400; }).sort(function (a, b) { return b.area - a.area; }).slice(0, max).map(function (x) { return pathOf(x.f); }).filter(Boolean);
})`;
const FRAMES_MAX = 6;

/** The page's shown frames, for a find that met nothing in the page itself. */
export async function shownFrames(ts: ToolSession, tab: number, timeoutMs: number): Promise<string[]> {
  try {
    const r = await ts.session.command(tab, "Runtime.evaluate", { expression: `${FRAMES}(${FRAMES_MAX})`, returnByValue: true }, { timeoutMs }) as { result?: { value?: unknown } };
    return Array.isArray(r.result?.value) ? r.result.value.filter((v): v is string => typeof v === "string") : [];
  } catch { return []; }
}

/**
 * In the page: a control with these words that is there but not shown (an item of a closed menu), with what opens it:
 * the control that names its box (aria-controls, a summary, a tab), else the shown element its box hangs in.
 */
const HIDDEN = `(function (want) {${IN_PAGE}
  var w = sq(want).toLowerCase(), hit = null;
  if (!w) return null;
  var all = document.querySelectorAll("a[href],button,summary,label,option,input[type=submit],input[type=button],[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=menuitemcheckbox],[role=menuitemradio]");
  for (var i = 0; i < all.length && i < 5000; i++) {
    var e = all[i], t = sq(e.getAttribute("aria-label") || e.value || e.textContent).toLowerCase();
    if (t.indexOf(w) < 0 || t.length > 200 || e.localName === "option" || shown(e)) continue;
    if (!hit || (t === w && hit.t !== w)) hit = { e: e, t: t };
  }
  if (!hit) return null;
  var to = /^https?:/.test(hit.e.href || "") && (/#\\//.test(hit.e.href) || hit.e.href.split("#")[0] !== location.href.split("#")[0]) ? hit.e.href : undefined;
  var box = null;
  for (var p = hit.e; p && p !== document.body; p = p.parentElement) {
    if (p.id) { var by = document.querySelector('[aria-controls~="' + CSS.escape(p.id) + '"]'); if (by && shown(by)) return { how: "click", css: pathOf(by), name: sq(by.getAttribute("aria-label") || by.textContent), to: to }; }
    if (p.localName === "details" && !p.open && shown(p)) { var s = p.querySelector("summary"); if (s) return { how: "click", css: pathOf(s), name: sq(s.textContent), to: to }; }
    if (shown(p)) { box = p; break; }
  }
  if (!box) return { how: "", to: to };
  // The box's own first shown control ("Products" beside its list).
  var c = Array.prototype.filter.call(box.querySelectorAll("a,button,[role=button],[role=menuitem],[aria-haspopup]"), shown)[0];
  if (box.textContent.length > 4000 || !c) return { how: "", to: to };
  var opens = c.getAttribute("aria-haspopup") || c.getAttribute("aria-expanded");
  return { how: opens ? "click" : "hover", css: pathOf(c), name: sq(c.getAttribute("aria-label") || c.textContent), to: to };
})`;

/** For a find that met nothing: the step that shows a control with these words which the page keeps hidden. */
export async function hiddenStep(ts: ToolSession, tab: number, c: FindCall, timeoutMs: number): Promise<string | undefined> {
  const want = c.locator === "role" ? c.name : c.locator === "text" ? c.value : undefined;
  if (want === undefined) return undefined;
  try {
    const r = await ts.session.command(tab, "Runtime.evaluate", { expression: `${HIDDEN}(${JSON.stringify(want)})`, returnByValue: true }, { timeoutMs }) as { result?: { value?: { how: string; css?: string; name?: string; to?: string } | null } };
    const v = r.result?.value;
    if (typeof v?.how !== "string") return undefined;
    const there = `${JSON.stringify(cut(want))} is on the page but not shown now`;
    if (v.how === "" || v.css === undefined) return `${there} (a closed menu, tab or panel): open what holds it first${v.to !== undefined ? `, or go to its address: open ${JSON.stringify(v.to)}` : ""}.`;
    const run = ts.session.textFilter(tab);
    const say = v.name !== undefined && v.name !== "" && (run === undefined || ((await run([v.name])).cuts[0] ?? []).length === 0);
    return `${there}: ${v.how} ${JSON.stringify(v.css)} first${say ? ` (${JSON.stringify(cut(v.name!))}, which seems to open it)` : ""}, then find it again in the same cmds${v.to !== undefined ? `; or go to its address: open ${JSON.stringify(v.to)}` : ""}.`;
  } catch { return undefined; }
}

/** Resolves a `find` line on the page; undefined: the engine's own choice stands. */
export async function chooseTarget(ts: ToolSession, tab: number, c: FindCall, timeoutMs: number): Promise<Target | undefined> {
  const s = ts.session;
  /** Words of the page that the user's context filter takes out are not named in an answer. */
  const speakable = async (texts: string[]): Promise<string[]> => {
    const run = s.textFilter(tab);
    if (run === undefined || texts.length === 0) return texts;
    const { cuts } = await run(texts);
    return texts.filter((_, i) => (cuts[i] ?? []).length === 0);
  };
  try {
    if (c.locator === "role") {
      if (c.exact) return undefined;
      const doc = await s.command(tab, "Runtime.evaluate", { expression: "document" }, { timeoutMs }) as { result?: { objectId?: string } };
      const objectId = doc.result?.objectId;
      if (objectId === undefined) return undefined;
      const r = await s.command(tab, "Accessibility.queryAXTree", { objectId, role: c.value.toLowerCase() }, { timeoutMs }) as { nodes?: { ignored?: boolean; name?: { value?: unknown } }[] };
      const all = (r.nodes ?? []).filter((n) => n.ignored !== true).map((n) => String(n.name?.value ?? ""));
      const names = all.filter((n) => n !== "");
      if (c.name === undefined) {
        if (all.length < 2) return undefined;
        const some = await speakable([...new Set(names)].slice(0, NAMED_MAX));
        return { argv: line(c, { exact: false }), hint: `the page has ${all.length} of this role and no --name was given, so the first was used${some.length > 0 ? `. Names: ${some.map((n) => JSON.stringify(cut(n))).join(", ")}${names.length > some.length ? ", ..." : ""}` : ""}.` };
      }
      const got = chooseName(names, c.name);
      // The engine would take any name with that digit in it.
      if (got === undefined) return NUMBER.test(squash(c.name)) ? { argv: line(c, { name: c.name, exact: true }) } : undefined;
      const [named] = await speakable([got.name]);
      const others = await speakable(got.others.slice(0, NAMED_MAX));
      return {
        argv: line(c, { name: got.name, exact: true }), otherwise: line(c, { name: c.name, exact: false }),
        ...(named !== undefined ? { chosen: `${c.value} ${JSON.stringify(cut(named))}` } : {}),
        ...(got.others.length > 0 ? { hint: `No ${c.value} is named just ${JSON.stringify(c.name)}; ${got.others.length + 1} names hold it, and the first was used${others.length > 0 ? `. Others: ${others.map((o) => JSON.stringify(cut(o))).join(", ")}` : ""}.` }
          : got.same > 1 ? { hint: `${got.same} have this name, and the first was used; snapshot -i gives each its @ref.` } : {}),
      };
    }
    if (c.locator === "text" && c.action === "fill") return undefined;
    const expression = c.locator === "text" ? `${PICK}(${JSON.stringify(c.value)}, ${c.exact}, ${POINTS.has(c.action)})` : `${PICK_BY}(${JSON.stringify(c.locator)}, ${JSON.stringify(c.value)}, ${c.exact})`;
    const r = await s.command(tab, "Runtime.evaluate", { expression, returnByValue: true }, { timeoutMs }) as { result?: { value?: { css?: string; kind: string; text: string; same: number } | null } };
    let v = r.result?.value;
    // Nothing with these words as they are spaced: the same letters with other spacing ("관람 안내" for "관람안내").
    if ((v === undefined || v === null) && c.locator === "text" && !c.exact && squash(c.value).length > 1 && !NUMBER.test(squash(c.value))) {
      const loose = await s.command(tab, "Runtime.evaluate", { expression: `${PICK_LOOSE}(${JSON.stringify(c.value)}, true, ${POINTS.has(c.action)})`, returnByValue: true }, { timeoutMs }) as typeof r;
      if (loose.result?.value?.css !== undefined) v = loose.result.value;
    }
    if ((v === undefined || v === null) && NUMBER.test(squash(c.value))) return { argv: line(c, { exact: true }) };
    if (v === undefined || v === null) return c.locator === "text" || c.exact ? undefined : { argv: line(c, { exact: true }), otherwise: line(c, { exact: false }) };
    // In a shadow tree no CSS path leads there from the document; a control is found by its role and name.
    if (v.css === undefined && !SHADOW_KINDS.has(v.kind)) return undefined;
    const [named] = await speakable([v.text]);
    return {
      ...(v.css === undefined ? { argv: ["find", "role", v.kind, c.action, "--name", v.text, "--exact"], otherwise: line(c, { exact: c.exact }) }
        : { argv: c.action === "text" ? ["get", "text", v.css] : c.action === "fill" ? ["fill", v.css, c.text ?? ""] : [c.action, v.css] }),
      ...(named !== undefined ? { chosen: `${v.kind} ${JSON.stringify(cut(named))}` } : {}),
      ...(v.same > 1 ? { hint: `${v.same} match equally well, and the first was used; snapshot -i gives each its @ref.` } : {}),
    };
  } catch { return undefined; }   // a page that cannot be asked: the engine's own choice
}
