// XLS (Excel 97-2003 and Excel 5/95): the records of the workbook stream, as the same tables xlsx.ts makes. Offices still give
// their long series only this way (US Energy Information Administration, New York Fed, Shiller's data, Korean statistics files).
import { SonbalError } from "../../core/types.js";
import { openCfb, workbookStream } from "./cfb.js";
import { markdownTable } from "./table.js";
import { formatNumber, kindOfBuiltin, kindOfCode, LONG_ROWS, MAX_CELLS, MAX_COLS, MAX_ROWS, MIN_ROWS, type Kind } from "./xlsx.js";
import type { Converted } from "./index.js";

const BOF = 0x809, EOF = 0x0a, CONTINUE = 0x3c, BOUNDSHEET = 0x85, SST = 0xfc, FORMAT = 0x41e, XF = 0xe0, DATE_MODE = 0x22, CODEPAGE = 0x42, FILEPASS = 0x2f;
const NUMBER = 0x203, RK = 0x27e, MULRK = 0xbd, LABEL_SST = 0xfd, LABEL = 0x204, RSTRING = 0xd6, BOOL_ERR = 0x205, FORMULA = 0x06, STRING = 0x207, MERGED = 0xe5;
const ERRORS: Record<number, string> = { 0: "#NULL!", 7: "#DIV/0!", 15: "#VALUE!", 23: "#REF!", 29: "#NAME?", 36: "#NUM!", 42: "#N/A" };
const CHARSETS: Record<number, string> = { 949: "euc-kr", 932: "shift_jis", 936: "gbk", 950: "big5", 10000: "macintosh" };

interface Rec { type: number; at: number; end: number }

/** Text of a record that may go on in the CONTINUE records after it: each part of a cut text begins with its own width byte. */
class Reader {
  private part = 0;
  private pos: number;
  constructor(private readonly b: Uint8Array, private readonly parts: Rec[], from: number) { this.pos = from; }
  private room(): number { return (this.parts[this.part]?.end ?? 0) - this.pos; }
  private turn(): void { this.part++; const p = this.parts[this.part]; if (p === undefined) throw new RangeError("end of record"); this.pos = p.at; }
  byte(): number { while (this.room() <= 0) this.turn(); return this.b[this.pos++]!; }
  u16(): number { return this.byte() + this.byte() * 256; }
  u32(): number { return this.u16() + this.u16() * 65536; }
  skip(n: number): void { for (let left = n; left > 0; ) { while (this.room() <= 0) this.turn(); const k = Math.min(left, this.room()); this.pos += k; left -= k; } }
  chars(count: number, flags: number): string {
    let wide = (flags & 1) !== 0, out = "";
    for (let left = count; left > 0; ) {
      if (this.room() <= 0) { this.turn(); wide = (this.byte() & 1) !== 0; }
      const width = wide ? 2 : 1, k = Math.min(left, Math.floor(this.room() / width));
      if (k === 0) throw new RangeError("cut character");
      const raw = this.b.subarray(this.pos, this.pos + k * width);
      out += wide ? new TextDecoder("utf-16le", { ignoreBOM: true }).decode(raw) : String.fromCharCode(...raw);
      this.pos += k * width;
      left -= k;
    }
    return out;
  }
  /** Unicode text of Excel 97 and later: its flags, the counts of what follows it, the letters. */
  text(count: number): string {
    const flags = this.byte(), runs = flags & 8 ? this.u16() : 0, extra = flags & 4 ? this.u32() : 0, out = this.chars(count, flags);
    if (runs + extra > 0) this.skip(4 * runs + extra);
    return out;
  }
}

/** A number packed into 30 bits. */
function rk(v: number): number {
  let n: number;
  if (v & 2) n = v >> 2;
  else { const d = new DataView(new ArrayBuffer(8)); d.setUint32(4, (v & 0xfffffffc) >>> 0, true); n = d.getFloat64(0, true); }
  return v & 1 ? n / 100 : n;
}

export function xlsToMarkdown(bytes: Uint8Array): Converted {
  const file = openCfb(bytes), stream = workbookStream(file);
  if (stream === undefined) throw new SonbalError("bad_request", "the old Office file holds no Excel workbook");
  const b = file.read(stream), view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const u16 = (at: number): number => view.getUint16(at, true);
  const record = (at: number): Rec | undefined => (at + 4 > b.length ? undefined : { type: u16(at), at: at + 4, end: Math.min(at + 4 + u16(at + 2), b.length) });
  const withRest = (r: Rec): Rec[] => { const out = [r]; for (let c = record(r.end); c?.type === CONTINUE; c = record(c.end)) out.push(c); return out; };

  const first = record(0);
  if (first === undefined || first.type !== BOF) throw new SonbalError("bad_request", "the .xls file is older than Excel 5, or damaged");
  const modern = u16(first.at) >= 0x600;
  let charset = "windows-1252", date1904 = false;
  const bytesText = (at: number, n: number): string => new TextDecoder(charset).decode(b.subarray(at, at + n));
  const sheets: Array<{ name: string; at: number; hidden: boolean; type: number }> = [], shared: string[] = [], custom = new Map<number, string>(), formats: number[] = [];
  for (let r = record(first.end); r !== undefined && r.type !== EOF; r = record(r.end)) {
    if (r.type === FILEPASS) throw new SonbalError("bad_request", "the .xls file is locked with a password");
    if (r.type === CODEPAGE) { const page = u16(r.at); charset = CHARSETS[page] ?? (page >= 1250 && page <= 1258 ? `windows-${page}` : charset); }
    else if (r.type === DATE_MODE) date1904 = u16(r.at) === 1;
    else if (r.type === BOUNDSHEET) sheets.push({ at: view.getUint32(r.at, true), hidden: (b[r.at + 4]! & 3) !== 0, type: b[r.at + 5]!, name: modern ? new Reader(b, [r], r.at + 7).text(b[r.at + 6]!) : bytesText(r.at + 7, b[r.at + 6]!) });
    else if (r.type === FORMAT) custom.set(u16(r.at), modern ? new Reader(b, [r], r.at + 4).text(u16(r.at + 2)) : bytesText(r.at + 3, b[r.at + 2]!));
    else if (r.type === XF) formats.push(u16(r.at + 2));
    else if (r.type === SST) {
      const all = new Reader(b, withRest(r), r.at + 4), n = all.u32();
      try { for (let i = 0; i < n; i++) shared.push(all.text(all.u16())); } catch (e) { if (!(e instanceof RangeError)) throw e; }
    }
  }
  const kinds: Kind[] = formats.map((id) => (custom.has(id) ? kindOfCode(custom.get(id)!) : kindOfBuiltin(id)));

  const out: string[] = [], notes: string[] = [], charts: string[] = [], shown: Array<[string, number]> = [];
  let cellsLeft = MAX_CELLS;
  for (const s of sheets) {
    if (s.type !== 0) { if (s.type === 2) charts.push(s.name); continue; }
    if (s.hidden) notes.push(`${s.name}: hidden sheet`);
    const rows = new Map<number, string[]>(), merged: Array<[number, number, number, number]> = [];
    let colsCut = false, pending: { row: number; col: number } | undefined;
    const put = (row: number, col: number, value: string): void => {
      if (value === "") return;
      if (col >= MAX_COLS) { colsCut = true; return; }
      const line = rows.get(row) ?? [];
      while (line.length < col) line.push("");
      line[col] = value;
      rows.set(row, line);
    };
    const number = (v: number, xf: number): string => formatNumber(String(v), kinds[xf] ?? "plain", date1904);
    const coded = (v: number, isError: boolean): string => (isError ? ERRORS[v] ?? "#ERR" : v === 1 ? "TRUE" : "FALSE");
    let depth = 0;
    for (let r = record(s.at); r !== undefined; r = record(r.end)) {
      // A chart standing in the sheet is a book of its own between its BOF and EOF.
      if (r.type === BOF) { depth++; continue; }
      if (r.type === EOF) { if (--depth <= 0) break; continue; }
      if (depth !== 1) continue;
      if (r.type === MERGED) { for (let i = 0; i < u16(r.at); i++) { const p = r.at + 2 + 8 * i; if (p + 8 <= r.end) merged.push([u16(p), u16(p + 2), u16(p + 4), u16(p + 6)]); } continue; }
      if (r.type === STRING) { if (pending) put(pending.row, pending.col, modern ? new Reader(b, withRest(r), r.at + 2).text(u16(r.at)) : bytesText(r.at + 2, u16(r.at))); pending = undefined; continue; }
      if (r.end - r.at < 6 || ![NUMBER, RK, MULRK, LABEL_SST, LABEL, RSTRING, BOOL_ERR, FORMULA].includes(r.type)) continue;
      const row = u16(r.at), col = u16(r.at + 2), xf = u16(r.at + 4);
      if (r.type === NUMBER) put(row, col, number(view.getFloat64(r.at + 6, true), xf));
      else if (r.type === RK) put(row, col, number(rk(view.getInt32(r.at + 6, true)), xf));
      else if (r.type === MULRK) for (let i = 0, p = r.at + 4; p + 6 <= r.end - 2; i++, p += 6) put(row, col + i, number(rk(view.getInt32(p + 2, true)), u16(p)));
      else if (r.type === LABEL_SST) put(row, col, shared[view.getUint32(r.at + 6, true)] ?? "");
      else if (r.type === LABEL || r.type === RSTRING) put(row, col, modern ? new Reader(b, withRest(r), r.at + 8).text(u16(r.at + 6)) : bytesText(r.at + 8, u16(r.at + 6)));
      else if (r.type === BOOL_ERR) put(row, col, coded(b[r.at + 6]!, b[r.at + 7] === 1));
      else if (u16(r.at + 12) !== 0xffff) put(row, col, number(view.getFloat64(r.at + 6, true), xf));
      else if (b[r.at + 6] === 0) pending = { row, col };   // its text comes in the STRING record after it
      else if (b[r.at + 6] === 1 || b[r.at + 6] === 2) put(row, col, coded(b[r.at + 8]!, b[r.at + 6] === 2));
    }
    // Merged cells repeat the top-left text, as in the XLSX and HTML tables.
    for (const [r1, r2, c1, c2] of merged) {
      const text = rows.get(r1)?.[c1] ?? "";
      if (text !== "") for (const [n, line] of rows) if (n >= r1 && n <= r2) for (let c = c1; c <= Math.min(c2, MAX_COLS - 1); c++) if ((line[c] ?? "") === "") put(n, c, text);
    }
    const all = [...rows].sort((x, y) => x[0] - y[0]).map(([, line]) => line);
    let fit = 0;
    for (; fit < Math.min(all.length, MAX_ROWS); fit++) {
      if (all[fit]!.length > cellsLeft && fit >= MIN_ROWS) break;
      cellsLeft = Math.max(0, cellsLeft - all[fit]!.length);
    }
    shown.push([s.name, fit]);
    if (colsCut) notes.push(`${s.name}: columns beyond ${MAX_COLS} not shown`);
    if (all.length > fit) notes.push(`${s.name}: ${all.length} rows in total, first ${fit} shown (save_original keeps the whole file)`);
    const table = markdownTable(all.slice(0, fit));
    out.push(`## ${s.name}${table === "" ? "" : `\n\n${table}`}`);
  }
  if (charts.length > 0) notes.push(`${charts.length === 1 ? "chart sheet" : `${charts.length} chart sheets`} skipped: ${charts.join(", ")}`);
  if (shown.length > 1 && shown.some(([, n]) => n > LONG_ROWS)) notes.push(`sheets, in this order: ${shown.map(([n, k]) => `${n} (${k} rows)`).join(", ")}`);
  return { markdown: out.join("\n\n"), notes };
}
