// What the context filter takes out, given each piece's probability per rule (design 2026-12-22, "지우는 방법"). The
// model only says whether a piece fits a rule; this file decides from the structure what goes. Nothing is left in its
// place (the user's choice, 2026-12-22): the text reads as if it had never been there. What stays is given back exactly
// as written and the Markdown stays well formed. Only a rule with do: mark writes a note, beside what it keeps.
import type { Block, Doc, Unit } from "./segment.js";

export interface RuleView { name: string; /** Said in a note in the text instead of the name. */ shown?: string; do: "remove" | "mark"; removeAt: number; unsureAt: number }
/** Unit id -> the probability per rule (by the rule's index; a hole or undefined: not judged). */
export type Scores = ReadonlyMap<number, ReadonlyArray<number | undefined>>;
export interface Removed { rule: string; text: string; p?: number }
export interface RuleCount { rule: string; removed: number; unsure: number }
export interface Filtered { markdown: string; removed: Removed[]; counts: RuleCount[] }

/**
 * Openings that point back to the sentence before: a pronoun or a connective. Such a sentence right after a removed one
 * is asked about once more (orphanCandidates); the others stand on their own.
 */
const POINTS_BACK = new RegExp(
  "^[\\s\"'“‘*_(]*(?:"
  + "(?:그|그녀|이들|그들|이|그것|이것|이|그)(?:는|은|가|이|를|을|의|도|에게|와|과)?\\s"
  + "|(?:이에|그에|이를|그를|이로|그로|이와|그와|이런|그런|이러한|그러한|이처럼|그처럼|이같은|이어|이후|그러나|그러면서|그러자|그리고|그래서|그런데|그럼에도|하지만|또한|또|따라서|때문에|반면|다만|특히|결국|한편|앞서|아울러|게다가|왜냐하면)[\\s,]"
  + "|(?:he|she|they|it|this|that|these|those|his|her|their|its|however|but|and|so|also|therefore|moreover|meanwhile|instead|then|such)\\b"
  + ")", "iu");

/** Whether a sentence opens by pointing back to the one before. */
export const pointsBack = (text: string): boolean => POINTS_BACK.test(text);

/**
 * A label of a word or two ("경제", "- [산업](...)"), not a sentence. Its surroundings pull its probability up (a menu among
 * political headlines: 0.80 to 0.94, measured 2026-12-22), so it has to be surer to go.
 */
export function isLabel(text: string): boolean {
  const seen = text.replace(/!?\[([^\]]*)\]\((?:<[^>\n]*>|[^)\n]*)\)/g, "$1").trim();
  return !/[.!?…。]["'”’)\]*_]*$/.test(seen) && (seen.match(/[\p{L}\p{N}]/gu)?.length ?? 0) <= 10;
}
/** Two thirds of the way to certain: 0.9 for the usual 0.7 (102 labels, 4 models, measured 2026-12-24). */
const surer = (at: number): number => Math.round((at + (1 - at) * 2 / 3) * 1000) / 1000;

interface Plan { gone: (number | undefined)[]; unsure: (number | undefined)[]; mark: (number | undefined)[] }

/** The rule each unit goes for (its index), and the rules noted beside a unit that stays. */
export function plan(doc: Doc, rules: readonly RuleView[], scores: Scores, orphans: ReadonlySet<number>): Plan {
  const out: Plan = { gone: [], unsure: [], mark: [] };
  for (const u of doc.units) {
    const row = scores.get(u.id) ?? [];
    const label = isLabel(u.text);
    let best = -1;
    rules.forEach((r, i) => {
      const p = row[i];
      if (p === undefined || p < r.unsureAt) return;
      const removeAt = label ? surer(r.removeAt) : r.removeAt;
      if (p >= removeAt && r.do === "remove") { if (best < 0 || p > row[best]!) best = i; }
      else if (p >= removeAt) out.mark[u.id] ??= i;
      else out.unsure[u.id] ??= i;
    });
    if (best >= 0) out.gone[u.id] = best;
  }
  for (const b of doc.blocks) {
    if (b.kind === "table") continue;   // rows are apart from each other: neighbours say nothing about a row
    // Between two removed sentences, one that is at least unsure goes with them.
    for (let k = 1; k + 1 < b.units.length; k++) {
      const [a, u, c] = [b.units[k - 1]!, b.units[k]!, b.units[k + 1]!];
      const rule = out.gone[a];
      if (out.gone[u] !== undefined || rule === undefined || out.gone[c] !== rule) continue;
      if ((scores.get(u)?.[rule] ?? 0) >= rules[rule]!.unsureAt) out.gone[u] = rule;
    }
    // A sentence that only continued a removed one goes with it.
    for (let k = 1; k < b.units.length; k++) {
      const before = out.gone[b.units[k - 1]!];
      if (before !== undefined && orphans.has(b.units[k]!)) out.gone[b.units[k]!] ??= before;
    }
  }
  return out;
}

/** The sentences to ask about once more: each opens by pointing back, right after a removed one (or after another such). */
export function orphanCandidates(doc: Doc, rules: readonly RuleView[], scores: Scores): Array<{ id: number; after: number }> {
  const p = plan(doc, rules, scores, new Set());
  const out: Array<{ id: number; after: number }> = [];
  for (const b of doc.blocks) {
    if (b.kind !== "paragraph" && b.kind !== "item") continue;
    let open = false;
    for (let k = 0; k < b.units.length; k++) {
      const u = b.units[k]!;
      if (p.gone[u] !== undefined) { open = true; continue; }
      open = open && doc.units[u]!.ask && POINTS_BACK.test(doc.units[u]!.text);
      if (open) out.push({ id: u, after: b.units[k - 1]! });
    }
  }
  return out;
}

/** A rule's name inside a note: its own square brackets would end the note early or make a link of it. */
export const inMarker = (name: string): string => name.replace(/\[/g, "(").replace(/\]/g, ")");

export function applyFilter(doc: Doc, rules: readonly RuleView[], scores: Scores, orphans: ReadonlySet<number>): Filtered {
  const { text, blocks, units } = doc;
  const p = plan(doc, rules, scores, orphans);
  const korean = rules.some((r) => /[가-힣]/.test(r.name));
  const names = (of: Iterable<number>): string => [...new Set(of)].sort((a, b) => a - b).map((i) => inMarker(rules[i]!.shown ?? rules[i]!.name)).join("·");

  // Which blocks are gone as a whole. A block without a removed piece is not, one with a piece left is not either.
  const rows = (b: Block): Unit[] => (b.kind === "table" ? b.units.slice(2) : b.units).map((id) => units[id]!);
  const hits = (b: Block): Unit[] => rows(b).filter((u) => p.gone[u.id] !== undefined);
  const empty = (b: Block): boolean => b.kind === "rule" || b.kind === "frame" || (b.kind !== "table" && rows(b).every((u) => !u.ask && !/[\p{L}\p{N}]/u.test(u.text)));
  const gone = blocks.map((b) => rows(b).some((u) => p.gone[u.id] !== undefined) && rows(b).every((u) => p.gone[u.id] !== undefined || (!u.ask && !/[\p{L}\p{N}]/u.test(u.text))));
  // A list item keeps its place while something under it stays: from the last block back, so children are settled first.
  const childrenOf = (i: number): number[] => {
    const out: number[] = [];
    for (let k = i + 1; k < blocks.length && blocks[k]!.kind !== "heading" && blocks[k]!.indent > blocks[i]!.indent; k++) out.push(k);
    return out;
  };
  const emptied = new Set<number>();   // items that lose their words but keep their place, for what stays under them
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i]!.kind !== "item" || !gone[i]) continue;
    if (childrenOf(i).some((k) => !gone[k] && !empty(blocks[k]!))) { emptied.add(i); gone[i] = false; }
  }
  // A link over several lines goes, address and all, when nothing it holds is left.
  for (const { open, close } of doc.links) {
    const inside = blocks.map((_, k) => k).slice(open + 1, close);
    if (inside.some((k) => gone[k]) && inside.every((k) => gone[k] || empty(blocks[k]!))) for (let k = open; k <= close; k++) gone[k] = true;
  }
  // A heading goes with its section when nothing under it is left; a hit heading goes alone when its section stays.
  for (let i = blocks.length - 1; i >= 0; i--) {
    const h = blocks[i]!;
    if (h.kind !== "heading") continue;
    const under: number[] = [];
    for (let k = i + 1; k < blocks.length && !(blocks[k]!.kind === "heading" && blocks[k]!.level! <= h.level!); k++) under.push(k);
    const left = under.some((k) => !gone[k] && !empty(blocks[k]!));
    const taken = under.find((k) => hits(blocks[k]!).length > 0 && gone[k]);
    if (!left && taken !== undefined) {
      gone[i] = true;
      p.gone[h.units[0]!] ??= p.gone[rows(blocks[taken]!).find((u) => p.gone[u.id] !== undefined)!.id];
    }
  }

  const removed: Removed[] = [];
  const counts = rules.map((r) => ({ rule: r.name, removed: 0, unsure: 0 }));
  const take = (u: Unit): void => {
    const rule = p.gone[u.id]!;
    const prob = scores.get(u.id)?.[rule];
    removed.push({ rule: rules[rule]!.name, text: u.text.trim(), ...(prob !== undefined ? { p: prob } : {}) });
    counts[rule]!.removed++;
  };
  for (const u of units) if (p.gone[u.id] === undefined && p.unsure[u.id] !== undefined) counts[p.unsure[u.id]!]!.unsure++;
  const noteWord = korean ? "필터 표시" : "filter note";

  let out = "";
  let at = 0;
  const copy = (to: number): void => { out += text.slice(at, to); at = to; };
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = (x: string): number => x.split("\n").length - 1;
  /** Joins what stays before `at` to what stays after it: of the two gaps the wider one is left. */
  const close = (paragraphs: boolean): void => {
    out = out.replace(/[ \t]+$/, "");   // the indentation of what went
    const gap = /^(?:[ \t]*\r?\n)*/.exec(text.slice(at))![0];
    at += gap.length;
    if (out.trim() === "") { out = ""; return; }
    if (text.slice(at).trim() === "") { out = out.trimEnd() + (/\n\s*$/.test(text) ? eol : ""); at = text.length; return; }
    const before = lines(/\s*$/.exec(out)![0]);
    let after = lines(gap);
    if (paragraphs && Math.max(before, after) === 1) after = 2;   // two paragraphs must not run together
    if (after > before) out += eol.repeat(after - before);
  };
  let stays: Block | undefined;   // the block before that stays
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    if (gone[i]) {
      // A run of gone blocks goes as one, with the blank lines and rules between them.
      let last = i;
      for (let k = i + 1; k < blocks.length && (gone[k] || (blocks[k]!.kind === "rule" && gone[k + 1])); k++) if (gone[k]) last = k;
      copy(b.start);
      for (const u of blocks.slice(i, last + 1).flatMap(hits)) take(u);
      at = blocks[last]!.end;
      close(stays?.kind === "paragraph" && blocks[last + 1]?.kind === "paragraph");
      i = last;
      continue;
    }
    stays = b;
    if (emptied.has(i)) {
      copy(b.start);
      out += b.lead!.trimEnd();
      for (const u of hits(b)) take(u);
      at = b.end;
      continue;
    }
    if (b.kind === "table") {
      const below: string[] = [];
      const taken = hits(b);
      for (const u of taken) {
        copy(u.start);
        at = u.end;
        if (at < b.end) { if (text[at] === "\r") at++; at++; }   // the row's own line break
        take(u);
      }
      const kept = rows(b).filter((u) => p.gone[u.id] === undefined);
      // The last row was removed: the line break before it is the table's end now.
      if (taken.length > 0 && taken[taken.length - 1]!.end === b.end) out = out.replace(/\r?\n$/, "");
      const noted = kept.map((u, n) => [u, n + 1] as const).filter(([u]) => p.mark[u.id] !== undefined);
      if (noted.length > 0) {
        const which = noted.map(([, n]) => n).join("·");
        below.push(`[${noteWord}: ${names(noted.map(([u]) => p.mark[u.id]!))}, ${korean ? `표 ${which}행째` : `table row ${which}`}]`);
      }
      copy(b.end);
      for (const x of below) out += `\n\n${x}`;
      if (below.length > 0 && /^\r?\n[^\r\n]*\S/.test(text.slice(b.end, b.end + 2000))) out += "\n";
      continue;
    }
    for (let k = 0; k < b.units.length; k++) {
      const u = units[b.units[k]!]!;
      if (p.gone[u.id] !== undefined) {
        const first = k === 0;
        copy(u.start);
        // The first sentence of a list item or quotation carries its sign: what follows takes it over.
        if (first && b.lead !== undefined) out += b.lead;
        while (k < b.units.length && p.gone[b.units[k]!] !== undefined) take(units[b.units[k++]!]!);
        k--;
        const end = units[b.units[k]!]!;
        const space = /\s*$/.exec(end.text)![0];
        at = end.end;
        // The space after what went is dropped with it; a line's end is kept once.
        if (k === b.units.length - 1) out = out.trimEnd() + space.replace(/[ \t]/g, "");
        else if (!first && space.includes("\n") && !/\n\s*$/.test(out)) out = out.trimEnd() + space;
      } else {
        const mark = p.mark[u.id];
        if (mark === undefined) continue;
        copy(u.start + u.text.trimEnd().length);
        out += ` [${noteWord}: ${inMarker(rules[mark]!.name)}]`;
      }
    }
  }
  copy(text.length);
  return { markdown: out, removed, counts: counts.filter((c) => c.removed > 0 || c.unsure > 0) };
}
