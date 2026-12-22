// Cuts Markdown into the pieces the context filter judges and removes (design 2026-12-22): blocks first (heading,
// paragraph, list item, quotation, table, code), then paragraphs and long list items into sentences. Every piece is a
// slice of the text by position, so what is not removed is given back exactly as it was.

/** frame: the "[" or "](address)" of a link whose text runs over several lines (a news card); it has no text of its own. */
export type BlockKind = "heading" | "paragraph" | "item" | "quote" | "table" | "code" | "rule" | "frame";

/** One piece of the text: a sentence, a heading, a table row, a code block. `text` is text.slice(start, end). */
export interface Unit { id: number; start: number; end: number; text: string; block: number; ask: boolean }

export interface Block {
  kind: BlockKind; start: number; end: number;
  units: number[];
  /** Heading level (1-6). */
  level?: number;
  /** A list item's or paragraph's indentation in columns. */
  indent: number;
  /** What stands before the text ("## ", "  2. ", "> ", a paragraph's indentation): a marker keeps it. */
  lead?: string;
  /** A table's header row, shown to the model before its rows. */
  header?: string;
}
/** A link over several lines: the blocks of its "[" and its "](address)". */
export interface Span { open: number; close: number }
export interface Doc { text: string; blocks: Block[]; units: Unit[]; links: Span[] }

/** A list item longer than this is cut into sentences, as a paragraph is. */
const ITEM_WHOLE_CHARS = 300;
const HEADING = /^ {0,3}(#{1,6})[ \t]+/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const ITEM = /^([ \t]*)(?:[-*+]|\d{1,9}[.)])[ \t]+/;
const FENCE = /^[ \t]*(`{3,}|~{3,})/;
const QUOTE = /^ {0,3}>[ \t]?/;
const TABLE_RULE = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

interface Line { start: number; end: number; next: number; text: string; /** The several-line link this piece opens or closes. */ frame?: { link: number; open: boolean } }

/** The "[" and "](address)" of the links whose text holds a line break, in order; code blocks are left out. */
function wideLinks(text: string): Array<{ start: number; end: number; link: number; open: boolean }> {
  const code = [...text.matchAll(/```[\s\S]*?(?:```|$)/g)].map((m) => [m.index, m.index + m[0].length] as const);
  const stack: number[] = [];
  const out: Array<{ start: number; end: number; link: number; open: boolean }> = [];
  let links = 0;
  let c = 0;
  for (let i = 0; i < text.length; i++) {
    while (c < code.length && i >= code[c]![1]) c++;
    if (c < code.length && i >= code[c]![0]) { i = code[c]![1] - 1; stack.length = 0; continue; }
    const ch = text[i];
    if (ch === "\\") i++;
    else if (ch === "[") stack.push(i);
    else if (ch === "]" && stack.length > 0) {
      const from = stack.pop()!;
      const target = text[i + 1] === "(" ? /^\]\((?:<[^>\n]*>|[^)\n]*)\)/.exec(text.slice(i, i + 4096)) : null;
      if (target === null) continue;
      if (text.slice(from, i).includes("\n") && text[from - 1] !== "!") {
        out.push({ start: from, end: from + 1, link: links, open: true }, { start: i, end: i + target[0].length, link: links, open: false });
        links++;
      }
      i += target[0].length - 1;
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

function linesOf(text: string): Line[] {
  const out: Line[] = [];
  const frames = wideLinks(text);
  let f = 0;
  for (let at = 0; at < text.length;) {
    const nl = text.indexOf("\n", at);
    const next = nl < 0 ? text.length : nl + 1;
    let end = nl < 0 ? text.length : nl;
    if (end > at && text[end - 1] === "\r") end--;
    // The ends of a several-line link are pieces of their own, so the text beside them is judged without them.
    let from = at;
    for (; f < frames.length && frames[f]!.start < next; f++) {
      const x = frames[f]!;
      if (x.start > from && text.slice(from, x.start).trim() !== "") out.push({ start: from, end: x.start, next: x.start, text: text.slice(from, x.start) });
      out.push({ start: x.start, end: x.end, next: x.end, text: text.slice(x.start, x.end), frame: { link: x.link, open: x.open } });
      from = x.end;
    }
    if (from === at || text.slice(from, end).trim() !== "") out.push({ start: from, end, next, text: text.slice(from, end) });
    at = next;
  }
  return out;
}

const columns = (s: string): number => [...s].reduce((n, c) => (c === "\t" ? n + 4 : c === " " ? n + 1 : n), 0);

/** Whether a piece has words to judge: two letters or more once addresses are left out. */
export function hasWords(text: string): boolean {
  const bare = text.replace(/\]\((?:<[^>\n]*>|[^)\n]*)\)/g, "] ").replace(/https?:\/\/\S+/g, " ");
  return (bare.match(/\p{L}/gu)?.length ?? 0) >= 2;
}

/** Text that is never cut inside: its characters are hidden from the search for sentence ends. */
const WHOLE = [
  /`[^`\n]+`/g,
  /!?\[(?:[^\[\]]|!?\[[^\[\]]*\](?:\([^)\n]*\))?)*\]\((?:<[^>\n]*>|[^)\n]*)\)/g,
  /https?:\/\/[^\s)>\]]+/g,
  /\*\*[^*\n]{1,300}\*\*/g,
  /"[^"\n]{1,300}"/g, /“[^”\n]{1,300}”/g, /‘[^’\n]{1,300}’/g, /「[^」\n]{1,300}」/g, /『[^』\n]{1,300}』/g,
  /\([^()\n]{1,200}\)/g,
];
const ENDS = /([.!?…。！？]+)(["'”’)\]」』*_]*)(\s+)|( {2,}\r?\n\s*|\\\r?\n\s*)/g;
/** Words whose full stop does not end a sentence. */
const ABBREVIATION = /(?:^|[\s("“'])(?:Mr|Mrs|Ms|Dr|Prof|St|Jr|Sr|vs|No|Inc|Ltd|Co|Corp|Fig|Vol|pp|cf|al|e\.g|i\.e|U\.S|U\.K|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec|\p{Lu})$/u;

/** Where the sentences of `text` end (each end includes the white space after it). */
function cuts(text: string): number[] {
  let hidden = text;
  for (const re of WHOLE) hidden = hidden.replace(re, (m) => "x".repeat(m.length));
  const out: number[] = [];
  for (const m of hidden.matchAll(ENDS)) {
    const end = m.index + m[0].length;
    if (end >= text.length) break;
    if (m[1] === ".") {
      const before = hidden.slice(0, m.index);
      if (ABBREVIATION.test(before)) continue;
      // "2026. 12. 24. 열린다", "제 1. 항목": a number's full stop inside a sentence.
      if (/\d$/.test(before) && (/^\d/.test(hidden.slice(end)) || /\d{1,4}\. *\d{1,2}$/.test(before))) continue;
    }
    // A cut that leaves "**" open on its left would break the bold text: the sentences stay together.
    const from = out[out.length - 1] ?? 0;
    if ((hidden.slice(from, end).match(/\*\*/g)?.length ?? 0) % 2 === 1) continue;
    out.push(end);
  }
  out.push(text.length);
  return out;
}

/** Texts that are not Markdown (what a page shows, a script's strings), each cut into sentences: one block per text. */
export function plainDoc(texts: readonly string[]): Doc {
  const doc: Doc = { text: texts.join("\n"), blocks: [], units: [], links: [] };
  let base = 0;
  for (const t of texts) {
    const block: Block = { kind: "paragraph", start: base, end: base + t.length, units: [], indent: 0 };
    let from = 0;
    for (const c of t === "" ? [] : cuts(t)) {
      const slice = t.slice(from, c);
      block.units.push(doc.units.length);
      doc.units.push({ id: doc.units.length, start: base + from, end: base + c, text: slice, block: doc.blocks.length, ask: hasWords(slice) });
      from = c;
    }
    doc.blocks.push(block);
    base += t.length + 1;
  }
  return doc;
}

export function segment(text: string): Doc {
  const lines = linesOf(text);
  const blocks: Block[] = [];
  const units: Unit[] = [];
  const unit = (block: Block, start: number, end: number, ask?: boolean): void => {
    if (end <= start) return;
    const slice = text.slice(start, end);
    const id = units.length;
    units.push({ id, start, end, text: slice, block: blocks.length, ask: ask ?? hasWords(slice) });
    block.units.push(id);
  };
  const sentences = (block: Block, start: number, end: number): void => {
    let from = start;
    for (const c of cuts(text.slice(start, end))) { unit(block, from, start + c); from = start + c; }
  };
  const add = (b: Omit<Block, "units" | "indent"> & { indent?: number }, fill: (b: Block) => void): void => {
    const block: Block = { ...b, indent: b.indent ?? 0, units: [] };
    fill(block);
    blocks.push(block);
  };
  const links: Span[] = [];
  const starts = (i: number): boolean => {
    const t = lines[i]!.text;
    return lines[i]!.frame !== undefined || t.trim() === "" || HEADING.test(t) || RULE.test(t) || ITEM.test(t) || FENCE.test(t) || QUOTE.test(t) || tableAt(i);
  };
  const tableAt = (i: number): boolean => lines[i]!.text.includes("|") && i + 1 < lines.length
    && lines[i + 1]!.text.includes("|") && TABLE_RULE.test(lines[i + 1]!.text);

  for (let i = 0; i < lines.length;) {
    const l = lines[i]!;
    if (l.frame !== undefined) {
      const span = links[l.frame.link] ??= { open: -1, close: -1 };
      if (l.frame.open) span.open = blocks.length; else span.close = blocks.length;
      add({ kind: "frame", start: l.start, end: l.end }, () => { /* no text of its own */ });
      i++;
      continue;
    }
    if (l.text.trim() === "") { i++; continue; }
    const fence = FENCE.exec(l.text);
    if (fence) {
      let j = i + 1;
      while (j < lines.length && !(lines[j]!.text.trim().startsWith(fence[1]!) && /^[`~]+$/.test(lines[j]!.text.trim()))) j++;
      const end = lines[Math.min(j, lines.length - 1)]!.end;
      add({ kind: "code", start: l.start, end }, (b) => unit(b, l.start, end));
      i = j + 1;
      continue;
    }
    const heading = HEADING.exec(l.text);
    if (heading) {
      add({ kind: "heading", start: l.start, end: l.end, level: heading[1]!.length, lead: heading[0] }, (b) => unit(b, l.start, l.end));
      i++;
      continue;
    }
    if (RULE.test(l.text)) {
      add({ kind: "rule", start: l.start, end: l.end }, (b) => unit(b, l.start, l.end, false));
      i++;
      continue;
    }
    if (tableAt(i)) {
      let j = i + 2;
      while (j < lines.length && lines[j]!.frame === undefined && lines[j]!.text.includes("|")) j++;
      add({ kind: "table", start: l.start, end: lines[j - 1]!.end, header: l.text }, (b) => {
        for (let k = i; k < j; k++) unit(b, lines[k]!.start, lines[k]!.end, k < i + 2 ? false : undefined);
      });
      i = j;
      continue;
    }
    let j = i + 1;
    const quote = QUOTE.exec(l.text);
    if (quote) {
      while (j < lines.length && QUOTE.test(lines[j]!.text) && lines[j]!.text.replace(QUOTE, "").trim() !== "") j++;
      add({ kind: "quote", start: l.start, end: lines[j - 1]!.end, lead: quote[0] }, (b) => unit(b, l.start, lines[j - 1]!.end));
      i = j;
      continue;
    }
    const item = ITEM.exec(l.text);
    while (j < lines.length && !starts(j)) j++;
    const end = lines[j - 1]!.end;
    if (item) {
      add({ kind: "item", start: l.start, end, indent: columns(item[1]!), lead: item[0] }, (b) => {
        if (end - l.start <= ITEM_WHOLE_CHARS) unit(b, l.start, end); else sentences(b, l.start, end);
      });
    } else {
      const lead = /^[ \t]*/.exec(l.text)![0];
      add({ kind: "paragraph", start: l.start, end, indent: columns(lead), lead }, (b) => sentences(b, l.start, end));
    }
    i = j;
  }
  return { text, blocks, units, links };
}
