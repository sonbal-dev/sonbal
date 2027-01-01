// Single-instance lock (state/daemon.lock). Content: {"pid","nonce","created"}; a bare pid is the old form.
// A holder counts as gone when its pid is dead, or alive but no daemon answers the handshake (pid reused by
// another program). A holder touches its lock every few seconds (keepLock): one that did so lately is there however slowly it
// answers. On 2027-01-01 a daemon with 23 requests at work stood still for 3 to 4 s at a time, a client that waited 1.5 s for its
// greeting started a second one, and for an hour the two took the link to the hub from each other every few seconds.
// Contenders that find the same stale lock replace it one at a time: each must first create
// the takeover marker (daemon.lock.takeover) exclusively, then checks the lock is still the stale one it judged.
import { randomBytes } from "node:crypto";
import { linkSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import type { Paths } from "../core/paths.js";

/** A lock this new keeps its holder even if nothing answers yet (the daemon is still starting up). */
export const START_GRACE_MS = 15_000;
/** How often a holder touches its lock, and how long after that it still counts as there without answering. */
export const BEAT_MS = 3_000, BEAT_STALE_MS = 30_000;
/** A takeover marker this old was left by a contender that crashed mid-takeover. */
const MARKER_STALE_MS = 5_000;

type Holder = { kind: "json"; pid: number; nonce: string; created: number } | { kind: "pid"; pid: number } | { kind: "unreadable" };

/** Nonces of the locks this process holds. */
const held = new Set<string>();

const code = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;
const BUSY = ["EEXIST", "EPERM", "EACCES", "EBUSY"];

function parse(raw: string): Holder {
  const t = raw.trim();
  if (/^\d+$/.test(t)) return { kind: "pid", pid: Number(t) };
  try {
    const v = JSON.parse(t) as Record<string, unknown>;
    if (Number.isInteger(v.pid) && typeof v.nonce === "string" && typeof v.created === "number") {
      return { kind: "json", pid: v.pid as number, nonce: v.nonce, created: v.created };
    }
  } catch { /* fall through */ }
  return { kind: "unreadable" };
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return code(e) === "EPERM";   // exists, owned by someone else
  }
}

function readRaw(file: string): string | undefined {
  try { return readFileSync(file, "utf8"); } catch { return undefined; }
}

function ageMs(file: string): number {
  try { return Math.abs(Date.now() - statSync(file).mtimeMs); } catch { return Infinity; }
}

const touchedAt = (file: string): number => { try { return statSync(file).mtimeMs; } catch { return 0; } };

/** Exclusive create. False when the file exists (or cannot be created right now, e.g. a pending delete on Windows). */
function createExclusive(file: string, text: string): boolean {
  try {
    writeFileSync(file, text, { flag: "wx", mode: 0o600 });
    return true;
  } catch (e) {
    if (BUSY.includes(code(e) ?? "")) return false;
    throw e;
  }
}

/** Creates the lock with our nonce and re-reads it: true only if it really carries our nonce. */
function take(file: string, nonce: string): boolean {
  if (!createExclusive(file, JSON.stringify({ pid: process.pid, nonce, created: Date.now() }))) return false;
  const raw = readRaw(file);
  const h = raw === undefined ? undefined : parse(raw);
  const mine = h?.kind === "json" && h.nonce === nonce;
  if (mine) held.add(nonce);
  return mine;
}

/**
 * Clears a marker left by a contender that died mid-takeover. Renaming is atomic, so of several contenders
 * that found the same stale marker only one succeeds. If what it renamed is not the marker it judged (a
 * fresh one replaced it meanwhile; marker contents are unique nonces), the file is put back.
 */
function clearStaleMarker(marker: string, seen: string, nonce: string): boolean {
  const aside = `${marker}.${nonce}`;
  try { renameSync(marker, aside); } catch { return false; }
  const got = readRaw(aside);
  if (got !== seen) {
    try { linkSync(aside, marker); } catch { /* a newer marker exists already */ }
  }
  rmSync(aside, { force: true });
  return got === seen;
}

/** Replaces the stale lock whose content was `raw`, inside the takeover marker. */
function takeOver(file: string, raw: string, nonce: string): boolean {
  const marker = `${file}.takeover`;
  if (!createExclusive(marker, nonce)) {
    const seen = readRaw(marker);
    if (seen === undefined || ageMs(marker) < MARKER_STALE_MS) return false;   // another contender is replacing it right now
    if (!clearStaleMarker(marker, seen, nonce)) return false;
    if (!createExclusive(marker, nonce)) return false;
  }
  try {
    const now = readRaw(file);
    if (now !== undefined && now !== raw) return false;   // someone else replaced it first
    rmSync(file, { force: true });                        // already gone is fine
    return take(file, nonce);
  } catch {
    return false;
  } finally {
    if (readRaw(marker) === nonce) rmSync(marker, { force: true });
  }
}

/**
 * Takes the daemon lock. `probe` answers "is a daemon answering the handshake at daemon.json's pipe?".
 * False when another live daemon holds it (or is still starting, within START_GRACE_MS of its lock).
 * Of any number of concurrent callers, at most one gets true.
 */
export async function acquireLock(p: Paths, probe: () => Promise<boolean>): Promise<boolean> {
  const file = p.daemonLock;
  const nonce = randomBytes(16).toString("hex");
  if (take(file, nonce)) return true;

  const raw = readRaw(file);
  if (raw === undefined) return take(file, nonce);   // released meanwhile
  const h = parse(raw);
  if (h.kind === "unreadable") {
    // Empty or half-written: its holder may be writing it right now. Only an old one is stale.
    if (ageMs(file) < START_GRACE_MS) return false;
  } else {
    const live = alive(h.pid);
    if (live && h.kind === "json" && Math.abs(Date.now() - h.created) < START_GRACE_MS) return false;
    // Touched after it was made (a daemon of an older version never does that), and lately.
    if (live && h.kind === "json" && ageMs(file) < BEAT_STALE_MS && touchedAt(file) - h.created > BEAT_MS / 2) return false;
    if (live && (await probe())) return false;
  }
  return takeOver(file, raw, nonce);
}

/**
 * Keeps showing that this process holds the lock, and looks whether it still does. `lost` is called once when another live
 * daemon has taken it: two daemons of one home must not go on side by side, and clients find only the one that has the lock.
 */
export function keepLock(p: Paths, lost: (pid: number) => void): () => void {
  const file = p.daemonLock;
  const timer = setInterval(() => {
    const raw = readRaw(file), h = raw === undefined ? undefined : parse(raw);
    if (h?.kind === "json" && held.has(h.nonce)) { const now = new Date(); try { utimesSync(file, now, now); } catch { /* busy: the next beat */ } return; }
    if (h === undefined || h.kind === "unreadable" || h.pid === process.pid || !alive(h.pid)) return;
    clearInterval(timer);
    lost(h.pid);
  }, BEAT_MS);
  timer.unref();
  return () => clearInterval(timer);
}

/** Removes the lock if this process holds it. Never throws. */
export function releaseLock(p: Paths): void {
  const raw = readRaw(p.daemonLock);
  if (raw === undefined) return;
  const h = parse(raw);
  if (h.kind !== "json" || !held.has(h.nonce)) return;
  held.delete(h.nonce);
  try { rmSync(p.daemonLock, { force: true }); } catch { /* busy: the next start replaces it as stale */ }
}
