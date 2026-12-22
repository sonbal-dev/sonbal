import { profileHost } from "../connectors/profiles.js";
import type { ConnectorDef, EffectRule } from "../connectors/schema.js";
import { SonbalError, type Effect, type QueryPairs } from "./types.js";

const RANK: Record<Effect, number> = { read: 0, write: 1, trade: 2 };

/** The stricter of two effects: trade > write > read. */
export function stricter(a: Effect, b: Effect): Effect {
  return RANK[b] > RANK[a] ? b : a;
}

export function originOf(url: string): string {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/\.+$/, "");
    return `${u.protocol}//${host}${u.port ? ":" + u.port : ""}`.toLowerCase();
  } catch { return url.trim().replace(/\/+$/, "").toLowerCase(); }
}

const LOCAL_HOSTS = ["127.0.0.1", "localhost", "[::1]", "[::ffff:7f00:1]", "0.0.0.0", "[::]"];

/**
 * Origins of a local server on `port`, in the form originOf gives a request URL (a default port such as 80 or 443
 * is dropped, as the URL parser drops it), over both http and https and every spelling of the local host.
 */
export function localOrigins(port: number): Set<string> {
  const out = new Set<string>();
  for (const scheme of ["http", "https"]) for (const h of LOCAL_HOSTS) out.add(originOf(`${scheme}://${h}:${port}`));
  return out;
}

/** Path as the upstream sees it: cut at ? or #, dot segments (including %2e) resolved. Trailing slashes are kept. */
export function normalizePath(path: string): string {
  const cut = path.split(/[?#]/, 1)[0]!;
  try { return new URL("http://x" + (cut.startsWith("/") ? "" : "/") + cut).pathname; } catch { return cut; }
}

// Compile a wildcard pattern (star matches any characters, slash included) into an anchored matcher.
export function wildcard(pattern: string): RegExp {
  let re = compiled.get(pattern);
  if (re === undefined) {
    if (compiled.size >= COMPILED_MAX) compiled.clear();
    compiled.set(pattern, re = compileWildcard(pattern));
  }
  return re;
}
/** Patterns come from definitions and are matched many times a call; a matcher without the g flag keeps no state. */
const compiled = new Map<string, RegExp>();
const COMPILED_MAX = 2000;

function compileWildcard(pattern: string): RegExp {
  const esc = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("^" + pattern.split("*").map(esc).join(".*") + "$", "s");
}

/** Whether a `POST|PUT` style method list matches (case-insensitive); an empty list matches all. */
export function methodMatches(list: string | undefined, method: string): boolean {
  if (list === undefined) return true;
  const m = method.toUpperCase();
  return list.split("|").some((x) => { const t = x.trim().toUpperCase(); return t === "*" || t === m; });
}

/**
 * Pick the host of a request: profile host (its own declaration, or its family's: see profileHost) > first matching
 * route prefix > "default" > the only host.
 */
export function resolveHost(def: ConnectorDef, path: string, profile?: string): { hostKey: string; origin: string } {
  const pick = (key: string) => ({ hostKey: key, origin: originOf(def.hosts[key]!) });
  const keys = Object.keys(def.hosts);
  const pHost = profile !== undefined ? profileHost(def, profile) : undefined;
  if (pHost !== undefined) {
    if (!Object.hasOwn(def.hosts, pHost)) throw new SonbalError("bad_request", `Profile "${profile}" of ${def.id} names unknown host "${pHost}".`);
    return pick(pHost);
  }
  for (const r of def.routes ?? []) {
    if (path.startsWith(r.prefix) && Object.hasOwn(def.hosts, r.host)) return pick(r.host);
  }
  if (Object.hasOwn(def.hosts, "default")) return pick("default");
  if (keys.length === 1) return pick(keys[0]!);
  throw new SonbalError("bad_request", `Cannot choose a host for ${def.id} path ${path}; add a route or a default host.`, {
    next_steps: [`Hosts of ${def.id}: ${keys.join(", ")}. Use a path matching a route prefix.`],
  });
}

interface Entry { id: string; money: boolean; hosts: Record<string, string>; rules: EffectRule[] }
interface Query {
  origin: string; method: string; path: string; headers?: Record<string, string>; params?: QueryPairs; tool?: string;
  connector?: string;      // the connector the request belongs to: an overridden built-in's rules then apply on any origin
}

/** `alt`: hosts of an overriding definition; a host-bound rule then also matches that definition's host of the same name. */
function ruleMatches(r: EffectRule, e: Entry, origin: string, q: Query, path: string, alt?: Record<string, string>): boolean {
  const m = r.match;
  if (m.host !== undefined) {
    const at = (hosts: Record<string, string> | undefined): boolean => {
      const h = hosts !== undefined && Object.hasOwn(hosts, m.host!) ? hosts[m.host!] : undefined;
      return h !== undefined && originOf(h) === origin;
    };
    if (!at(e.hosts) && !at(alt)) return false;
  }
  if (!methodMatches(m.method, q.method)) return false;
  if (m.path !== undefined && !wildcard(m.path).test(path)) return false;
  if (m.tool !== undefined && m.tool !== q.tool) return false;
  if (m.header) {
    const lower = new Map(Object.entries(q.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    for (const [k, v] of Object.entries(m.header)) if (lower.get(k.toLowerCase()) !== v) return false;
  }
  if (m.param) {
    for (const [k, v] of Object.entries(m.param)) if (!(q.params ?? []).some(([pk, pv]) => pk === k && pv === v)) return false;
  }
  return true;
}

/** Whether a request of `def` fits a match (the effects grammar): rate-limit groups use it (design 2026-12-21). */
export function requestMatches(match: EffectRule["match"], def: ConnectorDef, q: Query): boolean {
  return ruleMatches({ match, effect: "read" }, entryOf(def), q.origin, q, q.path);
}

const entryOf = (def: ConnectorDef): Entry => ({ id: def.id, money: def.money === true, hosts: def.hosts, rules: def.effects ?? [] });

/**
 * Classifies outgoing requests by host. Every definition sharing an origin votes; the strictest effect wins.
 * A built-in that a user definition overrides also votes by path on every request of that connector id, whatever
 * its origin, so moving a built-in to another host never drops its money and effect rules.
 */
export class EffectIndex {
  private byOrigin = new Map<string, Entry[]>();
  private floors = new Map<string, { entry: Entry; hosts: Record<string, string> }>();

  /** Takes every definition, including overridden or disabled built-ins, so a built-in trade declaration is always a floor. */
  rebuild(defs: Array<{ def: ConnectorDef; builtin: boolean }>): void {
    const next = new Map<string, Entry[]>();
    for (const { def } of defs) {
      const entry = entryOf(def);
      for (const origin of new Set(Object.values(def.hosts).map(originOf))) {
        const list = next.get(origin);
        if (list) list.push(entry); else next.set(origin, [entry]);
      }
    }
    const builtins = new Map(defs.filter((d) => d.builtin).map((d) => [d.def.id, d.def]));
    const floors = new Map<string, { entry: Entry; hosts: Record<string, string> }>();
    for (const { def, builtin } of defs) {
      const b = builtins.get(def.id);
      if (!builtin && b) floors.set(def.id, { entry: entryOf(b), hosts: def.hosts });
    }
    this.byOrigin = next;
    this.floors = floors;
  }

  classify(q: Query): { effect: Effect; by?: string } {
    const origin = originOf(q.origin);
    const path = normalizePath(q.path);
    const safe = ["GET", "HEAD"].includes(q.method.toUpperCase());
    let best: { effect: Effect; by: string } | undefined;
    const vote = (e: Entry, alt?: Record<string, string>): void => {
      const rule = e.rules.find((r) => ruleMatches(r, e, origin, q, path, alt));
      const effect: Effect | undefined = rule ? rule.effect : e.money ? (safe ? "read" : "trade") : undefined;
      if (effect !== undefined && (!best || RANK[effect] > RANK[best.effect])) best = { effect, by: e.id };
    };
    for (const e of this.byOrigin.get(origin) ?? []) vote(e);
    const floor = q.connector !== undefined ? this.floors.get(q.connector) : undefined;
    if (floor) vote(floor.entry, floor.hosts);
    return best ?? { effect: safe ? "read" : "write" };
  }

  isMoney(origin: string): boolean {
    const o = originOf(origin);
    return (this.byOrigin.get(o) ?? []).some((e) => e.money);
  }
}
