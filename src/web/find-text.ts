import type { Envelope } from "../core/types.js";

// The places of a page's or document's text that have the words asked for, each with what stands around it, so that a
// question about one point of a long text costs a short answer (read_url `search`).

/** Around a hit in a long paragraph: this many characters on each side. */
const AROUND = 300;
/** A paragraph up to this long is given whole. */
const WHOLE = 900;

export interface FoundText { text: string; found: number; shown: number; how: "phrase" | "words" | "some" | "none" }
interface Line { at: number; text: string }

const flat = (s: string): string => s.normalize("NFKC").toLowerCase().replace(/[\s ]+/g, " ");

/** The text's paragraphs: a heading, a table row and a list item each stand alone; lines broken at a page's width are one. */
function linesOf(text: string): Line[] {
  const out: Line[] = [];
  let at = 0, open = false;
  for (const line of text.split("\n")) {
    const alone = line.trim() === "" || /^\s*(?:\||#{1,6}\s|[-*+]\s|\d+[.)]\s|```)/.test(line), last = out.at(-1);
    // A paragraph that is long already is not made longer: each of its lines can be found by itself.
    if (!alone && open && last !== undefined && last.text.length < WHOLE) last.text += `\n${line}`;
    else out.push({ at, text: line });
    open = !(line.trim() === "" || /^\s*(?:\||#{1,6}\s|```)/.test(line));
    at += line.length + 1;
  }
  return out;
}
const isTable = (s: string): boolean => /^\s*\|/.test(s);
const cellsOf = (row: string): string[] => row.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
/**
 * The head of the table that begins at line `top`. A head of two rows (10년, 20년 under 가입기간) has its second as the
 * first row under the line: it repeats the cells that stand over both, which no row of figures does.
 */
function tableHead(lines: readonly Line[], top: number, hit: number): string {
  const head = lines[top]!.text, names = cellsOf(head), rule = lines[top + 1]?.text ?? "", next = lines[top + 2];
  if (next === undefined || top + 2 >= hit || !/^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/.test(rule) || !isTable(next.text)) return head;
  const below = cellsOf(next.text);
  return below.some((c, i) => c !== "" && c === names[i]) && below.some((c, i) => c !== names[i]) ? `${head}\n${next.text}` : head;
}
const headingOf = (s: string): string | undefined => /^#{1,6}\s+(.+)$/.exec(s)?.[1]?.replace(/[*_`]|\[([^\]]*)\]\([^)]*\)/g, "$1").trim();

/** The part of a long line around the first of the words. */
function around(line: string, words: readonly string[]): { text: string; from: number } {
  if (line.length <= WHOLE) return { text: line, from: 0 };
  const low = line.toLowerCase();
  // The phrase may stand over a line break.
  const at = (w: string): number => low.search(new RegExp(w.split(" ").map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+")));
  const first = Math.min(...words.map(at).filter((i) => i >= 0), line.length);
  const hit = first === line.length ? 0 : first;
  let from = Math.max(0, hit - AROUND), to = Math.min(line.length, hit + AROUND * 2);
  if (from > 0) from = Math.max(from, line.lastIndexOf(" ", from + 40) + 1);
  if (to < line.length) { const sp = line.lastIndexOf(" ", to); if (sp > hit) to = sp; }
  return { text: `${from > 0 ? "…" : ""}${line.slice(from, to)}${to < line.length ? "…" : ""}`, from };
}

/** The rest of a numbered part that was asked for by its number: at most this much of it. */
const REST = 2500, RESTS = 3;

/**
 * What belongs to a numbered part named by the paragraph `i` it opens with (제88조, Section 4.2, Item 1A): the paragraphs
 * up to the next one that opens with a number of the same shape, or a heading. The first paragraph alone is often a title.
 */
function restOf(lines: readonly Line[], i: number, phrase: string): string {
  if (!/\d/.test(phrase) || !flat(lines[i]!.text).trimStart().startsWith(phrase)) return "";
  const like = new RegExp(`^${phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\d+/g, "\\d+")}`);
  let out = "";
  for (const l of lines.slice(i + 1)) {
    if (headingOf(l.text) !== undefined || like.test(flat(l.text).trimStart())) return out;
    if (l.text.trim() === "") continue;
    if (out.length + l.text.length > REST) return `${out}\n… (goes on at offset ${l.at})`;
    out += `\n${l.text}`;
  }
  return out;
}

/** A heading found gives this much of its section when it is one of at most SECTIONS places. */
const SECTION = 1200, SECTIONS = 2;
/** What stands under the heading `i`: up to the next heading of its level or above. */
function sectionOf(lines: readonly Line[], i: number): string {
  const level = (t: string): number => /^#+/.exec(t)?.[0].length ?? 9;
  let out = "";
  for (const l of lines.slice(i + 1)) {
    if (headingOf(l.text) !== undefined && level(l.text) <= level(lines[i]!.text)) return out;
    if (l.text.trim() === "") continue;
    if (out.length + l.text.length > SECTION) return out === "" ? `\n${around(l.text, []).text}` : `${out}\n… (goes on at offset ${l.at})`;
    out += `\n${l.text}`;
  }
  return out;
}

/**
 * The lines with `asked`: the phrase as it is; else every one of its words in one paragraph; else any of them, those
 * with the most first. `offset` on each says where it stands in the whole text. At most `max` characters.
 */
export function findText(text: string, asked: string, max: number): FoundText {
  const phrase = flat(asked).trim();
  const words = [...new Set(phrase.split(" ").filter((w) => w !== ""))];
  const lines = linesOf(text);
  const low = lines.map((l) => flat(l.text));
  let how: FoundText["how"] = "phrase";
  let hits = low.flatMap((l, i) => (l.includes(phrase) ? [i] : []));
  if (hits.length === 0 && words.length > 1) {
    const count = low.map((l) => words.filter((w) => l.includes(w)).length);
    hits = count.flatMap((n, i) => (n === words.length ? [i] : []));
    how = "words";
    if (hits.length === 0) {
      hits = count.flatMap((n, i) => (n > 0 ? [i] : [])).sort((a, b) => count[b]! - count[a]! || a - b);
      how = "some";
    }
  }
  if (hits.length === 0) return { text: "", found: 0, shown: 0, how: "none" };

  const parts: string[] = [];
  let used = 0, shown = 0, lastTable = -1, rests = 0;
  for (const i of hits) {
    const line = lines[i]!;
    let top = i;
    if (isTable(line.text)) while (top > 0 && isTable(lines[top - 1]!.text)) top--;
    let h = i;
    while (h >= 0 && headingOf(lines[h]!.text) === undefined) h--;
    const heading = h >= 0 && h !== i ? headingOf(lines[h]!.text) : undefined;
    const cut = around(line.text, how === "phrase" ? [phrase] : words);
    // A row says nothing without its column names; a heading that matches says where, its first paragraph says what.
    const below = headingOf(line.text) !== undefined ? lines.slice(i + 1).find((l) => l.text.trim() !== "") : undefined;
    const head = isTable(line.text) && top !== i && top !== lastTable ? `${tableHead(lines, top, i)}\n` : "";
    const rest = rests < RESTS && how === "phrase" && !isTable(line.text) && line.text.length <= WHOLE && below === undefined ? restOf(lines, i, phrase) : "";
    let part = `[offset ${line.at + cut.from}]${heading !== undefined ? ` ${heading}` : ""}\n${head}${cut.text}`
      + (below === undefined ? "" : hits.length <= SECTIONS ? sectionOf(lines, i) : headingOf(below.text) === undefined ? `\n${around(below.text, words).text}` : "");
    if (rest !== "" && used + part.length + rest.length <= max) { part += rest; rests++; }
    if (used > 0 && used + part.length > max) break;
    if (isTable(line.text)) lastTable = top;
    parts.push(part);
    used += part.length + 2;
    shown++;
  }
  return { text: parts.join("\n\n"), found: hits.length, shown, how };
}

/** The answer of a search shows this much unless max_chars asks for more. */
const SEARCH_CHARS = 12_000;
const HEADINGS = 40;

/** A read's answer cut to the places with `asked` (read_url `search`); one from an offset is left as it is. `elsewhere`: where those words are answered, said when the page has none of them. */
export function searched(env: Envelope, asked: string, view: { offset?: number; max_chars?: number }, elsewhere?: (asked: string) => string[]): Envelope {
  if (!env.ok || typeof env.data !== "string" || env.data === "" || asked.trim() === "") return env;
  const text = env.data, notes = Array.isArray(env.notes) ? [...env.notes as unknown[]] : [];
  if ((view.offset ?? 0) > 0) return { ...env, notes: [...notes, "offset reads on in the whole text; search is not used with it"] };
  const f = findText(text, asked, view.max_chars !== undefined ? Math.max(2000, view.max_chars - 2000) : SEARCH_CHARS);
  const of = `the text of ${text.length.toLocaleString("en-US")} characters`;
  if (f.how === "none") {
    const heads = linesOf(text).flatMap((l) => { const h = headingOf(l.text); return h !== undefined && h !== "" ? [`[offset ${l.at}] ${h}`] : []; });
    notes.push(`"${asked}" stands nowhere in ${of}: try other words${heads.length > 0 ? `; its headings are below, offset=<n> reads from one${heads.length > HEADINGS ? ` (the first ${HEADINGS} of ${heads.length})` : ""}` : ", or leave search out to read it"}`, ...(elsewhere?.(asked) ?? []));
    return { ...env, notes, data: heads.slice(0, HEADINGS).join("\n") };
  }
  const what = f.how === "phrase" ? `${f.found === 1 ? "1 place" : `${f.found} places`} with "${asked}"`
    : f.how === "words" ? `no place has "${asked}" as written; ${f.found === 1 ? "1 has" : `${f.found} have`} all its words`
      : `no place has all the words of "${asked}"; ${f.found} have some, those with the most first`;
  notes.push(`${what}, in ${of}${f.shown < f.found ? `; the first ${f.shown} are here, max_chars shows more` : ""}. offset=<n> without search reads on from a place`);
  return { ...env, notes, data: f.text };
}
