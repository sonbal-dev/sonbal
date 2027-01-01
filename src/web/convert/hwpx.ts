// HWPX (zipped XML): paragraphs from hp:p/hp:t in Contents/section*.xml, tables from hp:tbl placed by cell address.
import { SonbalError } from "../../core/types.js";
import { markdownTable } from "./table.js";
import { childElements, local, parseXml, readZip, type XmlEl } from "./zip.js";
import type { Converted } from "./index.js";

const SECTION = /^Contents\/section(\d+)\.xml$/i, HEADER = "Contents/header.xml";
const MAX_ROWS = 20_000;
const MAX_COLS = 200;
const EXTRA_PARTS = new Set(["header", "footer", "footNote", "endNote"]);

/** Collects page headers, footers and notes so they land after the body, not inside the first paragraph. */
interface Ctx { extras: string[]; /** Ids of the letter shapes that are raised or lowered. */ raised: Set<string>; /** Cells beyond the size a table is shown in. */ cut: number }

const squash = (s: string) => s.replace(/[ \t\r\u00a0]+/g, " ").trim();

/** Text of one hp:t: character data, with hp:tab as a space and hp:lineBreak as a newline. */
function runText(t: XmlEl): string {
  let out = "";
  for (const n of Array.from(t.childNodes) as Array<{ nodeType: number; data?: string } & Partial<XmlEl>>) {
    if (n.nodeType === 3) out += n.data ?? "";
    else if (n.nodeType === 1) {
      const name = local(n as XmlEl);
      if (name === "tab") out += " ";
      else if (name === "lineBreak") out += "\n";
      else if (name === "fwSpace" || name === "nbSpace") out += " ";
    }
  }
  return out;
}

/** A raised number and the one beside it are two: '26 before 40만원 was read as '2640만원. */
export const joinRaised = (before: string, next: string, changes: boolean): string => before + (changes && /\d$/.test(before) && /^\d/.test(next) ? " " : "") + next;

/** The letter shapes of the file that stand raised or lowered. */
function raisedShapes(header: Uint8Array | undefined): Set<string> {
  const out = new Set<string>();
  const visit = (e: XmlEl): void => { for (const c of childElements(e)) if (local(c) !== "charPr") visit(c); else if (childElements(c).some((x) => /^(?:supscript|subscript)$/.test(local(x)))) out.add(c.getAttribute("id") ?? ""); };
  const root = header && parseXml(header).documentElement;
  if (root) visit(root);
  return out;
}

interface Inline { text: string; tables: XmlEl[] }

/** The text of a paragraph in reading order; tables are returned separately, notes go to ctx. */
function inline(p: XmlEl, ctx: Ctx): Inline {
  let text = "", wasRaised = false;
  const tables: XmlEl[] = [];
  const visit = (e: XmlEl, raised = false) => {
    for (const c of childElements(e)) {
      const name = local(c);
      if (name === "tbl") tables.push(c);
      else if (name === "t") {
        const t = runText(c);
        if (t === "") continue;
        text = joinRaised(text, t, raised !== wasRaised);
        wasRaised = raised;
      }
      else if (EXTRA_PARTS.has(name)) {
        const t = plainBlocks(c, ctx).join("\n\n");
        if (t) ctx.extras.push(t);
      } else visit(c, name === "run" ? ctx.raised.has(c.getAttribute("charPrIDRef") ?? "") : raised);
    }
  };
  visit(p);
  return { text, tables };
}

/** Lines of a body paragraph: hard line breaks kept as Markdown line breaks. */
function paragraphText(text: string): string {
  return text.split("\n").map(squash).filter((l) => l !== "").join("  \n");
}

/** Plain paragraphs below `root` (tables flattened), used for headers, footers and notes. */
function plainBlocks(root: XmlEl, ctx: Ctx): string[] {
  const out: string[] = [];
  for (const c of childElements(root)) {
    if (local(c) === "p") {
      const { text, tables } = inline(c, ctx);
      const t = squash(text.replace(/\n/g, " "));
      if (t) out.push(t);
      for (const tbl of tables) out.push(flatTable(tbl, ctx));
    } else out.push(...plainBlocks(c, ctx));
  }
  return out.filter(Boolean);
}

/** A nested table rendered as one line of text: the cells (not the repeats made for spans) joined by " / ". */
function flatTable(tbl: XmlEl, ctx: Ctx): string {
  return placeTable(tbl, ctx).origins.filter((v) => v !== "").join(" / ");
}

function cellText(tc: XmlEl, ctx: Ctx): string {
  const parts: string[] = [];
  const visit = (e: XmlEl) => {
    for (const c of childElements(e)) {
      const name = local(c);
      if (name === "p") {
        const { text, tables } = inline(c, ctx);
        const t = squash(text.replace(/\n/g, " "));
        if (t) parts.push(t);
        for (const tbl of tables) { const f = flatTable(tbl, ctx); if (f) parts.push(f); }
      } else if (name !== "tbl") visit(c);
    }
  };
  visit(tc);
  return parts.join(" ");
}

const num = (e: XmlEl | undefined, attr: string, fallback: number): number => {
  const v = Number(e?.getAttribute(attr));
  return Number.isFinite(v) && v >= 0 && e?.getAttribute(attr) !== null ? v : fallback;
};

interface Placed { grid: string[][]; /** Text of each cell once, in reading order. */ origins: string[] }

/** Cells placed by hp:cellAddr; spanned slots repeat the cell text (like the HTML table normaliser).
 *  The grid is as large as the cells present, clipped to the declared rowCnt/colCnt. */
function placeTable(tbl: XmlEl, ctx: Ctx): Placed {
  const grid: string[][] = [];
  const origins: string[] = [];
  const wide: Array<{ row: number; rows: number }> = [];
  // The rows there are, where the file declares fewer.
  const colLimit = Math.min(num(tbl, "colCnt", 0) || MAX_COLS, MAX_COLS);
  const rows = childElements(tbl).filter((c) => local(c) === "tr");
  const rowLimit = Math.min(Math.max(num(tbl, "rowCnt", 0) || MAX_ROWS, rows.length), MAX_ROWS);
  rows.forEach((tr, rowIndex) => {
    let nextCol = 0;
    for (const tc of childElements(tr).filter((c) => local(c) === "tc")) {
      const kids = childElements(tc);
      const addr = kids.find((c) => local(c) === "cellAddr");
      const span = kids.find((c) => local(c) === "cellSpan");
      const row = num(addr, "rowAddr", rowIndex);
      const col = num(addr, "colAddr", nextCol);
      const colSpan = Math.max(1, num(span, "colSpan", 1));
      const rowSpan = Math.max(1, num(span, "rowSpan", 1));
      nextCol = col + colSpan;
      const text = cellText(tc, ctx);
      origins.push(text);
      if (row >= MAX_ROWS || col >= MAX_COLS) ctx.cut++;
      if (col === 0 && colSpan > 1 && colSpan >= colLimit) wide.push({ row, rows: rowSpan });
      for (let r = row; r < Math.min(row + rowSpan, rowLimit); r++) {
        for (let c = col; c < Math.min(col + colSpan, colLimit); c++) (grid[r] ??= [])[c] = text;
      }
    }
  });
  const width = Math.max(0, ...grid.map((r) => r?.length ?? 0));
  // A cell as wide as the table (a title, a boxed text) is said once: beside nothing else, its repeats tell nothing.
  for (const { row, rows: n } of wide) if (width > 1) for (let r = row; r < Math.min(row + n, grid.length); r++) if (grid[r]!.length === width) grid[r]!.fill("", 1);
  return { grid: Array.from({ length: grid.length }, (_, r) => Array.from({ length: width }, (_, c) => grid[r]?.[c] ?? "")), origins };
}

function blocksOf(root: XmlEl, out: string[], ctx: Ctx): void {
  for (const c of childElements(root)) {
    if (local(c) === "p") {
      const { text, tables } = inline(c, ctx);
      const line = paragraphText(text);
      if (line) out.push(line);
      for (const tbl of tables) {
        const { grid } = placeTable(tbl, ctx);
        const table = markdownTable(grid);
        if (table !== "") out.push(table);
      }
    } else blocksOf(c, out, ctx);
  }
}

export function hwpxToMarkdown(bytes: Uint8Array): Converted {
  const files = readZip(bytes, (n) => SECTION.test(n) || n === HEADER);
  const names = Object.keys(files).filter((n) => SECTION.test(n)).sort((a, b) => Number(SECTION.exec(a)![1]) - Number(SECTION.exec(b)![1]));
  if (names.length === 0) throw new SonbalError("bad_request", "the HWPX file has no Contents/section*.xml");
  const blocks: string[] = [];
  const ctx: Ctx = { extras: [], raised: raisedShapes(files[HEADER]), cut: 0 };
  for (const n of names) {
    const root = parseXml(files[n]!).documentElement;
    if (root) blocksOf(root, blocks, ctx);
  }
  return { markdown: [...blocks, ...ctx.extras].join("\n\n"), notes: ctx.cut > 0 ? [`${ctx.cut} cells of tables beyond ${MAX_ROWS} rows or ${MAX_COLS} columns are not shown (save_original keeps the file)`] : [] };
}
