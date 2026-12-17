// The browser extensions paired with this daemon (design 4, 5.2): one per browser profile, each with a token the
// extension keeps. Only the token's SHA-256 is stored. Kept in core.kv (a daemon restart keeps them); the in-memory copy
// is the truth for this process, so a kv that refuses writes (a locked vault) does not stop pairing, it is only told.
import { createHash, randomBytes } from "node:crypto";
import type { KvStore } from "../../core/kv.js";
import type { Clock } from "../../core/types.js";
import type { BrowserInfo } from "./protocol.js";

/**
 * How long `sonbal browser extension install` lets a new extension pair without asking. Outside that window every new
 * extension, the very first one too, waits until the user accepts it (final review ruling R29).
 */
export const AUTO_ACCEPT_MS = 600_000;
/** last_seen moves in memory; it reaches the kv at most this often per pairing (or with the next other write). */
export const SEEN_WRITE_MS = 60_000;

export interface Pairing {
  id: string;
  /** For people: "Chrome 157". */
  name: string;
  browser: BrowserInfo;
  /** The browser profile directory the extension runs in ("Default", "Profile 1"), when known. */
  profile?: string;
  created: number;
  last_seen: number;
}
interface Stored extends Pairing { token_hash: string }

/**
 * The kv namespaces, one value each under KEY. A name with a dot is never a connector's (their ids are [a-z0-9_]+).
 */
const NS = { pairings: "extension.pairings", acceptUntil: "extension.accept_until", pinned: "extension.pinned" } as const;
const KEY = "all";

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isTime = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

const BROWSER_LABELS: Record<string, string> = { chrome: "Chrome", edge: "Edge", chromium: "Chromium" };

/** "Chrome": the browser's name for people. */
export const browserLabel = (name: string): string => BROWSER_LABELS[name] ?? name;

/** "Chrome 157": the browser and its major version. */
export function pairingName(b: BrowserInfo): string {
  const major = /^\d+/.exec(b.version)?.[0];
  const label = browserLabel(b.name);
  return major ? `${label} ${major}` : label;
}

function asStored(v: unknown): Stored | undefined {
  if (!isObj(v) || !isStr(v.id) || !isStr(v.name) || !isStr(v.token_hash) || !/^[0-9a-f]{64}$/.test(v.token_hash)) return undefined;
  if (!isObj(v.browser) || !isStr(v.browser.name) || !isStr(v.browser.version)) return undefined;
  if (!isTime(v.created) || !isTime(v.last_seen) || (v.profile !== undefined && !isStr(v.profile))) return undefined;
  return {
    id: v.id, name: v.name, browser: { name: v.browser.name as BrowserInfo["name"], version: v.browser.version },
    ...(v.profile !== undefined ? { profile: v.profile } : {}), created: v.created, last_seen: v.last_seen, token_hash: v.token_hash,
  };
}

const publicPart = ({ token_hash: _hash, ...p }: Stored): Pairing => ({ ...p, browser: { ...p.browser } });

export interface PairingsOptions {
  /** Told when the kv cannot be read or written; pairing goes on with the in-memory copy. */
  onError?: (message: string) => void;
  /** Told the ids of pairings that were removed (their connections must end). */
  onRemoved?: (ids: string[]) => void;
}

export class Pairings {
  private records: Stored[];
  private acceptUntil: number;
  private pinnedId: string | undefined;
  private saving: Promise<void> = Promise.resolve();
  /** When each pairing's last_seen last reached the kv. */
  private readonly seenWritten = new Map<string, number>();
  private readonly changeListeners = new Set<() => void>();

  constructor(
    private readonly kv: Pick<KvStore, "get" | "set" | "delete">,
    private readonly clock: Clock,
    private readonly opts: PairingsOptions = {},
  ) {
    const list = this.read(NS.pairings);
    let parsed: unknown;
    try { parsed = list === undefined ? [] : JSON.parse(list); } catch { parsed = []; }
    this.records = Array.isArray(parsed) ? parsed.map(asStored).filter((r): r is Stored => r !== undefined) : [];
    for (const r of this.records) this.seenWritten.set(r.id, r.last_seen);
    const until = Number(this.read(NS.acceptUntil));
    this.acceptUntil = Number.isFinite(until) ? until : 0;
    const pinned = this.read(NS.pinned);
    this.pinnedId = pinned !== undefined && this.records.some((r) => r.id === pinned) ? pinned : undefined;
  }

  list(): Pairing[] { return this.records.map(publicPart); }

  /** Told when a pairing is added or removed (not for last_seen, a profile or the pin). Answers the function that stops it. */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }

  private changed(): void {
    for (const l of [...this.changeListeners]) {
      try { l(); } catch (e) { this.opts.onError?.(`a pairing listener failed (${errorText(e)})`); }
    }
  }

  get(id: string): Pairing | undefined {
    const r = this.records.find((x) => x.id === id);
    return r ? publicPart(r) : undefined;
  }

  byToken(token: string): Pairing | undefined {
    const hash = hashToken(token);
    const r = this.records.find((x) => x.token_hash === hash);
    return r ? publicPart(r) : undefined;
  }

  /** A new pairing and its token (32 random bytes, base64url), which is handed out once and never stored. */
  add(o: { browser: BrowserInfo; profile?: string }): { pairing: Pairing; token: string } {
    const token = randomBytes(32).toString("base64url");
    const now = this.clock.now();
    const r: Stored = {
      id: randomBytes(8).toString("hex"), name: pairingName(o.browser), browser: { ...o.browser },
      ...(o.profile !== undefined ? { profile: o.profile } : {}), created: now, last_seen: now, token_hash: hashToken(token),
    };
    this.records.push(r);
    this.savePairings();
    this.changed();
    return { pairing: publicPart(r), token };
  }

  /** The pairing was heard from now. */
  touch(id: string): void {
    const r = this.records.find((x) => x.id === id);
    if (!r) return;
    r.last_seen = this.clock.now();
    if (r.last_seen - (this.seenWritten.get(id) ?? 0) >= SEEN_WRITE_MS) this.savePairings();
  }

  setProfile(id: string, profile: string): boolean {
    const r = this.records.find((x) => x.id === id);
    if (!r) return false;
    r.profile = profile;
    this.savePairings();
    return true;
  }

  /** Makes `id` the pairing used whenever it is connected (undefined: none). False when there is no such pairing. */
  pin(id: string | undefined): boolean {
    if (id !== undefined && !this.records.some((r) => r.id === id)) return false;
    this.pinnedId = id;
    this.queue(id === undefined ? () => this.kv.delete(NS.pinned, KEY) : () => this.kv.set(NS.pinned, KEY, id), "save the pinned extension");
    return true;
  }

  pinned(): string | undefined { return this.pinnedId; }

  /** Removes pairing `id`; the install window closes too, so its extension pairs again only when the user accepts it. */
  remove(id: string): boolean {
    if (!this.records.some((r) => r.id === id)) return false;
    this.drop([id]);
    return true;
  }

  /** Removes every pairing (`sonbal browser extension reset`) and closes the install window. */
  clear(): void {
    this.drop(this.records.map((r) => r.id));
  }

  /** Lets a new extension pair without asking for `ms` from now. Returns the end of the window. */
  openAutoAccept(ms: number = AUTO_ACCEPT_MS): number {
    const until = this.clock.now() + ms;
    this.acceptUntil = until;
    this.queue(() => this.kv.set(NS.acceptUntil, KEY, String(until), { expiresAt: until }), "save the extension auto-accept window");
    return until;
  }

  autoAccepting(): boolean { return this.clock.now() < this.acceptUntil; }

  /** Ends the auto-accept window now (a removed extension that connects again then waits to be accepted). */
  closeAutoAccept(): void {
    if (this.acceptUntil === 0) return;
    this.acceptUntil = 0;
    this.queue(() => this.kv.delete(NS.acceptUntil, KEY), "end the extension auto-accept window");
  }

  /** Writes what only moved in memory (last_seen) and waits for every write in flight. */
  async flush(): Promise<void> {
    if (this.records.some((r) => r.last_seen !== this.seenWritten.get(r.id))) this.savePairings();
    await this.saving;
  }

  private drop(ids: string[]): void {
    const gone = new Set(ids);
    this.records = this.records.filter((r) => !gone.has(r.id));
    for (const id of ids) this.seenWritten.delete(id);
    if (this.pinnedId !== undefined && gone.has(this.pinnedId)) this.pin(undefined);
    // A removed extension connects again at once without its token: it must not pair again by itself.
    this.closeAutoAccept();
    this.savePairings();
    if (ids.length > 0) { this.opts.onRemoved?.(ids); this.changed(); }
  }

  private read(ns: string): string | undefined {
    try { return this.kv.get(ns, KEY); } catch (e) {
      this.opts.onError?.(`could not read the extension pairings (${errorText(e)})`);
      return undefined;
    }
  }

  private savePairings(): void {
    const value = JSON.stringify(this.records);
    for (const r of this.records) this.seenWritten.set(r.id, r.last_seen);
    this.queue(() => this.kv.set(NS.pairings, KEY, value), "save the extension pairings");
  }

  /** Writes in order; a failed write is told and the in-memory copy stays. */
  private queue(write: () => Promise<void>, what: string): void {
    this.saving = this.saving.then(write).catch((e: unknown) => {
      this.opts.onError?.(`could not ${what} (${errorText(e)}); it holds in memory until the daemon stops`);
    });
  }
}
