// XLSX reader: sheet names from the workbook, strings from sharedStrings, number formats from styles,
// cells of each sheet as a table. Sheets are cut after MAX_ROWS rows and MAX_CELLS cells before any DOM is built.
// Sheet XML is scanned with a regex, never parsed whole into a DOM, so a sheet is not held to the per-entry cap: a sheet
// up to SHEET_WHOLE_BYTES is inflated whole (exact row count, merged cells), a bigger one only as far as its first rows.
import { SonbalError } from "../../core/types.js";
import { markdownTable } from "./table.js";
import { centralDirectory, childElements, inflateHead, local, MAX_INFLATED_BYTES, parseXml, xmlAttr, readZip, type CentralEntry, type XmlEl } from "./zip.js";
import type { Converted } from "./index.js";

/**
 * Rows of a sheet that are shown: the answer comes in parts, so a long table can be read to its end. MAX_CELLS holds wide sheets;
 * this lets a daily series of forty years (oldest first) reach today.
 */
export const MAX_ROWS = 30_000;
/** Cells shown of a workbook in all; a sheet that comes after they are used up still shows its first MIN_ROWS rows. */
export const MAX_CELLS = 200_000;
export const MIN_ROWS = 200;
/** With more rows than this in one sheet the sheets are named with their rows: the next one starts far down. */
export const LONG_ROWS = 200;
export const MAX_COLS = 500;
const MB = 1048576;
/** A sheet whose XML is up to this size is inflated whole. */
const SHEET_WHOLE_BYTES = 8 * MB;
/** Of a bigger sheet, at most this much XML is inflated (its first rows); the rest is never inflated. */
const SHEET_HEAD_BYTES = 8 * MB;
/** Inflated whole and parsed into a DOM: these keep the per-entry cap. */
const META = new Set(["xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/sharedStrings.xml", "xl/styles.xml"]);
const thousands = (n: number): string => n.toLocaleString("en-US");

export type Kind = "date" | "datetime" | "datetimesec" | "time" | "timesec" | "percent" | "plain";

const BUILTIN_DATE = new Set([14, 15, 16, 17, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
const BUILTIN_TIME = new Set([18, 20]);
const BUILTIN_TIME_SEC = new Set([19, 21, 45, 46, 47]); // 45 is mm:ss

export function kindOfBuiltin(id: number): Kind {
  if (id === 22) return "datetime";
  if (BUILTIN_DATE.has(id)) return "date";
  if (BUILTIN_TIME.has(id)) return "time";
  if (BUILTIN_TIME_SEC.has(id)) return "timesec";
  if (id === 9 || id === 10) return "percent";
  return "plain";
}

export function kindOfCode(code: string): Kind {
  // Elapsed-time brackets ([h], [mm], [ss]) keep their letter; other [colour]/[locale] sections, quoted text
  // and escaped characters never carry date tokens.
  // AM/PM and A/P are the 12-hour markers (shown as 24-hour time here); their letters are no date tokens.
  const bare = code.replace(/\[(h+|m+|s+)\]/gi, "$1").replace(/"[^"]*"/g, "").replace(/\[[^\]]*\]/g, "").replace(/\\./g, "").replace(/_./g, "")
    .replace(/AM\/PM|A\/P/gi, "");
  const first = bare.split(";")[0]!;
  // An "m" next to hours or seconds means minutes, not months.
  const months = first.replace(/h+[^a-z]*m+/gi, (t) => t.replace(/m+/gi, "")).replace(/m+([^a-z]*s)/gi, "$1");
  const date = /[yd]/i.test(first) || /m/i.test(months);
  const time = /[hs]/i.test(first);
  const sec = /s/i.test(first);
  if (date && time) return sec ? "datetimesec" : "datetime";
  if (date) return "date";
  if (time) return sec ? "timesec" : "time";
  return first.includes("%") ? "percent" : "plain";
}

const pad = (n: number) => String(n).padStart(2, "0");

/** An Excel serial date as ISO text; the 1900 system keeps Excel's phantom 1900-02-29. */
function formatDate(serial: number, kind: Kind, date1904: boolean): string {
  const withSeconds = kind === "timesec" || kind === "datetimesec";
  const unit = withSeconds ? 86400 : 1440;
  const total = Math.round(serial * unit);
  const days = kind === "date" ? Math.floor(serial + 1e-9) : Math.floor(total / unit);
  const rest = total - Math.floor(total / unit) * unit; // minutes or seconds into the day
  let datePart: string;
  if (!date1904 && days === 60) datePart = "1900-02-29";
  else {
    const base = date1904 ? Date.UTC(1904, 0, 1) : days < 60 ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30);
    const d = new Date(base + days * 86400000);
    datePart = `${String(d.getUTCFullYear()).padStart(4, "0")}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  }
  const mins = withSeconds ? Math.floor(rest / 60) : rest;
  const timePart = `${pad(Math.floor(mins / 60))}:${pad(mins % 60)}${withSeconds ? ":" + pad(rest % 60) : ""}`;
  return kind === "time" || kind === "timesec" ? timePart : kind === "date" ? datePart : `${datePart} ${timePart}`;
}

const trimFloat = (v: number) => String(Number(v.toPrecision(15)));

export function formatNumber(raw: string, kind: Kind, date1904: boolean): string {
  const v = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(v)) return raw;
  if (kind !== "percent" && kind !== "plain") return formatDate(v, kind, date1904);
  if (kind === "percent") return `${trimFloat(v * 100)}%`;
  return trimFloat(v);
}

const texts = (e: XmlEl): string => {
  let out = "";
  for (const c of childElements(e)) {
    const name = local(c);
    if (name === "rPh") continue; // phonetic guide
    out += name === "t" ? (c.textContent ?? "") : texts(c);
  }
  return out;
};

function columnIndex(ref: string): number {
  let n = 0;
  for (const ch of ref) {
    const code = ch.charCodeAt(0);
    if (code < 65 || code > 90) break;
    n = n * 26 + (code - 64);
  }
  return n - 1;
}

const ROW = /<(?:[\w.-]+:)?row\b[^>]*?(?:\/>|>[\s\S]*?<\/(?:[\w.-]+:)?row>)/g;
const HAS_VALUE = /<(?:[\w.-]+:)?(?:v|is)[\s>]/;
const MERGE = /<(?:[\w.-]+:)?mergeCell\b[^>]*?\bref="([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?"/g;

const DIMENSION = /<(?:[\w.-]+:)?dimension\b[^>]*?\bref="[A-Z]+(\d+)(?::[A-Z]+(\d+))?"/;
const CELL = /<(?:[\w.-]+:)?c[\s>]/g;
const SHEET_DATA = /<(?:[\w.-]+:)?sheetData[\s>/]/;

/** The first MAX_ROWS non-empty rows as XML text plus the count of non-empty rows, scanned without a DOM. */
function scanRows(xml: string): { rows: string[]; total: number } {
  const rows: string[] = [];
  let total = 0;
  for (const m of xml.matchAll(ROW)) {
    if (!HAS_VALUE.test(m[0])) continue;
    total++;
    if (rows.length < MAX_ROWS) rows.push(m[0]);
  }
  return { rows, total };
}

interface SheetRows {
  rows: string[];
  /** Non-empty rows in the whole sheet, when it was read to its end. */
  total?: number;
  /** The whole XML (for merged cells), when it was inflated whole. */
  xml?: string;
  /** Set when only the start of the sheet was read. */
  head?: { dimensionRows?: number; declaredBytes: number; capped: boolean };
  /** Inflated bytes, counted toward the workbook's budget. */
  used: number;
}

/** One sheet's rows: whole when small enough and within the budget, else the head only (throws bad_request when neither works). */
function readSheet(bytes: Uint8Array, path: string, entry: CentralEntry, budget: number): SheetRows {
  const declared = entry.size === 0xffffffff ? Infinity : entry.size;
  if (declared <= SHEET_WHOLE_BYTES && declared <= budget) {
    const data = readZip(bytes, (n) => n === path, { total: budget })[path] ?? new Uint8Array();   // size and CRC checked
    const xml = new TextDecoder().decode(data);
    return { ...scanRows(xml), xml, used: data.length };
  }
  const cap = Math.min(SHEET_HEAD_BYTES, budget);
  if (cap <= 0) throw new SonbalError("bad_request", `the workbook expands beyond ${MAX_INFLATED_BYTES / MB} MB`);
  const decoder = new TextDecoder();
  const re = new RegExp(ROW.source, "g");
  const rows: string[] = [];
  let total = 0;
  let text = "";
  let used = 0;
  let dimensionRows: number | undefined;
  let lookForDimension = true;
  const { ended } = inflateHead(bytes, path, entry, cap, (chunk) => {
    used += chunk.length;
    text += decoder.decode(chunk, { stream: true });
    if (lookForDimension) {
      const d = DIMENSION.exec(text);
      if (d) { dimensionRows = d[2] ? Number(d[2]) - Number(d[1]) + 1 : Number(d[1]); lookForDimension = false; }
      else if (SHEET_DATA.test(text)) lookForDimension = false;   // the dimension comes before the data, or not at all
    }
    if (lookForDimension) return false;
    // Complete rows only; a row cut by the chunk's end waits for the next chunk. Read text is dropped as it goes.
    let from = 0;
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      from = re.lastIndex;
      if (!HAS_VALUE.test(m[0])) continue;
      total++;
      rows.push(m[0]);
      if (rows.length >= MAX_ROWS) return true;
    }
    text = text.slice(from);
    return false;
  });
  if (ended) return { rows, total, used };   // the whole sheet fit after all
  return { rows, head: { ...(dimensionRows !== undefined ? { dimensionRows } : {}), declaredBytes: declared, capped: rows.length < MAX_ROWS }, used };
}

/** The note of a sheet read by its head only. */
function headNote(name: string, s: SheetRows): string {
  const h = s.head!;
  const size = Number.isFinite(h.declaredBytes) ? `${Math.round(h.declaredBytes / MB)} MB of XML` : "XML";
  const read = h.capped ? `only the first ${SHEET_HEAD_BYTES / MB} MB of its ${size} was read` : `only the start of its ${size} was read`;
  const about = h.dimensionRows !== undefined ? `about ${thousands(h.dimensionRows)} rows in total (from the sheet's dimension), ` : "";
  return `${name}: ${about}first ${s.rows.length} rows shown; ${read}${about ? "" : ", so the number of rows is not known"} (save_original keeps the whole file)`;
}

interface Styles { kinds: Kind[] }

function readStyles(xml: Uint8Array | undefined): Styles {
  if (!xml) return { kinds: [] };
  const doc = parseXml(xml).documentElement;
  if (!doc) return { kinds: [] };
  const custom = new Map<number, string>();
  const kinds: Kind[] = [];
  for (const part of childElements(doc)) {
    if (local(part) === "numFmts") {
      for (const f of childElements(part)) custom.set(Number(f.getAttribute("numFmtId")), f.getAttribute("formatCode") ?? "");
    } else if (local(part) === "cellXfs") {
      for (const xf of childElements(part)) {
        const id = Number(xf.getAttribute("numFmtId") ?? 0);
        kinds.push(custom.has(id) ? kindOfCode(custom.get(id)!) : kindOfBuiltin(id));
      }
    }
  }
  return { kinds };
}

function resolveTarget(target: string): string {
  return target.startsWith("/") ? target.slice(1) : `xl/${target}`;
}

export function xlsxToMarkdown(bytes: Uint8Array): Converted {
  // The parts parsed into a DOM are inflated whole, under the per-entry and total caps; sheets come one by one below,
  // from what is left of the total.
  const files = readZip(bytes, (n) => META.has(n));
  if (!files["xl/workbook.xml"]) throw new SonbalError("bad_request", "the XLSX file has no xl/workbook.xml");
  const directory = centralDirectory(bytes);
  let budget = MAX_INFLATED_BYTES - Object.values(files).reduce((n, f) => n + f.length, 0);
  const workbook = parseXml(files["xl/workbook.xml"]).documentElement!;

  const rels = new Map<string, { target: string; type: string }>();
  if (files["xl/_rels/workbook.xml.rels"]) {
    for (const r of childElements(parseXml(files["xl/_rels/workbook.xml.rels"]).documentElement!)) {
      rels.set(r.getAttribute("Id") ?? "", { target: r.getAttribute("Target") ?? "", type: r.getAttribute("Type") ?? "" });
    }
  }
  const shared: string[] = files["xl/sharedStrings.xml"]
    ? childElements(parseXml(files["xl/sharedStrings.xml"]).documentElement!).filter((e) => local(e) === "si").map(texts)
    : [];
  const { kinds } = readStyles(files["xl/styles.xml"]);
  const pr = childElements(workbook).find((e) => local(e) === "workbookPr");
  const date1904 = ["1", "true"].includes(pr?.getAttribute("date1904") ?? "");

  const out: string[] = [];
  const notes: string[] = [];
  const charts: string[] = [];
  const shown: Array<[name: string, rows: number]> = [];
  let cellsLeft = MAX_CELLS;
  const sheetList = childElements(workbook).find((e) => local(e) === "sheets");
  childElements(sheetList ?? workbook).filter((e) => local(e) === "sheet").forEach((s, i) => {
    const name = xmlAttr(s, "name") ?? `Sheet${i + 1}`;
    const rid = s.getAttribute("r:id") ?? "";
    const rel = rels.get(rid);
    if (rel && (/chartsheet|dialogsheet|macrosheet/i.test(rel.type) || /chartsheets\//.test(rel.target))) {
      charts.push(name);
      return;
    }
    const state = s.getAttribute("state");
    if (state === "hidden" || state === "veryHidden") notes.push(`${name}: hidden sheet`);
    const path = rel ? resolveTarget(rel.target) : `xl/worksheets/sheet${i + 1}.xml`;
    const entry = directory.get(path);
    if (!entry) { notes.push(`${name}: sheet data not found`); return; }
    let sheet: SheetRows;
    try {
      sheet = readSheet(bytes, path, entry, budget);
    } catch (e) {
      // One sheet that cannot be read does not cost the others.
      if (!(e instanceof SonbalError)) throw e;
      notes.push(`${name}: not read (${e.message})`);
      out.push(`## ${name}`);
      return;
    }
    budget -= sheet.used;
    const { total, xml } = sheet;
    let fit = 0;
    for (; fit < sheet.rows.length; fit++) {
      const n = sheet.rows[fit]!.match(CELL)?.length ?? 0;
      if (n > cellsLeft && fit >= MIN_ROWS) break;
      cellsLeft = Math.max(0, cellsLeft - n);
    }
    const rowXml = sheet.rows = sheet.rows.slice(0, fit);
    shown.push([name, fit]);
    const doc = parseXml(`<sheet>${rowXml.join("")}</sheet>`).documentElement!;
    const grid: string[][] = [];
    let colsCut = false;
    for (const row of childElements(doc)) {
      const cells: string[] = [];
      let next = 0;
      for (const c of childElements(row).filter((e) => local(e) === "c")) {
        const ref = c.getAttribute("r");
        const col = ref ? columnIndex(ref) : next;
        next = col + 1;
        if (col >= MAX_COLS) { colsCut = true; continue; }
        const type = c.getAttribute("t");
        const v = childElements(c).find((e) => local(e) === "v")?.textContent ?? "";
        let value: string;
        if (type === "s") value = shared[Number(v)] ?? "";
        else if (type === "inlineStr") { const is = childElements(c).find((e) => local(e) === "is"); value = is ? texts(is) : ""; }
        else if (type === "b") value = v === "1" ? "TRUE" : v === "" ? "" : "FALSE";
        else if (type === "str" || type === "e") value = v;
        else value = formatNumber(v, kinds[Number(c.getAttribute("s") ?? 0)] ?? "plain", date1904);
        while (cells.length < col) cells.push("");
        cells[col] = value;
      }
      grid.push(cells);
    }

    // Merged cells repeat the top-left text (same convention as the HTML table normaliser). They follow the sheet's
    // data, so a sheet read by its head keeps them as they are.
    const rowNumbers = childElements(doc).map((row, k) => Number(row.getAttribute("r") ?? k + 1));
    for (const m of xml?.matchAll(MERGE) ?? []) {
      const [, c1, r1, c2, r2] = m;
      if (!c2 || !r2) continue;
      const first = rowNumbers.indexOf(Number(r1));
      if (first < 0) continue;
      const text = grid[first]?.[columnIndex(c1!)] ?? "";
      if (text === "") continue;
      rowNumbers.forEach((rn, k) => {
        if (rn < Number(r1) || rn > Number(r2)) return;
        for (let c = columnIndex(c1!); c <= Math.min(columnIndex(c2), MAX_COLS - 1); c++) {
          const row = (grid[k] ??= []);
          while (row.length < c) row.push("");
          if ((row[c] ?? "") === "") row[c] = text;
        }
      });
    }

    if (colsCut) notes.push(`${name}: columns beyond ${MAX_COLS} not shown`);
    if (sheet.head) notes.push(headNote(name, sheet));
    else if (total !== undefined && total > fit) notes.push(`${name}: ${total} rows in total, first ${fit} shown (save_original keeps the whole file)`);
    const table = markdownTable(grid);
    out.push(`## ${name}${table !== "" ? `\n\n${table}` : ""}`);
  });
  if (charts.length > 0) notes.push(`${charts.length === 1 ? "chart sheet" : `${charts.length} chart sheets`} skipped: ${charts.join(", ")}`);
  if (shown.length > 1 && shown.some(([, n]) => n > LONG_ROWS)) notes.push(`sheets, in this order: ${shown.map(([name, n]) => `${name} (${n} row${n === 1 ? "" : "s"})`).join(", ")}`);
  return { markdown: out.join("\n\n"), notes };
}

/** Of one sheet read whole (xlsxSheet), at most this much XML is inflated. */
const SHEET_FULL_BYTES = 96 * MB;

/**
 * One sheet in full, as a grid of display strings (dates YYYY-MM-DD, numbers as written): the first sheet whose name
 * `pick` accepts. For connector code that needs every row of a big workbook, which the Markdown reader cuts.
 * Throws bad_request when no sheet matches (the names are in the message) or the sheet is too big.
 */
export function xlsxSheet(bytes: Uint8Array, pick: (name: string) => boolean): { name: string; names: string[]; rows: string[][] } {
  const files = readZip(bytes, (n) => META.has(n));
  if (!files["xl/workbook.xml"]) throw new SonbalError("bad_request", "the XLSX file has no xl/workbook.xml");
  const directory = centralDirectory(bytes);
  const workbook = parseXml(files["xl/workbook.xml"]).documentElement!;
  const rels = new Map<string, string>();
  if (files["xl/_rels/workbook.xml.rels"]) {
    for (const r of childElements(parseXml(files["xl/_rels/workbook.xml.rels"]).documentElement!)) rels.set(r.getAttribute("Id") ?? "", r.getAttribute("Target") ?? "");
  }
  const shared: string[] = files["xl/sharedStrings.xml"]
    ? childElements(parseXml(files["xl/sharedStrings.xml"]).documentElement!).filter((e) => local(e) === "si").map(texts)
    : [];
  const { kinds } = readStyles(files["xl/styles.xml"]);
  const pr = childElements(workbook).find((e) => local(e) === "workbookPr");
  const date1904 = ["1", "true"].includes(pr?.getAttribute("date1904") ?? "");
  const sheetList = childElements(workbook).find((e) => local(e) === "sheets");
  const sheets = childElements(sheetList ?? workbook).filter((e) => local(e) === "sheet").map((s, i) => ({
    name: xmlAttr(s, "name") ?? `Sheet${i + 1}`,
    path: rels.has(s.getAttribute("r:id") ?? "") ? resolveTarget(rels.get(s.getAttribute("r:id") ?? "")!) : `xl/worksheets/sheet${i + 1}.xml`,
  }));
  const names = sheets.map((s) => s.name);
  const sheet = sheets.find((s) => pick(s.name));
  if (!sheet) throw new SonbalError("bad_request", `no sheet matches; the sheets are: ${names.join(", ")}`);
  const entry = directory.get(sheet.path);
  if (!entry) throw new SonbalError("bad_request", `${sheet.name}: sheet data not found`);
  const decoder = new TextDecoder();
  const re = new RegExp(ROW.source, "g");
  const rowXml: string[] = [];
  let text = "";
  const { ended } = inflateHead(bytes, sheet.path, entry, SHEET_FULL_BYTES, (chunk) => {
    text += decoder.decode(chunk, { stream: true });
    let from = 0;
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) { from = re.lastIndex; if (HAS_VALUE.test(m[0])) rowXml.push(m[0]); }
    text = text.slice(from);
    return false;
  });
  if (!ended) throw new SonbalError("bad_request", `${sheet.name}: the sheet is larger than ${SHEET_FULL_BYTES / MB} MB of XML`);
  const rows = rowXml.map((xml) => {
    const row = parseXml(xml).documentElement!;
    const cells: string[] = [];
    let next = 0;
    for (const c of childElements(row).filter((e) => local(e) === "c")) {
      const ref = c.getAttribute("r");
      const col = ref ? columnIndex(ref) : next;
      next = col + 1;
      const type = c.getAttribute("t");
      const v = childElements(c).find((e) => local(e) === "v")?.textContent ?? "";
      let value: string;
      if (type === "s") value = shared[Number(v)] ?? "";
      else if (type === "inlineStr") { const is = childElements(c).find((e) => local(e) === "is"); value = is ? texts(is) : ""; }
      else if (type === "b") value = v === "1" ? "TRUE" : v === "" ? "" : "FALSE";
      else if (type === "str" || type === "e") value = v;
      else value = formatNumber(v, kinds[Number(c.getAttribute("s") ?? 0)] ?? "plain", date1904);
      while (cells.length < col) cells.push("");
      cells[col] = value;
    }
    return cells;
  });
  return { name: sheet.name, names, rows };
}
