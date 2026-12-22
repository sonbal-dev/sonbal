// Owner-locked settings (design section 6.6): a locked setting overrides config.yaml with a stricter value, and only
// the admin page changes the lock. Locks live encrypted in the vault, so neither config.yaml nor an MCP tool reaches them.
import { SonbalError } from "./types.js";
import type { Vault } from "./vault.js";

/** Lockable dotted key -> the stricter value a lock applies. */
export const LOCKABLE: Readonly<Record<string, string>> = Object.freeze({
  "policy.writes": "deny",
  "policy.extensions": "confirm",
  "policy.secret_scope": "confirm",
  "policy.plugin_sandbox": "on",
  "policy.secret_set_tool": "off",
  "filters.edit": "owner",
  "files.save": "listed",
  "network.private_addresses": "deny",
  "audit.reads": "full",
  "audit.writes": "full",
});

const NS = "_internal.locks";
const KEY = "locks";
export const LOCKED_VAULT_NOTICE = "Locked settings cannot be read while the vault is locked; config.yaml applies alone until it is unlocked.";

export interface LockHooks {
  /** Called after the stored locks changed (the core re-applies the config overlay). */
  onChange?: () => void;
  /** Called once per locked period when the locks cannot be read because the vault is locked. */
  onUnreadable?: (message: string) => void;
}

export class LockStore {
  private chain: Promise<unknown> = Promise.resolve();
  private warned = false;

  constructor(private readonly vault: Vault, private readonly hooks: LockHooks = {}) {}

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn, fn);
    this.chain = p.catch(() => undefined);
    return p;
  }

  /** The active locks. Empty (with one notice) while the vault is locked: config.yaml then applies alone. */
  get(): Record<string, string> {
    if (this.vault.state === "locked") {
      if (!this.warned) { this.warned = true; this.hooks.onUnreadable?.(LOCKED_VAULT_NOTICE); }
      return {};
    }
    this.warned = false;
    const raw = this.vault.kvGet(NS, KEY);
    if (!raw) return {};
    let parsed: unknown;
    try { parsed = JSON.parse(raw.value); } catch { return {}; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    // Only known keys at their strict value: a stray entry can never loosen or invent a setting.
    for (const k of Object.keys(LOCKABLE)) if (Object.hasOwn(parsed, k)) out[k] = LOCKABLE[k]!;
    return out;
  }

  /** Only the admin route calls this. */
  set(key: string, on: boolean): Promise<void> {
    return this.serial(async () => {
      if (!Object.hasOwn(LOCKABLE, key)) {
        throw new SonbalError("bad_request", `"${key}" cannot be locked. Lockable settings: ${Object.keys(LOCKABLE).join(", ")}.`);
      }
      if (this.vault.state === "locked") throw new SonbalError("vault_locked", `The vault is locked: ${this.vault.lockedReason ?? "unknown reason"}`);
      const next = this.get();
      if (on) next[key] = LOCKABLE[key]!; else delete next[key];
      await this.vault.kvSet(NS, KEY, JSON.stringify(next));
      this.hooks.onChange?.();
    });
  }
}
