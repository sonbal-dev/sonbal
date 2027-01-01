// Old Excel files (.xls): the records of the workbook stream inside the old Office container.
import { describe, expect, it } from "vitest";
import { sniff } from "../../src/web/sniff.js";
import { xlsToMarkdown } from "../../src/web/convert/xls.js";

const u16 = (...n: number[]): number[] => n.flatMap((v) => [v & 255, (v >> 8) & 255]);
const u32 = (v: number): number[] => u16(v & 0xffff, (v >>> 16) & 0xffff);
const f64 = (v: number): number[] => [...new Uint8Array(new Float64Array([v]).buffer)];
const latin = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const wide = (s: string): number[] => [...s].flatMap((c) => u16(c.charCodeAt(0)));
const rec = (type: number, ...data: number[]): number[] => [...u16(type, data.length), ...data];

/** The container: 512-byte sectors, the table in sector 0, the directory in sector 1, the stream after them. */
function cfb(stream: number[], name = "Workbook"): Uint8Array {
  const body = [...stream, ...Array<number>(Math.max(0, 4096 - stream.length)).fill(0)], sectors = Math.ceil(body.length / 512);
  const head = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...Array<number>(16).fill(0), ...u16(0x3e, 3, 0xfffe, 9, 6), ...Array<number>(10).fill(0), ...u32(1), ...u32(1), ...u32(0), ...u32(4096), ...u32(0xfffffffe), ...u32(0), ...u32(0xfffffffe), ...u32(0), ...u32(0), ...Array<number>(108 * 4).fill(255)];
  const table = [0xfffffffd, 0xfffffffe, ...Array.from({ length: sectors }, (_, i) => (i === sectors - 1 ? 0xfffffffe : i + 3))].flatMap(u32);
  const entry = (n: string, kind: number, start: number, size: number): number[] => [...wide(n), ...Array<number>(64 - 2 * n.length).fill(0), ...u16(2 * n.length + 2), kind, 1, ...Array<number>(48).fill(0), ...u32(start), ...u32(size), ...u32(0)];
  const directory = [...entry("Root Entry", 5, 0xfffffffe, 0), ...entry(name, 2, 2, body.length)];
  const pad = (b: number[], n: number, fill: number): number[] => [...b, ...Array<number>(n - b.length).fill(fill)];
  return Uint8Array.from([...head, ...pad(table, 512, 255), ...pad(directory, 512, 0), ...pad(body, sectors * 512, 0)]);
}

function book(version: number, globals: number[], sheets: Array<[head: (at: number) => number[], cells: number[]]>): number[] {
  const bof = (type: number): number[] => rec(0x809, ...u16(version, type), ...Array<number>(12).fill(0)), eof = rec(0x0a);
  const heads = (ats: number[]): number[] => [...bof(5), ...globals, ...sheets.flatMap(([h], i) => h(ats[i]!)), ...eof];
  let at = heads(sheets.map(() => 0)).length;
  const bodies = sheets.map(([, c]) => [...bof(0x10), ...c, ...eof]), ats = bodies.map((b) => { const mine = at; at += b.length; return mine; });
  return [...heads(ats), ...bodies.flat()];
}

describe("xlsToMarkdown", () => {
  const name = (n: string) => (at: number): number[] => rec(0x85, ...u32(at), 0, 0, n.length, 1, ...wide(n));
  it("reads shared text cut between records, numbers, dates, percentages, formulas and merged cells", () => {
    const sst = [...rec(0xfc, ...u32(3), ...u32(3), ...u16(2), 0, ...latin("Oi"), ...u16(4), 1, ...wide("날짜")), ...rec(0x3c, 0, ...latin("AB"), ...u16(3), 8, ...u16(1), ...latin("Avg"), ...u16(0, 0))];
    const globals = [...rec(0x41e, ...u16(164, 10), 0, ...latin("yyyy-mm-dd")), ...rec(0xe0, ...u16(0, 0)), ...rec(0xe0, ...u16(0, 164)), ...rec(0xe0, ...u16(0, 10)), ...sst];
    const cell = (type: number, row: number, col: number, xf: number, ...v: number[]): number[] => rec(type, ...u16(row, col, xf), ...v);
    const cells = [
      ...cell(0xfd, 0, 0, 0, ...u32(1)), ...cell(0xfd, 0, 1, 0, ...u32(0)), ...cell(0xfd, 0, 3, 0, ...u32(2)),
      ...cell(0x203, 1, 0, 1, ...f64(46385)), ...rec(0xbd, ...u16(1, 1), ...u16(0), ...u32((-1234 << 2) | 3), ...u16(2), ...u32((5 << 2) | 2), ...u16(2)), ...cell(0x06, 1, 3, 0, ...f64(1.5), ...Array<number>(8).fill(0)),
      ...cell(0x06, 2, 0, 0, 0, 0, 0, 0, 0, 0, 255, 255, ...Array<number>(8).fill(0)), ...rec(0x207, ...u16(2), 0, ...latin("ok")), ...cell(0x205, 2, 1, 0, 42, 1), ...cell(0x205, 2, 3, 0, 1, 0),
      ...rec(0xe5, ...u16(1, 0, 0, 1, 2)),
    ];
    const bytes = cfb(book(0x600, globals, [[name("자료"), cells]]));
    expect(sniff({ bytes, contentType: "application/octet-stream", url: "https://a.test/x" })).toMatchObject({ format: "xls" });
    expect(xlsToMarkdown(bytes)).toEqual({ notes: [], markdown: "## 자료\n\n| 날짜AB | Oi | Oi | Avg |\n| --- | --- | --- | --- |\n| 2026-12-29 | -12.34 | 500% | 1.5 |\n| ok | #N/A |  | TRUE |" });
  });
  it("reads the Korean text of Excel 95 by the file's own character set", () => {
    const cells = rec(0x204, ...u16(0, 0, 0, 4), 0xb0, 0xf8, 0xb0, 0xed);
    expect(xlsToMarkdown(cfb(book(0x500, rec(0x42, ...u16(949)), [[(at) => rec(0x85, ...u32(at), 0, 0, 2, 0xb0, 0xf8), cells]]), "Book")).markdown).toBe("## 공\n\n| 공고 |\n| --- |");
  });
  it("tells a locked file and a damaged one, and leaves other old Office files alone", () => {
    expect(() => xlsToMarkdown(cfb(book(0x600, rec(0x2f, 1, 0), [])))).toThrow(/password/);
    const bytes = cfb(book(0x600, [], [[name("A"), []]]));
    expect(() => xlsToMarkdown(bytes.slice(0, 2000))).toThrow(/damaged or cut short/);
    expect(sniff({ bytes: cfb([1], "WordDocument"), contentType: "application/msword", url: "https://a.test/x.doc" }).format).toBe("binary");
  });
});
