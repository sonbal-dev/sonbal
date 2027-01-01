// PPTX (PowerPoint, zipped XML): the slides in their order, each with its title, texts, tables, the numbers behind its
// charts, the words of its diagrams and the speaker's notes.
import { SonbalError } from "../../core/types.js";
import { joinRaised } from "./hwpx.js";
import { markdownTable } from "./table.js";
import { childElements, local, parseXml, readZip, xmlAttr, type XmlEl } from "./zip.js";
import type { Converted } from "./index.js";

const MAX_ROWS = 5_000, MAX_COLS = 200;
/** Placeholders that repeat on every slide: its number, the date, the footer. */
const REPEATED = new Set(["sldNum", "dt", "ftr", "hdr", "sldImg"]);

type Files = Record<string, Uint8Array>;
type Rels = Map<string, { target: string; type: string }>;
interface Slide { title?: string; blocks: string[]; images: number; unread: number }

const squash = (s: string): string => s.replace(/[ \t\r\u00a0]+/g, " ").trim();
const child = (e: XmlEl | undefined, name: string): XmlEl | undefined => e && childElements(e).find((c) => local(c) === name);
/** The first element of that name anywhere below, in document order. */
function find(e: XmlEl | undefined, name: string): XmlEl | undefined {
  for (const c of e ? childElements(e) : []) { const f = local(c) === name ? c : find(c, name); if (f) return f; }
  return undefined;
}
function all(e: XmlEl | undefined, name: string, out: XmlEl[] = []): XmlEl[] {
  for (const c of e ? childElements(e) : []) { if (local(c) === name) out.push(c); else all(c, name, out); }
  return out;
}
const rootOf = (files: Files, name: string): XmlEl | undefined => files[name] === undefined ? undefined : parseXml(files[name]).documentElement ?? undefined;

/** A target is written relative to the part that names it, or from the root with a leading slash. */
function resolvePath(from: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const out = from.split("/").slice(0, -1);
  for (const p of target.split("/")) if (p === "..") out.pop(); else if (p !== ".") out.push(p);
  return out.join("/");
}
function relsOf(files: Files, part: string): Rels {
  const at = part.lastIndexOf("/"), root = rootOf(files, `${part.slice(0, at)}/_rels${part.slice(at)}.rels`), out: Rels = new Map();
  for (const r of root ? childElements(root) : []) out.set(xmlAttr(r, "Id") ?? "", { target: resolvePath(part, xmlAttr(r, "Target") ?? ""), type: (xmlAttr(r, "Type") ?? "").replace(/^.*\//, "") });
  return out;
}

/** One paragraph; a line broken by hand keeps its break. */
function paragraph(p: XmlEl): string {
  let text = "", wasRaised = false;
  for (const r of childElements(p)) {
    if (local(r) === "br") { text += "\n"; continue; }
    if (local(r) !== "r" && local(r) !== "fld") continue;
    const t = (child(r, "t")?.textContent ?? "").replace(/[\v\n]/g, " "), raised = Number(xmlAttr(child(r, "rPr") ?? r, "baseline") ?? 0) !== 0;
    if (t !== "") { text = joinRaised(text, t, raised !== wasRaised); wasRaised = raised; }
  }
  return text;
}
const lines = (body: XmlEl | undefined): string[] => all(body, "p").map((p) => squash(paragraph(p).replace(/\n/g, " "))).filter((t) => t !== "");

function textBlock(body: XmlEl, listed: boolean): string {
  const items = all(body, "p").map((p) => ({ p, text: paragraph(p).split("\n").map(squash).filter((l) => l !== "") })).filter((x) => x.text.length > 0);
  const out: string[] = [], levelOf = (p: XmlEl): number => { const pr = child(p, "pPr"); return Number((pr && xmlAttr(pr, "lvl")) ?? 0); };
  // A list may begin at a deeper level than the first.
  const top = Math.min(...items.map((x) => levelOf(x.p)));
  let wasItem = false;
  for (const { p, text } of items) {
    const pr = child(p, "pPr"), level = levelOf(p), marked = child(pr, "buChar") ?? child(pr, "buAutoNum") ?? child(pr, "buBlip");
    const item = child(pr, "buNone") === undefined && (marked !== undefined || level > 0 || (listed && items.length > 1));
    out.push(`${out.length === 0 ? "" : item && wasItem ? "\n" : "\n\n"}${item ? `${"  ".repeat(level - top)}- ${text.join(" ")}` : text.join("  \n")}`);
    wasItem = item;
  }
  return out.join("");
}

/** A merged cell's text stands in every place it covers, as in the other documents' tables. */
function table(tbl: XmlEl): string {
  const rows: string[][] = [];
  childElements(tbl).filter((r) => local(r) === "tr").slice(0, MAX_ROWS).forEach((tr, r) => {
    rows[r] ??= [];
    childElements(tr).filter((c) => local(c) === "tc").slice(0, MAX_COLS).forEach((tc, c) => {
      if (xmlAttr(tc, "hMerge") === "1" || xmlAttr(tc, "vMerge") === "1") return;
      const text = lines(child(tc, "txBody")).join(" "), across = Number(xmlAttr(tc, "gridSpan") ?? 1), down = Number(xmlAttr(tc, "rowSpan") ?? 1);
      for (let y = r; y < Math.min(r + down, MAX_ROWS); y++) for (let x = c; x < Math.min(c + across, MAX_COLS); x++) (rows[y] ??= [])[x] = text;
    });
  });
  const width = Math.max(0, ...rows.map((r) => r.length));
  return markdownTable(rows.map((r) => Array.from({ length: width }, (_, i) => r[i] ?? "")));
}

/** A value of a chart as its axis shows it: a share as percent, a day by its date, and no digits of floating point. */
function shown(raw: string, format: string): string {
  const n = Number(raw), plain = format.replace(/"[^"]*"|\\.|\[[^\]]*\]/g, "");
  if (raw === "" || !Number.isFinite(n)) return raw;
  if (plain.includes("%")) return `${Number((n * 100).toPrecision(12))}%`;
  if (/[yd]/i.test(plain) && n > 0 && n < 2_958_466) return new Date(Math.round((n - 25_569) * 86_400_000)).toISOString().slice(0, 10);
  return String(Number(n.toPrecision(12)));
}

/** The values a chart was drawn from: PowerPoint keeps them in the chart beside the workbook they came from. */
function chart(root: XmlEl): string {
  const points = (e: XmlEl | undefined): Map<number, string> => {
    const numbers = find(e, "numCache") ?? find(e, "numLit"), format = child(numbers, "formatCode")?.textContent ?? "";
    return new Map(all(e, "pt").map((p) => { const v = squash(child(p, "v")?.textContent ?? ""); return [Number(xmlAttr(p, "idx") ?? 0), numbers ? shown(v, xmlAttr(p, "formatCode") ?? format) : v]; }));
  };
  const title = lines(child(child(root, "chart"), "title")).join(" ");
  const names: string[] = [], columns: Array<Map<number, string>> = [];
  let first = new Map<number, string>();
  for (const s of all(child(child(root, "chart"), "plotArea"), "ser")) {
    const values = points(child(s, "val") ?? child(s, "yVal")), over = points(child(s, "cat") ?? child(s, "xVal"));
    if (values.size === 0) continue;
    if (over.size > first.size) first = over;
    names.push([...points(child(s, "tx")).values()].join(" ") || `series ${names.length + 1}`);
    columns.push(values);
  }
  const at = [...new Set([...first.keys(), ...columns.flatMap((c) => [...c.keys()])])].sort((a, b) => a - b).slice(0, MAX_ROWS);
  const body = columns.length === 0 ? "" : markdownTable([["chart", ...names], ...at.map((i) => [first.get(i) ?? String(i + 1), ...columns.map((c) => c.get(i) ?? "")])]);
  return [title === "" ? "" : `Chart: ${title}`, body].filter((x) => x !== "").join("\n\n");
}

function shapes(tree: XmlEl, slide: Slide, files: Files, rels: Rels): void {
  const part = (e: XmlEl | undefined, name: string): XmlEl | undefined => { const id = e && xmlAttr(e, name); return id ? rootOf(files, rels.get(id)?.target ?? "") : undefined; };
  for (const s of childElements(tree)) {
    const kind = local(s);
    if (kind === "grpSp") shapes(s, slide, files, rels);
    // The same thing for newer and for older programs: one of them is read.
    else if (kind === "AlternateContent") {
      const before = slide.blocks.length, choice = child(s, "Choice"), fallback = child(s, "Fallback");
      if (choice) shapes(choice, slide, files, rels);
      if (slide.blocks.length === before && fallback) shapes(fallback, slide, files, rels);
    } else if (kind === "pic") slide.images++;
    else if (kind === "sp") {
      const ph = find(child(s, "nvSpPr"), "ph"), type = ph && (xmlAttr(ph, "type") ?? "body"), body = child(s, "txBody");
      if (body === undefined || (type !== undefined && REPEATED.has(type))) continue;
      if ((type === "title" || type === "ctrTitle") && slide.title === undefined) { slide.title = lines(body).join(" ") || undefined; continue; }
      const text = textBlock(body, type === "body" || type === "obj");
      if (text !== "") slide.blocks.push(text);
    } else if (kind === "graphicFrame") {
      const data = find(s, "graphicData"), tbl = child(data, "tbl"), ref = child(data, "chart"), dgm = child(data, "relIds");
      const drawn = part(ref, "r:id"), points = part(dgm, "r:dm");
      const text = tbl ? table(tbl) : drawn ? chart(drawn) : points ? all(child(points, "ptLst"), "pt").map((p) => lines(child(p, "t")).join(" ")).filter((t) => t !== "").map((t) => `- ${t}`).join("\n") : "";
      if (text !== "") slide.blocks.push(text); else if (!tbl) slide.unread++;
    }
  }
}

export function pptxToMarkdown(bytes: Uint8Array): Converted {
  const files = readZip(bytes, (n) => /^ppt\/(?:_rels\/)?presentation\.xml(?:\.rels)?$|^ppt\/(?:slides|notesSlides)\/(?:_rels\/)?[^/]+\.(?:xml|rels)$|^ppt\/charts\/chart[^/]*\.xml$|^ppt\/diagrams\/data[^/]*\.xml$/.test(n));
  const root = rootOf(files, "ppt/presentation.xml");
  if (!root) throw new SonbalError("bad_request", "the PPTX file has no ppt/presentation.xml: it is damaged");
  const order = relsOf(files, "ppt/presentation.xml"), out: string[] = [];
  let images = 0, unread = 0, count = 0;
  for (const id of all(child(root, "sldIdLst"), "sldId")) {
    const name = order.get(xmlAttr(id, "r:id") ?? "")?.target ?? "", doc = rootOf(files, name);
    count++;
    if (!doc) continue;
    const rels = relsOf(files, name), slide: Slide = { blocks: [], images: 0, unread: 0 }, tree = find(doc, "spTree");
    if (tree) shapes(tree, slide, files, rels);
    images += slide.images; unread += slide.unread;
    const notes = [...rels.values()].find((r) => r.type === "notesSlide");
    const said = notes ? all(find(rootOf(files, notes.target), "spTree"), "sp").filter((s) => { const ph = find(child(s, "nvSpPr"), "ph"); return ph !== undefined && (xmlAttr(ph, "type") ?? "body") === "body"; }).flatMap((s) => lines(child(s, "txBody"))) : [];
    out.push([`## Slide ${count}${slide.title === undefined ? "" : `: ${slide.title}`}${xmlAttr(doc, "show") === "0" ? " (hidden in the show)" : ""}`, ...(slide.blocks.length === 0 && slide.images > 0 ? [`(${slide.images} picture${slide.images === 1 ? "" : "s"}, no other text)`] : []), ...slide.blocks, ...(said.length > 0 ? [`Speaker notes: ${said.join("  \n")}`] : [])].join("\n\n"));
  }
  const notes: string[] = [];
  if (images > 0) notes.push(`${images} picture${images === 1 ? "" : "s"} on the slides not included: words and numbers inside them are not in this text (save_original keeps the file)`);
  if (unread > 0) notes.push(`${unread} embedded object${unread === 1 ? "" : "s"} (a film, a sheet, a newer kind of chart) not read`);
  return { markdown: out.join("\n\n"), notes, pages: count };
}
