// Zip reading shared by the document converters: inflate only the wanted entries, under size caps,
// and check every inflated entry against the central directory (fflate silently truncates an entry
// whose declared size is forged, so the size and CRC32 are verified here).
import { SonbalError } from "../../core/types.js";
import { DOMParser, Inflate, strFromU8, unzipSync } from "../deps.js";

const MB = 1024 * 1024;
/** One entry larger than this is refused: XML this big would be parsed into a DOM. */
export const MAX_ENTRY_BYTES = 30 * MB;
/** All inflated entries together. */
export const MAX_INFLATED_BYTES = 100 * MB;

function tooBig(what: string, cap: number): SonbalError {
  return new SonbalError("bad_request", `the document expands beyond ${Math.round(cap / MB)} MB${what}`);
}

let crcTable: Uint32Array | undefined;
export function crc32(data: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = crcTable[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export interface CentralEntry {
  crc: number;
  /** Inflated size as declared (0xffffffff for zip64). */
  size: number;
  /** 0 stored, 8 deflate. */
  method: number;
  compressedSize: number;
  /** Offset of the entry's local header. */
  offset: number;
}

/** Entries of the central directory (the authoritative record); empty when it cannot be found. Entries with zip64 sizes (0xffffffff) are not verified (skipped, zip64). */
export function centralDirectory(bytes: Uint8Array): Map<string, CentralEntry> {
  const out = new Map<string, CentralEntry>();
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return out;
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  for (let n = 0; n < count && p + 46 <= bytes.length && v.getUint32(p, true) === 0x02014b50; n++) {
    const nameLen = v.getUint16(p + 28, true);
    const utf8 = (v.getUint16(p + 8, true) & 2048) !== 0; // general purpose bit 11; otherwise the name is latin1, as in fflate
    const name = strFromU8(bytes.subarray(p + 46, p + 46 + nameLen), !utf8);
    out.set(name, {
      crc: v.getUint32(p + 16, true), size: v.getUint32(p + 24, true), method: v.getUint16(p + 10, true),
      compressedSize: v.getUint32(p + 20, true), offset: v.getUint32(p + 42, true),
    });
    p += 46 + nameLen + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
  }
  return out;
}

/** Inflates the entries `want` accepts. Throws bad_request for non-zip bytes, a zip bomb or a damaged entry. */
export function readZip(
  bytes: Uint8Array,
  want: (name: string) => boolean,
  caps: { entry?: number; total?: number } = {},
): Record<string, Uint8Array> {
  const entryCap = caps.entry ?? MAX_ENTRY_BYTES;
  const totalCap = caps.total ?? MAX_INFLATED_BYTES;
  let declared = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, {
      filter: (f) => {
        if (!want(f.name)) return false;
        // Only XML/text entries are parsed into a DOM, so only they get the per-entry cap; pictures count toward the total.
        if (/\.(xml|rels)$/i.test(f.name) && f.originalSize > entryCap) throw tooBig(` (${f.name})`, entryCap);
        declared += f.originalSize;
        if (declared > totalCap) throw tooBig("", totalCap);
        return true;
      },
    });
  } catch (e) {
    if (e instanceof SonbalError) throw e;
    throw new SonbalError("bad_request", `the file is not a readable ZIP-based document (${e instanceof Error ? e.message : "unknown error"})`);
  }
  const central = centralDirectory(bytes);
  for (const [name, data] of Object.entries(files)) {
    const entry = central.get(name);
    if (entry && entry.size !== 0xffffffff && (data.length !== entry.size || crc32(data) !== entry.crc)) {
      throw new SonbalError("bad_request", `the document is damaged (${name})`);
    }
  }
  return files;
}

/** Compressed bytes pushed per step while streaming: deflate expands at most ~1032x, so one step adds at most ~4 MB. */
const STREAM_STEP = 4096;

/**
 * Inflates the start of one entry, chunk by chunk, until `take` says it has enough (returns true), `maxBytes` of output
 * were taken, or the entry ends. Nothing past that is inflated, so a sheet of any size costs at most about `maxBytes`.
 * The CRC cannot be checked on a part; the caller says the data is a head. Throws bad_request for a damaged entry.
 */
export function inflateHead(bytes: Uint8Array, name: string, entry: CentralEntry, maxBytes: number, take: (chunk: Uint8Array) => boolean): { ended: boolean } {
  const damaged = (why: string) => new SonbalError("bad_request", `the document is damaged (${name}: ${why})`);
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const p = entry.offset;
  if (p + 30 > bytes.length || v.getUint32(p, true) !== 0x04034b50) throw damaged("no local header");
  const start = p + 30 + v.getUint16(p + 26, true) + v.getUint16(p + 28, true);
  if (entry.compressedSize === 0xffffffff) throw damaged("zip64 entries are not read");
  const end = start + entry.compressedSize;
  if (end > bytes.length) throw damaged("the entry runs past the end of the file");
  let taken = 0;
  let stop = false;
  let ended = false;
  const give = (chunk: Uint8Array, final: boolean): void => {
    if (stop) return;
    const room = maxBytes - taken;
    const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
    taken += part.length;
    if (take(part) || taken >= maxBytes) stop = true;
    else if (final) ended = true;
  };
  if (entry.method === 0) {   // stored: the bytes as they are, in the same steps
    const step = STREAM_STEP * 64;
    for (let at = start; !stop && !ended; at += step) give(bytes.subarray(at, Math.min(end, at + step)), at + step >= end);
    return { ended };
  }
  if (entry.method !== 8) throw damaged(`compression method ${entry.method} is not read`);
  const inflate = new Inflate();
  inflate.ondata = give;
  try {
    for (let at = start; at < end && !stop; at += STREAM_STEP) inflate.push(bytes.subarray(at, Math.min(end, at + STREAM_STEP)), at + STREAM_STEP >= end);
  } catch (e) {
    throw damaged(e instanceof Error ? e.message : "inflate failed");
  }
  return { ended };
}

export type XmlDoc = ReturnType<DOMParser["parseFromString"]>;
export type XmlEl = NonNullable<XmlDoc["documentElement"]>;

export function parseXml(bytes: Uint8Array | string): XmlDoc {
  return new DOMParser().parseFromString(typeof bytes === "string" ? bytes : strFromU8(bytes), "text/xml");
}

/** An attribute's value; the parser leaves &amp;, &lt; and &gt; in it as written. */
export const xmlAttr = (e: XmlEl, name: string): string | null => e.getAttribute(name)?.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&") ?? null;

/** Element name without its namespace prefix. */
export const local = (e: { tagName: string }): string => e.tagName.slice(e.tagName.indexOf(":") + 1);
export const childElements = (e: XmlEl): XmlEl[] => Array.from(e.children) as XmlEl[];
