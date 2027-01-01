// Format detection: magic bytes first, then Content-Type, then the file name or URL path extension.
import { isCfb, openCfb, workbookStream } from "./convert/cfb.js";
import { unzipSync, strFromU8 } from "./deps-zip.js";

export type WebFormat = "html" | "pdf" | "hwp" | "hwpx" | "docx" | "odt" | "pptx" | "xls" | "xlsx" | "image" | "json" | "text" | "binary";
export interface SniffInput { bytes: Uint8Array; contentType: string; filename?: string; url: string }
export interface SniffResult { format: WebFormat; mime: string }

const MIME: Record<WebFormat, string> = {
  html: "text/html", pdf: "application/pdf", hwp: "application/x-hwp", hwpx: "application/hwp+zip",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  odt: "application/vnd.oasis.opendocument.text",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  image: "application/octet-stream", json: "application/json", text: "text/plain", binary: "application/octet-stream",
};
const res = (format: WebFormat, mime?: string): SniffResult => ({ format, mime: mime ?? MIME[format] });
/** The usual media type of a format (a site rule that forces a format uses it). */
export const formatMime = (format: WebFormat): string => MIME[format];

const FORMAT_EXT: Record<WebFormat, string> = {
  html: ".html", pdf: ".pdf", hwp: ".hwp", hwpx: ".hwpx", docx: ".docx", odt: ".odt", pptx: ".pptx", xls: ".xls", xlsx: ".xlsx", json: ".json", text: ".txt", image: ".bin", binary: ".bin",
};
const MIME_EXT: Record<string, string> = {
  "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp", "image/avif": ".avif", "image/bmp": ".bmp",
  "image/x-icon": ".ico", "image/vnd.microsoft.icon": ".ico", "image/tiff": ".tif",
  "text/csv": ".csv", "text/markdown": ".md", "text/xml": ".xml", "application/xml": ".xml", "image/svg+xml": ".svg",
};

/** The file extension a received file is saved with (read_url save_original): from its format, and for images and text its type. */
export function originalExtension(format: WebFormat, mime: string): string {
  const m = mime.split(";")[0]!.trim().toLowerCase();
  if ((format === "image" || format === "text") && Object.hasOwn(MIME_EXT, m)) return MIME_EXT[m]!;
  return FORMAT_EXT[format];
}

const startsWith = (b: Uint8Array, sig: number[], at = 0): boolean => sig.every((v, i) => b[at + i] === v);
const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));

/** The image type its first bytes show (PNG, JPEG, GIF, WebP, AVIF), or undefined. */
export function imageMime(b: Uint8Array): string | undefined {
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47])) return "image/png";
  if (startsWith(b, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(b, ascii("GIF8"))) return "image/gif";
  if (startsWith(b, ascii("RIFF")) && startsWith(b, ascii("WEBP"), 8)) return "image/webp";
  if (startsWith(b, ascii("ftyp"), 4) && (startsWith(b, ascii("avif"), 8) || startsWith(b, ascii("avis"), 8))) return "image/avif";
  return undefined;
}

function zipKind(bytes: Uint8Array): WebFormat | undefined {
  const names: string[] = [];
  let mimetype = "";
  try {
    // Only the small `mimetype` entry is inflated; every other entry is just listed.
    const out = unzipSync(bytes, { filter: (f) => { names.push(f.name); return f.name === "mimetype" && f.originalSize < 1024; } });
    if (out["mimetype"]) mimetype = strFromU8(out["mimetype"]).trim();
  } catch { return undefined; }
  if (mimetype === "application/hwp+zip" || names.includes("Contents/section0.xml")) return "hwpx";
  if (mimetype === MIME.odt) return "odt";
  if (names.includes("word/document.xml")) return "docx";
  if (names.includes("xl/workbook.xml")) return "xlsx";
  if (names.includes("ppt/presentation.xml")) return "pptx";
  return undefined;
}

function hasHwpStream(b: Uint8Array): boolean {
  const needle = new Uint8Array(ascii("HwpSummaryInformation").flatMap((c) => [c, 0]));
  outer: for (let i = 0; i + needle.length <= b.length; i++) {
    if (b[i] !== needle[0]) continue;
    for (let j = 1; j < needle.length; j++) if (b[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

const EXT: Record<string, WebFormat> = {
  html: "html", htm: "html", xhtml: "html", pdf: "pdf", hwp: "hwp", hwpx: "hwpx", docx: "docx", odt: "odt", pptx: "pptx", xlsx: "xlsx",
  json: "json", txt: "text", md: "text", csv: "text", xml: "text",
  svg: "text", png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", avif: "image",
};
const IMAGE_EXT_MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif" };

function extOf(name: string): string | undefined {
  const m = /\.([a-z0-9]+)$/i.exec(name);
  return m?.[1]?.toLowerCase();
}

function fromContentType(ct: string): SniffResult | undefined {
  const t = ct.split(";")[0]!.trim().toLowerCase();
  if (t === "text/html" || t === "application/xhtml+xml") return res("html");
  if (t === "application/pdf") return res("pdf");
  if (t === "application/json" || t.endsWith("+json")) return res("json");
  if (t === "image/svg+xml") return res("text", t);
  if (t.startsWith("image/")) return res("image", t);
  if (t === "application/vnd.hancom.hwpx" || t === "application/hwp+zip") return res("hwpx");
  if (t === "application/x-hwp" || t === "application/vnd.hancom.hwp" || t === "application/haansofthwp") return res("hwp");
  if (t === MIME.docx) return res("docx");
  if (t === MIME.odt) return res("odt");
  if (t === MIME.xlsx) return res("xlsx");
  if (t === MIME.pptx) return res("pptx");
  if (t.startsWith("text/")) return res("text", t);
  return undefined;
}

function utf16Bom(b: Uint8Array): boolean {
  return (b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff);
}

function looksLikeText(b: Uint8Array): boolean {
  if (utf16Bom(b)) return true;
  const n = Math.min(b.length, 1024);
  for (let i = 0; i < n; i++) { const c = b[i]!; if (c === 0 || (c < 9) || (c > 13 && c < 32 && c !== 27)) return false; }
  return b.length > 0;
}

// Decoded text without BOM; UTF-16 only with a BOM, otherwise UTF-8.
function textOf(b: Uint8Array): string {
  return new TextDecoder(utf16Bom(b) ? (b[0] === 0xff ? "utf-16le" : "utf-16be") : "utf-8").decode(b);
}

function isJson(b: Uint8Array): boolean {
  const s = textOf(b);
  const first = s.trimStart()[0];
  if (first !== "{" && first !== "[") return false;
  try { JSON.parse(s); return true; } catch { return false; }
}

function startsLikeHtml(b: Uint8Array): boolean {
  let s = textOf(b.subarray(0, 2048)).toLowerCase();
  for (;;) {
    const t = s.trimStart();
    if (t.startsWith("<!--")) { const e = t.indexOf("-->"); if (e < 0) return false; s = t.slice(e + 3); continue; }
    if (t.startsWith("<?xml")) { const e = t.indexOf("?>"); if (e < 0) return false; s = t.slice(e + 2); continue; }
    s = t;
    break;
  }
  return /^<(!doctype\s+html|html|head|body)\b/.test(s);
}

function hasPdfMagic(b: Uint8Array): boolean {
  const n = Math.min(b.length, 1024) - 4;
  for (let i = 0; i <= n; i++) if (startsWith(b, ascii("%PDF"), i)) return true;
  return false;
}

function isOldWorkbook(b: Uint8Array): boolean {
  if (!isCfb(b)) return false;
  try { return workbookStream(openCfb(b)) !== undefined; } catch { return false; }
}

export function sniff(r: SniffInput): SniffResult {
  const { bytes } = r;
  // %PDF at the very start is a PDF whatever the header says. Further in (some servers put junk first) it counts only
  // when the header does not say html or text: a page may simply mention "%PDF".
  if (startsWith(bytes, ascii("%PDF"))) return res("pdf");
  const declared = fromContentType(r.contentType)?.format;
  if (declared !== "html" && declared !== "text" && hasPdfMagic(bytes)) return res("pdf");
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) { const k = zipKind(bytes); if (k) return res(k); }
  if (startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0]) && (/\.hwp$/i.test(r.filename ?? "") || hasHwpStream(bytes))) return res("hwp");
  // By what it holds, never by name or type: many servers call an HTML table .xls and application/vnd.ms-excel.
  if (isOldWorkbook(bytes)) return res("xls");
  const img = imageMime(bytes);
  if (img) return res("image", img);

  const byType = fromContentType(r.contentType);
  let urlPath = "";
  try { urlPath = new URL(r.url).pathname; } catch { /* ignore */ }
  const ext = (r.filename ? extOf(r.filename) : undefined) ?? extOf(urlPath);
  // Servers often mislabel JSON as text/html or text/plain; other specific types are trusted.
  if (byType && byType.format !== "text" && byType.format !== "html") return byType;
  if (!byType && ext && EXT[ext]) {
    const f = EXT[ext]!;
    return f === "image" ? res("image", IMAGE_EXT_MIME[ext]) : res(f);
  }
  if (byType || looksLikeText(bytes)) {
    if (isJson(bytes)) return res("json");
    if (byType) return byType;
    return startsLikeHtml(bytes) ? res("html") : res("text");
  }
  return res("binary");
}
