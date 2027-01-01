// save: writes a whole answer to a csv, json or ndjson file (or a text answer to .md, any value to .txt), so a large result never has to
// pass through the AI's context. The format follows the file extension. Nothing is overwritten (name-1.ext,
// name-2.ext, ...), the text is redacted before it is written, and the file is put in place atomically.
// saveOriginal writes a file read from the web byte for byte (read_url save_original), under the same rules.
import { closeSync, constants, copyFileSync, linkSync, mkdirSync, openSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Config } from "./config.js";
import type { Paths } from "./paths.js";
import type { Redactor } from "./redact.js";
import { getAt, isObj, largestRecordList } from "./envelope.js";
import { numbersOf, type ColumnNumbers } from "./numbers.js";
import { rowsInText } from "./text-rows.js";
import { SonbalError } from "./types.js";

export interface SaveResult { saved: string; rows: number; columns: string[]; head: unknown[]; numbers?: Record<string, ColumnNumbers>; whole_answer?: string;
  /** A text answer saved as rows: which part of it. */
  rows_from?: string;
  /** A .csv with letters that Excel may show garbled: how to open it there. */
  in_excel?: string }
/** A text answer saved as .md or .txt. */
export interface TextSaveResult { saved: string; chars: number }
/** A received file saved as it came. */
export interface OriginalSaveResult { saved: string; bytes: number }

export interface SaveOptions {
  data: unknown; name: string; paths: Paths; config: Config; redactor: Redactor; route: "local" | "remote" | "cli" | "admin" | "attached";
  /** Path of the list inside `data` the rows come from, when the caller knows it (default: the largest list of records). */
  main?: ReadonlyArray<string | number> | null;
}

const HEAD_ROWS = 5;
/**
 * The most characters the head may take. A row can be a whole answer (Yahoo's chart.result is one row holding every
 * timestamp and quote), so the head keeps each row's plain fields and stops at this size.
 */
const HEAD_MAX_CHARS = 1500;

/** The first rows for the summary, each cut to its plain (non-object) fields, within HEAD_MAX_CHARS. */
export function boundedHead(rows: unknown[]): unknown[] {
  const out: unknown[] = [];
  let used = 2;
  for (const r of rows.slice(0, HEAD_ROWS)) {
    let row: unknown = r;
    if (isObj(r)) {
      const plain = Object.entries(r).filter(([, v]) => v === null || typeof v !== "object");
      const nested = Object.keys(r).length - plain.length;
      row = { ...Object.fromEntries(plain), ...(nested > 0 ? { _nested_fields: nested } : {}) };
    } else if (r !== null && typeof r === "object") {
      row = { _items: Array.isArray(r) ? r.length : 0 };
    }
    const size = (JSON.stringify(row) ?? "null").length + 1;
    if (used + size > HEAD_MAX_CHARS) break;
    out.push(row); used += size;
  }
  return out;
}
/** .jsonl is .ndjson by its other name. */
const FORMATS = [".csv", ".json", ".ndjson", ".jsonl", ".md", ".txt"];
/** No byte order mark is written, as programs would read it into the first column's name; Excel then guesses a Korean PC's own code page. */
const IN_EXCEL = "UTF-8 without a byte order mark: a double click in Excel can show Korean and other non-Latin letters garbled. In Excel use Data > From Text/CSV and choose 65001: Unicode (UTF-8); tell the user when they will open it there";
/** The formats that hold text as it is: .md a text answer only (read_url's), .txt any value (a text as it is, else its JSON). */
const TEXT_FORMATS = [".md", ".txt"];
/** The extensions a saved original may have: those of the formats the web reader tells apart (src/web/sniff.ts). */
export const ORIGINAL_EXTENSIONS: readonly string[] = [
  ".html", ".pdf", ".hwp", ".hwpx", ".docx", ".odt", ".pptx", ".xlsx", ".json", ".txt", ".csv", ".md", ".xml", ".svg",
  ".png", ".jpg", ".gif", ".webp", ".avif", ".bmp", ".ico", ".tif", ".bin",
];
const NOT_TEXT = "A .md file holds a text answer (read_url); this answer is data: save it as .json, .csv or .ndjson.";
/** Device names Windows reserves, with or without an extension (CON, nul.txt, COM1.csv ...). */
const RESERVED = /^(con|prn|aux|nul|com[0-9\xb9\xb2\xb3]|lpt[0-9\xb9\xb2\xb3])(\..*)?$/i;
const FILE_NAME_MAX_BYTES = 200;
const MAX_EXT_CHARS = 10;

const reservedName = (name: string): boolean => RESERVED.test(name.replace(/[. ]+$/, ""));

/**
 * A file name from elsewhere (a web server's Content-Disposition, an address path) made safe to save under: its last
 * path segment, control and Windows-invalid characters replaced, leading and trailing dots and spaces dropped, a
 * reserved device name prefixed with "_", at most 200 UTF-8 bytes (the extension kept). Never empty, "." or "..".
 */
export function safeFileName(raw: string): string {
  let name = (raw.split(/[\\/]/).pop() ?? "")
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_")
    .replace(/^[. ]+|[. ]+$/g, "")
    .trim();
  if (name === "") return "download";
  if (reservedName(name)) name = `_${name}`;
  if (Buffer.byteLength(name) <= FILE_NAME_MAX_BYTES) return name;
  const ext = extname(name);
  const keep = ext.length > 1 && ext.length <= MAX_EXT_CHARS + 1 ? ext : "";
  const stem = [...name.slice(0, name.length - keep.length)];
  while (stem.length > 1 && Buffer.byteLength(stem.join("") + keep) > FILE_NAME_MAX_BYTES) stem.pop();
  return stem.join("").replace(/[. ]+$/, "") + keep;
}

function rowsOf(data: unknown, main: SaveOptions["main"]): unknown[] | null {
  if (main) {
    const cur = getAt(data, [...main]);
    if (Array.isArray(cur)) return cur;
  }
  if (Array.isArray(data)) return data;
  const path = largestRecordList(data);
  return path === null ? null : (getAt(data, path) as unknown[]);
}

function columnsOf(rows: unknown[]): string[] {
  const seen = new Set<string>();
  for (const r of rows) if (isObj(r)) for (const k of Object.keys(r)) seen.add(k);
  return [...seen];
}

/** A number as pages and providers write it: -1.5, -32,611, +6.7 %, 1e-5. Nothing a spreadsheet would run. */
const NUMBER = /^[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s?%?$/;

function csvCell(v: unknown): string {
  if (v === undefined || v === null) return "";
  let s = typeof v === "object" ? JSON.stringify(v) : String(v);
  // A text a spreadsheet would run as a formula (=, +, -, @, tab, CR first) is written as text with a leading '; a
  // number such as -1.5 stays a number.
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(s) && !NUMBER.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** RFC 4180: CRLF line ends, fields with a comma, quote, CR or LF quoted, inner quotes doubled. */
function toCsv(rows: unknown[], columns: string[]): string {
  if (rows.length === 0) return "";   // an empty list is an empty file: there are no keys to make a header from
  const lines = [columns.map(csvCell).join(",")];
  for (const r of rows) {
    lines.push(isObj(r) ? columns.map((c) => csvCell(r[c])).join(",") : csvCell(r));
  }
  return lines.join("\r\n") + "\r\n";
}

const same = (a: string, b: string): boolean => (process.platform === "win32" || process.platform === "darwin" ? a.toLowerCase() === b.toLowerCase() : a === b);

function inside(dir: string, target: string): boolean {
  const rel = relative(resolve(dir), resolve(target));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** realpath of the deepest existing ancestor of p, with the missing tail put back: follows junctions and symlinks. */
function realDeep(p: string): string {
  const tail: string[] = [];
  let cur = resolve(p);
  for (;;) {
    try { return join(realpathSync.native(cur), ...tail.reverse()); } catch { /* not there yet */ }
    const up = dirname(cur);
    if (up === cur) return resolve(p);
    tail.push(cur.slice(up.length).replace(/^[\\/]+/, ""));
    cur = up;
  }
}

/** Under files.save: listed, the target must lie in the workspace or a listed folder once links are followed. */
function allowed(target: string, paths: Paths, config: Config): boolean {
  const real = realDeep(target);
  return [paths.workspace, ...config.files.dirs].some((d) => inside(d, target) && inside(realDeep(d), real));
}

function targetOf(name: string, paths: Paths, config: Config): string {
  if (name.trim() === "" || /[\0]/.test(name)) throw new SonbalError("bad_request", "save needs a file name, e.g. rates.csv.");
  // Every segment of a name in the workspace; an absolute path only on Windows, where those names really are devices
  // (elsewhere a folder such as /srv/aux is an ordinary folder).
  const segments = isAbsolute(name) && process.platform !== "win32" ? [] : name.split(/[\\/]/);
  const reserved = segments.find((segment) => segment !== "" && reservedName(segment));
  if (reserved !== undefined) {
    throw new SonbalError("bad_request", `"${reserved}" is a device name Windows reserves (CON, PRN, AUX, NUL, COM1-9, LPT1-9); choose another name.`);
  }
  if (isAbsolute(name)) {
    const target = resolve(name);
    if (config.files.save === "listed" && !allowed(target, paths, config)) {
      throw new SonbalError("blocked_by_policy", `Saving outside the workspace and the listed folders is not allowed (config files.save: listed).`, {
        next_steps: [`Save into the workspace with a plain file name, or add the folder to files.dirs in the config (unless files.save is locked on the admin page).`],
      });
    }
    return target;
  }
  const target = resolve(paths.workspace, name);
  if (!inside(paths.workspace, target) || same(target, resolve(paths.workspace))) {
    throw new SonbalError("bad_request", `The name "${name}" leaves the workspace folder.`, {
      next_steps: ["Use a plain file name (a sub folder of the workspace is fine); an absolute path is allowed unless config files.save is listed."],
    });
  }
  if (config.files.save === "listed" && !allowed(target, paths, config)) {
    throw new SonbalError("blocked_by_policy", "The workspace path points outside through a link (config files.save: listed).", {
      next_steps: ["Save to a folder that is not a link, or set files.save to anywhere (unless it is locked on the admin page)."],
    });
  }
  return target;
}

/** Names tried one by one before the folder is read for the highest number taken. */
const NAMES_TRIED = 5;
/** The last number given to a name, so that the next file of it need not look at all. */
const lastNumber = new Map<string, number>();
const LAST_NUMBERS_MAX = 1_000;
/** The highest N of stem-N.ext in the folder, 0 without one. */
function highestNumber(stem: string, ext: string): number {
  const before = `${basename(stem)}-`.toLowerCase(), after = ext.toLowerCase();
  let highest = 0;
  for (const given of readdirSync(dirname(stem))) {
    const name = given.toLowerCase();
    if (!name.startsWith(before) || !name.endsWith(after)) continue;
    const n = name.slice(before.length, name.length - after.length);
    if (/^[1-9]\d{0,8}$/.test(n)) highest = Math.max(highest, Number(n));
  }
  return highest;
}

/** Writes `content` to a new file next to `target` (name-1, name-2, ... when taken) and returns its path. Never overwrites. */
function writeNew(target: string, content: string | Uint8Array): string {
  mkdirSync(dirname(target), { recursive: true });
  const ext = extname(target);
  const stem = target.slice(0, target.length - ext.length);
  const tmp = join(dirname(target), `.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
  const fd = openSync(tmp, "wx", 0o600);   // results may hold account data: owner-only where the OS has modes
  try {
    try { if (typeof content === "string") writeFileSync(fd, content, "utf8"); else writeFileSync(fd, content); } finally { closeSync(fd); }
    // A program that saved each part of a long collection under one name had 1,400 of them: every save tried them all, and the
    // daemon stood still for 3 to 4 s each time (2027-01-01).
    const done = (dest: string, n: number): string => {
      if (n > 0) { lastNumber.delete(target); lastNumber.set(target, n); if (lastNumber.size > LAST_NUMBERS_MAX) lastNumber.delete(lastNumber.keys().next().value!); }
      return dest;
    };
    let looked = false;
    for (let n = 0; ; n++) {
      if (n === 1) n = (lastNumber.get(target) ?? 0) + 1;
      else if (n > NAMES_TRIED && !looked) { looked = true; n = Math.max(n, highestNumber(stem, ext) + 1); }
      const dest = n === 0 ? target : `${stem}-${n}${ext}`;
      try {
        linkSync(tmp, dest);                // fails when dest exists, so a file is never replaced
        return done(dest, n);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "EEXIST") continue;
        // The file system has no hard links (some network or FAT volumes): a copy that fails when the name is taken.
        try {
          copyFileSync(tmp, dest, constants.COPYFILE_EXCL);
          return done(dest, n);
        } catch (c) {
          if ((c as NodeJS.ErrnoException).code !== "EEXIST") throw c;
        }
      }
    }
  } finally {
    try { unlinkSync(tmp); } catch { /* already renamed or removed */ }
  }
}

/**
 * A name given without a format ("ndx_5y_daily") with one that holds the answer: .md for a page's text, .json for data.
 * The answer's `saved` says the whole name.
 */
export function withFormat(name: string, text: boolean): string {
  const base = name.trimEnd();
  if (base === "" || /[\\/.]$/.test(base) || extname(base) !== "") return name;
  return base + (text ? ".md" : ".json");
}

/** The format part of a save: a name and an extension csv, json, ndjson, md or txt. Used for a file that is written elsewhere (a PC). */
export function checkSaveFormat(name: string): { ext: string } {
  if (name.trim() === "" || /[\0]/.test(name)) throw new SonbalError("bad_request", "save needs a file name, e.g. rates.csv.");
  const ext = extname(name).toLowerCase();
  if (!FORMATS.includes(ext)) {
    throw new SonbalError("bad_request", `Cannot save as "${ext || name}": the file name must end in ${FORMATS.join(", ")}.`, {
      next_steps: [...(/^\.xls[xm]?$/.test(ext) ? ["For Excel name it .csv: Excel opens that."] : []), "Name the file rates.csv, rates.json or rates.ndjson (a text answer such as read_url's: page.md; any value as text: out.txt)."],
    });
  }
  return { ext };
}

/**
 * Where a file of this session would go, before its format is known: route, name, containment and policy. Throws
 * SonbalError; returns the target path (before numbering).
 */
export function checkSaveTarget(o: Pick<SaveOptions, "name" | "paths" | "config" | "route">): string {
  if (o.route === "remote" || o.route === "attached") {
    throw new SonbalError("bad_request", "A remote session cannot receive a file on the user's computer.", {
      next_steps: ["page with offset=next_offset instead"],
    });
  }
  return targetOf(o.name, o.paths, o.config);
}

/**
 * Everything about a save that can be known before the request runs: route, name, extension, containment and
 * policy. Throws SonbalError; returns the target path (before numbering) and the format.
 */
export function checkSave(o: Pick<SaveOptions, "name" | "paths" | "config" | "route">): { target: string; ext: string } {
  const target = checkSaveTarget(o);
  return { target, ext: checkSaveFormat(target).ext };
}

/** Refuses data that a file of this extension cannot hold: .md takes a text answer only. */
export function checkSaveData(ext: string, data: unknown): void {
  if (ext === ".md" && typeof data !== "string") throw new SonbalError("bad_request", NOT_TEXT, { next_steps: ["Save it as .json instead."] });
}

/** An address that answers with JSON is shown as one fenced block; a file of data gets the value, not the block's text. */
function dataOfPage(data: unknown): unknown {
  const m = typeof data === "string" ? /^\s*(`{3,})json\n([\s\S]*)\n\1\s*$/.exec(data) : null;
  if (!m) return data;
  try { return JSON.parse(m[2]!) as unknown; } catch { return data; }   // more than one block, or cut
}

/**
 * A whole answer to a file: a text answer to .md as it is (keys masked); to .txt a text as it is and any other value as
 * its JSON text (browser_run's value); anything else through saveData.
 */
export function saveAnswer(o: SaveOptions): SaveResult | TextSaveResult {
  const { target, ext } = checkSave(o);
  if (!TEXT_FORMATS.includes(ext)) return saveData({ ...o, data: dataOfPage(o.data) });
  checkSaveData(ext, o.data);
  const raw = typeof o.data === "string" ? o.data : JSON.stringify(o.data ?? null, null, 2) + "\n";
  const text = o.redactor.redact(raw);
  return { saved: writeNew(target, text), chars: text.length };
}

/**
 * A received file written byte for byte (read_url save_original), under the save rules of this session. The
 * extension must be one of ORIGINAL_EXTENSIONS (the caller picks it from the received format). Throws SonbalError.
 */
export function saveOriginal(o: Pick<SaveOptions, "name" | "paths" | "config" | "route"> & { bytes: Uint8Array }): OriginalSaveResult {
  const target = checkSaveTarget(o);
  const ext = extname(target).toLowerCase();
  if (!ORIGINAL_EXTENSIONS.includes(ext)) {
    throw new SonbalError("bad_request", `Cannot keep the original as "${ext || basename(target)}": a saved original ends in one of ${ORIGINAL_EXTENSIONS.join(", ")}.`);
  }
  return { saved: writeNew(target, o.bytes), bytes: o.bytes.length };
}

/**
 * A fetched file written byte for byte under the save rules of this session (browser_run's sonbal.fetchFile): any
 * extension, as the site named it, never replacing a file. Throws SonbalError.
 */
export function saveFile(o: Pick<SaveOptions, "name" | "paths" | "config" | "route"> & { bytes: Uint8Array }): OriginalSaveResult {
  return { saved: writeNew(checkSaveTarget(o), o.bytes), bytes: o.bytes.length };
}

export function saveData(o: SaveOptions): SaveResult {
  const { target, ext } = checkSave(o);
  // saveAnswer writes the text formats.
  if (ext === ".md") checkSaveData(ext, null);
  if (ext === ".txt") throw new SonbalError("bad_request", "A .txt file is written as text (saveAnswer); rows go to .csv, .json or .ndjson.");
  // A page or a provider's CSV is text: a file of rows gets the table in it.
  const inText = typeof o.data === "string" && ext !== ".json" ? rowsInText(o.data) : undefined;
  const rows = inText?.rows ?? rowsOf(o.data, o.main);
  let text: string;
  if (ext === ".json") {
    text = JSON.stringify(o.data ?? null, null, 2) + "\n";
  } else {
    if (rows === null) {
      const page = typeof o.data === "string";
      throw new SonbalError("bad_request", page ? `The text has no table to write as ${ext}.` : `The answer has no list of rows to write as ${ext}.`, {
        next_steps: [page ? "Save it as .md instead (the whole text). A table the page draws by script may come with render: \"always\"." : "Save it as .json instead (the whole answer)."],
      });
    }
    if (!rows.every(isObj)) {
      throw new SonbalError("bad_request", `${ext} needs rows that are records; this list holds plain values.`, {
        next_steps: ["Save it as .json instead."],
      });
    }
    text = ext === ".csv" ? toCsv(rows, columnsOf(rows)) : rows.map((r) => JSON.stringify(r) ?? "null").join("\n") + (rows.length ? "\n" : "");
  }
  const saved = writeNew(target, o.redactor.redact(text));
  // The .json holds the whole answer; the length and head of a bare list inside it (timestamps) read as if only that were saved.
  if (ext === ".json" && rows !== null && !rows.every(isObj) && isObj(o.data)) return { saved, rows: 0, columns: Object.keys(o.data), head: [], whole_answer: "the whole answer as it came, not only one list of it" };
  const numbers = rows !== null && rows.every(isObj) ? numbersOf(rows) : undefined;
  return { saved, rows: rows?.length ?? 0, columns: rows ? columnsOf(rows) : [], head: rows ? boundedHead(rows) : [], ...(numbers !== undefined ? { numbers } : {}), ...(ext === ".csv" && /[^\u0000-\u024f\u2000-\u22ff]/.test(text) ? { in_excel: IN_EXCEL } : {}), ...(inText !== undefined ? { rows_from: inText.from } : {}) };
}
