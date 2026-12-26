// Lists whose titles open by a function of the page (`onclick="goView('294','108161')"`, `<tr onclick="view(7)">`): the
// page has the function, and it puts the address together from its arguments. That text is read here, never run, and only
// where one address follows from it for certain: string literals, arguments, fields of the page and variables set once.
import { collapseSpace } from "../../detect.js";
import { dense, queryAll, type Doc, type El } from "./dom.js";

const SCRIPT_MAX = 600_000, BODY_MAX = 4_000, CALLS_MAX = 600, ADDRESS_MAX = 700;
const CALL = /^\s*(?:javascript\s*:)?\s*(?:return\s+)?([\w$]+(?:\.[\w$]+)*)\s*\(([^]*)$/i;
const ADDRESS = /^(?:https?:\/\/[^/]|\/(?!\/)|\?|(?:\.{1,2}\/)*[\w./-]+\.(?:do|es|jsp|php|aspx?|html?)(?:[?#]|$))/i;
/** A function that asks first, or sends something, is no link. */
const NOT_A_LINK = /\bconfirm\s*\(|\.submit\s*\(|\$\.(?:ajax|post)\s*\(|\bfetch\s*\(/;

/** Where the text that starts at `from` ends: at the first of `ends` outside brackets and strings; undefined when it does not. */
function endAt(s: string, from: number, ends: string): number | undefined {
  let depth = 0;
  for (let i = from; i < s.length; i++) {
    const c = s[i]!;
    if (c === "'" || c === '"' || c === "`") {
      for (i++; i < s.length && s[i] !== c; i++) if (s[i] === "\\") i++;
      continue;
    }
    if (depth === 0 && ends.includes(c)) return i;
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) { if (depth === 0) return undefined; depth--; }
  }
  return undefined;
}
function split(s: string, by: string): string[] {
  const out: string[] = [];
  for (let at = 0; ;) {
    const end = endAt(s, at, by);
    out.push(s.slice(at, end ?? s.length).trim());
    if (end === undefined) return out;
    at = end + 1;
  }
}
/** A comment, or (kept) a string that may look as if it held one. */
const COMMENT = /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|\/\*[^]*?\*\/|\/\/[^\n]*/g;
const literal = (s: string): string | undefined => {
  const m = /^(['"`])([^]*)\1$/.exec(s);
  if (m !== null) return m[2]!.includes(m[1]!) || (m[1] === "`" && m[2]!.includes("${")) ? undefined : m[2]!.replace(/\\(.)/g, "$1");
  return /^-?\d+(?:\.\d+)?$|^(?:null|true|false)$/.test(s) ? s : undefined;
};

interface Fn { params: string[]; body: string }
/** The page's own functions, by name; undefined for one it does not have, or has twice with different texts. */
function finder(document: Doc): (name: string) => Fn | undefined {
  let text: string | undefined;
  const known = new Map<string, Fn | undefined>();
  return (full) => {
    const name = full.split(".").at(-1)!;
    if (known.has(name)) return known.get(name);
    text ??= queryAll(document, "script:not([src])").map((s) => s.textContent ?? "").join("\n;\n").slice(0, SCRIPT_MAX).replace(COMMENT, (_m, kept: string | undefined) => kept ?? " ");
    const word = name.replace(/\$/g, "\\$"), found = new Map<string, Fn>();
    for (const m of text.matchAll(new RegExp(`(?:\\bfunction\\s+${word}|(?<![\\w$])${word}\\s*[:=]\\s*(?:async\\s+)?function\\s*[\\w$]*)\\s*\\(([^)]*)\\)\\s*\\{`, "g"))) {
      const from = m.index + m[0].length, end = endAt(text, from, "}");
      if (end === undefined || end - from > BODY_MAX) return known.set(name, undefined), undefined;
      const body = text.slice(from, end);
      found.set(dense(body), { params: m[1]!.split(",").map((p) => p.trim()), body });
    }
    const fn = found.size === 1 ? [...found.values()][0] : undefined;
    known.set(name, fn);
    return fn;
  };
}

/** The one address a call of the function goes to. */
function goesTo(document: Doc, fn: Fn, args: Array<string | undefined>): string | undefined {
  const { body, params } = fn;
  if (NOT_A_LINK.test(body)) return undefined;
  /** The same text with nothing in its strings: "&page=" sets no variable called page. */
  const code = body.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, (q) => q[0] + " ".repeat(q.length - 2) + q[0]);
  const field = (id: string | undefined, name?: string): string | undefined => {
    const e = id !== undefined ? document.getElementById(id) as El | null : queryAll(document, "input[name]").find((x) => x.getAttribute("name") === name);
    return e?.localName === "input" ? e.getAttribute("value") ?? "" : undefined;
  };
  const value = (expr: string, seen: readonly string[]): string | undefined => {
    let out = "";
    for (const term of split(expr, "+")) {
      const inner = /^(?:encodeURIComponent|encodeURI|escape|String)\s*\(([^]*)\)$/.exec(term), one = inner !== null ? value(inner[1]!, seen) : single(term, seen);
      if (one === undefined) return undefined;
      out += inner !== null && term.startsWith("encodeURIComponent") ? encodeURIComponent(one) : one;
    }
    return out;
  };
  const single = (term: string, seen: readonly string[]): string | undefined => {
    const said = literal(term);
    if (said !== undefined) return said;
    const byId = /^(?:\$\(\s*['"]#([\w-]+)['"]\s*\)\.val\(\)|document\.getElementById\(\s*['"]([\w-]+)['"]\s*\)\.value)$/.exec(term);
    if (byId !== null) return field(byId[1] ?? byId[2]);
    const byName = /^(?:document\.[\w$]+\.([\w$]+)\.value|\$\(\s*['"]input\[name=['"]?([\w-]+)['"]?\]['"]\s*\)\.val\(\))$/.exec(term);
    if (byName !== null) return field(undefined, byName[1] ?? byName[2]);
    if (!/^[\w$]+$/.test(term) || seen.includes(term)) return undefined;
    // A variable set in the function, step by step but never under a condition; else an argument that nothing changes.
    const word = term.replace(/\$/g, "\\$"), sets = [...code.matchAll(new RegExp(`(?<![\\w$.])${word}\\s*(\\+?=)(?!=)`, "g"))];
    if (sets.length === 0) { const at = params.indexOf(term); return at < 0 ? undefined : args[at]; }
    let out: string | undefined;
    for (const s of sets) {
      if (depthAt(code, s.index) !== 0) return undefined;
      const from = s.index + s[0].length, v = value(body.slice(from, statementEnd(body, from)), [...seen, term]);
      if (v === undefined || (s[1] === "+=" && out === undefined)) return undefined;
      out = s[1] === "+=" ? out + v : v;
    }
    return out;
  };
  const to = new Set<string | undefined>();
  for (const m of code.matchAll(/(?<![\w$])(?:location(?:\.href)?\s*=(?!=)|location\.(?:assign|replace)\s*\(|window\.open\s*\()/g)) {
    const from = m.index + m[0].length, end = m[0].endsWith("(") ? endAt(body, from, ",)") : statementEnd(body, from);
    to.add(end === undefined ? undefined : value(body.slice(from, end), []));
  }
  const address = to.size === 1 ? [...to][0]?.trim() : undefined;
  return address !== undefined && address.length <= ADDRESS_MAX && ADDRESS.test(address) && !/\s|undefined/.test(address) ? address : undefined;
}
/** A statement ends at its semicolon, or at a line's end that no "+" carries on. */
function statementEnd(s: string, from: number): number {
  const semi = endAt(s, from, ";") ?? s.length;
  for (let i = from; ;) {
    const nl = endAt(s, i, "\n");
    if (nl === undefined || nl >= semi) return semi;
    if (s.slice(from, nl).trim() !== "" && !/\+\s*$/.test(s.slice(from, nl)) && !/^\s*[+.]/.test(s.slice(nl))) return nl;
    i = nl + 1;
  }
}
function depthAt(s: string, at: number): number {
  let depth = 0;
  for (const c of s.slice(0, at)) if (c === "{") depth++; else if (c === "}") depth--;
  return depth;
}

/** Gives the links and rows that open by a function of the page the address it goes to. How many. */
export function functionAddresses(document: Doc): number {
  const find = finder(document);
  let n = 0;
  for (const el of queryAll(document, 'a[href^="javascript:" i], a[onclick], tr[onclick], li[onclick], td[onclick], div[onclick]').slice(0, CALLS_MAX)) {
    const link = el.localName === "a", href = (el.getAttribute("href") ?? "").trim();
    if (link ? href !== "" && !/^(?:javascript:|#)/i.test(href) : queryAll(el, "a[href]").some((a) => !/^(?:javascript:|#|$)/i.test((a.getAttribute("href") ?? "").trim()))) continue;
    const call = CALL.exec(/^javascript:\s*[\w$.]+\s*\(\s*[^)\s]/i.test(href) ? href : el.getAttribute("onclick") ?? href);
    const fn = call === null ? undefined : find(call[1]!);
    if (fn === undefined) continue;
    const end = endAt(call![2]!, 0, ")");
    if (end === undefined) continue;
    const address = goesTo(document, fn, split(call![2]!.slice(0, end), ",").map(literal));
    if (address === undefined) continue;
    if (link) el.setAttribute("href", address); else if (!wrapped(document, el, address)) continue;
    n++;
  }
  return n;
}
/** In a row that opens as a whole, the words that name it become the link: those of its title, else its longest cell or line. */
function wrapped(document: Doc, row: El, address: string): boolean {
  const parts = (row.localName === "tr" ? queryAll(row, "td") : queryAll(row, "h2, h3, h4, h5, strong, p, span, dt")).filter((e) => row.localName === "tr" || e.children.length === 0);
  const words = (e: El): string => collapseSpace(e.textContent ?? "").trim(), title = dense(row.getAttribute("title") ?? "");
  // The shortest that has the title: a cell for narrow screens repeats the whole row.
  const named = title.length >= 4 ? parts.filter((e) => dense(words(e)).includes(title)).sort((x, y) => words(x).length - words(y).length)[0] : undefined;
  let best = named ?? parts.reduce<El | undefined>((a, b) => (a === undefined || words(b).length > words(a).length ? b : a), undefined);
  if (best === undefined) best = row.localName === "tr" ? undefined : row;
  if (best === undefined || words(best).length < 2) return false;
  // Down to the smallest element that still has all the words: a cell with its title in a paragraph.
  for (let c = best.children[0] as El | undefined; best.children.length === 1 && c !== undefined && words(c) === words(best); c = best.children[0] as El | undefined) best = c;
  // The title is a link already, to nowhere outside the page ("#view").
  const own = best.closest("a") as El | null;
  if (own !== null && row.contains(own)) { own.setAttribute("href", address); return true; }
  for (const a of queryAll(best, "a")) a.replaceWith(...(Array.from(a.childNodes) as never[]));
  const a = document.createElement("a") as unknown as El;
  a.setAttribute("href", address);
  while (best.firstChild) a.appendChild(best.firstChild as never);
  best.appendChild(a as never);
  return true;
}
