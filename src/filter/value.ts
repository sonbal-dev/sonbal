// The context filter on what a browser tool read from a page other than as an article: a snapshot, a text, HTML, or the
// JSON a script returned. The value keeps its shape (keys, columns, the refs of what stays); only the words that fit a
// rule go. A field whose text went is left empty, so rows and columns still line up.
import type { Cut, PiecesAnswer } from "./filter.js";

type Cutter = (text: string) => string;
export type RunPieces = (texts: string[]) => Promise<PiecesAnswer>;

/** Fields that name things for a program, not words of the page. */
const NOT_TEXT = new Set(["cmd", "ref", "refs", "role", "tag", "tagName", "url", "href", "src", "id", "class", "className", "selector", "origin", "type", "frameId"]);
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

/** The words between tags and in the attributes a reader sees; scripts, styles and the markup stay as they are. */
function html(text: string, cut: Cutter): string {
  return text.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->|<[^>]*>|[^<]+/gi, (m) => {
    if (/^<(?:script|style|!--)/i.test(m)) return m;
    if (m.startsWith("<")) return m.replace(/(\s(?:alt|title|aria-label|placeholder|content)=)("([^"]*)"|'([^']*)')/gi, (_, k: string, q: string) => `${k}${q[0]}${cut(q.slice(1, -1))}${q[0]}`);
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
  return lines(text, cut);
}

function walk(v: unknown, cut: Cutter): unknown {
  if (typeof v === "string") return string(v, cut);
  if (Array.isArray(v)) return v.map((x) => walk(x, cut));
  if (typeof v === "object" && v !== null) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "snapshot" && typeof x === "string" ? snapshot(x, cut)
      : k === "refs" ? walk(x, cut) : NOT_TEXT.has(k) && typeof x === "string" ? x : walk(x, cut)]));
  }
  return v;
}

/** The value without the words that fit a rule; the same object when nothing went. */
export async function filterValue(value: unknown, run: RunPieces): Promise<{ value: unknown; failed?: string }> {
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
