import { htmlToMarkdown } from "../../src/web/convert/html.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { CONVERT_BUSY_ADVICE, convert } from "../../src/web/convert/index.js";
import { GARBLED_NOTE, garbledText, pdfToMarkdown } from "../../src/web/convert/pdf.js";
import { hwpxToMarkdown } from "../../src/web/convert/hwpx.js";
import { odtToMarkdown } from "../../src/web/convert/odt.js";
import { docxToMarkdown } from "../../src/web/convert/docx.js";
import { pptxToMarkdown } from "../../src/web/convert/pptx.js";
import { xlsxToMarkdown } from "../../src/web/convert/xlsx.js";
import { sniff } from "../../src/web/sniff.js";
import { markdownTable } from "../../src/web/convert/table.js";
import { readZip } from "../../src/web/convert/zip.js";
import { SonbalError } from "../../src/core/types.js";
import { tmpDir } from "../helpers/tmp-dir.js";

/** A hand-built PDF; a page with `null` text has no text content (like a scan). */
function buildPdf(pages: (string | null)[]): Uint8Array {
  const objects: string[] = ["<< /Type /Catalog /Pages 2 0 R >>"];
  const kids = pages.map((_, i) => `${3 + i * 2} 0 R`).join(" ");
  objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  const fontId = 3 + pages.length * 2;
  pages.forEach((text, i) => {
    const contentId = 4 + i * 2;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`);
    const stream = text === null ? "0.5 g 72 72 200 200 re f" : `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, "latin1"));
}

const unzipFiles = (b: Uint8Array): Record<string, Uint8Array> => unzipSync(b);
const zip = (files: Record<string, string>) => zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])));

describe("markdownTable", () => {
  it("builds a pipe table, escaping pipes and collapsing newlines", () => {
    expect(markdownTable([["a|b", "c"], ["1\n2", ""]])).toBe("| a\\|b | c |\n| --- | --- |\n| 1 2 |  |");
  });
  it("leaves out rows and columns with nothing in them, and a table of nothing", () => {
    expect(markdownTable([["", "Year", "", "GDP"], ["", " ", ""], ["", "2026", "", ""]])).toBe("| Year | GDP |\n| --- | --- |\n| 2026 |  |");
    expect(markdownTable([["", " "], [""]])).toBe("");
  });
});

describe("garbled PDF text", () => {
  const pua = (n: number) => String.fromCharCode(...Array.from({ length: n }, (_, i) => 0xe000 + (i % 200)));
  it("notes text that is mostly replacement or private-use characters, and advises when it is all garbage", () => {
    expect(garbledText(["Plain readable text in a PDF.", "보고서 본문입니다."])).toEqual({ notes: [], next_steps: [] });
    const some = garbledText([`Title ${pua(40)} 2026`, `${"�".repeat(20)} ok`]);
    expect(some.notes).toEqual([GARBLED_NOTE]);
    expect(some.next_steps).toEqual([]);
    const all = garbledText([pua(500), `${"�".repeat(30)} 1`]);
    expect(all.notes).toEqual([GARBLED_NOTE]);
    expect(all.next_steps).toEqual(['The text cannot be read: call again with save_original: "name" to keep the PDF and open it in a PDF viewer, or find the same document in another format (say so).']);
    expect(garbledText(["", "   "])).toEqual({ notes: [], next_steps: [] });
  });
});

describe("pdfToMarkdown", () => {
  it("returns the pages in order, separated by rules", async () => {
    const r = await pdfToMarkdown(buildPdf(["First page text", "Second page text"]));
    expect(r.pages).toBe(2);
    expect(r.markdown).toBe("First page text\n\n---\n\nSecond page text");
  });

  it("notes a PDF without text", async () => {
    const r = await pdfToMarkdown(buildPdf([null, null, null]));
    expect(r.markdown).toBe("");
    expect(r.pages).toBe(3);
    expect(r.notes).toContain("this PDF has no text (it may be a scan); 3 pages");
  });
});

const HWPX_SECTION = `<?xml version="1.0" encoding="UTF-8"?>
<hs:sec xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section" xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph">
  <hp:p><hp:run><hp:t>첫 번째 문단</hp:t></hp:run></hp:p>
  <hp:p><hp:run><hp:tbl rowCnt="2" colCnt="2">
    <hp:tr><hp:tc><hp:subList><hp:p><hp:run><hp:t>이름</hp:t></hp:run></hp:p></hp:subList></hp:tc><hp:tc><hp:subList><hp:p><hp:run><hp:t>값</hp:t></hp:run></hp:p></hp:subList></hp:tc></hp:tr>
    <hp:tr><hp:tc><hp:subList><hp:p><hp:run><hp:t>가</hp:t></hp:run></hp:p></hp:subList></hp:tc><hp:tc><hp:subList><hp:p><hp:run><hp:t>1</hp:t></hp:run></hp:p></hp:subList></hp:tc></hp:tr>
  </hp:tbl></hp:run></hp:p>
  <hp:p><hp:run><hp:t>두 번째 </hp:t><hp:t>문단</hp:t></hp:run></hp:p>
</hs:sec>`;

describe("hwpxToMarkdown", () => {
  it("reads paragraphs and one table in order, across sections", () => {
    const section1 = `<hs:sec xmlns:hs="a" xmlns:hp="b"><hp:p><hp:run><hp:t>다음 구역</hp:t></hp:run></hp:p></hs:sec>`;
    const r = hwpxToMarkdown(zip({ "Contents/section1.xml": section1, "Contents/section0.xml": HWPX_SECTION, "mimetype": "application/hwp+zip" }));
    expect(r.markdown).toBe("첫 번째 문단\n\n| 이름 | 값 |\n| --- | --- |\n| 가 | 1 |\n\n두 번째 문단\n\n다음 구역");
  });

  it("rejects a zip without sections", () => {
    expect(() => hwpxToMarkdown(zip({ "mimetype": "x" }))).toThrow(SonbalError);
  });
});

const W = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"`;
const DOCX = () => zip({
  "[Content_Types].xml": `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>`,
  "_rels/.rels": `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
  "word/_rels/document.xml.rels": `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/></Relationships>`,
  "word/styles.xml": `<?xml version="1.0"?><w:styles ${W}><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>`,
  "word/numbering.xml": `<?xml version="1.0"?><w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`,
  "word/document.xml": `<?xml version="1.0"?><w:document ${W}><w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quarterly report</w:t></w:r></w:p>
    <w:p><w:r><w:t>Intro paragraph.</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>First item</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Second item</w:t></w:r></w:p>
  </w:body></w:document>`,
});

describe("docxToMarkdown", () => {
  it("keeps the heading and the list", async () => {
    const r = await docxToMarkdown(DOCX());
    expect(r.markdown).toContain("# Quarterly report");
    expect(r.markdown).toContain("Intro paragraph.");
    expect(r.markdown).toMatch(/^[-*]\s+First item$/m);
    expect(r.markdown).toMatch(/^[-*]\s+Second item$/m);
    expect(r.title).toBe("Quarterly report");
  });
});

const sheet = (rows: string) => `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`;
const workbook = (names: string[]) => ({
  "xl/workbook.xml": `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((n, i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`,
  "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="x" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`,
});

describe("xlsxToMarkdown", () => {
  it("reads shared strings, numbers, booleans and two sheets", () => {
    const bytes = zip({
      ...workbook(["Prices", "Notes"]),
      "xl/sharedStrings.xml": `<sst xmlns="x"><si><t>Item</t></si><si><t>Price</t></si><si><r><t>Ap</t></r><r><t>ple</t></r></si></sst>`,
      "xl/worksheets/sheet1.xml": sheet(`<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>3.5</v></c></row>`),
      "xl/worksheets/sheet2.xml": sheet(`<row r="1"><c r="A1" t="inlineStr"><is><t>done</t></is></c><c r="C1" t="b"><v>1</v></c></row>`),
    });
    const r = xlsxToMarkdown(bytes);
    expect(r.markdown).toBe("## Prices\n\n| Item | Price |\n| --- | --- |\n| Apple | 3.5 |\n\n## Notes\n\n| done | TRUE |\n| --- | --- |");
    expect(r.notes).toEqual([]);
  });

  it("shows 30,000 rows of a sheet and says how many there are; each sheet's rows are named when a long one comes first", () => {
    const rows = Array.from({ length: 30200 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>${i + 1}</v></c></row>`).join("");
    const one = `<row r="1"><c r="A1"><v>7</v></c></row>`;
    const r = xlsxToMarkdown(zip({ ...workbook(["Big", "Next"]), "xl/worksheets/sheet1.xml": sheet(rows), "xl/worksheets/sheet2.xml": sheet(one) }));
    expect(r.markdown.split("\n").filter((l) => /^\| \d+ \|$/.test(l)).length).toBe(30001); // row 1 is the header
    expect(r.markdown).toContain("| 30000 |");
    expect(r.markdown).not.toContain("| 30001 |");
    expect(r.notes).toContain("Big: 30200 rows in total, first 30000 shown (save_original keeps the whole file)");
    expect(r.notes).toContain("sheets, in this order: Big (30000 rows), Next (1 row)");
  });

  it("a wide workbook stops at 200,000 cells, but no sheet at less than 200 rows", () => {
    const letters = Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i)), cols = [...letters, ...letters.map((l) => `A${l}`)];
    const rows = Array.from({ length: 4500 }, (_, i) => `<row r="${i + 1}">${cols.map((c) => `<c r="${c}${i + 1}"><v>1</v></c>`).join("")}</row>`).join("");
    const r = xlsxToMarkdown(zip({ ...workbook(["Wide", "More"]), "xl/worksheets/sheet1.xml": sheet(rows), "xl/worksheets/sheet2.xml": sheet(rows) }));
    expect(r.notes).toContain("Wide: 4500 rows in total, first 3846 shown (save_original keeps the whole file)");
    expect(r.notes).toContain("More: 4500 rows in total, first 200 shown (save_original keeps the whole file)");
  });

  it("reads the head of a sheet whose XML is about 40 MB: the first 30,000 rows, the total from its dimension; other sheets go on", () => {
    const n = 450_000;
    const rows: string[] = [];
    for (let i = 1; i <= n; i++) rows.push(`<row r="${i}" spans="1:2"><c r="A${i}"><v>${i}</v></c><c r="B${i}" t="inlineStr"><is><t>row text</t></is></c></row>`);
    const big = sheet(rows.join("")).replace("<sheetData>", `<dimension ref="A1:B${n}"/><sheetData>`);
    expect(big.length).toBeGreaterThan(40_000_000);
    const bytes = zipSync({
      ...Object.fromEntries(Object.entries(workbook(["Huge", "Small"])).map(([k, v]) => [k, strToU8(v)])),
      "xl/worksheets/sheet1.xml": strToU8(big),
      "xl/worksheets/sheet2.xml": strToU8(sheet(`<row r="1"><c r="A1" t="inlineStr"><is><t>small sheet</t></is></c></row>`)),
    }, { level: 1 });
    const r = xlsxToMarkdown(bytes);
    const shown = r.markdown.split("\n").filter((l) => /^\| \d+ \| row text \|$/.test(l));
    expect(shown).toHaveLength(30000);   // row 1 is the header row of the table
    expect(r.markdown).toContain("| 30000 | row text |");
    expect(r.markdown).not.toContain("| 30001 |");
    expect(r.markdown).toContain("## Small\n\n| small sheet |");
    expect(r.notes).toEqual([`Huge: about ${n.toLocaleString("en-US")} rows in total (from the sheet's dimension), first 30000 rows shown; only the start of its ${Math.round(big.length / 1048576)} MB of XML was read (save_original keeps the whole file)`, "sheets, in this order: Huge (30000 rows), Small (1 row)"]);
  });

  it("a big stored sheet without a dimension whose first 200 rows pass 8 MB: the rows that fit, and the count is not known", () => {
    const cell = "x".repeat(45_000);
    const rows = Array.from({ length: 250 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>${i + 1}${cell}</t></is></c></row>`).join("");
    const xml = sheet(rows);
    const bytes = zipSync({
      ...Object.fromEntries(Object.entries(workbook(["Wide"])).map(([k, v]) => [k, strToU8(v)])),
      "xl/worksheets/sheet1.xml": [strToU8(xml), { level: 0 }],
    });
    const r = xlsxToMarkdown(bytes);
    const shown = r.markdown.split("\n").filter((l) => l.startsWith("| ") && l.includes(cell)).length;
    expect(shown).toBeGreaterThan(150);
    expect(shown).toBeLessThan(200);
    expect(r.notes).toEqual([`Wide: first ${shown} rows shown; only the first 8 MB of its ${Math.round(xml.length / 1048576)} MB of XML was read, so the number of rows is not known (save_original keeps the whole file)`]);
  });

  it("a sheet that cannot be read is a note, and the other sheets are still shown", () => {
    const bytes = zip({
      ...workbook(["Broken", "Fine"]),
      "xl/worksheets/sheet1.xml": sheet(`<row r="1"><c r="A1"><v>1</v></c></row>`),
      "xl/worksheets/sheet2.xml": sheet(`<row r="1"><c r="A1" t="inlineStr"><is><t>fine</t></is></c></row>`),
    });
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // Forge the CRC32 of sheet1.xml in the central directory.
    for (let p = 0; p + 46 < bytes.length; p++) {
      if (view.getUint32(p, true) !== 0x02014b50) continue;
      const nameLen = view.getUint16(p + 28, true);
      if (strFromU8(bytes.subarray(p + 46, p + 46 + nameLen)) === "xl/worksheets/sheet1.xml") view.setUint32(p + 16, 12345, true);
    }
    const r = xlsxToMarkdown(bytes);
    expect(r.markdown).toBe("## Broken\n\n## Fine\n\n| fine |\n| --- |");
    expect(r.notes).toEqual(["Broken: not read (the document is damaged (xl/worksheets/sheet1.xml))"]);
  });
});


const styles = (numFmts: string, xfs: number[]) => `<?xml version="1.0"?><styleSheet xmlns="x">${numFmts ? `<numFmts>${numFmts}</numFmts>` : ""}<cellXfs>${xfs.map((id) => `<xf numFmtId="${id}"/>`).join("")}</cellXfs></styleSheet>`;

describe("xlsxToMarkdown number formats", () => {
  const book = (cells: string, extra: Record<string, string> = {}, wbPr = "") => zip({
    ...workbook(["S"]),
    "xl/workbook.xml": workbook(["S"])["xl/workbook.xml"].replace("<sheets>", `${wbPr}<sheets>`),
    "xl/styles.xml": styles(`<numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd hh:mm"/><numFmt numFmtId="165" formatCode="&quot;d&quot;0.0"/>`, [0, 14, 9, 164, 165, 20, 22]),
    "xl/worksheets/sheet1.xml": sheet(`<row r="1">${cells}</row>`),
    ...extra,
  });
  const run = (cells: string, wbPr = "") => xlsxToMarkdown(book(cells, {}, wbPr)).markdown.split("\n")[2]!;

  it("shows date styles as ISO dates, with the time when there is one", () => {
    expect(run(`<c r="A1" s="1"><v>45292</v></c>`)).toBe("| 2024-01-01 |");
    expect(run(`<c r="A1" s="3"><v>45292.5625</v></c>`)).toBe("| 2024-01-01 13:30 |");
    expect(run(`<c r="A1" s="6"><v>45292.25</v></c>`)).toBe("| 2024-01-01 06:00 |");
    expect(run(`<c r="A1" s="5"><v>0.75</v></c>`)).toBe("| 18:00 |");
  });
  it("reads m next to h or s as minutes and keeps seconds", () => {
    const b = zip({ ...workbook(["S"]), "xl/styles.xml": styles(`<numFmt numFmtId="170" formatCode="[h]:mm:ss"/><numFmt numFmtId="171" formatCode="mm:ss"/><numFmt numFmtId="172" formatCode="d/m/yyyy h:mm:ss"/>`, [0, 170, 171, 172, 19]),
      "xl/worksheets/sheet1.xml": sheet(`<row r="1"><c r="A1" s="1"><v>0.5001</v></c><c r="B1" s="2"><v>0.0100</v></c><c r="C1" s="3"><v>45292.5001</v></c><c r="D1" s="4"><v>0.25</v></c></row>`) });
    expect(xlsxToMarkdown(b).markdown.split("\n")[2]).toBe("| 12:00:09 | 00:14:24 | 2024-01-01 12:00:09 | 06:00:00 |");
  });
  it("reads h:mm AM/PM and h:mm:ss A/P as times, not dates (the M of AM/PM is no month)", () => {
    const b = zip({ ...workbook(["S"]), "xl/styles.xml": styles(`<numFmt numFmtId="170" formatCode="h:mm AM/PM"/><numFmt numFmtId="171" formatCode="h:mm:ss A/P"/><numFmt numFmtId="172" formatCode="yyyy-mm-dd h:mm AM/PM"/>`, [0, 170, 171, 172]),
      "xl/worksheets/sheet1.xml": sheet(`<row r="1"><c r="A1" s="1"><v>0.75</v></c><c r="B1" s="2"><v>0.25</v></c><c r="C1" s="3"><v>45292.75</v></c></row>`) });
    expect(xlsxToMarkdown(b).markdown.split("\n")[2]).toBe("| 18:00 | 06:00:00 | 2024-01-01 18:00 |");
  });
  it("keeps seconds for the built-in mm:ss format (id 45)", () => {
    const b = zip({ ...workbook(["S"]), "xl/styles.xml": styles("", [0, 45]),
      "xl/worksheets/sheet1.xml": sheet(`<row r="1"><c r="A1" s="1"><v>0.0100</v></c></row>`) });
    expect(xlsxToMarkdown(b).markdown.split("\n")[2]).toBe("| 00:14:24 |");
  });
  it("keeps the 1900 leap-year bug and honours date1904", () => {
    expect(run(`<c r="A1" s="1"><v>59</v></c>`)).toBe("| 1900-02-28 |");
    expect(run(`<c r="A1" s="1"><v>60</v></c>`)).toBe("| 1900-02-29 |");
    expect(run(`<c r="A1" s="1"><v>61</v></c>`)).toBe("| 1900-03-01 |");
    expect(run(`<c r="A1" s="1"><v>1</v></c>`, `<workbookPr date1904="1"/>`)).toBe("| 1904-01-02 |");
  });
  it("shows percents, trims float noise and ignores quoted text in custom formats", () => {
    expect(run(`<c r="A1" s="2"><v>0.05</v></c>`)).toBe("| 5% |");
    expect(run(`<c r="A1"><v>0.30000000000000004</v></c><c r="B1" s="4"><v>12</v></c>`)).toBe("| 0.3 | 12 |");
  });
  it("repeats the top-left text over merged cells", () => {
    const bytes = zip({
      ...workbook(["S"]),
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet xmlns="x"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Head</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>a</t></is></c><c r="B2" t="inlineStr"><is><t>b</t></is></c></row></sheetData><mergeCells count="1"><mergeCell ref="A1:B1"/></mergeCells></worksheet>`,
    });
    expect(xlsxToMarkdown(bytes).markdown).toBe("## S\n\n| Head | Head |\n| --- | --- |\n| a | b |");
  });
  it("notes hidden sheets and skips chart sheets, reads prefixed elements, counts only non-empty rows", () => {
    const wb = `<workbook xmlns="x" xmlns:r="r"><sheets><sheet name="H" state="hidden" r:id="rId1"/><sheet name="C" r:id="rId2"/><sheet name="S&amp;P 500" r:id="rId3"/></sheets></workbook>`;
    const rels = `<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://x/chartsheet" Target="chartsheets/sheet2.xml"/><Relationship Id="rId3" Type="http://x/chartsheet" Target="chartsheets/sheet3.xml"/></Relationships>`;
    const empties = Array.from({ length: 300 }, (_, i) => `<x:row r="${i + 10}"><x:c r="A${i + 10}"/></x:row>`).join("");
    const ws = `<x:worksheet xmlns:x="x"><x:sheetData><x:row r="1"><x:c r="A1" t="inlineStr"><x:is><x:t>p</x:t></x:is></x:c></x:row>${empties}</x:sheetData></x:worksheet>`;
    const r = xlsxToMarkdown(zip({ "xl/workbook.xml": wb, "xl/_rels/workbook.xml.rels": rels, "xl/worksheets/sheet1.xml": ws }));
    expect(r.markdown).toBe("## H\n\n| p |\n| --- |");
    expect(r.notes).toEqual(["H: hidden sheet", "2 chart sheets skipped: C, S&P 500"]);
  });
  it("notes columns beyond 500 instead of overwriting", () => {
    const cells = `<c r="A1"><v>1</v></c><c r="SH1"><v>2</v></c>`; // SH = column 502
    const r = xlsxToMarkdown(zip({ ...workbook(["W"]), "xl/worksheets/sheet1.xml": sheet(`<row r="1">${cells}</row>`) }));
    expect(r.notes).toContain("W: columns beyond 500 not shown");
    expect(r.markdown).not.toContain("| 2 ");
  });
});

describe("hwpxToMarkdown tables and text", () => {
  const NS = `xmlns:hs="a" xmlns:hp="b"`;
  const tc = (c: number, r: number, body: string, span = "") => `<hp:tc><hp:subList>${body}</hp:subList><hp:cellAddr colAddr="${c}" rowAddr="${r}"/>${span ? `<hp:cellSpan ${span}/>` : ""}</hp:tc>`;
  const para = (t: string) => `<hp:p><hp:run><hp:t>${t}</hp:t></hp:run></hp:p>`;
  const wrap = (inner: string) => zip({ "Contents/section0.xml": `<hs:sec ${NS}>${inner}</hs:sec>` });

  it("gives every row of a long table, and says so when a table has more columns than are shown", () => {
    const long = `<hp:p><hp:run><hp:tbl rowCnt="2600" colCnt="2">${Array.from({ length: 2600 }, (_, r) => `<hp:tr>${tc(0, r, para(`name ${r}`))}${tc(1, r, para(String(r)))}</hp:tr>`).join("")}</hp:tbl></hp:run></hp:p>`;
    expect(hwpxToMarkdown(wrap(long)).markdown).toContain("| name 2599 | 2599 |");
    const wide = `<hp:p><hp:run><hp:tbl rowCnt="1" colCnt="230"><hp:tr>${Array.from({ length: 230 }, (_, c) => tc(c, 0, para(`c${c}`))).join("")}</hp:tr></hp:tbl></hp:run></hp:p>`;
    expect(hwpxToMarkdown(wrap(wide)).notes.join()).toMatch(/30 cells .*not shown/);
  });
  it("places cells by address with rowSpan and colSpan", () => {
    const tbl = `<hp:p><hp:run><hp:tbl rowCnt="3" colCnt="3">
      <hp:tr>${tc(0, 0, para("Title"), `colSpan="2" rowSpan="1"`)}${tc(2, 0, para("Z"))}</hp:tr>
      <hp:tr>${tc(0, 1, para("Side"), `colSpan="1" rowSpan="2"`)}${tc(1, 1, para("b"))}${tc(2, 1, para("c"))}</hp:tr>
      <hp:tr>${tc(1, 2, para("d"))}${tc(2, 2, para("e"))}</hp:tr>
    </hp:tbl></hp:run></hp:p>`;
    expect(hwpxToMarkdown(wrap(tbl)).markdown).toBe("| Title | Title | Z |\n| --- | --- | --- |\n| Side | b | c |\n| Side | d | e |");
  });
  it("says a cell as wide as the table once", () => {
    const tbl = `<hp:p><hp:run><hp:tbl rowCnt="2" colCnt="3"><hp:tr>${tc(0, 0, para("Summary of the month"), `colSpan="3" rowSpan="1"`)}</hp:tr><hp:tr>${tc(0, 1, para("a"))}${tc(1, 1, para("b"))}${tc(2, 1, para("c"))}</hp:tr></hp:tbl></hp:run></hp:p>`;
    expect(hwpxToMarkdown(wrap(tbl)).markdown).toBe("| Summary of the month |  |  |\n| --- | --- | --- |\n| a | b | c |");
  });
  it("joins a cell's paragraphs with a space and flattens a nested table with ' / '", () => {
    const nested = `<hp:p><hp:run><hp:tbl rowCnt="1" colCnt="2"><hp:tr>${tc(0, 0, para("n1"))}${tc(1, 0, para("n2"))}</hp:tr></hp:tbl></hp:run></hp:p>`;
    const tbl = `<hp:p><hp:run><hp:tbl rowCnt="1" colCnt="2"><hp:tr>${tc(0, 0, para("one") + para("two"))}${tc(1, 0, para("x") + nested)}</hp:tr></hp:tbl></hp:run></hp:p>`;
    expect(hwpxToMarkdown(wrap(tbl)).markdown).toBe("| one two | x n1 / n2 |\n| --- | --- |");
  });
  it("sizes the grid from the cells present and keeps repeated values in nested tables", () => {
    const nested = `<hp:p><hp:run><hp:tbl rowCnt="1" colCnt="2"><hp:tr>${tc(0, 0, para("same"))}${tc(1, 0, para("same"))}</hp:tr></hp:tbl></hp:run></hp:p>`;
    const tbl = `<hp:p><hp:run><hp:tbl rowCnt="5" colCnt="5"><hp:tr>${tc(0, 0, nested)}${tc(1, 0, para("y"))}</hp:tr></hp:tbl></hp:run></hp:p>`;
    expect(hwpxToMarkdown(wrap(tbl)).markdown).toBe("| same / same | y |\n| --- | --- |");
  });
  it("turns tab into a space and lineBreak into a line break", () => {
    const p = `<hp:p><hp:run><hp:t>a<hp:tab/>b<hp:lineBreak/>c</hp:t></hp:run></hp:p>`;
    expect(hwpxToMarkdown(wrap(p)).markdown).toBe("a b  \nc");
  });
  it("puts header, footer and footnote text after the body", () => {
    const body = `<hp:p><hp:run><hp:ctrl><hp:header><hp:subList>${para("HEAD")}</hp:subList></hp:header></hp:ctrl><hp:t>Body one</hp:t></hp:run></hp:p>`
      + `<hp:p><hp:run><hp:t>Body two</hp:t><hp:ctrl><hp:footNote><hp:subList>${para("NOTE")}</hp:subList></hp:footNote></hp:ctrl></hp:run></hp:p>`;
    expect(hwpxToMarkdown(wrap(body)).markdown).toBe("Body one\n\nBody two\n\nHEAD\n\nNOTE");
  });
});

describe("readZip limits", () => {
  it("refuses a zip that expands beyond the cap", () => {
    const bytes = zipSync({ "a.txt": new Uint8Array(2_000_000) });
    expect(() => readZip(bytes, () => true, { total: 1_000_000 })).toThrow(/expands beyond/);
    const xml = zipSync({ "a.xml": new Uint8Array(2_000_000) });
    expect(() => readZip(xml, () => true, { entry: 1_000_000 })).toThrow(/expands beyond/);
    expect(readZip(bytes, () => true, { entry: 1_000_000 })["a.txt"]!.length).toBe(2_000_000); // not XML: no per-entry cap
  });
  it("refuses bytes that are not a zip", () => {
    expect(() => readZip(strToU8("nope"), () => true)).toThrow(SonbalError);
  });
  it("detects an entry whose declared size was forged", () => {
    const bytes = zipSync({ "doc.xml": strToU8("<a>".repeat(3000)) });
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let p = 0;
    while (view.getUint32(p, true) !== 0x02014b50) p++;
    view.setUint32(p + 24, 40, true); // central directory says 40 bytes
    expect(() => readZip(bytes, () => true)).toThrow("the document is damaged (doc.xml)");
  });
  it("lets a DOCX with a forged size never reach mammoth", async () => {
    const bytes = DOCX();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let p = 0;
    while (view.getUint32(p, true) !== 0x02014b50) p++;
    view.setUint32(p + 24, 1, true);
    await expect(docxToMarkdown(bytes)).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("damaged") });
  });
});

describe("docx images and pdf errors", () => {
  it("drops embedded images and says so", async () => {
    const png = new Uint8Array(40 * 1024 * 1024); // a 40 MB picture: above the XML entry cap, still fine
    const files = unzipFiles(DOCX());
    files["word/media/image1.png"] = png;
    files["word/_rels/document.xml.rels"] = strToU8(`<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/><Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/></Relationships>`);
    files["[Content_Types].xml"] = strToU8(strFromU8(files["[Content_Types].xml"]!).replace("<Default Extension=\"xml\"", "<Default Extension=\"png\" ContentType=\"image/png\"/><Default Extension=\"xml\""));
    files["word/document.xml"] = strToU8(strFromU8(files["word/document.xml"]!).replace("<w:body>", `<w:body><w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="rId9"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`).replace("<w:document ", `<w:document xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" `));
    const r = await docxToMarkdown(zipSync(files));
    expect(r.notes).toContain("1 embedded image not included");
    expect(r.markdown).not.toContain("data:");
  });
  it("reports a damaged PDF", async () => {
    await expect(pdfToMarkdown(strToU8("%PDF-1.4\nnot really a pdf"))).rejects.toMatchObject({ cause: "bad_request", message: "the PDF is damaged" });
  });
  it("says 1 page, singular", async () => {
    const r = await pdfToMarkdown(buildPdf([null]));
    expect(r.notes).toContain("this PDF has no text (it may be a scan); 1 page");
  });
});

describe("convert in a worker thread", () => {
  const opts = { baseUrl: "https://example.com/", mode: "full" as const, contentType: "" };
  let dir: string;
  let workerFile: string;
  let spinFile: string;
  beforeAll(() => {
    dir = tmpDir("sonbal-convert-");
    workerFile = join(dir, "worker.mjs");
    buildSync({ entryPoints: ["src/web/convert/worker.ts"], outfile: workerFile, bundle: true, platform: "node", format: "esm", target: "node22", logLevel: "silent",
      banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" } });
    spinFile = join(dir, "spin.mjs");
    // Spins on 4-byte input; otherwise answers with its thread id so the tests can see worker reuse.
    writeFileSync(spinFile, "import { parentPort, threadId } from 'node:worker_threads'; parentPort.on('message', (m) => { if (m.bytes.length === 4) for (;;) {} parentPort.postMessage({ ok: true, result: { markdown: String(threadId), notes: [] } }); });");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("converts html", async () => {
    const r = await convert("html", strToU8("<h1>Hi</h1><p>there</p>"), opts);
    expect(r.markdown).toContain("# Hi");
  });
  it("converts documents in a real worker and keeps the caller's bytes", async () => {
    const bytes = DOCX();
    const length = bytes.length;
    const r = await convert("docx", bytes, opts, { workerFile });
    expect(r.markdown).toContain("# Quarterly report");
    expect(bytes.length).toBe(length);
    const pdf = await convert("pdf", buildPdf(["Worker page"]), opts, { workerFile });
    expect(pdf.markdown).toBe("Worker page");
  });
  it("converts a small Node Buffer (from the shared pool, which cannot be transferred) and keeps it intact", async () => {
    // The extension's file arrives as Buffer.concat of base64 chunks; a small one lives in Node's shared buffer pool.
    const bytes = Buffer.concat([Buffer.from(buildPdf(["Pooled page"]))]);
    const copy = Buffer.from(bytes);
    const pdf = await convert("pdf", bytes, opts, { workerFile });
    expect(pdf.markdown).toBe("Pooled page");
    expect(bytes.equals(copy)).toBe(true);
  });
  it("returns an HTML page's signals and images from the worker", async () => {
    const h = await convert("html", strToU8('<html><head><title>Just a moment...</title></head><body><p>Wait <img src="/a.png"></p></body></html>'), opts, { workerFile });
    expect(h.page).toEqual({ visibleChars: 4, meaningfulImages: 0, textHead: "Wait", contentChars: 4, bodyChars: 4, bodyHead: "Wait", mainMissed: false, botCheck: true, login: false, notFound: false });
    expect(h.images).toEqual(["https://example.com/a.png"]);
    const pics = await convert("html", strToU8('<html><body><img src="/a.png" width="640" height="480"><img src="/b.png" alt="chart"><img src="/c.png" width="80" height="80"><img src="/d.png" width="640"></body></html>'), opts, { workerFile });
    expect(pics.page?.meaningfulImages).toBe(2);
    const sel = await convert("html", strToU8("<html><body><p>Hello there</p></body></html>"), { ...opts, select: { main: "#nope" } }, { workerFile });
    expect(sel.page?.mainMissed).toBe(true);
  });
  it("carries converter errors across the worker", async () => {
    await expect(convert("pdf", strToU8("%PDF-1.4\nbroken"), opts, { workerFile })).rejects.toMatchObject({ cause: "bad_request", message: "the PDF is damaged" });
  });
  it("leaves HWP 5 to read_url's converter module (it is not converted in the worker)", async () => {
    await expect(convert("hwp", new Uint8Array(4), opts)).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("HWP 5") });
  });
  it("stops a CPU-bound conversion at its limit", async () => {
    const t0 = Date.now();
    await expect(convert("pdf", new Uint8Array(4), opts, { documentMs: 100, workerFile: spinFile }))
      .rejects.toMatchObject({ cause: "upstream_error", message: "converting the pdf took longer than 0.1 s" });
    expect(Date.now() - t0).toBeLessThan(3000);
    await expect(convert("html", new Uint8Array(4), opts, { htmlMs: 100, workerFile: spinFile })).rejects.toMatchObject({ message: "converting the html took longer than 0.1 s" });
  });
  it("reuses a warm worker, runs two conversions at once, replaces a worker after a timeout, and queues the rest", async () => {
    const a = (await convert("pdf", new Uint8Array(8), opts, { workerFile: spinFile })).markdown;
    expect((await convert("pdf", new Uint8Array(8), opts, { workerFile: spinFile })).markdown).toBe(a);   // the warm one again
    const three = await Promise.all([1, 2, 3].map(() => convert("pdf", new Uint8Array(8), opts, { workerFile: spinFile })));
    const ids = new Set(three.map((r) => r.markdown));
    expect(ids.size).toBe(2);   // two workers at most; the third conversion waited for one of them
    expect(ids.has(a)).toBe(true);
    await expect(convert("pdf", new Uint8Array(4), opts, { documentMs: 100, workerFile: spinFile })).rejects.toMatchObject({ cause: "upstream_error" });
    const after = await Promise.all([1, 2].map(() => convert("pdf", new Uint8Array(8), opts, { workerFile: spinFile })));
    expect(after.map((r) => r.markdown)).not.toContain(a);   // the worker that timed out was replaced
  });
  it("a conversion that waits too long for a free worker fails as busy, with advice, and the workers go on", async () => {
    const slow = [1, 2].map(() => convert("pdf", new Uint8Array(4), opts, { documentMs: 1500, workerFile: spinFile }).catch((e: unknown) => e));
    const t0 = Date.now();
    const busy = await convert("pdf", new Uint8Array(8), opts, { queueMs: 100, workerFile: spinFile }).catch((e: unknown) => e);
    expect(Date.now() - t0).toBeLessThan(1200);
    expect(busy).toMatchObject({ cause: "upstream_error", message: "the converter is busy with other documents; try again", extra: { next_steps: [CONVERT_BUSY_ADVICE] } });
    for (const e of await Promise.all(slow)) expect(e).toMatchObject({ message: "converting the pdf took longer than 1.5 s" });
    expect((await convert("pdf", new Uint8Array(8), opts, { workerFile: spinFile })).markdown).toMatch(/^\d+$/);
  });
  it("an idle worker that crashes or exits throws nothing, and the next conversion gets a new worker", async () => {
    // Answers with its thread id, then fails while idle: an error for 8-byte input, a plain exit otherwise.
    const crashFile = join(dir, "crash.mjs");
    writeFileSync(crashFile, "import { parentPort, threadId } from 'node:worker_threads'; parentPort.on('message', (m) => { parentPort.postMessage({ ok: true, result: { markdown: String(threadId), notes: [] } }); setTimeout(() => { if (m.bytes.length === 8) throw new Error('idle boom'); process.exit(3); }, 20); });");
    const first = (await convert("pdf", new Uint8Array(8), opts, { workerFile: crashFile })).markdown;
    await new Promise((r) => setTimeout(r, 200));
    const second = (await convert("pdf", new Uint8Array(9), opts, { workerFile: crashFile })).markdown;
    expect(second).not.toBe(first);
    await new Promise((r) => setTimeout(r, 200));
    const third = (await convert("pdf", new Uint8Array(9), opts, { workerFile: crashFile })).markdown;
    expect(third).not.toBe(second);
  });
  it("fails when the bundled worker file is missing, and converts in-thread on request", async () => {
    const r = await convert("html", strToU8("<p>x</p>"), opts, { inThread: true });
    expect(r.markdown).toBe("x");
    await expect(convert("pdf", new Uint8Array(8), opts, { workerFile: join(dir, "nope.mjs") })).rejects.toMatchObject({ cause: "upstream_error" });
  });
});

describe("pages that are no article", () => {
  const card = (i: number): string => `<li><a href="/p/${i}"><img src="/big${i}.jpg" alt="Sock ${i}"><img src="/chip${i}.jpg"><p>WOMEN, 24cm</p><h3>Sock ${i}</h3><p>7,900원</p></a></li>`;
  const page = (main: string, aside = ""): string => `<html><head><title>Cart</title></head><body><header><nav><a href="/w">women</a></nav></header>${aside}<main>${main}</main><footer>Company 123</footer></body></html>`;
  const read = (html: string, mode: "article" | "full" = "article") => htmlToMarkdown(html, { baseUrl: "https://shop.example/", mode });

  it("a cart keeps its goods though the page marks them outside its main part, and drops the menus", () => {
    const html = page(`<h2>장바구니</h2><table><tr><th><p>합계</p></th><td><p>15,800원</p></td></tr><tr><td><div><p>세금</p></div></td><td>1,437원</td></tr></table><button>주문하기</button>`, `<aside aria-label="cart"><h3>히트텍삭스</h3><p>컬러: 10 PINK</p><p>7,900원</p></aside>`);
    const r = read(html);
    expect(r.markdown).toContain("컬러: 10 PINK");
    expect(r.markdown).toContain("| 합계 | 15,800원 |\n| --- | --- |\n| 세금 | 1,437원 |");
    expect(r.markdown).not.toContain("women");
    expect(r.markdown).not.toContain("Company 123");
    expect(r.notes.join()).toContain("not an article");
    expect(read(html, "full").markdown).toContain("Company 123");
  });

  it("a list of goods gives one line a card, without the pictures' addresses; a few pictures stay", () => {
    const many = read(page(`<ul>${Array.from({ length: 20 }, (_, i) => card(i)).join("")}</ul>`));
    expect(many.markdown).toContain("[WOMEN, 24cm Sock 3 7,900원](https://shop.example/p/3)");
    expect(many.markdown).not.toContain(".jpg");
    expect(many.images).toHaveLength(40);
    expect(many.notes.join()).toContain("40 pictures inside links left out");
    expect(read(page(`<ul>${card(1)}${card(2)}</ul>`)).markdown).toContain("![Sock 1](https://shop.example/big1.jpg)");
  });

  it("the wordless photos under each found post go when the post's link is given in words; one that says something stays", () => {
    const post = (i: number): string => `<li><a href="https://b.example/p/${i}">Winter trip to the island, part ${i}</a>${"abc".split("").map((x) => `<a href="https://b.example/p/${i}"><img src="https://b.example/${i}${x}.jpg" alt=""></a>`).join("")}</li>`;
    const r = read(page(`<ul>${Array.from({ length: 12 }, (_, i) => post(i)).join("")}<li><a href="https://b.example/map"><img src="https://b.example/map.jpg" alt="Map of the island"></a></li><li><a href="https://b.example/only"><img src="https://b.example/only.jpg"></a></li></ul>`));
    expect(r.markdown).toContain("[Winter trip to the island, part 7](https://b.example/p/7)");
    expect(r.markdown).not.toContain("7a.jpg");
    expect(r.markdown).toContain("Map of the island");
    expect(r.markdown).toContain("https://b.example/only");
  });

  it("prose stays article extraction's, whatever else the page holds", () => {
    const p = "<p>" + "The committee met on Tuesday and agreed on the plan that was put before it. ".repeat(6) + "</p>";
    const r = read(page(`<article><h1>Plan agreed</h1>${p.repeat(5)}</article>`, `<aside>Related: other news</aside>`));
    expect(r.markdown).toContain("The committee met");
    expect(r.notes.join()).not.toContain("not an article");
  });
});

describe("a raised number beside an ordinary one", () => {
  it("HWPX: '26 before 40만원 stays two", () => {
    const run = (id: number, t: string): string => `<hp:run charPrIDRef="${id}"><hp:t>${t}</hp:t></hp:run>`;
    const files = {
      "Contents/header.xml": '<hh:head xmlns:hh="h"><hh:refList><hh:charProperties><hh:charPr id="1"/><hh:charPr id="2"><hh:supscript/></hh:charPr></hh:charProperties></hh:refList></hh:head>',
      "Contents/section0.xml": `<hs:sec xmlns:hs="s" xmlns:hp="p"><hp:p>${run(1, "(H200) ")}${run(2, "'26")}${run(1, "40만원, 1")}${run(1, "2장, m")}${run(2, "2")}</hp:p></hs:sec>`,
    };
    expect(hwpxToMarkdown(zip(files)).markdown).toBe("(H200) '26 40만원, 12장, m2");
  });
});

describe("odtToMarkdown", () => {
  const odt = (body: string, styles = ""): Uint8Array => zip({ mimetype: "application/vnd.oasis.opendocument.text", "content.xml": `<office:document-content xmlns:office="o" xmlns:text="t" xmlns:table="b" xmlns:draw="d" xmlns:style="y"><office:automatic-styles>${styles}</office:automatic-styles><office:body><office:text>${body}</office:text></office:body></office:document-content>` });
  const p = (t: string): string => `<text:p>${t}</text:p>`;
  it("reads headings, paragraphs, spaces, lists and footnotes; remarks are left out", () => {
    const r = odtToMarkdown(odt(`<text:h text:outline-level="2">개요</text:h>${p('가<text:s text:c="3"/>나<text:line-break/>다<office:annotation><text:p>메모</text:p></office:annotation>')}<text:list><text:list-item>${p("하나")}<text:list><text:list-item>${p("안")}</text:list-item></text:list></text:list-item></text:list>${p('끝<text:note><text:note-citation>1</text:note-citation><text:note-body><text:p>각주</text:p></text:note-body></text:note>')}`));
    expect(r.markdown).toBe("## 개요\n\n가 나  \n다\n\n- 하나\n  - 안\n\n끝[1]\n\n[1] 각주");
  });
  it("reads a table standing in a box, with merged and repeated cells in their places", () => {
    const cell = (t: string, a = ""): string => `<table:table-cell ${a}>${p(t)}</table:table-cell>`;
    const table = `<table:table><table:table-header-rows><table:table-row>${cell("제목", 'table:number-columns-spanned="3"')}<table:covered-table-cell table:number-columns-repeated="2"/></table:table-row></table:table-header-rows><table:table-row>${cell("서울", 'table:number-rows-spanned="2"')}${cell("0", 'table:number-columns-repeated="2"')}</table:table-row><table:table-row><table:covered-table-cell/>${cell("1")}${cell("2")}</table:table-row></table:table>`;
    expect(odtToMarkdown(odt(p(`<draw:frame><draw:text-box>${table}</draw:text-box></draw:frame>`))).markdown).toBe("| 제목 |  |  |\n| --- | --- | --- |\n| 서울 | 0 | 0 |\n| 서울 | 1 | 2 |");
  });
  it("keeps a raised number apart, and tells a file it cannot read", () => {
    const span = (s: string, t: string): string => `<text:span text:style-name="${s}">${t}</text:span>`;
    expect(odtToMarkdown(odt(p(`${span("T1", "'26")}${span("T2", "40만원")}`), '<style:style style:name="T1"><style:text-properties style:text-position="super 58%"/></style:style><style:style style:name="T2"><style:text-properties style:text-position="0% 100%"/></style:style>')).markdown).toBe("'26 40만원");
    expect(() => odtToMarkdown(zip({ mimetype: "x" }))).toThrow(SonbalError);
  });
});

describe("pptx", () => {
  const NS = 'xmlns:a="a" xmlns:p="p" xmlns:r="r" xmlns:c="c" xmlns:dgm="d" xmlns:mc="m"';
  const para = (t: string, pr = ""): string => `<a:p>${pr}<a:r><a:t>${t}</a:t></a:r></a:p>`;
  const sp = (ph: string, body: string): string => `<p:sp><p:nvSpPr><p:nvPr>${ph}</p:nvPr></p:nvSpPr><p:txBody>${body}</p:txBody></p:sp>`;
  const slide = (tree: string, more = ""): Uint8Array => strToU8(`<p:sld ${NS}${more}><p:cSld><p:spTree>${tree}</p:spTree></p:cSld></p:sld>`);
  const rels = (...r: Array<[string, string, string]>): Uint8Array => strToU8(`<Relationships>${r.map(([id, type, target]) => `<Relationship Id="${id}" Type="http://x/${type}" Target="${target}"/>`).join("")}</Relationships>`);
  const file = zipSync({
    // The show's order is not that of the file names.
    "ppt/presentation.xml": strToU8(`<p:presentation ${NS}><p:sldIdLst><p:sldId id="1" r:id="rId2"/><p:sldId id="2" r:id="rId1"/><p:sldId id="3" r:id="rId3"/></p:sldIdLst></p:presentation>`),
    "ppt/_rels/presentation.xml.rels": rels(["rId1", "slide", "slides/slide1.xml"], ["rId2", "slide", "slides/slide2.xml"], ["rId3", "slide", "/ppt/slides/slide3.xml"]),
    "ppt/slides/slide2.xml": slide(sp('<p:ph type="ctrTitle"/>', para("사업 설명회")) + sp('<p:ph type="sldNum"/>', para("1")) + sp('<p:ph idx="1"/>', para("신청 대상", '<a:pPr lvl="1"/>') + para("서울 거주", '<a:pPr lvl="2"/>') + para("신청 기간", '<a:pPr lvl="1"/>'))),
    "ppt/slides/_rels/slide2.xml.rels": rels(["rId9", "notesSlide", "../notesSlides/notesSlide1.xml"]),
    "ppt/notesSlides/notesSlide1.xml": strToU8(`<p:notes ${NS}><p:cSld><p:spTree>${sp('<p:ph type="sldNum"/>', para("1"))}${sp('<p:ph type="body" idx="1"/>', para("천천히 말한다"))}</p:spTree></p:cSld></p:notes>`),
    "ppt/slides/slide1.xml": slide(`<p:grpSp>${sp("", para("상자 글"))}</p:grpSp>
      <mc:AlternateContent><mc:Choice>${sp("", para("새 모양"))}</mc:Choice><mc:Fallback>${sp("", para("옛 모양"))}</mc:Fallback></mc:AlternateContent>
      <p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc gridSpan="2"><a:txBody>${para("구분")}</a:txBody></a:tc><a:tc hMerge="1"/></a:tr><a:tr><a:tc><a:txBody>${para("금액")}</a:txBody></a:tc><a:tc><a:txBody>${para("10")}</a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>
      <p:graphicFrame><a:graphic><a:graphicData><c:chart r:id="rId5"/></a:graphicData></a:graphic></p:graphicFrame>
      <p:graphicFrame><a:graphic><a:graphicData><dgm:relIds r:dm="rId6"/></a:graphicData></a:graphic></p:graphicFrame>`, ' show="0"'),
    "ppt/slides/_rels/slide1.xml.rels": rels(["rId5", "chart", "../charts/chart1.xml"], ["rId6", "diagramData", "../diagrams/data1.xml"]),
    "ppt/charts/chart1.xml": strToU8(`<c:chartSpace ${NS}><c:chart><c:title><c:tx><c:rich>${para("달성률")}</c:rich></c:tx></c:title><c:plotArea><c:barChart><c:ser><c:tx><c:strRef><c:strCache><c:pt idx="0"><c:v>실적</c:v></c:pt></c:strCache></c:strRef></c:tx><c:cat><c:numRef><c:numCache><c:formatCode>yyyy\\-mm\\-dd</c:formatCode><c:pt idx="0"><c:v>46023</c:v></c:pt><c:pt idx="1"><c:v>46054</c:v></c:pt></c:numCache></c:numRef></c:cat><c:val><c:numRef><c:numCache><c:formatCode>0%</c:formatCode><c:pt idx="0"><c:v>0.60000000000000009</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>`),
    "ppt/diagrams/data1.xml": strToU8(`<dgm:dataModel ${NS}><dgm:ptLst><dgm:pt><dgm:t>${para("접수")}</dgm:t></dgm:pt><dgm:pt type="parTrans"><dgm:t><a:p/></dgm:t></dgm:pt><dgm:pt><dgm:t>${para("심사")}</dgm:t></dgm:pt></dgm:ptLst></dgm:dataModel>`),
    "ppt/slides/slide3.xml": slide("<p:pic/><p:pic/>"),
  });

  it("gives the slides in the order of the show, with lists, tables, charts, diagrams and notes", () => {
    const r = pptxToMarkdown(file);
    expect(r.markdown).toBe([
      "## Slide 1: 사업 설명회", "- 신청 대상\n  - 서울 거주\n- 신청 기간", "Speaker notes: 천천히 말한다",
      "## Slide 2 (hidden in the show)", "상자 글", "새 모양", "| 구분 | 구분 |\n| --- | --- |\n| 금액 | 10 |",
      "Chart: 달성률", "| chart | 실적 |\n| --- | --- |\n| 2026-01-01 | 60% |\n| 2026-02-01 |  |", "- 접수\n- 심사",
      "## Slide 3", "(2 pictures, no other text)",
    ].join("\n\n"));
    expect(r.pages).toBe(3);
    expect(r.notes[0]).toContain("2 pictures on the slides not included");
  });
  it("is known by its content, whatever the server calls it", () => {
    expect(sniff({ bytes: file, contentType: "application/octet-stream", url: "https://a.invalid/download.do" }).format).toBe("pptx");
    expect(() => pptxToMarkdown(zipSync({ "a.txt": strToU8("x") }))).toThrow(/no ppt\/presentation.xml/);
  });
});
