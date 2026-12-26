// The rows in a text answer, for a .csv or .ndjson file: the largest table of a page read as Markdown, or a provider's CSV.

import { CHANGES_KEY, changesOf, GROUP_KEY, groupOf, isCondition, ORDER_KEY, orderOf } from "./where.js";

export interface TextRows { rows: Record<string, string>[]; from: string }

const FENCE = /^\s*(?:```|~~~)/;
const RULE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/;

/** The cells of one table line; a "\\|" is a bar inside a cell. */
function cells(line: string): string[] {
  const inner = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  return inner.split(/(?<!\\)\|/).map(plain);
}

/** A cell as a reader sees it: a link by its words, a picture by its name, no marks of bold or escapes. */
function plain(cell: string): string {
  return cell
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[((?:\\.|[^\]\\])*)\]\((?:[^()\s]|\([^()]*\))*(?:\s+"[^"]*")?\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/\\([\\`*_{}[\]()#+\-.!|<>~])/g, "$1")
    .replace(/\s+/g, " ").trim()
    .replace(/`/.test(cell) ? /$^/ : /(?<=\S)\s?(?:\[[1-9]\d{0,2}\])+$/, "");   // an encyclopedia's footnote signs behind the words, not the index of a path
}

/** A heading of two lines ("Height" over "m" and "ft") as one: the second line repeats most of the first. */
function oneHeader(t: Table): Table {
  const next = t.lines[0], told = t.header.filter(Boolean);
  if (next === undefined || t.lines.length < 2 || told.length < 3 || t.header.filter((h, i) => h !== "" && h === next[i]).length * 2 < told.length) return t;
  return { ...t, header: t.header.map((h, i) => (!next[i] || next[i] === h ? h : `${h} ${next[i]}`.trim())), lines: t.lines.slice(1) };
}

/** What a list's last line says when it only leads to the next page. */
const MORE = /^(?:(?:show|load|view|see) )?(?:more|next)\b.{0,3}$|^(?:더\s?보기|다음)$/i;
/** A list numbered "1.", "2.", ... laid out as a table has no heading: its first line is an entry, and a line without a number goes on with the entry above. */
function numbered(t: Table): Table {
  const all = [t.header, ...t.lines], nth = (l: string[]): string | undefined => /^(\d{1,4})[.)]$/.exec(l[0] ?? "")?.[1];
  if (nth(t.header) === undefined || !all.every((l) => nth(l) !== undefined || !l[0])) return t;
  const entries: string[][] = [];
  for (const l of all) {
    const n = nth(l), rest = l.slice(1).filter(Boolean);
    if (n !== undefined) entries.push([n, ...l.slice(1)]);
    else if (rest.length > 1 || l !== all.at(-1) || !MORE.test(rest[0] ?? "")) entries.at(-1)!.push(...rest);
  }
  return { ...t, header: ["no", ...Array.from({ length: Math.max(...entries.map((e) => e.length)) - 1 }, () => "")], lines: entries };
}

/** One record per line, by the header's words; a header without words or given twice gets its number. */
function records(header: string[], lines: string[][]): Record<string, string>[] {
  const names: string[] = [];
  header.forEach((h, i) => {
    let name = h || `column ${i + 1}`;
    for (let n = 2; names.includes(name); n++) name = `${h || `column ${i + 1}`} ${n}`;
    names.push(name);
  });
  return lines.map((l) => Object.fromEntries(names.map((n, i) => [n, l[i] ?? ""])));
}

interface Table { header: string[]; lines: string[][]; /** The heading above it. */ under: string; /** Its lines as they stand in the text. */ raw: string }

function tables(text: string): Table[] {
  const out: Table[] = [];
  let under = "";
  const all = text.split(/\r?\n/);
  let fenced = false;
  for (let i = 0; i < all.length; i++) {
    if (FENCE.test(all[i]!)) { fenced = !fenced; continue; }
    const heading = fenced ? null : /^#{1,6}\s+(.+)$/.exec(all[i]!);
    if (heading) under = plain(heading[1]!);
    if (fenced || !all[i]!.includes("|") || i + 1 >= all.length || !all[i + 1]!.includes("|") || !RULE.test(all[i + 1]!)) continue;
    const header = cells(all[i]!), lines: string[][] = [], from = i;
    for (i += 2; i < all.length && /^\s*\|/.test(all[i]!); i++) lines.push(cells(all[i]!));
    i--;
    if (lines.length > 0) out.push(numbered(oneHeader({ header, lines, under, raw: all.slice(from, i + 1).join("\n") })));
  }
  return out;
}

/** RFC 4180: quoted fields may hold commas, quotes ("") and line ends. */
function csv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) { if (ch !== "\"") field += ch; else if (text[i + 1] === "\"") { field += ch; i++; } else quoted = false; }
    else if (ch === "\"" && field === "") quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n") { row.push(field.replace(/\r$/, "")); rows.push(row); row = []; field = ""; }
    else field += ch;
  }
  if (field !== "" || row.length > 0) { row.push(field.replace(/\r$/, "")); rows.push(row); }
  return rows.filter((r) => r.some((v) => v !== ""));
}

/** What tells two tables of the same columns apart: how many rows, from which to which. */
function name(t: Table): string {
  const ends = [t.lines[0]?.[0], t.lines.at(-1)?.[0]].map((v) => (v ?? "").slice(0, 30));
  return `"${t.header.filter(Boolean).slice(0, 4).join(", ").slice(0, 80)}" (${t.lines.length} rows${t.lines.length > 1 && ends[0] !== "" && ends[1] !== "" ? `: ${ends[0]} to ${ends[1]}` : ""})`;
}

/**
 * The tables of a page that were asked for, as they stand in it, each under its heading: `want` is a table's number in
 * the page's order, or words that its heading, column names or first column have (all of them). Nothing that fits: the
 * list of the page's tables.
 */
export function tablesAsked(text: string, want: string): { found: number; text: string; of: number } {
  const all = tables(text), words = want.toLowerCase().split(/[^\p{L}\p{N}%]+/u).filter(Boolean);
  const number = /^\s*\d{1,3}\s*$/.test(want) ? Number(want) : undefined;
  const share = (t: Table, more: boolean): number => {
    const said = `${t.under} ${t.header.join(" ")}${more ? ` ${t.lines.map((l) => l[0] ?? "").join(" ")}` : ""}`.toLowerCase();
    return words.filter((w) => said.includes(w)).length / Math.max(1, words.length);
  };
  // All the words; else the one table that has the most of them, two in three at least ("Rank Name Height", the first unnamed).
  const pick = (more: boolean): Table[] => {
    const full = all.filter((t) => share(t, more) === 1);
    if (full.length > 0) return full;
    const best = Math.max(0, ...all.map((t) => share(t, more))), top = all.filter((t) => share(t, more) === best);
    return best >= 2 / 3 && top.length === 1 ? top : [];
  };
  const byName = pick(false);
  const hits = number !== undefined && all[number - 1] !== undefined ? [all[number - 1]!] : byName.length > 0 ? byName : pick(true);
  if (hits.length > 0) return { found: hits.length, of: all.length, text: hits.map((t) => `${t.under ? `## ${t.under}\n\n` : ""}${t.raw}`).join("\n\n") };
  return { found: 0, of: all.length, text: all.map((t, i) => `${i + 1}. ${t.under ? `${t.under}: ` : ""}${name(t)}`).join("\n") };
}

const bare = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}%]/gu, "");
/** The column a caller means: its exact name, or the one column whose name holds the words given (연도 for "연도 (년)"). */
function columnOf(names: string[], asked: string): string | undefined {
  if (names.includes(asked)) return asked;
  const want = bare(asked);
  if (want === "") return undefined;
  const same = names.filter((n) => bare(n) === want), within = same.length > 0 ? same : names.filter((n) => bare(n).includes(want));
  return within.length === 1 ? within[0] : undefined;
}

/**
 * The tables in a text with only the rows and columns asked for; `keep` applies a where to the rows (their cells as a
 * reader sees them, links by their words). `unknown`: a column no table has, and the names there are.
 */
export function narrowTables(text: string, where: Record<string, unknown> | undefined, fields: readonly string[] | undefined,
  keep: (rows: Record<string, string>[], where: Record<string, unknown>) => Record<string, string>[]): { text: string; kept: number; of: number } | { unknown: string; columns: string[] } | undefined {
  const all = tables(text), order = orderOf(where), group = groupOf(where), changes = changesOf(where);
  if (all.length === 0) return undefined;
  const out: string[] = [];
  let kept = 0, of = 0, missing: { unknown: string; columns: string[] } | undefined;
  for (const t of all) {
    const rows = records(t.header, t.lines), names = Object.keys(rows[0] ?? {});
    const conditions = Object.entries(where ?? {}).filter(([k]) => isCondition(k));
    const asked = [...conditions.map(([k]) => k), ...(changes ? [changes.field, ...(changes.by !== undefined ? [changes.by] : [])] : []), ...(group ? [...group.by, ...group.of].map((x) => x.field) : [...(order ? [order.field] : []), ...(fields ?? [])])];
    const unknown = asked.find((k) => columnOf(names, k) === undefined);
    if (unknown !== undefined) { missing ??= { unknown, columns: names }; continue; }
    const col = (k: string): string => columnOf(names, k)!;
    const cond = { ...Object.fromEntries(conditions.map(([k, v]) => [col(k), v])), ...(changes ? { [CHANGES_KEY]: `${col(changes.field)}${changes.by !== undefined ? ` by ${col(changes.by)}` : ""}` } : {}), ...(group ? { [GROUP_KEY]: `${group.by.map((b) => (b.span ? `${b.span}(${col(b.field)})` : col(b.field))).join(", ")} ${group.of.map((x) => `${x.how} ${col(x.field)}`).join(", ")}`.trim() } : {}), ...(order ? { [ORDER_KEY]: `${group ? order.field : col(order.field)} ${order.desc ? "desc" : "asc"}${order.top !== undefined ? ` ${order.top}` : ""}` } : {}) };
    const left = keep(rows, cond), columns = group ? Object.keys(left[0] ?? {}) : fields && fields.length > 0 ? fields.map(col) : names;
    const line = (l: string[]): string => `| ${l.map((v) => v.replace(/\|/g, "\\|")).join(" | ")} |`;
    out.push([...(t.under ? [`## ${t.under}`, ""] : []), line(columns), `| ${columns.map(() => "---").join(" | ")} |`, ...left.map((r) => line(columns.map((c) => String(r[c] ?? ""))))].join("\n"));
    kept += left.length; of += rows.length;
  }
  return out.length > 0 ? { text: out.join("\n\n"), kept, of } : missing;
}

/** The rows of a text, and where in it they come from; undefined when it holds no table. */
export function rowsInText(text: string): TextRows | undefined {
  const found = tables(text);
  if (found.length > 0) {
    const size = (t: Table): number => t.header.length * t.lines.length;
    const best = found.reduce((a, b) => (size(b) > size(a) ? b : a));
    const rest = found.filter((t) => t !== best);
    return {
      rows: records(best.header, best.lines),
      from: `the largest table of the text${rest.length > 0 ? `; not written: ${rest.length} other table${rest.length === 1 ? "" : "s"}, ${rest.slice(0, 5).map(name).join(", ")}${rest.length > 5 ? ", ..." : ""} (read_url takes table: \"<words of its heading>\" for another one)` : ""}`,
    };
  }
  const lines = csv(text), width = lines[0]?.length ?? 0;
  if (width < 2 || lines.length < 2 || !lines.every((l) => l.length === width)) return undefined;
  return { rows: records(lines[0]!.map((h) => h.trim()), lines.slice(1)), from: "the answer's own CSV" };
}
