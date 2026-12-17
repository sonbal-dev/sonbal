// Maps environment-style NAME=VALUE entries onto vault entries (connector, profile, field), using the env names
// connectors declare under credentials.<field>.env, plus <ENVPREFIX>_SECRET_<CONNECTOR>_<FIELD>. Pure: no file or
// vault access. `skipped` lists names only, never values.
import type { ConnectorDef } from "../connectors/schema.js";
import { BRAND } from "../brand.js";

export interface ImportPlan {
  set: Array<{ connector: string; profile: string; field: string; secret: boolean; value: string }>;
  skipped: string[];
}

const DEFAULT_PROFILE = "default";
const PROFILE_SLOT = "{PROFILE}";
/** The same shape the vault and the admin page accept for profile names. */
const PROFILE_CHARS = "[A-Za-z0-9_-]+";

/** `<ENVPREFIX>_SECRET_`: the explicit naming scheme that works for every connector and field. */
export const SECRET_PREFIX = `${BRAND.envPrefix}_SECRET_`;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

interface Target { connector: string; field: string; secret: boolean }
/** `decode`: the declared name ends in `|uri`, so the value is URL-decoded (e.g. a portal's "Encoding" key). `pref`: earlier names in a field's env list win. */
interface Pattern extends Target { re: RegExp; fixed: number; slot: boolean; head: string; decode: boolean; pref: number }

/** One pattern per declared env name. `fixed` is the length of the text outside {PROFILE}: longer wins. */
function patternsOf(defs: ConnectorDef[]): Pattern[] {
  const out: Pattern[] = [];
  for (const def of defs) {
    for (const [field, decl] of Object.entries(def.credentials ?? {})) {
      for (const [i, declared] of (decl.env ?? []).entries()) {
        const decode = declared.endsWith("|uri");
        const name = decode ? declared.slice(0, -"|uri".length) : declared;
        const at = name.indexOf(PROFILE_SLOT);
        const t = { connector: def.id, field, secret: decl.secret !== false, decode, pref: 1000 - i };
        if (at < 0) {
          out.push({ ...t, re: new RegExp(`^${escapeRe(name)}$`), fixed: name.length, slot: false, head: name });
        } else {
          const head = name.slice(0, at), tail = name.slice(at + PROFILE_SLOT.length);
          out.push({
            ...t, re: new RegExp(`^${escapeRe(head)}(${PROFILE_CHARS})${escapeRe(tail)}$`),
            fixed: head.length + tail.length, slot: true, head,
          });
        }
      }
    }
  }
  return out;
}

/** `<ENVPREFIX>_SECRET_<CONNECTOR>_<FIELD>`: the longest known connector id wins, then the rest names one of its fields. */
function fromSecretName(defs: ConnectorDef[], name: string, prefix: string): { target: Target; profile: string } | undefined {
  if (name.length <= prefix.length || name.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return undefined;
  const rest = name.slice(prefix.length).toLowerCase();
  const byLength = [...defs].sort((a, b) => b.id.length - a.id.length);
  for (const def of byLength) {
    if (!rest.startsWith(`${def.id.toLowerCase()}_`)) continue;
    const fieldName = rest.slice(def.id.length + 1);
    const field = Object.keys(def.credentials ?? {}).find((f) => f.toLowerCase() === fieldName);
    // The longest connector id is the only candidate: another id that is a shorter prefix must not take its fields.
    if (field === undefined) return undefined;
    return { target: { connector: def.id, field, secret: def.credentials![field]!.secret !== false }, profile: DEFAULT_PROFILE };
  }
  return undefined;
}

/**
 * The vault entries `entries` stand for. An explicit `<ENVPREFIX>_SECRET_…` name wins over a declared env name that
 * maps to the same entry, an earlier name in a field's env list wins over a later one, and otherwise the later entry
 * wins; a replaced name is reported as skipped. Empty values, names that match nothing and `NAME|uri` values that are
 * not valid URL encoding are skipped.
 */
export function planEnvImport(defs: ConnectorDef[], entries: Array<[string, string]>, prefix: string = SECRET_PREFIX): ImportPlan {
  const patterns = patternsOf(defs);
  const chosen = new Map<string, { rank: number; name: string; item: ImportPlan["set"][number] }>();
  const skipped: string[] = [];
  for (const [name, value] of entries) {
    let hit: { target: Target; profile: string; rank: number; decode?: boolean } | undefined;
    const secret = fromSecretName(defs, name, prefix);
    if (secret) hit = { ...secret, rank: 1_000_000 };
    else {
      let best: { p: Pattern; profile: string; tie: boolean } | undefined;
      for (const p of patterns) {
        const m = p.re.exec(name);
        if (!m) continue;
        const profile = p.slot ? m[1]!.toLowerCase() : DEFAULT_PROFILE;
        if (!best || p.fixed > best.p.fixed) best = { p, profile, tie: false };
        else if (p.fixed === best.p.fixed && (p.connector !== best.p.connector || p.field !== best.p.field)) best.tie = true;   // equally specific: ambiguous
      }
      // A profile with "_" under a slot that shares its head with another field's slot (KIS_ACCOUNT_{PROFILE} next to
      // KIS_ACCOUNT_{PROFILE}_APP_KEY) may really be <profile>_<other field>: never store it under a guessed profile.
      const ambiguous = best !== undefined && (best.tie || (best.p.slot && best.profile.includes("_")
        && patterns.some((q) => q.slot && q.connector === best!.p.connector && q.field !== best!.p.field && q.head === best!.p.head)));
      if (best && !ambiguous) hit = { target: best.p, profile: best.profile, rank: best.p.pref, decode: best.p.decode };
    }
    let v = value;
    if (hit?.decode) {
      try { v = decodeURIComponent(value); } catch { hit = undefined; }   // not valid URL encoding: never store a guess
    }
    if (!hit || v === "") { skipped.push(name); continue; }
    const { connector, field, secret: isSecret } = hit.target;
    const key = `${connector}.${hit.profile}.${field}`;
    const prev = chosen.get(key);
    if (prev && prev.rank > hit.rank) { skipped.push(name); continue; }
    if (prev && prev.name !== name) skipped.push(prev.name);   // replaced by a preferred name: reported, not silently dropped
    chosen.set(key, { rank: hit.rank, name, item: { connector, profile: hit.profile, field, secret: isSecret, value: v } });
  }
  return { set: [...chosen.values()].map((c) => c.item), skipped };
}

/** NAME=VALUE lines: blank lines and `#` comments ignored, `export ` allowed, values in single or double quotes kept as is. */
export function parseEnvFile(text: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2]!;
    const q = v[0];
    if ((q === '"' || q === "'") && v.indexOf(q, 1) > 0) {
      v = v.slice(1, v.indexOf(q, 1));
    } else {
      const c = v.search(/\s#/);   // an unquoted value ends at " #"
      if (c >= 0) v = v.slice(0, c);
      v = v.trim();
    }
    out.push([m[1]!, v]);
  }
  return out;
}
