// Minimal ustar reader for npm tarballs: regular files and directories, GNU long names (`L`) and pax `path=` records.
// Symlinks, hard links and devices are skipped (an extracted link could point outside the install directory).
import { SonbalError } from "./types.js";

export interface TarEntry { path: string; type: "file" | "dir"; data: Uint8Array }

const BLOCK = 512;

function cstr(b: Uint8Array, from: number, len: number): string {
  let end = from;
  while (end < from + len && b[end] !== 0) end++;
  return new TextDecoder().decode(b.subarray(from, end));
}

function octal(b: Uint8Array, from: number, len: number): number {
  const s = cstr(b, from, len).trim();
  if (!s) return 0;
  if (!/^[0-7]+$/.test(s)) throw new SonbalError("bad_request", "the module archive has a malformed header");
  return parseInt(s, 8);
}

/** The `path` record of a pax extended header ("<len> path=<value>\n" records). */
function paxPath(data: Uint8Array): string | undefined {
  let at = 0;
  let found: string | undefined;
  while (at < data.length) {
    const sp = data.indexOf(0x20, at);
    if (sp < 0) break;
    const len = parseInt(new TextDecoder().decode(data.subarray(at, sp)), 10);
    if (!Number.isFinite(len) || len <= 0 || at + len > data.length) break;
    const rec = new TextDecoder().decode(data.subarray(sp + 1, at + len - 1));   // drop the trailing newline
    if (rec.startsWith("path=")) found = rec.slice(5);
    at += len;
  }
  return found;
}

/** Entries of an uncompressed tar archive, in order. Throws `bad_request` on a truncated or malformed archive. */
export function readTar(buf: Uint8Array): TarEntry[] {
  const out: TarEntry[] = [];
  let at = 0;
  let longName: string | undefined;
  let paxName: string | undefined;
  while (at + BLOCK <= buf.length) {
    const h = buf.subarray(at, at + BLOCK);
    if (h.every((x) => x === 0)) break;
    const size = octal(h, 124, 12);
    const type = String.fromCharCode(h[156] || 0x30);   // a NUL type byte means a regular file (old tar)
    const start = at + BLOCK;
    if (start + size > buf.length) throw new SonbalError("bad_request", "the module archive is truncated");
    const data = buf.subarray(start, start + size);
    at = start + Math.ceil(size / BLOCK) * BLOCK;
    if (type === "L") { longName = cstr(data, 0, data.length); continue; }
    if (type === "x") { paxName = paxPath(data) ?? paxName; continue; }
    if (type === "g") continue;   // global pax header: no per-entry data we need
    const prefix = cstr(h, 257, 5) === "ustar" ? cstr(h, 345, 155) : "";
    const base = cstr(h, 0, 100);
    const path = paxName ?? longName ?? (prefix ? `${prefix}/${base}` : base);
    longName = undefined;
    paxName = undefined;
    if (type === "0" || type === "7") out.push({ path, type: "file", data });
    else if (type === "5") out.push({ path, type: "dir", data: new Uint8Array(0) });
    // anything else (symlink "2", hard link "1", devices): skipped on purpose
  }
  return out;
}
