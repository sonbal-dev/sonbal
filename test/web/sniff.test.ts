import { describe, expect, it } from "vitest";
import { sniff } from "../../src/web/sniff.js";
import { decodeText } from "../../src/web/charset.js";
import { strToU8, zipSync } from "fflate";

const OCTET = "application/octet-stream";
const url = "https://example.com/download";
const zipOf = (files: Record<string, string>): Uint8Array =>
  zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])));
const pad = (head: number[], n = 64): Uint8Array => { const b = new Uint8Array(n); b.set(head); return b; };

describe("sniff magic bytes", () => {
  it("pdf", () => {
    expect(sniff({ bytes: strToU8("%PDF-1.7\n..."), contentType: OCTET, url }).format).toBe("pdf");
  });
  it("pdf behind an attachment filename with a Korean name", () => {
    const filename = decodeURIComponent("%EB%B3%B4%EA%B3%A0%EC%84%9C.pdf");
    const r = sniff({ bytes: strToU8("%PDF-1.4"), contentType: OCTET, filename, url });
    expect(r).toEqual({ format: "pdf", mime: "application/pdf" });
  });
  it("odt by its mimetype entry", () => {
    expect(sniff({ bytes: zipOf({ mimetype: "application/vnd.oasis.opendocument.text", "content.xml": "<x/>" }), contentType: "application/x-download", url }).format).toBe("odt");
  });
  it("hwpx by section entry and by mimetype entry", () => {
    expect(sniff({ bytes: zipOf({ "Contents/section0.xml": "<x/>" }), contentType: OCTET, url }).format).toBe("hwpx");
    expect(sniff({ bytes: zipOf({ mimetype: "application/hwp+zip", "a.xml": "<x/>" }), contentType: OCTET, url }).format).toBe("hwpx");
  });
  it("docx and xlsx", () => {
    expect(sniff({ bytes: zipOf({ "word/document.xml": "<x/>" }), contentType: OCTET, url }).format).toBe("docx");
    expect(sniff({ bytes: zipOf({ "xl/workbook.xml": "<x/>" }), contentType: OCTET, url }).format).toBe("xlsx");
  });
  it("hwp by OLE magic plus name or summary stream", () => {
    const ole = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
    expect(sniff({ bytes: pad(ole), contentType: OCTET, filename: "a.hwp", url }).format).toBe("hwp");
    const stream = new Uint8Array(200);
    stream.set(ole);
    const name = "HwpSummaryInformation";
    for (let i = 0; i < name.length; i++) stream[40 + i * 2] = name.charCodeAt(i);
    expect(sniff({ bytes: stream, contentType: OCTET, url }).format).toBe("hwp");
    expect(sniff({ bytes: pad(ole), contentType: OCTET, url }).format).toBe("binary");
  });
  it("images", () => {
    const cases: [number[], string][] = [
      [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "image/png"],
      [[0xff, 0xd8, 0xff, 0xe0], "image/jpeg"],
      [[0x47, 0x49, 0x46, 0x38, 0x39, 0x61], "image/gif"],
    ];
    for (const [head, mime] of cases) expect(sniff({ bytes: pad(head), contentType: OCTET, url })).toEqual({ format: "image", mime });
    const webp = pad([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
    expect(sniff({ bytes: webp, contentType: OCTET, url }).mime).toBe("image/webp");
    const avif = pad([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66]);
    expect(sniff({ bytes: avif, contentType: OCTET, url }).mime).toBe("image/avif");
  });
  it("magic bytes beat a wrong content type", () => {
    expect(sniff({ bytes: strToU8("%PDF-1.7"), contentType: "text/html", url }).format).toBe("pdf");
  });
});

describe("sniff headers and names", () => {
  const t = strToU8("hello");
  it("content type", () => {
    expect(sniff({ bytes: t, contentType: "text/html; charset=utf-8", url }).format).toBe("html");
    expect(sniff({ bytes: t, contentType: "application/xhtml+xml", url }).format).toBe("html");
    expect(sniff({ bytes: t, contentType: "text/plain", url }).format).toBe("text");
    expect(sniff({ bytes: t, contentType: "application/json", url }).format).toBe("json");
  });
  it("extension of filename, then url path", () => {
    expect(sniff({ bytes: t, contentType: OCTET, filename: "r.hwpx", url }).format).toBe("hwpx");
    expect(sniff({ bytes: t, contentType: OCTET, url: "https://example.com/a/b.PDF?x=1" }).format).toBe("pdf");
    expect(sniff({ bytes: t, contentType: OCTET, url: "https://example.com/a/page.htm" }).format).toBe("html");
  });
  it("html by leading markup when the type is generic", () => {
    expect(sniff({ bytes: strToU8("  <!DOCTYPE html><p>x"), contentType: OCTET, url }).format).toBe("html");
  });
  it("json detection", () => {
    expect(sniff({ bytes: strToU8(' \n{"a":1}'), contentType: "text/plain", url }).format).toBe("json");
    expect(sniff({ bytes: strToU8("[1,2]"), contentType: OCTET, url }).format).toBe("json");
    expect(sniff({ bytes: strToU8("{not json"), contentType: "text/plain", url }).format).toBe("text");
  });
  it("unknown bytes are binary", () => {
    expect(sniff({ bytes: new Uint8Array([0, 1, 2, 255, 254]), contentType: OCTET, url }).format).toBe("binary");
  });
  it("a broken zip does not throw", () => {
    const junk = new Uint8Array(64).fill(0x41);
    junk.set([0x50, 0x4b, 0x03, 0x04]);
    const r = sniff({ bytes: junk, contentType: OCTET, filename: "x.docx", url });
    expect(r.format).toBe("docx"); // falls through to the extension, no throw
    const r2 = sniff({ bytes: junk, contentType: OCTET, url });
    expect(r2.format).toBe("binary");
  });
  it("JSON behind text/html or after a BOM", () => {
    expect(sniff({ bytes: strToU8('{"a":1}'), contentType: "text/html", url }).format).toBe("json");
    expect(sniff({ bytes: new Uint8Array([0xef, 0xbb, 0xbf, ...strToU8('{"a":1}')]), contentType: OCTET, url }).format).toBe("json");
    expect(sniff({ bytes: strToU8("<p>{x}</p>"), contentType: "text/html", url }).format).toBe("html");
  });
  it("UTF-16 BOM text with a generic type is text, not binary", () => {
    expect(sniff({ bytes: new Uint8Array([0xff, 0xfe, 0x68, 0, 0x69, 0]), contentType: OCTET, url }).format).toBe("text");
    expect(sniff({ bytes: new Uint8Array([0xff, 0xfe, 0x7b, 0, 0x7d, 0]), contentType: OCTET, url }).format).toBe("json");
  });
  it("html by content: xhtml prolog, comment, head, body", () => {
    for (const body of ['<?xml version="1.0"?>\n<html xmlns="x">', "<!-- c --> <HEAD>", "\n<body class=a>"]) {
      expect(sniff({ bytes: strToU8(body), contentType: OCTET, url }).format).toBe("html");
    }
    expect(sniff({ bytes: strToU8("<header>x"), contentType: OCTET, url }).format).toBe("text");
  });
  it("svg is text with its mime kept", () => {
    expect(sniff({ bytes: strToU8("<svg/>"), contentType: "image/svg+xml", url })).toEqual({ format: "text", mime: "image/svg+xml" });
  });
  it("pdf magic within the first 1024 bytes", () => {
    const b = new Uint8Array(300).fill(0x20);
    b.set(strToU8("%PDF-1.5"), 200);
    expect(sniff({ bytes: b, contentType: OCTET, url }).format).toBe("pdf");
  });
  it("%PDF after the start does not override an html or text Content-Type (a page that mentions %PDF)", () => {
    const page = strToU8(`<html><body><p>The file starts with %PDF-1.7 as its magic.</p></body></html>`);
    expect(sniff({ bytes: page, contentType: "text/html", url }).format).toBe("html");
    expect(sniff({ bytes: page, contentType: "text/plain", url }).format).toBe("text");
    expect(sniff({ bytes: page, contentType: OCTET, url }).format).toBe("pdf");   // no type to trust: the magic wins
    expect(sniff({ bytes: strToU8("%PDF-1.7"), contentType: "text/html", url }).format).toBe("pdf");   // at offset 0 it always wins
  });
  it("mimetype entry not first in the archive", () => {
    const b = zipOf({ "a.xml": "<x/>", "b.xml": "<x/>", mimetype: "application/hwp+zip" });
    expect(sniff({ bytes: b, contentType: OCTET, url }).format).toBe("hwpx");
  });
});

describe("decodeText", () => {
  const euckr = new Uint8Array([0xc7, 0xd1, 0xb1, 0xb9, 0xbe, 0xee]);
  const concat = (...p: Uint8Array[]): Uint8Array => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
  it("meta charset alone decodes EUC-KR html", () => {
    const b = concat(strToU8('<html><head><meta charset="euc-kr"></head><body>'), euckr);
    expect(decodeText(b, "text/html", true)).toContain("한국어");
  });
  it("http-equiv meta", () => {
    const b = concat(strToU8('<meta http-equiv="Content-Type" content="text/html; charset=ks_c_5601-1987"><p>'), euckr);
    expect(decodeText(b, "text/html", true)).toContain("한국어");
  });
  it("header charset wins over a conflicting meta", () => {
    const b = concat(strToU8('<meta charset="utf-8"><p>'), euckr);
    expect(decodeText(b, "text/html; charset=EUC-KR", true)).toContain("한국어");
  });
  it("meta is ignored for non-html", () => {
    const b = strToU8('<meta charset="euc-kr">한국어');
    expect(decodeText(b, "text/plain", false)).toContain("한국어");
  });
  it("utf-8 default, BOM stripped, unknown label falls back", () => {
    expect(decodeText(concat(new Uint8Array([0xef, 0xbb, 0xbf]), strToU8("한국어")), "text/plain", false)).toBe("한국어");
    expect(decodeText(strToU8("한국어"), "text/plain; charset=bogus-9", false)).toBe("한국어");
  });
  it("a description meta does not count as a charset", () => {
    const b = concat(strToU8('<meta name="description" content="x; charset=euc-kr"><p>'), strToU8("한국어"));
    expect(decodeText(b, "text/html", true)).toContain("한국어");
  });
  it("undeclared EUC-KR falls back when utf-8 is invalid", () => {
    expect(decodeText(euckr, "text/plain", false)).toBe("한국어");
    expect(decodeText(new Uint8Array([0xff, 0xff, 0xff]), "text/plain", false)).toContain("�");
  });
  it("undeclared Shift_JIS, as Japan's offices give their CSV files, is read as Japanese; other bytes are not", () => {
    // 春分の日 in Shift_JIS
    const jp = concat(strToU8("2027/3/21,"), new Uint8Array([0x8f, 0x74, 0x95, 0xaa, 0x82, 0xcc, 0x93, 0xfa]));
    expect(decodeText(jp, "text/csv", false)).toBe("2027/3/21,春分の日");
    expect(decodeText(concat(strToU8("it"), new Uint8Array([0x92]), strToU8("s")), "text/plain", false)).toBe("it\uFFFDs");
  });
  it("utf-16le BOM", () => {
    expect(decodeText(new Uint8Array([0xff, 0xfe, 0x41, 0x00]), "text/plain", false)).toBe("A");
  });
});
