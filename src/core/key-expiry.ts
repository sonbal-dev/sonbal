// API key expiry (design 8 section 7): the date a profile's keys stop working, entered with the keys and warned about
// before it comes. One `key_expires` value per profile (YYYY-MM-DD, not secret), added to every definition that has a
// secret credential, so every key entry path (entry page, secret_set, CLI, env import, the hub) takes it.
import type { ConnectorDef, CredentialDecl } from "../connectors/schema.js";

export const KEY_EXPIRES = "key_expires";
export const DEFAULT_WARN_DAYS = 14;
const DAY_MS = 86_400_000;

/** A real calendar date written YYYY-MM-DD (2026-02-30 is refused). */
export function validExpiryDate(v: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

export const EXPIRY_FORMAT_ERROR = `${KEY_EXPIRES} must be a date written YYYY-MM-DD (e.g. 2027-12-31), the last day the keys work.`;

/** Adds the key_expires field to a definition with a secret credential (once; a definition may declare its own). */
export function addKeyExpiryField(def: ConnectorDef): void {
  const creds = def.credentials;
  if (!creds || Object.hasOwn(creds, KEY_EXPIRES)) return;
  if (!Object.values(creds).some((c) => c.secret !== false)) return;
  const decl: CredentialDecl = {
    label: "Key expiry date (YYYY-MM-DD, optional; Sonbal warns before it)",
    required: false, secret: false, profiles: true,
    env: [`${def.id.toUpperCase()}_KEY_EXPIRES`],
    ...(def.key_expiry?.renew ? { help: def.key_expiry.renew } : {}),
  };
  creds[KEY_EXPIRES] = decl;
}

export interface KeyExpiry {
  profile: string; date: string; days_left: number; state: "ok" | "soon" | "expired"; renew?: string; message?: string;
}

interface Deps {
  vault: { resolveField(connector: string, profile: string | undefined, field: string): { value: string } | undefined };
  registry: { get(id: string): { def: ConnectorDef } | undefined };
  config: { get(): { timezone?: string; policy: { key_expiry_warn_days?: number } } };
  clock?: { now(): number };
}

/** Today's date (YYYY-MM-DD) in the configured time zone. */
function today(now: number, timeZone: string | undefined): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: timeZone ?? undefined, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  } catch {
    return new Date(now).toISOString().slice(0, 10);
  }
}

const dayNumber = (date: string): number => {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d) / DAY_MS;
};

/** The registered expiry of a connector profile's keys, with its state; undefined when none is registered. */
export function keyExpiry(core: Deps & { clock?: { now(): number } }, connector: string, profile?: string): KeyExpiry | undefined {
  const p = profile ?? "default";
  const raw = core.vault.resolveField(connector, p, KEY_EXPIRES)?.value;
  if (raw === undefined || !validExpiryDate(raw)) return undefined;
  const cfg = core.config.get();
  const now = core.clock ? core.clock.now() : Date.now();
  const daysLeft = dayNumber(raw) - dayNumber(today(now, cfg.timezone));
  const warn = cfg.policy.key_expiry_warn_days ?? DEFAULT_WARN_DAYS;
  const state: KeyExpiry["state"] = daysLeft < 0 ? "expired" : daysLeft <= warn ? "soon" : "ok";
  const renew = core.registry.get(connector)?.def.key_expiry?.renew;
  const out: KeyExpiry = { profile: p, date: raw, days_left: daysLeft, state, ...(renew ? { renew } : {}) };
  if (state !== "ok") {
    const whose = p === "default" ? connector : `${connector} (profile ${p})`;
    const when = state === "expired" ? `expired on ${raw}` : daysLeft === 0 ? `expire today (${raw})` : `expire in ${daysLeft} day${daysLeft === 1 ? "" : "s"} (${raw})`;
    out.message = `The registered keys of ${whose} ${when}. Renew them with the provider${renew ? ` (${renew})` : ""}, then enter the new date with secret_request("${connector}"${p === "default" ? "" : `, account="${p}"`}).`;
  }
  return out;
}

/** Every registered key expiry of a connector, one per profile that has a date. */
export function keyExpiries(core: Deps & { vault: { profiles(connector: string): string[] } }, connector: string): KeyExpiry[] {
  return core.vault.profiles(connector).map((p) => keyExpiry(core, connector, p)).filter((k): k is KeyExpiry => k !== undefined);
}
