// Trade approval settings (design section 6.6): kept encrypted in the vault, changed only by the admin route.
// Nothing here is reachable from an MCP tool or from config.yaml; the vault is an internal kv namespace that
// secret listing, describe and the admin key pages never enumerate.
import { localDate } from "./time.js";
import { SonbalError, type Clock } from "./types.js";
import type { TradeDescription } from "./trade-describe.js";
import type { Vault } from "./vault.js";

export interface TradeSettings {
  approval: "confirm" | "auto" | "deny";
  order_limits: Record<string, number>;
  transfer_limits: Record<string, number>;
  daily_max: number;
  expiry_s: number;
  /** Where a trade question may be asked in a chat: any session that can ask, or only a local one (remote apps then wait for the admin page). */
  chat_approval: "any_session" | "local_only";
}

export type AutoDecision = { auto: true; estimated?: true } | { auto: false; reason: string };

export const DEFAULT_TRADE_SETTINGS: TradeSettings = {
  approval: "confirm", order_limits: {}, transfer_limits: {}, daily_max: 20, expiry_s: 300, chat_approval: "any_session",
};

const NS = "_internal.trade-approval";
const SETTINGS_KEY = "settings";
const COUNT_KEY = "auto-count"; // "<local date>:<n>"
const KEYS = new Set(["approval", "order_limits", "transfer_limits", "daily_max", "expiry_s", "chat_approval"]);

function bad(msg: string): SonbalError {
  return new SonbalError("bad_request", `Invalid trade settings: ${msg}`);
}

function limits(name: string, v: unknown): Record<string, number> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw bad(`${name} must be an object of currency to number`);
  const out: Record<string, number> = {};
  for (const [cur, n] of Object.entries(v)) {
    const code = cur.trim().toUpperCase();
    if (!code) throw bad(`${name} has an empty currency`);
    if (code in out) throw bad(`${name} lists ${code} twice`);
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) throw bad(`${name}.${cur} must be a number >= 0`);
    out[code] = n;
  }
  return out;
}

/** Validates and normalizes (currency codes upper-cased); throws bad_request on any problem. */
export function parseTradeSettings(v: unknown): TradeSettings {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw bad("expected an object");
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!KEYS.has(k)) throw bad(`unknown field ${k}`);
  if (o.approval !== "confirm" && o.approval !== "auto" && o.approval !== "deny") throw bad("approval must be confirm, auto or deny");
  const daily = o.daily_max, exp = o.expiry_s;
  if (typeof daily !== "number" || !Number.isInteger(daily) || daily < 0) throw bad("daily_max must be an integer >= 0");
  if (typeof exp !== "number" || !Number.isInteger(exp) || exp < 60 || exp > 3600) throw bad("expiry_s must be an integer from 60 to 3600");
  // Settings stored before this field existed have none: they keep the earlier behaviour.
  const chat = o.chat_approval === undefined && !("chat_approval" in o) ? "any_session" : o.chat_approval;
  if (chat !== "any_session" && chat !== "local_only") throw bad("chat_approval must be any_session or local_only");
  return {
    approval: o.approval, order_limits: limits("order_limits", o.order_limits),
    transfer_limits: limits("transfer_limits", o.transfer_limits), daily_max: daily, expiry_s: exp, chat_approval: chat,
  };
}

export class TradeSettingsStore {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly vault: Vault, private readonly clock: Clock, private readonly timeZone: () => string,
    private readonly hooks: {
      /** Called after the stored settings changed (the hub sends them to attached PCs). */
      onChange?: () => void;
      /** A reason when auto approval must not apply right now (an attached PC no hub copy has reached yet). */
      forceConfirm?: () => string | undefined;
    } = {},
  ) {}

  private assertUnlocked(): void {
    // Vault.kvGet answers undefined when locked, which would silently read as "defaults"; refuse instead.
    if (this.vault.state === "locked") throw new SonbalError("vault_locked", `The vault is locked: ${this.vault.lockedReason ?? "unknown reason"}`);
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn, fn);
    this.chain = p.catch(() => undefined);
    return p;
  }

  get(): TradeSettings {
    this.assertUnlocked();
    const raw = this.vault.kvGet(NS, SETTINGS_KEY);
    if (!raw) return structuredClone(DEFAULT_TRADE_SETTINGS);
    try { return parseTradeSettings(JSON.parse(raw.value)); } catch {
      // Never fall back to defaults: that would turn "deny" into "confirm". Trades fail visibly until set() repairs it.
      throw new SonbalError("plugin_error", "Trade approval settings are unreadable; save them again on the admin page (Settings, Trade approvals).", {
        next_steps: ["Open the admin page and save the trade approval settings again."],
      });
    }
  }

  /** Only the admin route calls this. */
  set(next: TradeSettings): Promise<void> {
    return this.serial(async () => {
      this.assertUnlocked();
      const clean = parseTradeSettings(next);
      await this.vault.kvSet(NS, SETTINGS_KEY, JSON.stringify(clean));
      this.hooks.onChange?.();
    });
  }

  private todayCount(): number {
    const raw = this.vault.kvGet(NS, COUNT_KEY)?.value;
    if (!raw) return 0;
    const [date, n] = raw.split(":");
    const count = Number(n);
    return date === localDate(this.clock.now(), this.timeZone()) && Number.isInteger(count) && count >= 0 ? count : 0;
  }

  /** Pure preview: does not write. Use tryConsumeAuto to decide and count in one step. */
  autoDecision(d: TradeDescription): AutoDecision {
    const s = this.get();
    if (s.approval !== "auto") return { auto: false, reason: `approval mode is ${s.approval}, not auto` };
    const forced = this.hooks.forceConfirm?.();
    if (forced !== undefined) return { auto: false, reason: forced };
    const used = this.todayCount();
    if (used >= s.daily_max) return { auto: false, reason: `daily auto-approval count reached (${used} of ${s.daily_max} today)` };
    if (d.kind === "cancel") return { auto: true };
    if (d.kind === "other") return { auto: false, reason: "this request is not an order, cancel or transfer, so it is never auto-approved" };
    const table = d.kind === "order" ? s.order_limits : s.transfer_limits;
    const name = d.kind === "order" ? "order_limits" : "transfer_limits";
    if (!d.amount || typeof d.amount.value !== "number" || !Number.isFinite(d.amount.value) || d.amount.value <= 0) {
      return { auto: false, reason: `the ${d.kind} amount could not be determined` };
    }
    const cur = d.amount.currency.trim().toUpperCase();
    if (!Object.prototype.hasOwnProperty.call(table, cur)) return { auto: false, reason: `no ${name} limit for ${cur}` };
    const limit = table[cur]!;
    if (d.amount.value > limit) return { auto: false, reason: `${d.amount.value} ${cur} is over the ${name} limit of ${limit} ${cur}` };
    return d.amount.estimated ? { auto: true, estimated: true } : { auto: true };
  }

  /** Decides and, when auto, counts it atomically, so parallel trades cannot exceed daily_max. */
  tryConsumeAuto(d: TradeDescription): Promise<AutoDecision> {
    return this.serial(async () => {
      const r = this.autoDecision(d);
      if (r.auto) await this.bump();
      return r;
    });
  }

  /** Call right after an auto approval; the count lives in the same vault namespace and resets on the local date. */
  countAuto(): Promise<void> {
    return this.serial(() => this.bump());
  }

  // The count sits next to the settings only because this store has no state directory; it is not a secret.
  private async bump(): Promise<void> {
    this.assertUnlocked();
    const date = localDate(this.clock.now(), this.timeZone());
    await this.vault.kvSet(NS, COUNT_KEY, `${date}:${this.todayCount() + 1}`);
  }
}
