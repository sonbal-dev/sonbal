// Small key-value store for connector plugins (ctx.kv): secret values live in the vault,
// everything else in state/kv/<namespace>.json.

import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { AsideHold, readDurable, syncDir, writeDurable, type RepairReporter } from "./durable.js";
import type { Paths } from "./paths.js";
import { SonbalError, type Clock } from "./types.js";
import { isInternalNs, type Vault } from "./vault.js";

type Plain = Record<string, { value: string; expiresAt?: number }>;
/** A kv file is a JSON object; anything else is damaged. */
export function parsePlainObject(text: string): Plain {
  const v: unknown = JSON.parse(text);
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not a JSON object");
  return Object.assign(Object.create(null), v) as Plain;
}
const validPlain = (b: Buffer): boolean => { try { parsePlainObject(b.toString("utf8")); return true; } catch { return false; } };

const SAFE_NS = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export class KvStore {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly dir: string;
  /** Per namespace: holds writes while a damaged file could not be set aside. */
  private readonly holds = new Map<string, AsideHold>();

  constructor(p: Paths, private readonly vault: Vault, private readonly clock: Clock, private readonly onRepair?: RepairReporter) {
    this.dir = join(p.state, "kv");
  }

  private file(ns: string): string {
    if (isInternalNs(ns)) throw new SonbalError("bad_request", `Reserved kv namespace: ${JSON.stringify(ns)}`);
    if (!SAFE_NS.test(ns) || ns.includes("..")) throw new SonbalError("bad_request", `Invalid kv namespace: ${JSON.stringify(ns)}`);
    return join(this.dir, `${ns}.json`);
  }

  private hold(ns: string, f: string): AsideHold {
    let h = this.holds.get(ns);
    if (!h) { h = new AsideHold(f, () => this.clock.now(), this.onRepair); this.holds.set(ns, h); }
    return h;
  }

  /** Before a write to the file of `ns`: a damaged file that was left in place is copied aside first, or the write is refused. */
  private guard(ns: string): void {
    try { this.hold(ns, this.file(ns)).release(); } catch (e) {
      throw new SonbalError("vault_locked", `The key-value store is not saving changes: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private read(ns: string): Plain {
    const f = this.file(ns);
    const r = readDurable(f, { parse: parsePlainObject, onRepair: this.hold(ns, f).report, now: () => this.clock.now() });
    return r.state === "ok" || r.state === "restored" ? r.value : Object.create(null);
  }

  private write(ns: string, data: Plain): void {
    const f = this.file(ns);
    this.guard(ns);
    if (mkdirSync(this.dir, { recursive: true }) !== undefined) syncDir(dirname(this.dir));   // a new state/kv entry is durable too
    writeDurable(f, JSON.stringify(data), { backup: true, valid: validPlain });
  }

  get(ns: string, key: string): string | undefined {
    this.file(ns); // reserved or malformed namespaces are refused before the vault is consulted
    const secret = this.vault.kvGet(ns, key);
    if (secret) return secret.value;
    const own = Object.prototype.hasOwnProperty;
    let plain: Plain;
    try { plain = this.read(ns); } catch { return undefined; }   // an unreadable file reads as empty; a write refuses instead (it would replace the file)
    const e = own.call(plain, key) ? plain[key] : undefined;
    if (!e || (e.expiresAt !== undefined && e.expiresAt <= this.clock.now())) return undefined;
    return e.value;
  }

  /**
   * The keys of the plain (not secret) values of `ns` that have not expired, in the order they were first written. Reading a
   * damaged file repairs it here as in `get` (restored from its .bak, or reset and reported).
   */
  keys(ns: string): string[] {
    let plain: Plain;
    try { plain = this.read(ns); } catch { return []; }
    const now = this.clock.now();
    return Object.keys(plain).filter((k) => {
      const e: unknown = plain[k];
      if (typeof e !== "object" || e === null) return false;
      const exp = (e as { expiresAt?: unknown }).expiresAt;
      return typeof exp !== "number" || exp > now;
    });
  }

  /** A secret copy might exist that cannot be removed while locked; reporting success would let it resurface. */
  private assertUnlocked(): void {
    if (this.vault.state === "locked") throw new SonbalError("vault_locked", `The vault is locked: ${this.vault.lockedReason ?? "unknown reason"}`);
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn, fn);
    this.chain = p.catch(() => undefined);
    return p;
  }

  set(ns: string, key: string, value: string, opts: { secret?: boolean; expiresAt?: number } = {}): Promise<void> {
    return this.serial(async () => {
      this.file(ns); // validate before touching anything
      const exp = opts.expiresAt === undefined ? {} : { expiresAt: opts.expiresAt };
      const plain = this.read(ns);
      if (opts.secret) {
        this.guard(ns);   // refuse before the secret is stored: a plain copy of the key could not be removed from a held file
        await this.vault.kvSet(ns, key, value, exp);
        if (Object.prototype.hasOwnProperty.call(plain, key)) { delete plain[key]; this.write(ns, plain); }
      } else {
        this.assertUnlocked();
        this.guard(ns);   // refuse before the vault copy of this key is removed
        await this.vault.kvDelete(ns, key);
        plain[key] = { value, ...exp };
        this.write(ns, plain);
      }
    });
  }

  delete(ns: string, key: string): Promise<void> {
    return this.serial(async () => {
      this.file(ns);
      this.assertUnlocked();
      const plain = this.read(ns);
      this.guard(ns);
      await this.vault.kvDelete(ns, key);
      if (Object.prototype.hasOwnProperty.call(plain, key)) { delete plain[key]; this.write(ns, plain); }
    });
  }
}
