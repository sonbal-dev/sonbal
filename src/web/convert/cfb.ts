// The container of Office files before 2007 (.xls, .doc, .ppt): sectors in chains, a directory of named streams.
import { SonbalError } from "../../core/types.js";

const END = 0xfffffffa;   // this and above mark the end of a chain, free sectors and the tables' own sectors
const broken = (): SonbalError => new SonbalError("bad_request", "the old Office file is damaged or cut short");

export interface CfbEntry { name: string; start: number; size: number }
export interface Cfb { entries: CfbEntry[]; read(e: CfbEntry): Uint8Array }

export const isCfb = (b: Uint8Array): boolean => [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1].every((x, i) => b[i] === x);

export function openCfb(bytes: Uint8Array): Cfb {
  if (!isCfb(bytes) || bytes.length < 512) throw broken();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (at: number): number => { if (at + 4 > bytes.length) throw broken(); return view.getUint32(at, true); };
  const shift = view.getUint16(30, true);
  if (shift !== 9 && shift !== 12) throw broken();
  const size = 1 << shift, cutoff = u32(56), most = Math.ceil(bytes.length / size) + 1;
  const at = (sector: number): number => (sector + 1) * size;
  // Where the table of sectors stands: 109 places in the header, the rest in sectors of their own.
  const tables: number[] = [];
  for (let i = 0; i < 109; i++) { const s = u32(76 + 4 * i); if (s < END) tables.push(s); }
  for (let s = u32(68), n = 0; s < END && n < most; n++) {
    for (let i = 0; i < size / 4 - 1; i++) { const t = u32(at(s) + 4 * i); if (t < END) tables.push(t); }
    s = u32(at(s) + size - 4);
  }
  const next = (s: number): number => { const t = tables[Math.floor(s / (size / 4))]; if (t === undefined) throw broken(); return u32(at(t) + 4 * (s % (size / 4))); };
  const chain = (start: number, wanted = Infinity): Uint8Array => {
    const parts: Uint8Array[] = [];
    let got = 0;
    for (let s = start, n = 0; s < END && got < wanted; n++, s = next(s)) {
      if (n > most) throw broken();   // a chain that runs in a circle
      const part = bytes.subarray(at(s), at(s) + size);
      parts.push(part);
      got += part.length;
      if (part.length < size) break;
    }
    const out = new Uint8Array(got);
    let to = 0;
    for (const p of parts) { out.set(p, to); to += p.length; }
    return out.subarray(0, Math.min(got, wanted));
  };
  const directory = chain(u32(48)), d = new DataView(directory.buffer, directory.byteOffset, directory.byteLength);
  const entries: CfbEntry[] = [];
  for (let i = 0; i + 128 <= directory.length; i += 128) {
    const length = d.getUint16(i + 64, true), kind = directory[i + 66];
    if (kind !== 2 || length < 2 || length > 64) continue;
    entries.push({ name: new TextDecoder("utf-16le").decode(directory.subarray(i, i + length - 2)), start: d.getUint32(i + 116, true), size: d.getUint32(i + 120, true) });
  }
  return {
    entries,
    read(e) {
      // Shorter streams stand in a file of small sectors; no program writes a workbook that short.
      if (e.size < cutoff) throw broken();
      const out = chain(e.start, e.size);
      if (out.length < e.size) throw broken();   // a download that broke off
      return out;
    },
  };
}

/** The stream that holds an old Excel workbook, when the file is one (a Word file may hold a workbook inside it: that is no workbook). */
export function workbookStream(file: Cfb): CfbEntry | undefined {
  if (file.entries.some((e) => e.name === "WordDocument" || e.name === "PowerPoint Document")) return undefined;
  return file.entries.find((e) => e.name === "Workbook") ?? file.entries.find((e) => e.name === "Book");
}
