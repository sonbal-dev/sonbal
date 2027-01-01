// ODT (OpenDocument text, zipped XML): what stands in content.xml. Korean ministries attach it beside HWPX and PDF since the end of 2026.
import { SonbalError } from "../../core/types.js";
import { joinRaised } from "./hwpx.js";
import { markdownTable } from "./table.js";
import { childElements, local, parseXml, readZip, type XmlEl } from "./zip.js";
import type { Converted } from "./index.js";

const MAX_ROWS = 20_000, MAX_COLS = 200;
/** Remarks beside the text, and what was deleted while changes were tracked: not the document's text. */
const LEFT_OUT = new Set(["annotation", "annotation-end", "tracked-changes", "title", "desc", "forms", "sequence-decls", "variable-decls", "user-field-decls"]);

interface Ctx { /** Names of the styles whose letters stand raised or lowered. */ raised: Set<string>; /** Footnotes, after the body. */ notes: string[]; cut: number; images: number }

const squash = (s: string): string => s.replace(/[ \t\r\u00a0]+/g, " ").trim();
/** An attribute by its name without the prefix. */
const attr = (e: XmlEl, name: string): string | undefined => (Array.from(e.attributes) as Array<{ name: string; value: string }>).find((a) => a.name.slice(a.name.indexOf(":") + 1) === name)?.value;
const count = (e: XmlEl, name: string): number => { const n = Number(attr(e, name)); return Number.isInteger(n) && n > 0 ? n : 1; };

/** The text of a paragraph; tables and boxes standing in it are returned apart. */
function inline(p: XmlEl, ctx: Ctx): { text: string; boxes: XmlEl[] } {
  let text = "", wasRaised = false;
  const boxes: XmlEl[] = [];
  const visit = (e: XmlEl, raised = false): void => {
    for (const n of Array.from(e.childNodes) as Array<{ nodeType: number; data?: string } & Partial<XmlEl>>) {
      if (n.nodeType === 3) {
        const t = (n.data ?? "").replace(/\s+/g, " ");
        if (t !== "") { text = joinRaised(text, t, raised !== wasRaised); wasRaised = raised; }
        continue;
      }
      if (n.nodeType !== 1) continue;
      const c = n as XmlEl, name = local(c);
      if (name === "s") text += " ";
      else if (name === "tab") text += " ";
      else if (name === "line-break") text += "\n";
      else if (name === "table" || name === "text-box") boxes.push(c);
      else if (name === "image") ctx.images++;
      else if (name === "note") {
        const body = childElements(c).find((x) => local(x) === "note-body"), mark = childElements(c).find((x) => local(x) === "note-citation")?.textContent?.trim() ?? "";
        text += mark === "" ? "" : `[${mark}]`;
        if (body !== undefined) ctx.notes.push(`${mark === "" ? "" : `[${mark}] `}${flat(body, ctx)}`);
      } else if (!LEFT_OUT.has(name)) visit(c, name === "span" ? raised || ctx.raised.has(attr(c, "style-name") ?? "") : raised);
    }
  };
  visit(p);
  return { text, boxes };
}

/** Styles like text-position "super 58%" or "33% 58%"; "0% 100%" is the ordinary line. */
function raisedStyles(root: XmlEl): Set<string> {
  const out = new Set<string>();
  for (const part of childElements(root)) if (local(part) === "automatic-styles") for (const s of childElements(part)) {
    const position = childElements(s).map((x) => attr(x, "text-position")).find((x) => x !== undefined);
    if (position !== undefined && !/^0%/.test(position)) out.add(attr(s, "name") ?? "");
  }
  return out;
}

/** All text below an element on one line: a cell, a note. */
function flat(root: XmlEl, ctx: Ctx): string {
  const out: string[] = [];
  const visit = (e: XmlEl): void => {
    for (const c of childElements(e)) {
      const name = local(c);
      if (name === "p" || name === "h") {
        const { text, boxes } = inline(c, ctx);
        out.push(squash(text.replace(/\n/g, " ")));
        for (const b of boxes) out.push(local(b) === "table" ? grid(b, ctx).cells.filter((x) => x !== "").join(" / ") : flat(b, ctx));
      } else if (name === "table") out.push(grid(c, ctx).cells.filter((x) => x !== "").join(" / "));
      else if (!LEFT_OUT.has(name)) visit(c);
    }
  };
  visit(root);
  return out.filter((x) => x !== "").join(" ");
}

/** The rows of a table, a merged cell's text in every place it covers (as the HTML and HWPX tables have it). */
function grid(table: XmlEl, ctx: Ctx): { rows: string[][]; cells: string[] } {
  const rows: string[][] = [], cells: string[] = [], whole: number[] = [];
  // Counted, not rows.length: a cell merged downwards has begun the rows below it already.
  let next = 0;
  const visit = (e: XmlEl): void => {
    for (const c of childElements(e)) {
      const name = local(c);
      if (name !== "table-row") { if (name !== "table") visit(c); continue; }
      const at = next++, line = (rows[at] ??= []);
      let col = 0;
      for (const tc of childElements(c)) {
        const kind = local(tc);
        if (kind !== "table-cell" && kind !== "covered-table-cell") continue;
        // Empty cells to the edge of the sheet are written as one repeated a thousand times.
        const times = Math.min(count(tc, "number-columns-repeated"), MAX_COLS);
        if (kind === "covered-table-cell") { col += times; continue; }
        const text = flat(tc, ctx), across = count(tc, "number-columns-spanned"), down = count(tc, "number-rows-spanned");
        for (let k = 0; k < times; k++) {
          cells.push(text);
          if (text !== "" && col >= MAX_COLS) ctx.cut++;
          if (text !== "") for (let r = at; r < Math.min(at + down, MAX_ROWS); r++) for (let x = col; x < Math.min(col + across, MAX_COLS); x++) (rows[r] ??= [])[x] = text;
          if (col === 0 && across > 1 && down === 1) whole[at] = across;
          col++;   // the cells it covers are written after it
        }
      }
      const again = line.some((x) => (x ?? "") !== "") ? count(c, "number-rows-repeated") - 1 : 0;
      for (let k = 0; k < again && next < MAX_ROWS; k++) rows[next++] = [...line];
    }
  };
  visit(table);
  const width = Math.max(0, ...Array.from(rows, (r) => r?.length ?? 0));
  // A cell as wide as the table is said once.
  whole.forEach((across, r) => { if (across >= width) rows[r] = [rows[r]![0] ?? ""]; });
  return { rows: Array.from(rows, (r) => r ?? []).map((r) => Array.from({ length: width }, (_, c) => r[c] ?? "")), cells };
}

function blocksOf(root: XmlEl, out: string[], ctx: Ctx): void {
  for (const c of childElements(root)) {
    const name = local(c);
    if (name === "p" || name === "h") {
      const { text, boxes } = inline(c, ctx), lines = text.split("\n").map(squash).filter((l) => l !== "");
      if (lines.length > 0) out.push(name === "h" ? `${"#".repeat(Math.min(count(c, "outline-level"), 6))} ${lines.join(" ")}` : lines.join("  \n"));
      for (const b of boxes) if (local(b) === "table") blocksOf({ childNodes: [b], children: [b] } as unknown as XmlEl, out, ctx); else blocksOf(b, out, ctx);
    } else if (name === "table") {
      const t = markdownTable(grid(c, ctx).rows);
      if (t !== "") out.push(t);
    } else if (name === "list") {
      const items = listOf(c, 0, ctx);
      if (items.length > 0) out.push(items.join("\n"));
    } else if (!LEFT_OUT.has(name)) blocksOf(c, out, ctx);
  }
}

function listOf(list: XmlEl, depth: number, ctx: Ctx): string[] {
  const out: string[] = [];
  for (const item of childElements(list)) {
    let first = true;
    for (const c of childElements(item)) {
      if (local(c) === "list") { out.push(...listOf(c, depth + 1, ctx)); continue; }
      const text = local(c) === "p" || local(c) === "h" ? flat({ childNodes: [c], children: [c] } as unknown as XmlEl, ctx) : flat(c, ctx);
      if (text === "") continue;
      out.push(`${"  ".repeat(depth)}${first ? "- " : "  "}${text}`);
      first = false;
    }
  }
  return out;
}

export function odtToMarkdown(bytes: Uint8Array): Converted {
  const content = readZip(bytes, (n) => n === "content.xml")["content.xml"];
  if (content === undefined) throw new SonbalError("bad_request", "the ODT file has no content.xml (a file locked with a password has none that can be read)");
  const root = parseXml(content).documentElement;
  const body = root && childElements(root).find((e) => local(e) === "body");
  if (!body) throw new SonbalError("bad_request", "the ODT file is not readable: it may be locked with a password");
  const ctx: Ctx = { raised: raisedStyles(root), notes: [], cut: 0, images: 0 }, blocks: string[] = [];
  blocksOf(body, blocks, ctx);
  const notes: string[] = [];
  if (ctx.images > 0) notes.push(`${ctx.images} embedded image${ctx.images === 1 ? "" : "s"} not included`);
  if (ctx.cut > 0) notes.push(`${ctx.cut} cells of tables beyond ${MAX_COLS} columns are not shown (save_original keeps the file)`);
  return { markdown: [...blocks, ...ctx.notes].join("\n\n"), notes };
}
