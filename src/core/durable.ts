// Durable state files: write to a temp file, fsync, rename over the target, fsync the folder, optionally keep a .bak.
// The repairing read turns a damaged file (empty, zero-filled, unparsable) into a restore from .bak or an explicit reset.
import * as nodeFs from "node:fs";
import { open, readFile, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { BRAND } from "../brand.js";
import type { Logger } from "./log.js";
import type { Notices } from "./notices.js";

/** The fs calls writeDurable and readDurable make (a recording fake in tests). */
export interface DurableFs {
  openSync: typeof nodeFs.openSync; writeSync: typeof nodeFs.writeSync; fsyncSync: typeof nodeFs.fsyncSync;
  closeSync: typeof nodeFs.closeSync; renameSync: typeof nodeFs.renameSync; readFileSync: typeof nodeFs.readFileSync;
  existsSync: typeof nodeFs.existsSync; unlinkSync: typeof nodeFs.unlinkSync; copyFileSync: typeof nodeFs.copyFileSync;
}

export interface WriteDurableOptions {
  /** Keep the previous version, when it passes `valid`, as `<path>.bak`. */
  backup?: boolean;
  mode?: number;
  /** Whether the current file's bytes are worth keeping as .bak (default: not empty and not zero-filled). */
  valid?: (bytes: Buffer) => boolean;
  fs?: DurableFs;
}

const RENAME_TRIES = 5;
/** Pause between rename tries (Windows: a virus scanner or indexer briefly holding the file). */
const RENAME_RETRY_MS = 50;
const RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const codeOf = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;

export function isZeroFilled(bytes: Uint8Array): boolean {
  for (const b of bytes) if (b !== 0) return false;
  return true;
}
const defaultValid = (b: Buffer): boolean => b.length > 0 && !isZeroFilled(b);

function sleepSync(ms: number): void {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no wait available: retry at once */ }
}

/** Test hook (kill-9 test): sleeps between the temp-file write and the rename so a kill can land in that window. Off unless the variable is set. */
function testPause(): void {
  const ms = Number(process.env[`${BRAND.envPrefix}_TEST_DURABLE_PAUSE_MS`]);
  if (ms > 0) sleepSync(ms);
}

/**
 * Test hook: unit tests write thousands of small files for homes that live a moment, and power loss is nothing they can
 * show; the tests of this file watch the calls through their own `fs`. Never set outside tests.
 */
export const testsSkipSync = (): boolean => process.env[`${BRAND.envPrefix}_TEST_NO_FSYNC`] === "1";
const noSync = (fs: DurableFs): boolean => fs === (nodeFs as unknown as DurableFs) && testsSkipSync();

function tmpName(path: string): string {
  return `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
}

/** Writes `data` to a fresh temp file and fsyncs it; returns the temp name. A failure removes the temp file. */
function writeTemp(fs: DurableFs, path: string, data: string | Uint8Array, mode: number | undefined): string {
  const tmp = tmpName(path);
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, "w", mode);
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    let off = 0;
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
    if (!noSync(fs)) fs.fsyncSync(fd);
    const done = fd; fd = undefined;
    fs.closeSync(done);
    testPause();
    return tmp;
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already failing */ } }
    try { fs.unlinkSync(tmp); } catch { /* may not exist */ }
    throw e;
  }
}

function renameRetrying(fs: DurableFs, from: string, to: string): void {
  for (let i = 1; ; i++) {
    try { fs.renameSync(from, to); return; } catch (e) {
      const code = codeOf(e);
      if (i >= RENAME_TRIES || !code || !RETRY_CODES.has(code)) {
        try { fs.unlinkSync(from); } catch { /* temp file already gone */ }
        throw e;
      }
      sleepSync(RENAME_RETRY_MS);
    }
  }
}

/** fsync of the folder makes the rename itself durable. Windows refuses to open a folder; that is skipped, not an error. */
export function syncFolder(fs: DurableFs, dir: string): void {
  if (noSync(fs)) return;
  let fd: number;
  try { fd = fs.openSync(dir, "r"); } catch { return; }
  try { fs.fsyncSync(fd); } catch (e) {
    const code = codeOf(e);
    if (code !== "EISDIR" && code !== "EPERM" && code !== "EINVAL" && code !== "ENOTSUP") throw e;
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

/** Makes a file's new directory entry durable (a created file, as writeDurable does for a rename); skipped where the platform refuses. */
export function syncDir(dir: string): void { syncFolder(nodeFs as unknown as DurableFs, dir); }

export function writeDurable(path: string, data: string | Uint8Array, o: WriteDurableOptions = {}): void {
  const fs = o.fs ?? (nodeFs as unknown as DurableFs);
  if (o.backup) {
    let current: Buffer | undefined;
    try { current = fs.existsSync(path) ? (fs.readFileSync(path) as Buffer) : undefined; } catch { current = undefined; }
    if (current && (o.valid ?? defaultValid)(current)) {
      // Only the .bak step failing keeps the old .bak and goes on: the new version still gets written.
      try {
        const bakTmp = writeTemp(fs, `${path}.bak`, current, o.mode);
        renameRetrying(fs, bakTmp, `${path}.bak`);
      } catch { /* the previous .bak stays */ }
    }
  }
  const tmp = writeTemp(fs, path, data, o.mode);
  renameRetrying(fs, tmp, path);
  syncFolder(fs, dirname(path));
}

/**
 * The same without holding up the process: the waits for the disk are awaited. For what may be lost in a crash and is written all
 * the time. `current` is asked right before the file is put in place: false when a newer version was written meanwhile.
 */
export async function writeDurableSoon(path: string, data: string, o: { backup: boolean; valid: (current: Buffer) => boolean; current: () => boolean }): Promise<void> {
  const put = async (to: string, bytes: string | Uint8Array): Promise<void> => {
    const tmp = tmpName(to);
    try {
      const f = await open(tmp, "w");
      try { await f.writeFile(bytes); if (!testsSkipSync()) await f.sync(); } finally { await f.close(); }
      if (o.current()) { nodeFs.renameSync(tmp, to); return; }
    } catch (e) { await unlink(tmp).catch(() => undefined); throw e; }
    await unlink(tmp).catch(() => undefined);
  };
  if (o.backup) {
    const now = await readFile(path).catch(() => undefined);
    if (now !== undefined && o.valid(now)) await put(`${path}.bak`, now).catch(() => undefined);   // the previous .bak stays
  }
  await put(path, data);
  if (testsSkipSync()) return;
  const dir = await open(dirname(path), "r").catch(() => undefined);   // Windows refuses to open a folder
  await dir?.sync().catch(() => undefined);
  await dir?.close();
}

export type RepairKind = "restored" | "reset";
export interface StateRepair { file: string; kind: RepairKind; corrupt: string; at: string; /** Human-readable message for notices and status. */ text: string }
export type RepairReporter = (r: StateRepair) => void;
export interface ReadDurableOptions<T> {
  parse: (text: string) => T; onRepair?: RepairReporter; now?: () => number; fs?: DurableFs;
  /** File mode of a file rewritten from its .bak (e.g. 0o600 for files only the user may read). */
  mode?: number;
}
export type DurableRead<T> = { state: "ok" | "restored"; value: T } | { state: "missing" | "reset" };

export const REPAIR_TEXT = {
  restored: (file: string, corrupt: string): string => `${file} was damaged and was restored from its previous version (the damaged copy is ${corrupt})`,
  /** The file was not there at all, and its .bak was. */
  restoredMissing: (file: string): string => `${file} was missing and was restored from its previous version`,
  reset: (file: string, corrupt: string): string => `${file} was damaged and had no previous version; it starts empty (the damaged copy is ${corrupt})`,
  /** The damaged file could not be set aside and its .bak parsed: the .bak is read, nothing is written over the damaged file. */
  heldRestored: (file: string): string => `${file} was damaged and could not be set aside, so it was left in place; its previous version (${file}.bak) is read and changes are not saved until the damaged file can be set aside`,
  heldReset: (file: string): string => `${file} was damaged and could not be set aside, so it was left in place and not restored from its previous version`,
};

/** `<path>.corrupt-<yyyyMMddTHHmmss>` (UTC). */
export function corruptName(path: string, now: number): string {
  return `${path}.corrupt-${new Date(now).toISOString().replace(/[-:]/g, "").slice(0, 15)}`;
}

const MAX_CORRUPT_NAMES = 100;
const corruptCandidate = (base: string, i: number): string => (i === 1 ? base : `${base}-${i}`);

/** A `corruptName` no file has yet (with `-2`, `-3`, ... when it is taken). */
function freeCorruptName(fs: DurableFs, path: string, now: number): string {
  const base = corruptName(path, now);
  for (let i = 1; i < MAX_CORRUPT_NAMES; i++) if (!fs.existsSync(corruptCandidate(base, i))) return corruptCandidate(base, i);
  return `${base}-${randomBytes(4).toString("hex")}`;
}

/** fsyncs a file just made (r+: Windows needs write access to flush) and its folder; a failure throws. */
function syncFile(fs: DurableFs, file: string): void {
  const fd = fs.openSync(file, "r+");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  syncFolder(fs, dirname(file));
}

/**
 * Copies `path` to a fresh `corruptName` (with `-2`, `-3`, ... when that name is taken), fsyncs the copy and returns
 * its name. Never overwrites. A copy that cannot be fsynced is removed and the error thrown.
 */
export function copyAside(path: string, now: number, fs: DurableFs = nodeFs as unknown as DurableFs): string {
  const base = corruptName(path, now);
  for (let i = 1; ; i++) {
    const name = corruptCandidate(base, i);
    try { fs.copyFileSync(path, name, nodeFs.constants.COPYFILE_EXCL); } catch (e) {
      if (codeOf(e) !== "EEXIST" || i >= MAX_CORRUPT_NAMES) throw e;
      continue;
    }
    try { syncFile(fs, name); } catch (e) {
      try { fs.unlinkSync(name); } catch { /* left behind: an extra copy, never the only one */ }
      throw e;
    }
    return name;
  }
}

export function readDurable<T>(path: string, o: ReadDurableOptions<T>): DurableRead<T> {
  const fs = o.fs ?? (nodeFs as unknown as DurableFs);
  const now = o.now ?? Date.now;
  const bakPath = `${path}.bak`;

  const tryParse = (bytes: Buffer): { value: T } | undefined => {
    if (bytes.length === 0 || isZeroFilled(bytes)) return undefined;
    try { return { value: o.parse(bytes.toString("utf8")) }; } catch { return undefined; }
  };
  const readBytes = (p: string): Buffer | undefined => {
    if (!fs.existsSync(p)) return undefined;
    try { return fs.readFileSync(p) as Buffer; } catch (e) { if (codeOf(e) === "ENOENT") return undefined; throw e; }
  };
  const report = (kind: RepairKind, corrupt: string, text: (f: string, c: string) => string): void => {
    o.onRepair?.({ file: path, kind, corrupt, at: new Date(now()).toISOString(), text: text(path, corrupt) });
  };
  const restore = (): { value: T } | undefined => {
    const bak = readBytes(bakPath);
    const parsed = bak && tryParse(bak);
    if (!bak || !parsed) return undefined;
    writeDurable(path, bak, { fs, ...(o.mode === undefined ? {} : { mode: o.mode }) });
    return parsed;
  };

  const bytes = readBytes(path);
  if (!bytes) {
    const r = restore();
    if (!r) return { state: "missing" };
    report("restored", "(the file was missing)", REPAIR_TEXT.restoredMissing);
    return { state: "restored", value: r.value };
  }
  const ok = tryParse(bytes);
  if (ok) return { state: "ok", value: ok.value };

  // Keep the damaged bytes under a name no other copy has: rename, else copy. If neither works they stay at `path` and
  // nothing may overwrite them.
  let corrupt: string | undefined;
  try { const name = freeCorruptName(fs, path, now()); fs.renameSync(path, name); corrupt = name; } catch {
    try { corrupt = copyAside(path, now(), fs); try { fs.unlinkSync(path); } catch { /* the restore overwrites it */ } } catch { /* not preserved */ }
  }
  if (corrupt === undefined) {
    // Read-only: the previous version is returned, but nothing is written (the caller's AsideHold holds its writes).
    const bak = readBytes(bakPath);
    const parsed = bak && tryParse(bak);
    if (parsed) { report("restored", path, REPAIR_TEXT.heldRestored); return { state: "restored", value: parsed.value }; }
    report("reset", path, REPAIR_TEXT.heldReset);
    return { state: "reset" };
  }
  const r = restore();
  if (r) { report("restored", corrupt, REPAIR_TEXT.restored); return { state: "restored", value: r.value }; }
  report("reset", corrupt, REPAIR_TEXT.reset);
  return { state: "reset" };
}

/** A repair that left the damaged file at its path (it could not be set aside): nothing may be written over it yet. */
export const leftInPlace = (r: StateRepair): boolean => r.corrupt === r.file;

/**
 * Holds writes to one state file while its damaged bytes exist only at its path. Pass `report` as the reader's
 * `onRepair`; call `release()` before every write: it copies the damaged file aside and lets the write go on, or throws
 * (the write must then not happen). Reads are never held.
 */
export class AsideHold {
  private held = false;
  constructor(readonly file: string, private readonly now: () => number, private readonly onRepair?: RepairReporter) {}

  readonly report: RepairReporter = (r) => {
    if (leftInPlace(r)) this.held = true;
    this.onRepair?.(r);
  };

  get isHeld(): boolean { return this.held; }

  release(): void {
    if (!this.held) return;
    let corrupt: string;
    try { corrupt = copyAside(this.file, this.now()); } catch (e) {
      if (codeOf(e) === "ENOENT") { this.held = false; return; }   // gone meanwhile (a later read set it aside): nothing to hold
      throw new Error(`${this.file} is damaged and could not be copied aside (${codeOf(e) ?? (e instanceof Error ? e.message : String(e))}), so it is kept as it is and changes to it are not saved; free or fix the file and try again`);
    }
    this.held = false;
    this.onRepair?.({ file: this.file, kind: "reset", corrupt, at: new Date(this.now()).toISOString(), text: `${this.file}: the damaged file was copied aside to ${corrupt}; changes are saved again` });
  }
}

/** Collects repairs: remembers each, logs a warning, adds a "state_repaired" notice. */
export class RepairLog {
  private readonly repairs: StateRepair[] = [];
  constructor(private readonly notices: Pick<Notices, "add">, private readonly log: Pick<Logger, "warn">) {}

  readonly report: RepairReporter = (r) => {
    this.repairs.push(r);
    this.log.warn(r.text);
    try { void Promise.resolve(this.notices.add({ kind: "state_repaired", message: r.text })).catch(() => {}); } catch { /* notices never block */ }
  };

  list(): StateRepair[] { return [...this.repairs]; }
}

/** A temp file of a durable write: `<file>.<pid>.<hex>.tmp`. */
const STALE_TMP = /\.(\d+)\.[0-9a-f]+\.tmp$/;

function pidAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (e) { return codeOf(e) === "EPERM"; }
}

/**
 * Once at start: removes temp files left by durable writes of processes that are gone (a crash between the write and
 * the rename), in each of `dirs`. Files of a live process are left alone. Best effort; returns the removed paths.
 */
export function sweepStaleTemps(dirs: string[], alive: (pid: number) => boolean = pidAlive): string[] {
  const removed: string[] = [];
  for (const dir of dirs) {
    let names: string[];
    try { names = nodeFs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      const m = STALE_TMP.exec(name);
      if (!m || alive(Number(m[1]))) continue;
      const file = join(dir, name);
      try { nodeFs.unlinkSync(file); removed.push(file); } catch { /* in use or gone: left alone */ }
    }
  }
  return removed;
}
