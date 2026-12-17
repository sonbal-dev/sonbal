// Profile families: a profile named <base>_<suffix> or <base>-<suffix>, where <base> is a profile the connector declares
// with a host, uses that declared profile's host (e.g. "paper_fo" uses the host of "paper"). One rule for every place
// that resolves a profile's host: request host choice, key borrowing, rate limits and connector code (ctx.profileBase).
import type { ConnectorDef } from "./schema.js";

type WithProfiles = Pick<ConnectorDef, "profiles">;

const declared = (def: WithProfiles, name: string): { host?: string } | undefined =>
  def.profiles !== undefined && Object.hasOwn(def.profiles, name) ? def.profiles[name] : undefined;

/**
 * The declared profile a profile inherits from: itself when the connector declares it (an exact declaration always
 * wins, with or without a host); else the longest declared profile with a host whose name followed by "_" or "-" starts
 * the profile's name (with something after it); else the profile itself. "paperx" is not of the "paper" family.
 */
export function profileBase(def: WithProfiles, profile: string): string {
  if (declared(def, profile) !== undefined) return profile;
  let best: string | undefined;
  for (const [name, p] of Object.entries(def.profiles ?? {})) {
    if (p.host === undefined || profile.length <= name.length + 1 || !profile.startsWith(name)) continue;
    const sep = profile[name.length];
    if (sep !== "_" && sep !== "-") continue;
    if (best === undefined || name.length > best.length) best = name;
  }
  return best ?? profile;
}

/** The host key a profile uses by declaration, its own or its family's (profileBase); undefined when none is declared. */
export function profileHost(def: WithProfiles, profile: string): string | undefined {
  return declared(def, profileBase(def, profile))?.host;
}

/**
 * The profile whose limiter a profile's calls count against. Upstream rate limits count per key, so it is the profile
 * that owns the key the call uses: the owner of the connector's first secret credential as the vault resolves it for
 * this profile (`resolveId`, e.g. vault.resolveField(...)?.id, giving "<connector>.<owner>.<field>"). A profile that
 * borrows the default profile's key shares the default's limiter. Without a secret credential or a resolved key it is
 * the profile itself.
 */
export function limiterProfile(def: Pick<ConnectorDef, "id" | "credentials">, profile: string, resolveId: (field: string) => string | undefined): string {
  const field = Object.entries(def.credentials ?? {}).find(([, c]) => c.secret !== false)?.[0];
  if (field === undefined) return profile;
  const id = resolveId(field);
  const head = `${def.id}.`, tail = `.${field}`;
  if (id === undefined || !id.startsWith(head) || !id.endsWith(tail) || id.length <= head.length + tail.length) return profile;
  return id.slice(head.length, id.length - tail.length);
}

/**
 * The name of the limiter a profile's calls count on, and the key owner (limiterProfile). It is the owner's limiter,
 * except for a profile declared on another host key than its owner (e.g. `live: { host: default }` borrowing the
 * default key): that host may have other windows (limits.hosts), so it counts on `<owner>@<host key>`, and the owner's
 * windows never switch back and forth between two specs.
 */
export function limiterName(def: Pick<ConnectorDef, "id" | "credentials" | "profiles">, profile: string, resolveId: (field: string) => string | undefined): { name: string; owner: string } {
  const owner = limiterProfile(def, profile, resolveId);
  const hostKey = profileHost(def, profile);
  const name = owner !== profile && profileHost(def, owner) !== hostKey ? `${owner}@${hostKey ?? "default"}` : owner;
  return { name, owner };
}
