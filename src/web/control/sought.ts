// A browser command that looks for words (find text, click text=..., wait --text, get count, scroll until) and the
// user's context filter: words that stand on the page only in what the filter takes out must not be found, or the answer
// tells that they are there. Such a command is run with a word no page has in their place, so it answers as it does for
// words that are not there; the asked words are put back into what it says.
import { randomBytes } from "node:crypto";
import { SonbalError } from "../../core/types.js";
import { without } from "../../filter/value.js";
import type { ToolSession } from "./tool-session.js";

const LOOK_MS = 5_000;
/** find's locators whose value is words of the page; role's words are its --name. */
const WORD_LOCATORS = new Set(["text", "label", "placeholder", "alt", "title"]);
/** Words inside a selector: text=..., :has-text("..."), [aria-label*="..."]. */
const IN_SELECTOR = [/(?:^|>>\s*)text=(["']?)(.+?)\1\s*(?=>>|$)/g, /:(?:has-text|text|text-is|text-matches|contains)\(\s*(["'])(.+?)\1/g, /\[(?:aria-label|title|alt|placeholder|value)[*^$~|]?=(["'])(.+?)\1/g];
/** Commands whose further arguments are text to type, not a target. */
const TYPES = new Set(["fill", "type", "select", "keyboard", "press", "eval"]);

/** The words a command looks for, each with its place in the command. */
export function soughtIn(argv: readonly string[]): string[] {
  const out: string[] = [];
  if (argv[0] === "find") {
    if (WORD_LOCATORS.has(argv[1] ?? "") && argv[2] !== undefined) out.push(argv[2]);
    const n = argv.indexOf("--name");
    if (n > 0 && argv[n + 1] !== undefined) out.push(argv[n + 1]!);
  } else if (argv[0] === "wait" && argv.includes("--text")) out.push(argv[argv.indexOf("--text") + 1] ?? "");
  else if (argv[0] === "scroll" && argv[1] === "until") out.push(argv[2] ?? "");
  for (const a of TYPES.has(argv[0] ?? "") ? argv.slice(1, 2) : argv.slice(1)) for (const re of IN_SELECTOR) for (const m of a.matchAll(re)) out.push(m[2]!);
  return [...new Set(out.map((w) => w.trim()).filter((w) => /\p{L}/u.test(w)))];
}

/** The page's texts that hold the words: of each smallest element that has them its paragraph, and the words in attributes. */
const LOOK = `(function (want) {
  var flat = function (s) { return String(s || "").replace(/\\s+/g, " ").trim(); }, w = flat(want).toLowerCase(), out = [], roots = [document];
  var has = function (s) { return flat(s).toLowerCase().indexOf(w) >= 0; }, SKIP = /^(?:script|style|noscript|template)$/;
  var said = function (e) { var t = ""; for (var c = e.firstChild; c; c = c.nextSibling) t += c.nodeType === 3 ? c.data : c.nodeType === 1 && !SKIP.test(c.localName) ? (c.localName === "br" ? " " : said(c)) : ""; return t; };
  for (var k = 0; k < roots.length && out.length < 300; k++) {
    var all = roots[k].querySelectorAll("*");
    for (var i = 0; i < all.length && out.length < 300; i++) {
      var e = all[i];
      if (e.shadowRoot) roots.push(e.shadowRoot);
      if (e.localName === "iframe") { try { if (e.contentDocument) roots.push(e.contentDocument); } catch (x) {} }
      if (SKIP.test(e.localName)) continue;
      ["aria-label", "title", "alt", "placeholder"].forEach(function (a) { var v = e.getAttribute(a); if (v && has(v)) out.push(flat(v)); });
      if (/^(?:input|textarea)$/.test(e.localName) && e.type !== "password" && has(e.value)) out.push(flat(e.value));
      if (/^(?:html|head)$/.test(e.localName) || !has(e.textContent) || !has(said(e))) continue;
      var deeper = false;
      for (var c = e.firstElementChild; c && !deeper; c = c.nextElementSibling) deeper = !SKIP.test(c.localName) && has(said(c));
      if (deeper) continue;
      var b = e;
      while (b.parentElement && /^(?:inline|contents|ruby)/.test(getComputedStyle(b).display)) b = b.parentElement;
      var t = flat(said(b)), at = t.toLowerCase().indexOf(w);
      out.push(t.length > 1600 ? t.slice(Math.max(0, at - 700), at + w.length + 700) : t);
    }
  }
  return out;
})`;

const flat = (s: string): string => s.replace(/\s+/g, " ").trim().toLowerCase();

/** Which of the words stand on the tab's page only in texts the filter takes out, and how many places keep a word. */
export async function hiddenWords(ts: ToolSession, tab: number, words: readonly string[], signal?: AbortSignal): Promise<{ hidden: string[]; kept: Map<string, number> }> {
  const kept = new Map<string, number>(), hidden: string[] = [];
  const run = words.length === 0 || ts.quiet.isQuiet(tab) ? undefined : ts.session.textFilter(tab, signal);
  if (run === undefined) return { hidden, kept };
  for (const w of words) {
    let texts: string[] = [];
    try {
      const r = await ts.session.command(tab, "Runtime.evaluate", { expression: `${LOOK}(${JSON.stringify(w)})`, returnByValue: true }, { timeoutMs: LOOK_MS }) as { result?: { value?: unknown } } | undefined;
      if (Array.isArray(r?.result?.value)) texts = r.result.value.filter((x): x is string => typeof x === "string");
    } catch { continue; }   // a page that does not answer: the command meets the same trouble
    if (texts.length === 0) continue;
    const list = [...new Set(texts)], { cuts } = await run(list);
    const left = new Set(list.filter((t, i) => flat(without(t, cuts[i] ?? [])).includes(flat(w))));
    const n = texts.filter((t) => left.has(t)).length;
    kept.set(w, n);
    if (n === 0) hidden.push(w);
  }
  return { hidden, kept };
}

/** A command with other words in place of the hidden ones, and the way back for what it answers. */
export function disguised(argv: readonly string[], hidden: readonly string[]): { argv: string[]; back<T>(v: T): T; error(e: unknown): unknown } {
  const as = hidden.map((w) => ({ w, t: `zq${randomBytes(6).toString("hex")}` }));
  const back = <T>(v: T): T => {
    if (v === undefined) return v;
    let s = JSON.stringify(v);
    for (const { w, t } of as) s = s.replaceAll(t, () => JSON.stringify(w).slice(1, -1));
    return JSON.parse(s) as T;
  };
  return {
    argv: argv.map((a) => as.reduce((s, { w, t }) => s.replaceAll(w, t), a)), back,
    error: (e) => (e instanceof SonbalError ? new SonbalError(e.cause, back(e.message), back(e.extra)) : e),
  };
}
