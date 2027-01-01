import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { AsideHold, readDurable, writeDurable, writeDurableSoon, type RepairReporter } from "./durable.js";
import type { Clock } from "./types.js";

/** Windows longer than this are budget windows: never waited on, persisted. */
/** Windows this long or shorter are paced evenly (see acquire). */
export const EVEN_S = 10;
const LONG_S = 60;
const UNITS: Record<string, number> = {
  s: 1, sec: 1, m: 60, min: 60, h: 3600, hour: 3600, d: 86400, day: 86400, mo: 2_592_000, month: 2_592_000,
};

export interface Window {
  calls: number; seconds: number; label: string;
  /** A day that begins at midnight of this many hours from UTC, as the provider counts it; left out: the last `seconds`. */
  zone?: number;
}

const DAY_MS = 86_400_000;
/** When the running day of a zone began. */
const dayStart = (now: number, zone: number): number => Math.floor((now + zone * 3_600_000) / DAY_MS) * DAY_MS - zone * 3_600_000;
/** How long (ms) until the slot of the call at `oldest` is free again. */
const freeIn = (w: Window, now: number, oldest: number): number => (w.zone !== undefined ? dayStart(now, w.zone) + DAY_MS - now : w.seconds * 1000 - (now - oldest));

function labelFor(calls: number, seconds: number): string {
  for (const [name, sec] of [["month", 2_592_000], ["day", 86_400], ["hour", 3600], ["min", 60]] as const) {
    if (seconds >= sec && seconds % sec === 0) {
      const n = seconds / sec;
      return `${calls}/${n === 1 ? "" : n}${name}`;
    }
  }
  return `${calls}/${seconds}s`;
}

/** "10/s, 50/h, 1000/d" -> windows. Also "5/10s", "50/hour", "10000/month", and "9500/d+9": the day from midnight to midnight at UTC+9. */
export function parseWindows(spec: string): Window[] {
  const out: Window[] = [];
  for (const raw of spec.replace(/;/g, ",").split(",")) {
    const part = raw.trim();
    if (!part) continue;
    const m = /^(\d+)\s*\/\s*(\d*\.?\d*)\s*([a-z]*)([+-]\d{1,2})?$/i.exec(part);
    const unit = m ? (m[3] || "s").toLowerCase() : "";
    if (!m || !(unit in UNITS)) throw new Error(`Invalid rate limit "${part}" (expected e.g. 10/s, 50/h, 1000/d)`);
    const calls = Number(m[1]);
    const seconds = (m[2] ? Number(m[2]) : 1) * UNITS[unit]!;
    if (!(calls >= 1) || !(seconds > 0)) throw new Error(`Invalid rate limit "${part}"`);
    const zone = m[4] === undefined ? undefined : Number(m[4]);
    if (zone !== undefined && (seconds !== 86_400 || Math.abs(zone) > 14)) throw new Error(`Invalid rate limit "${part}" (only a day takes a time zone: 1000/d+9)`);
    out.push({ calls, seconds, label: zone === undefined ? labelFor(calls, seconds) : `${calls}/day from 00:00 UTC${m[4]}`, ...(zone !== undefined ? { zone } : {}) });
  }
  return out;
}

/**
 * The limit spec in force for a connector's profile: the config override `limits.<id>`, else the connector's
 * `limits.hosts[<host key>]` for the profile's declared (or inherited) host (`hostKey`: profileHost), else
 * `limits.enforce`, else none. A profile without a declared host uses `enforce`. The limiter it applies to is that of
 * the key's owner profile (limiterProfile), which uses the same host.
 */
export function limitSpec(
  config: Record<string, string>, id: string, limits: { enforce?: string; hosts?: Record<string, string> } | undefined, hostKey?: string,
): string {
  const own = Object.hasOwn(config, id) ? config[id] : undefined;
  const hosts = limits?.hosts;
  const perHost = hostKey !== undefined && hosts !== undefined && Object.hasOwn(hosts, hostKey) ? hosts[hostKey] : undefined;
  return own ?? perHost ?? limits?.enforce ?? "";
}

/**
 * Half of every window of a limit spec, at least 1 call each, units kept: "110/min,1000/day" -> "55/min,500/day".
 * A standalone PC uses it for connectors with secret keys (design 6.5): the hub may be using the same keys meanwhile.
 * A part that is not "<calls>/<window>" is kept as it is, so parseWindows still reports it.
 */
export function halve(spec: string): string {
  return spec.split(/[,;]/).map((p) => p.trim()).filter((p) => p !== "").map((part) => {
    const m = /^(\d+)(\s*\/.*)$/.exec(part);
    return m ? `${Math.max(1, Math.floor(Number(m[1]) / 2))}${m[2]!.trim()}` : part;
  }).join(",");
}

/** True when a connector's calls use a secret key (a credential not declared `secret: false`). */
export function usesSecretKeys(def: { credentials?: Record<string, { secret?: boolean }> }): boolean {
  return Object.values(def.credentials ?? {}).some((c) => c.secret !== false);
}

/** The spec a connector's limiter runs with: halved while this PC is standalone, for connectors with secret keys. */
export function effectiveSpec(spec: string, def: { credentials?: Record<string, { secret?: boolean }> }, standalone: boolean | undefined): string {
  return standalone === true && usesSecretKeys(def) ? halve(spec) : spec;
}

export class RateLimited extends Error {
  constructor(message: string, readonly retryInS: number) {
    super(message);
    this.name = "RateLimited";
  }
}

export interface UsageItem {
  limit?: string; used?: number; remaining?: number; resets_in_s?: number; upstream_block?: string;
  shared_with?: string;      // the profile whose key this profile uses, when it borrows one (and its limiter, on the same host)
}

function fmt(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds));
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${s}s`;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

interface Stored { stamps?: unknown; blocked_until?: unknown; block_reason?: unknown; block_told?: unknown }
/** What the provider itself said of a wait longer than this limiter rests: why, and until when (wall-clock ms). */
export interface BlockTold { why: string; until: number }

function parseStored(text: string): Stored {
  const v: unknown = JSON.parse(text);
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not a JSON object");
  return v as Stored;
}
const validStored = (b: Buffer): boolean => { try { parseStored(b.toString("utf8")); return true; } catch { return false; } };

export class RateLimiter {
  private ws: Window[];
  private stamps: number[] = []; // wall-clock ms of granted calls, ascending
  private blockedUntil = 0; // wall-clock ms
  private blockReason = "";
  private blockTold: BlockTold | undefined;
  private readonly file?: string;
  private readonly clock: Clock;
  private readonly hold?: AsideHold;
  private lastBackup = -Infinity;
  private readonly saveDelayMs: number;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * saveDelayMs: a granted call's stamp is written at most this long after it (0: at once). A crash in between forgets
   * those stamps, so the local budget counts a few calls fewer; an upstream block is always written at once.
   */
  constructor(windows: Window[], private readonly name: string, opts: { file?: string; clock: Clock; onRepair?: RepairReporter; saveDelayMs?: number }) {
    this.ws = [...windows].sort((a, b) => a.seconds - b.seconds);
    this.file = opts.file;
    this.clock = opts.clock;
    this.saveDelayMs = opts.saveDelayMs ?? 0;
    if (opts.file) this.hold = new AsideHold(opts.file, () => opts.clock.now(), opts.onRepair);
    this.load();
  }

  get windows(): Window[] {
    return this.ws;
  }

  /** The name a refusal starts with ("upbit", "upbit candle group"). */
  get label(): string { return this.name; }

  /** The time on this limiter's clock. */
  clockNow(): number { return this.clock.now(); }

  /** Swap in new windows; the call history is kept. */
  setWindows(windows: Window[]): void {
    this.ws = [...windows].sort((a, b) => a.seconds - b.seconds);
  }

  private longest(): number {
    return this.ws.reduce((m, w) => Math.max(m, w.seconds), 0);
  }

  private hasLong(): boolean {
    return this.ws.some((w) => w.seconds > LONG_S);
  }

  private load(): void {
    if (!this.file) return;
    try {
      // A damaged file is restored from its previous version (the long-window stamps survive) or reset, and reported.
      const r = readDurable(this.file, { parse: parseStored, onRepair: this.hold?.report, now: () => this.clock.now() });
      if (r.state !== "ok" && r.state !== "restored") return;
      const data = r.value;
      const now = this.clock.now();
      const keep = this.longest() * 1000;
      if (Array.isArray(data.stamps)) {
        this.stamps = data.stamps.filter((t): t is number => typeof t === "number" && now - t < keep).sort((a, b) => a - b);
      }
      if (typeof data.blocked_until === "number" && data.blocked_until > now) {
        this.blockedUntil = data.blocked_until;
        this.blockReason = typeof data.block_reason === "string" ? data.block_reason : "";
        const told = data.block_told as Partial<BlockTold> | undefined;
        if (typeof told?.why === "string" && typeof told.until === "number") this.blockTold = { why: told.why, until: told.until };
      }
    } catch {
      // unreadable file: start fresh
    }
  }

  /** Writes a pending deferred save now (shutdown). */
  flush(): void {
    if (this.saveTimer === undefined && !this.writing) return;
    clearTimeout(this.saveTimer); this.saveTimer = undefined;
    this.save();
  }

  private saveSoon(): void {
    if (this.saveDelayMs <= 0) { this.save(); return; }
    if (this.saveTimer !== undefined) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = undefined; void this.saveBeside(); }, this.saveDelayMs);
    this.saveTimer.unref?.();
  }

  /** What is on file of this limiter now. */
  private stored(): string {
    // Only long-window history is worth persisting; short windows refill within a minute.
    const longest = this.ws.filter((w) => w.seconds > LONG_S).reduce((m, w) => Math.max(m, w.seconds), 0);
    const now = this.clock.now();
    const stamps = longest ? this.stamps.filter((t) => now - t < longest * 1000) : [];
    return JSON.stringify({ stamps, blocked_until: this.blockedUntil > now ? this.blockedUntil : 0, block_reason: this.blockReason, ...(this.blockTold !== undefined ? { block_told: this.blockTold } : {}) });
  }

  /** Every write has its number: one that waited for the disk never goes over a later one. */
  private writes = 0;
  private writing = false;

  /**
   * The stamps of granted calls, written while everything else goes on. With a dozen limits in use, each waiting for the disk in
   * turn, a hub on slow disks stood still for a good part of every second (2027-01-01).
   */
  private async saveBeside(): Promise<void> {
    if (!this.file) return;
    if (this.writing) { this.saveSoon(); return; }
    this.writing = true;
    const mine = ++this.writes, now = this.clock.now();
    try {
      this.hold?.release();
      mkdirSync(dirname(this.file), { recursive: true });
      const backup = now - this.lastBackup >= BACKUP_EVERY_MS || !existsSync(`${this.file}.bak`);
      await writeDurableSoon(this.file, this.stored(), { backup, valid: validStored, current: () => this.writes === mine });
      if (backup) this.lastBackup = now;
    } catch {
      // persistence is best effort
    } finally {
      this.writing = false;
    }
  }

  private save(): void {
    if (!this.file) return;
    if (this.saveTimer !== undefined) { clearTimeout(this.saveTimer); this.saveTimer = undefined; }
    this.writes++;
    const now = this.clock.now();
    try {
      this.hold?.release();   // a damaged file that stayed in place is copied aside first, or nothing is written over it
      mkdirSync(dirname(this.file), { recursive: true });
      // The .bak is refreshed at most every BACKUP_EVERY_MS (it costs an extra fsync per call): the main file is always durable.
      const bak = `${this.file}.bak`;
      const backup = now - this.lastBackup >= BACKUP_EVERY_MS || !existsSync(bak);
      writeDurable(this.file, this.stored(), { backup, valid: validStored });
      if (backup) this.lastBackup = now;
    } catch {
      // persistence is best effort
    }
  }

  private prune(now: number): void {
    const keep = this.longest() * 1000;
    const i = this.stamps.findIndex((t) => now - t < keep);
    this.stamps = i < 0 ? [] : this.stamps.slice(i);
  }

  private inWindow(w: Window, now: number): number[] {
    if (w.zone !== undefined) { const from = dayStart(now, w.zone); return this.stamps.filter((t) => t >= from); }
    return this.stamps.filter((t) => now - t < w.seconds * 1000);
  }

  usage(): UsageItem[] {
    const now = this.clock.now();
    this.prune(now);
    const out: UsageItem[] = [];
    for (const w of this.ws) {
      const used = this.inWindow(w, now);
      const item: UsageItem = { limit: w.label, used: used.length, remaining: Math.max(0, w.calls - used.length) };
      if (used.length >= w.calls) item.resets_in_s = round1(freeIn(w, now, used[used.length - w.calls]!) / 1000);
      out.push(item);
    }
    if (this.blockedUntil > now) out.push({ upstream_block: this.blockReason, resets_in_s: round1((this.blockedUntil - now) / 1000) });
    return out;
  }

  summary(): string {
    return this.usage().filter((u) => u.limit !== undefined).map((u) => `${u.used}/${u.limit}`).join(", ");
  }

  /** The short rest of a provider that counts by the second; longer each time it refuses again right after one. */
  shortRest(seconds: number): number {
    const again = this.lastShort !== undefined && this.clock.now() - this.lastShort.until < 10_000;
    const s = again ? Math.min(60, this.lastShort!.seconds * 3) : seconds;
    this.lastShort = { seconds: s, until: this.clock.now() + s * 1000 };
    return s;
  }
  private lastShort?: { seconds: number; until: number };
  blockUntil(seconds: number, reason: string, told?: BlockTold): void {
    this.blockedUntil = Math.max(this.blockedUntil, this.clock.now() + Math.max(1, seconds) * 1000);
    this.blockReason = reason;
    this.blockTold = told;
    this.save();
  }

  /**
   * How long (ms) before a slot is free in every window: 0 when one is free now. Fails at once (RateLimited) on an
   * upstream block or a used-up window longer than 60 s. Takes nothing. `ahead`: calls that go first (see queue).
   */
  need(now = this.clock.now(), ahead = 0): number {
    if (this.blockedUntil > now) {
      const left = (this.blockedUntil - now) / 1000;
      // "retry in an hour" for a day's quota that comes back at midnight sent a collector there every hour (2027-01-01).
      if (this.blockTold !== undefined && this.blockTold.until > now) throw new RateLimited(`${this.name}: ${this.blockTold.why}; nothing was sent`, (this.blockTold.until - now) / 1000);
      throw new RateLimited(`${this.name}: upstream asked to back off (${this.blockReason}); retry in ${fmt(left)}`, left);
    }
    this.prune(now);
    let delayMs = 0;
    // A short window is spread evenly: calls leave at least its length / calls apart, so a whole window never goes
    // out in one burst (8 calls in 70 ms plus the next made 9 in Upbit's second, 2026-12-20). Longer windows only count.
    const last = this.stamps[this.stamps.length - 1];
    for (const w of this.ws) {
      if (w.seconds > EVEN_S) continue;
      const gapMs = (w.seconds * 1000) / w.calls;
      delayMs = Math.max(delayMs, (last === undefined ? 0 : Math.max(0, gapMs - (now - last))) + ahead * gapMs);
    }
    for (const w of this.ws) {
      const used = this.inWindow(w, now);
      const waiting = w.seconds > LONG_S ? 0 : ahead;
      if (used.length + waiting < w.calls) continue;
      const frees = used[used.length + waiting - w.calls];   // the call whose slot this one gets; a call still waiting, when none
      const leftMs = frees === undefined ? w.seconds * 1000 : freeIn(w, now, frees);
      if (w.seconds > LONG_S) {
        throw new RateLimited(`${this.name}: local budget ${w.label} used up (${this.summary()}); next slot in ${fmt(leftMs / 1000)}`, leftMs / 1000);
      }
      delayMs = Math.max(delayMs, leftMs);
    }
    return delayMs;
  }

  /** The calls waiting at this limit, in the order they came. */
  private readonly line = new Set<object>();
  queue(call: object): void { this.line.add(call); }
  leave(call: object): void { this.line.delete(call); }
  /** How many calls came before this one and still wait here. */
  ahead(call: object): number {
    let n = 0;
    for (const c of this.line) { if (c === call) break; n++; }
    return n;
  }

  /** Takes a slot now (after need() said 0). */
  grant(now = this.clock.now()): void {
    this.stamps.push(now);
    if (this.hasLong()) this.saveSoon();
  }

  /** Waits on the clock this limiter runs on. */
  sleep(ms: number): Promise<void> { return this.clock.sleep(ms); }

  /** Take a slot in every window. Waits (up to maxWaitMs) on windows of 60 s or less; fails at once on longer windows or an upstream block. */
  async acquire(maxWaitMs = 30_000): Promise<number> {
    return acquireAll([this], maxWaitMs);
  }
}

/**
 * Takes a slot in every limiter at once: waits until each has one free (the longest wait), then takes them all. When
 * one refuses (an upstream block, a used-up long window, a wait beyond maxWaitMs) none is taken.
 */
async function acquireAll(parts: RateLimiter[], maxWaitMs: number): Promise<number> {
  let waited = 0;
  const first = parts[0]!;
  const me = {};
  try {
    for (;;) {
      const now = first.clockNow();
      const needs = parts.map((p) => p.need(now, p.ahead(me)));
      const delayMs = Math.max(...needs);
      if (delayMs === 0) {
        for (const p of parts) p.grant(now);
        return waited;
      }
      if (waited + delayMs > maxWaitMs) {
        throw new RateLimited(`${parts.map((p) => p.label).join(", ")}: local rate limit needs ${fmt(delayMs / 1000)} more${waited >= 1000 ? ` (waited ${fmt(waited / 1000)} in line already: send fewer calls at once)` : ""}`, delayMs / 1000);
      }
      // In line at the limit that holds it, so calls go in the order they came; not at the others, whose slots stay free for the calls behind.
      parts.forEach((p, k) => { if (needs[k] === delayMs) p.queue(me); else p.leave(me); });
      const wait = Math.max(10, Math.ceil(delayMs));
      await first.sleep(wait);
      waited += wait;
    }
  } finally {
    for (const p of parts) p.leave(me);
  }
}

/** What the pipeline needs of a limiter: one RateLimiter, or a chain of them (design 2026-12-21). */
export type Limiter = Pick<RateLimiter, "acquire" | "blockUntil" | "shortRest" | "usage" | "summary" | "windows">;

/**
 * A call that must fit several limits: the connector's, its group's, its API's. A slot is taken in each, in order;
 * a back-off (429) holds the most specific one, so one group's 429 does not stop the others.
 */
export class LimiterChain implements Limiter {
  constructor(private readonly parts: RateLimiter[]) {}
  get windows(): Window[] { return this.parts.flatMap((p) => p.windows); }
  acquire(maxWaitMs = 30_000): Promise<number> { return acquireAll(this.parts, maxWaitMs); }
  blockUntil(seconds: number, reason: string, told?: BlockTold): void { this.parts[this.parts.length - 1]!.blockUntil(seconds, reason, told); }
  shortRest(seconds: number): number { return this.parts[this.parts.length - 1]!.shortRest(seconds); }
  usage(): UsageItem[] { return this.parts.flatMap((p) => p.usage()); }
  summary(): string { return this.parts.map((p) => p.summary()).filter((x) => x !== "").join("; "); }
}

/**
 * One part of a state file name: percent-encoded so no name can contain a path separator, a dot (the part
 * separator, so ".." can never form) or a character Windows refuses. Plain ids and profile names stay readable.
 */
export function fileNamePart(name: string): string {
  return encodeURIComponent(name).replace(/[.*!'()~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

/** The .bak of a limiter file is refreshed at most this often. */
const BACKUP_EVERY_MS = 60_000;

/** A leftover temp file of a durable write: <file>.json[.bak].<pid>.<hex>.tmp. */
const TMP_NAME = /\.json(\.bak)?\.\d+\.[0-9a-f]+\.tmp$/;

const baseName = (connector: string, profile: string): string => (profile === "default" ? fileNamePart(connector) : `${fileNamePart(connector)}.${fileNamePart(profile)}`);

/** One limiter per connector and profile, persisted under `dir`. */
/** A busy connector writes its limiter file at most once a second instead of on every call (each write is fsynced). */
const SAVE_DELAY_MS = 1000;

export class LimiterStore {
  private readonly limiters = new Map<string, { spec: string; limiter: RateLimiter }>();

  constructor(private readonly dir: string, private readonly clock: Clock, private readonly onRepair?: RepairReporter) {
    this.sweep();
  }

  /**
   * Best effort, once at start: removes limiter files that hold nothing (no stamps and no running block), with their .bak, and leftover
   * .tmp files. A limiter writes its file again when it is used, so this only drops files of limiters nobody uses any
   * more, e.g. those named after a profile that now counts on its key owner's limiter.
   */
  private sweep(): void {
    let names: string[];
    try { names = readdirSync(this.dir); } catch { return; }
    const now = this.clock.now();
    for (const name of names) {
      const file = join(this.dir, name);
      try {
        if (name.endsWith(".json.tmp") || TMP_NAME.test(name)) { unlinkSync(file); continue; }
        if (!name.endsWith(".json")) continue;
        const data = JSON.parse(readFileSync(file, "utf8")) as { stamps?: unknown; blocked_until?: unknown };
        const empty = !Array.isArray(data.stamps) || data.stamps.length === 0;
        const blocked = typeof data.blocked_until === "number" && data.blocked_until > now;
        if (empty && !blocked) {
          unlinkSync(file);
          // The previous version goes with it: left alone, the next read would "restore" a file that was deleted on purpose.
          try { unlinkSync(`${file}.bak`); } catch { /* none */ }
        }
      } catch {
        // unreadable or in use: left alone
      }
    }
  }

  /** Writes every limiter's pending stamps (shutdown). */
  flush(): void {
    for (const { limiter } of this.limiters.values()) limiter.flush();
  }

  /** The part keys that begin with `prefix` and have a count, now or on disk: a group told apart by path has one for each service. */
  partsOf(connector: string, profile: string, prefix: string): string[] {
    const start = `${baseName(connector, profile)}.${fileNamePart(prefix)}`;
    let files: string[] = []; try { files = readdirSync(this.dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)); } catch { /* none yet */ }
    const from = baseName(connector, profile).length + 1;
    return [...new Set([...this.limiters.keys(), ...files])].filter((k) => k.startsWith(start)).map((k) => decodeURIComponent(k.slice(from))).sort();
  }

  for(connector: string, profile: string, spec: string, part?: { key: string; label: string }): RateLimiter {
    const base = baseName(connector, profile);
    const key = part ? `${base}.${fileNamePart(part.key)}` : base;
    const windows = parseWindows(spec);
    const have = this.limiters.get(key);
    if (have) {
      if (have.spec !== spec) {
        have.limiter.setWindows(windows);
        have.spec = spec;
      }
      return have.limiter;
    }
    const limiter = new RateLimiter(windows, part?.label ?? connector, { file: join(this.dir, `${key}.json`), clock: this.clock, onRepair: this.onRepair, saveDelayMs: SAVE_DELAY_MS });
    this.limiters.set(key, { spec, limiter });
    return limiter;
  }
}

/** The rate-limit reset headers a site says its own wait with (besides Retry-After). */
export const RESET_HEADERS = ["x-ratelimit-reset", "x-rate-limit-reset", "ratelimit-reset", "x-bapi-limit-reset-timestamp", "x-gate-ratelimit-reset-timestamp"] as const;

/** Seconds to back off after a 418/429: Retry-After, else a reset header, else a guess from the message, else `none` (60 s). */
export function backoffSeconds(_status: number, headers: { get(n: string): string | null }, body: unknown, nowMs: number, none: () => number = () => 60): number {
  const ra = headers.get("retry-after");
  if (ra) {
    const n = Number(ra);
    if (Number.isFinite(n)) return Math.max(1, n);
    const date = Date.parse(ra);
    if (Number.isFinite(date)) return Math.max(1, (date - nowMs) / 1000);
  }
  for (const name of RESET_HEADERS) {
    const v = headers.get(name);
    if (!v) continue;
    const x = Number(v);
    if (!Number.isFinite(x)) continue;
    if (x > 1e12) return Math.max(1, x / 1000 - nowMs / 1000);
    if (x > 1e9) return Math.max(1, x - nowMs / 1000);
    return Math.max(1, x);
  }
  let text = "";
  if (body !== undefined && body !== null && body !== "") {
    try {
      text = (typeof body === "string" ? body : JSON.stringify(body)).toLowerCase();
    } catch {
      text = "";
    }
  }
  if (["per day", "daily", "/day", "today"].some((w) => text.includes(w))) return 3600;
  if (["hour", "hourly"].some((w) => text.includes(w))) return 600;
  return none();
}
