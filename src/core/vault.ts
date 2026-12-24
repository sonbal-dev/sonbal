import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPAIR_TEXT, copyAside, writeDurable, type RepairReporter } from "./durable.js";
import type { MasterKeyProvider } from "./masterkey.js";
import type { Paths } from "./paths.js";
import { EXPIRY_FORMAT_ERROR, KEY_EXPIRES, validExpiryDate } from "./key-expiry.js";
import type { Redactor } from "./redact.js";
import { SonbalError, type Clock } from "./types.js";

export type SecretSource = "admin" | "cli" | "tool" | "import" | "oauth";
export interface SecretUse { connector: string; origin: string; raw: boolean }
export interface SecretInfo {
  id: string; connector: string; profile: string; field: string; secret: boolean;
  createdAt: string; source: SecretSource; usedBy: SecretUse[];
}

interface Entry extends SecretInfo { value: string }
interface Plain { entries: Record<string, Entry>; kv: Record<string, Record<string, { value: string; expiresAt?: number }>> }

const DEFAULT_PROFILE = "default";
const idOf = (connector: string, profile: string, field: string): string => `${connector}.${profile}.${field}`;
const empty = (): Plain => ({ entries: {}, kv: {} });

function encrypt(key: Buffer, plain: Plain): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([c.update(JSON.stringify(plain), "utf8"), c.final()]);
  return JSON.stringify({ v: 1, iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") });
}

/** The shape of a stored vault file: JSON with `v: 1` and string `iv`, `tag` and `data`. Says nothing about the key. */
export function isVaultEnvelope(bytes: Buffer): boolean {
  let f: unknown;
  try { f = JSON.parse(bytes.toString("utf8")); } catch { return false; }
  if (f === null || typeof f !== "object") return false;
  const e = f as { v?: unknown; iv?: unknown; tag?: unknown; data?: unknown };
  return e.v === 1 && typeof e.iv === "string" && typeof e.tag === "string" && typeof e.data === "string";
}

/** Appended to the reason a vault stays locked when its `.bak` did not open either. */
export const VAULT_BACKUP_FAILED = "; the previous version (vault.json.bak) did not open either";

function decrypt(key: Buffer, text: string): Plain {
  let f: { v?: unknown; iv?: unknown; tag?: unknown; data?: unknown };
  try { f = JSON.parse(text); } catch { throw new Error("vault file is corrupt (not valid JSON)"); }
  if (f?.v !== 1 || typeof f.iv !== "string" || typeof f.tag !== "string" || typeof f.data !== "string") {
    throw new Error("vault file is corrupt (unknown format)");
  }
  let raw: string;
  try {
    const d = createDecipheriv("aes-256-gcm", key, Buffer.from(f.iv, "base64"));
    d.setAuthTag(Buffer.from(f.tag, "base64"));
    raw = Buffer.concat([d.update(Buffer.from(f.data, "base64")), d.final()]).toString("utf8");
  } catch {
    throw new Error("could not decrypt the vault (wrong master key or damaged file)");
  }
  let plain: Partial<Plain>;
  try { plain = JSON.parse(raw); } catch { throw new Error("vault contents are corrupt"); }
  return { entries: plain.entries ?? {}, kv: plain.kv ?? {} };
}

/** Whether `bytes` is a vault file this key opens: only such a file is worth keeping as `.bak`. */
function opensWith(key: Buffer, bytes: Buffer): boolean {
  if (!isVaultEnvelope(bytes)) return false;
  try { decrypt(key, bytes.toString("utf8")); return true; } catch { return false; }
}

const asError = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)));
const why = (e: unknown): string => (e as NodeJS.ErrnoException | undefined)?.code ?? asError(e).message;

/** Internal namespaces hold the gateway's own non-secret state (e.g. trade settings); they are not redaction patterns. */
export const isInternalNs = (ns: string): boolean => ns.startsWith("_");

export class Vault extends EventEmitter {
  state: "unlocked" | "locked" = "unlocked";
  lockedReason?: string;
  private data: Plain = empty();
  private key?: Buffer;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;
  private readonly bak: string;
  private onRepair?: RepairReporter;
  /** vault.json is damaged and still the only copy of its bytes: no write may replace it until it is copied aside. */
  private pendingAside = false;
  private mayBorrow: (connector: string, profile: string, field: string) => boolean = () => true;

  private constructor(
    p: Paths,
    readonly protection: MasterKeyProvider["kind"],
    private readonly redactor: Redactor,
    private readonly clock: Clock,
  ) {
    super();
    this.file = join(p.vault, "vault.json");
    this.bak = `${this.file}.bak`;
  }

  /**
   * Never throws: any problem opening leaves the vault locked with the reason, and its files untouched.
   * A vault never starts empty when one exists (W8): when vault.json is missing or does not open, vault.json.bak is
   * tried once with the same key. If it opens, vault.json is restored from it (the damaged file is copied aside first)
   * and `onRepair` hears of it; if not, the vault stays locked and nothing on disk changes.
   */
  static async open(p: Paths, mk: MasterKeyProvider, redactor: Redactor, clock: Clock, onRepair?: RepairReporter): Promise<Vault> {
    const v = new Vault(p, mk.kind, redactor, clock);
    if (onRepair) v.onRepair = onRepair;
    try {
      const exists = existsSync(v.file);
      const hasBak = existsSync(v.bak);
      let key = await mk.load();
      if (exists || hasBak) {
        if (!key) throw new Error("the vault exists but its master key is missing");
        v.data = v.readStored(key, exists, hasBak);
        try { mk.confirm?.(); } catch { /* the backup refresh is best effort */ }   // the vault opened: the key is proven right
      } else {
        key ??= await mk.create();
      }
      v.key = key;
      v.registerAll();
    } catch (e) {
      v.state = "locked";
      v.lockedReason = e instanceof Error ? e.message : String(e);
      v.data = empty();
      v.key = undefined;
    }
    return v;
  }

  /** The stored data: vault.json, else vault.json.bak (restoring vault.json from it). Throws when neither opens. */
  private readStored(key: Buffer, exists: boolean, hasBak: boolean): Plain {
    let first: Error;
    if (exists) {
      const text = readFileSync(this.file, "utf8");   // unreadable is not damaged: the vault stays locked, nothing is restored
      try { return decrypt(key, text); } catch (e) { first = asError(e); }
    } else {
      first = new Error("vault.json is missing");
    }
    if (!hasBak) throw first;
    let bak: Buffer;
    let data: Plain;
    try {
      bak = readFileSync(this.bak);
      data = decrypt(key, bak.toString("utf8"));
    } catch {
      throw new Error(`${first.message}${VAULT_BACKUP_FAILED}`);
    }
    const now = this.clock.now();
    let corrupt: string | undefined;
    if (exists) {
      try { corrupt = copyAside(this.file, now); } catch (e) {   // copied, never moved (W8)
        // The damaged bytes stay only at vault.json: open from .bak, and hold every write until they are copied aside.
        this.pendingAside = true;
        this.report(this.file, `${this.file} did not open and could not be copied aside (${why(e)}), so it was left in place; `
          + `the vault opened from its previous version (${this.bak}) and changes are held until the damaged file can be copied aside`);
        return data;
      }
    }
    let text = corrupt ? REPAIR_TEXT.restored(this.file, corrupt) : `${this.file} was missing and was restored from its previous version`;
    try {
      writeDurable(this.file, bak, { backup: false });   // a damaged file never becomes .bak
    } catch (e) {
      text = `${this.file} did not open${corrupt ? ` (the damaged copy is ${corrupt})` : ""} and restoring it from its previous version failed (${why(e)}); `
        + `the vault opened from ${this.bak} and the next change rewrites ${this.file}`;
    }
    this.report(corrupt ?? "(the file was missing)", text);
    return data;
  }

  private report(corrupt: string, text: string): void {
    try {
      this.onRepair?.({ file: this.file, kind: "restored", corrupt, at: new Date(this.clock.now()).toISOString(), text });
    } catch { /* reporting never locks the vault */ }
  }

  /** Before a write over a damaged vault.json that is not yet copied aside: copy it now, or refuse the write. */
  private setAsideBeforeWrite(): void {
    if (!this.pendingAside) return;
    let corrupt: string;
    try { corrupt = copyAside(this.file, this.clock.now()); } catch (e) {
      // Gone meanwhile (as AsideHold.release): nothing left to keep, so writes go on.
      if ((e as NodeJS.ErrnoException | undefined)?.code === "ENOENT") { this.pendingAside = false; return; }
      throw new SonbalError("vault_locked", `The vault is not saving changes: ${this.file} is damaged and could not be copied aside `
        + `(${why(e)}), so it is kept as it is. Reading works; free or fix the file and try again.`);
    }
    this.pendingAside = false;
    this.report(corrupt, `${this.file}: the damaged file was copied aside to ${corrupt}; changes are saved again`);
  }

  private registerAll(): void {
    for (const e of Object.values(this.data.entries)) if (e.secret) this.redactor.register(e.value);
    for (const [name, ns] of Object.entries(this.data.kv)) if (!isInternalNs(name)) for (const k of Object.values(ns)) this.redactor.register(k.value);
  }

  private assertUnlocked(): Buffer {
    if (this.state === "locked" || !this.key) {
      throw new SonbalError("vault_locked", `The vault is locked: ${this.lockedReason ?? "unknown reason"}`);
    }
    return this.key;
  }

  /**
   * Applies `mutate` to a copy, persists it durably (temp file, fsync, rename, folder fsync), then swaps it in. One write
   * at a time. The previous file becomes vault.json.bak only when this key opens it, so a damaged file never replaces a good .bak.
   */
  private write<T>(mutate: (d: Plain) => { changed: boolean; result: T }): Promise<T> {
    const run = async (): Promise<T> => {
      const key = this.assertUnlocked();
      const next = structuredClone(this.data);
      const { changed, result } = mutate(next);
      if (!changed) return result; // nothing to persist: leave the file and .bak alone
      this.setAsideBeforeWrite();
      writeDurable(this.file, encrypt(key, next), { backup: true, valid: (b) => opensWith(key, b) });
      this.data = next;
      return result;
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }

  /** A throwing listener must not turn an already saved write into a failure. */
  private notify(): void {
    try { this.emit("changed"); } catch { /* listener error is not the vault's problem */ }
  }

  async set(connector: string, profile: string, field: string, value: string, meta: { source: SecretSource; secret: boolean }): Promise<void> {
    await this.setAll([{ connector, profile, field, value, ...meta }]);
  }

  /** Stores several values in one write of the vault. */
  async setAll(values: { connector: string; profile: string; field: string; value: string; source: SecretSource; secret: boolean }[]): Promise<void> {
    if (values.some((v) => v.field === KEY_EXPIRES && !validExpiryDate(v.value))) throw new SonbalError("bad_request", EXPIRY_FORMAT_ERROR);
    const named = values.map((v) => ({ ...v, id: idOf(v.connector, v.profile, v.field) }));
    await this.write((d) => {
      for (const { id, connector, profile, field, value, secret, source } of named) {
        d.entries[id] = {
          id, connector, profile, field, value, secret, source,
          createdAt: new Date(this.clock.now()).toISOString(), usedBy: d.entries[id]?.usedBy ?? [],
        };
      }
      return { changed: true, result: undefined };
    });
    for (const v of named) if (v.secret) this.redactor.register(v.value);
    this.notify();
  }

  /** Tells the vault when another profile may use the default profile's value of a field (the registry decides from the definitions). */
  setBorrowRule(mayBorrow: (connector: string, profile: string, field: string) => boolean): void {
    this.mayBorrow = mayBorrow;
  }

  /**
   * The entry a profile uses for a field: its own, else the default profile's when the borrow rule allows it
   * (see Registry.borrowsDefault). Every lookup of a credential value goes through here.
   */
  resolveField(connector: string, profile: string | undefined, field: string): { id: string; value: string; secret: boolean } | undefined {
    const p = profile ?? DEFAULT_PROFILE;
    const own = Object.hasOwn(this.data.entries, idOf(connector, p, field)) ? this.data.entries[idOf(connector, p, field)] : undefined;
    let e = own;
    if (!e && (p === DEFAULT_PROFILE || this.mayBorrow(connector, p, field))) {
      const id = idOf(connector, DEFAULT_PROFILE, field);
      e = Object.hasOwn(this.data.entries, id) ? this.data.entries[id] : undefined;
    }
    return e && { id: e.id, value: e.value, secret: e.secret };
  }

  has(connector: string, profile?: string): boolean {
    return Object.values(this.data.entries).some((e) => e.connector === connector && (profile === undefined || e.profile === profile));
  }

  profiles(connector: string): string[] {
    return [...new Set(Object.values(this.data.entries).filter((e) => e.connector === connector).map((e) => e.profile))].sort();
  }

  list(connector?: string): SecretInfo[] {
    return Object.values(this.data.entries)
      .filter((e) => connector === undefined || e.connector === connector)
      .map(({ value: _value, ...info }) => ({ ...info, usedBy: info.usedBy.map((u) => ({ ...u })) }));
  }

  async delete(connector: string, profile: string, field?: string): Promise<number> {
    const n = await this.write((d) => {
      let count = 0;
      for (const [id, e] of Object.entries(d.entries)) {
        if (e.connector === connector && e.profile === profile && (field === undefined || e.field === field)) {
          delete d.entries[id];
          count++;
        }
      }
      return { changed: count > 0, result: count };
    });
    if (n > 0) this.notify();
    return n;
  }

  async recordUse(id: string, use: SecretUse): Promise<"first" | "seen"> {
    this.assertUnlocked();
    const known = (e: Entry | undefined): boolean =>
      !e || e.usedBy.some((u) => u.connector === use.connector && u.origin === use.origin && u.raw === use.raw);
    if (known(this.data.entries[id])) return "seen"; // hot path: no write
    return this.write((d) => {
      const e = d.entries[id];
      if (known(e)) return { changed: false, result: "seen" as const };
      e!.usedBy.push({ connector: use.connector, origin: use.origin, raw: use.raw });
      return { changed: true, result: "first" as const };
    });
  }

  /** Whether this exact use of an entry was seen before (policy.secret_scope confirm asks only for new ones). */
  knownUse(id: string, use: SecretUse): boolean {
    const e = Object.hasOwn(this.data.entries, id) ? this.data.entries[id] : undefined;
    return e !== undefined && e.usedBy.some((u) => u.connector === use.connector && u.origin === use.origin && u.raw === use.raw);
  }

  /** The live keys of a namespace with their values. */
  kvEntries(ns: string): Array<[string, string]> {
    const now = this.clock.now();
    return Object.entries(this.data.kv[ns] ?? {}).filter(([, v]) => v.expiresAt === undefined || v.expiresAt > now).map(([k, v]) => [k, v.value]);
  }

  kvGet(ns: string, key: string): { value: string; expiresAt?: number } | undefined {
    const k = this.data.kv[ns]?.[key];
    if (!k || (k.expiresAt !== undefined && k.expiresAt <= this.clock.now())) return undefined;
    return { ...k };
  }

  async kvSet(ns: string, key: string, value: string, opts: { expiresAt?: number } = {}): Promise<void> {
    await this.write((d) => {
      (d.kv[ns] ??= {})[key] = opts.expiresAt === undefined ? { value } : { value, expiresAt: opts.expiresAt };
      return { changed: true, result: undefined };
    });
    if (!isInternalNs(ns)) this.redactor.register(value);
  }

  async kvDelete(ns: string, key: string): Promise<void> {
    await this.write((d) => {
      const space = d.kv[ns];
      const had = space !== undefined && key in space;
      if (had) delete space[key];
      return { changed: had, result: undefined };
    });
  }
}
