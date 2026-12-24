// The context filter on what a browser tool read from a page other than as an article: a snapshot, a text, HTML, or the
// JSON a script returned. The value keeps its shape (keys, columns, the refs of what stays); only the words that fit a
// rule go. A field whose text went is left empty, so rows and columns still line up.
import type { Cut, PiecesAnswer } from "./filter.js";
import { hideLinks } from "./links.js";

type Cutter = (text: string) => string;
export type RunPieces = (texts: string[]) => Promise<PiecesAnswer>;

/** Fields that name things for a program, not words of the page. */
const NOT_TEXT = new Set(["cmd", "ref", "refs", "role", "tag", "tagName", "url", "href", "src", "id", "class", "className", "selector", "origin", "type", "frameId"]);
/** Words rather than a name for a program: letters beyond ASCII, or several words. An address is not (links.ts). */
const isText = (s: string): boolean => !/^(?:https?:|\/|#)/i.test(s) && (/[^\x00-\x7f]{2}/.test(s) || (s.match(/[a-z]{2,}(?= )/gi)?.length ?? 0) >= 3);
/** What was asked, said again: emptying it would tell that a rule is about it. */
const ECHO = new Set(["cmd", "selector", "ref"]);
/** Snapshot roles whose name is the whole of what is in them: without its name nothing of it is left. */
const WHOLE_ROLES = new Set(["link", "heading", "button", "paragraph", "StaticText", "text", "listitem", "option", "cell", "gridcell", "row", "columnheader", "rowheader", "figure", "image", "img", "menuitem", "tab", "blockquote", "emphasis", "strong"]);
const SNAPSHOT_LINE = /^(\s*- )([^\s":]+)(?: "(.*)")?((?: \[[^\]]*\])*)(?:(: ?)(.*))?$/;

/** What is left of a text once its cuts are out. */
export function without(text: string, cuts: readonly Cut[]): string {
  let out = "", at = 0;
  for (const c of [...cuts].sort((a, b) => a.start - b.start)) { if (c.start > at) out += text.slice(at, c.start); at = Math.max(at, c.end); }
  return cuts.length === 0 ? text : (out + text.slice(at)).trimEnd();
}

function snapshot(text: string, cut: Cutter): string {
  const out: string[] = [];
  let under = Infinity;   // the indentation of a line that went: what is deeper went with it
  for (const line of text.split("\n")) {
    const depth = /^\s*/.exec(line)![0].length;
    if (depth > under) continue;
    under = Infinity;
    const m = SNAPSHOT_LINE.exec(line);
    if (m === null) { const left = line.trim() === "" ? line : cut(line); if (left !== "" || line === "") out.push(left); continue; }
    const [, lead, role, name, attrs, colon, value] = m;
    const n = name === undefined || name === "" ? name : cut(name);
    const v = value === undefined || value === "" ? value : cut(value);
    const lost = (name !== undefined && name !== "" && n === "") || (value !== undefined && value !== "" && v === "" && !name);
    if (lost && WHOLE_ROLES.has(role!)) { under = depth; continue; }
    out.push(n === name && v === value ? line : `${lead}${role}${n ? ` "${n}"` : ""}${attrs}${colon !== undefined ? (v ? `${colon}${v}` : ":") : ""}`);
  }
  return out.join("\n");
}

/** A program's strings that are sentences or not plain ASCII: a page's own copy of its text (an article's data for a search engine, an app's first state). */
const LITERAL = /"((?:[^"\\\n]|\\.){4,})"|'((?:[^'\\\n]|\\.){4,})'/g;
/** More strings than this in one script are not looked at one by one: the script is left empty. */
const LITERALS_MAX = 400;
const tells = (s: string): boolean => /[^\x00-\x7f]{2}/.test(s) || /\\u[0-9a-f]{4}/i.test(s) || (s.match(/[a-z]{2,}\s/gi)?.length ?? 0) >= 3;

function script(text: string, cut: Cutter): string {
  const m = /^(<script\b[^>]*>)([\s\S]*?)(<\/script\s*>)$/i.exec(text);
  if (m === null || m[2]!.trim() === "") return text;
  try {
    const parsed = JSON.parse(m[2]!) as unknown, out = walk(parsed, cut);
    return JSON.stringify(parsed) === JSON.stringify(out) ? text : `${m[1]}${JSON.stringify(out)}${m[3]}`;
  } catch { /* a program */ }
  let n = 0;
  const left = m[2]!.replace(LITERAL, (all, a?: string, b?: string) => {
    const raw = a ?? b!;
    if (!tells(raw) || ++n > LITERALS_MAX) return all;
    let said: string;
    try { said = JSON.parse(`"${a ?? b!.replace(/\\'/g, "'").replace(/"/g, '\\"')}"`) as string; } catch { said = raw; }
    const kept = string(said, cut);
    return kept === said ? all : JSON.stringify(kept);
  });
  return n > LITERALS_MAX ? `${m[1]}${m[3]}` : `${m[1]}${left}${m[3]}`;
}

/** The words between tags, in the attributes a reader sees, in comments and in the page's scripts; styles and the markup stay as they are. */
function html(text: string, cut: Cutter): string {
  return text.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->|<[^>]*>|[^<]+/gi, (m) => {
    if (/^<style/i.test(m)) return m;
    if (/^<script/i.test(m)) return script(m, cut);
    if (m.startsWith("<!--")) { const said = m.slice(4, -3); return said.trim() === "" ? m : `<!--${lines(said, cut)}-->`; }
    if (m.startsWith("<")) return m.replace(/(\s(?:alt|title|aria-label|aria-description|placeholder|content|value|data-[\w-]*(?:title|text|name|label|desc|headline|caption)[\w-]*)=)("([^"]*)"|'([^']*)')/gi, (_, k: string, q: string) => `${k}${q[0]}${cut(q.slice(1, -1))}${q[0]}`);
    return m.trim() === "" ? m : cut(m);
  });
}

function lines(text: string, cut: Cutter): string {
  if (!text.includes("\n")) return cut(text);
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") { out.push(line); continue; }
    const left = cut(line);
    if (left !== "") out.push(left);
  }
  return out.join("\n");
}

function string(text: string, cut: Cutter): string {
  if (text.trim() === "") return text;
  if (/^\s*- \S/m.test(text) && /\[(?:[^\]]*, ?)?ref=e\d+/.test(text)) return snapshot(text, cut);
  if (/^\s*[[{]/.test(text)) {
    try {
      const parsed = JSON.parse(text) as unknown;
      const out = walk(parsed, cut);
      const [a, b] = [JSON.stringify(parsed), JSON.stringify(out)];
      return a === b ? text : JSON.stringify(out, null, text.includes("\n") ? 2 : undefined);
    } catch { /* not JSON */ }
  }
  if (/<([a-z][a-z0-9-]*)\b[^>]*>[\s\S]*<\/\1\s*>/i.test(text)) return html(text, cut);
  // The page's words in an address's writing: read as what they say.
  if (/^\S*(?:%[0-9a-f]{2}){2}\S*$/i.test(text) && !/^(?:https?:|\/)/i.test(text)) {
    try { const said = decodeURIComponent(text), kept = lines(said, cut); return kept === said ? text : encodeURIComponent(kept); } catch { /* not that */ }
  }
  return lines(text, cut);
}

function walk(v: unknown, cut: Cutter): unknown {
  if (typeof v === "string") return string(v, cut);
  if (Array.isArray(v)) return v.map((x) => walk(x, cut));
  if (typeof v === "object" && v !== null) {
    return Object.fromEntries(Object.entries(v).flatMap(([k, x]) => {
      // A script may make the page's words the names of its fields.
      const name = isText(k) ? cut(k) : k;
      if (name.trim() === "" && k.trim() !== "") return [];
      return [[name, k === "snapshot" && typeof x === "string" ? snapshot(x, cut) : k === "refs" ? walk(x, cut)
        : typeof x === "string" && (ECHO.has(k) || (NOT_TEXT.has(k) && !isText(x))) ? x : walk(x, cut)]];
    }));
  }
  return v;
}

/** The value without the words that fit a rule; the same object when nothing went. */
export async function filterValue(value: unknown, run: RunPieces, o: { /** Addresses that spell a title out go too. */ links?: boolean } = {}): Promise<{ value: unknown; failed?: string }> {
  const r = await filterWords(value, run);
  if (o.links !== true) return r;
  const l = await hideLinks(r.value, run);
  const failed = r.failed ?? l.failed;
  return { value: l.value, ...(failed !== undefined ? { failed } : {}) };
}

async function filterWords(value: unknown, run: RunPieces): Promise<{ value: unknown; failed?: string }> {
  const texts = new Set<string>();
  walk(value, (s) => { if (s.trim() !== "") texts.add(s); return s; });
  if (texts.size === 0) return { value };
  const list = [...texts];
  const r = await run(list);
  const failed = r.failed !== undefined ? { failed: r.failed } : {};
  if (r.cuts.every((c) => c.length === 0)) return { value, ...failed };
  const cuts = new Map(list.map((t, i) => [t, r.cuts[i] ?? []]));
  return { value: walk(value, (s) => without(s, cuts.get(s) ?? [])), ...failed };
}
