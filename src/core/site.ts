// Site sign-ins (B3): the vault entries `site.<name>.<field>` that browser_login types into a page. "site" is a
// reserved namespace, not a connector: it has no registry entry, so the callers that read a connector's credential
// declarations go through credentialsOf.
import type { CredentialDecl } from "../connectors/schema.js";
import { KEY_PREFIX as PLUGIN_KEY_PREFIX } from "../plugins/manifest.js";
import type { Core } from "./index.js";
import type { Vault } from "./vault.js";

export const SITE_NS = "site";

/** Why attaching to a hub leaves site entries where they are (J16). */
export const SITE_KEPT_NOTE = "site sign-ins stay on this PC (J16)";

/** Letters, digits, "_" and "-". Core does not import the MCP layer, so the pattern is spelled here (a test checks it agrees with PROFILE_PATTERN). */
export const SITE_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * Vault kv namespace (internal): key = the CONNECTOR id (for example "kis", not "kis.default.app_key"), value "on" when the
 * user allowed browser tools to type that connector's keys into a page. Set on the admin page by a full session only,
 * never by a tool. Tasks 5 and 6 read exactly `vault.kvGet(PAGE_ENTRY_NS, connectorId)?.value === "on"` for a
 * {{secret.<connector>.<field>}} placeholder; `site` sign-ins are always allowed (they are made for pages) and need no entry.
 */
export const PAGE_ENTRY_NS = "_page_entry";

export const SITE_CREDENTIALS: Record<string, CredentialDecl> = {
  username: { label: "User name", secret: true, help: "The account id; it is masked like a password." },
  password: { label: "Password" },
  totp: { label: "One-time code key (optional)", required: false, help: "base32 seed or otpauth:// address" },
  origins: {
    label: "Origins", secret: false, required: false,
    help: "origins this sign-in is used on, one per line, e.g. https://www.example.com or *.example.com",
  },
};

/** A connector's title and credential declarations (the registry's definition), or the `site` ones. */
export function credentialsOf(core: Pick<Core, "registry"> & { plugins?: Core["plugins"] }, id: string): { title: string; credentials: Record<string, CredentialDecl> } | undefined {
  if (id === SITE_NS) return { title: "Site sign-in", credentials: SITE_CREDENTIALS };
  // A renderer plugin's keys (`plugin-<id>`): declared in its plugin.yaml. A connector of that id comes first.
  if (id.startsWith(PLUGIN_KEY_PREFIX) && !core.registry.get(id) && core.plugins) {
    const p = core.plugins.store.get(id.slice(PLUGIN_KEY_PREFIX.length));
    if (p) return { title: `${p.manifest.label} (plugin)`, credentials: p.manifest.keys };
  }
  const def = core.registry.get(id)?.def;
  return def ? { title: def.title ?? def.id, credentials: def.credentials ?? {} } : undefined;
}

const HOST_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** One origins line as a normalized origin or a `*.host` pattern, or the reason it was dropped. */
function parseOrigin(line: string): { origin: string } | { issue: string } {
  if (line.startsWith("*.")) {
    const host = line.slice(2).toLowerCase();
    return HOST_PATTERN.test(host) ? { origin: `*.${host}` } : { issue: `"${line}" is not a host pattern like *.example.com` };
  }
  let u: URL;
  try { u = new URL(line); } catch { return { issue: `"${line}" is not an origin like https://www.example.com` }; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { issue: `"${line}" is not an http or https origin` };
  return { origin: u.origin };
}

function originLines(vault: Vault, name: string): string[] {
  const raw = vault.resolveField(SITE_NS, name, "origins")?.value;
  return (raw ?? "").split(/[\r\n,]+/).map((l) => l.trim()).filter((l) => l !== "");
}

/** The origins a sign-in is used on: normalized, bad lines dropped (siteOriginsIssues says which). */
export function siteOrigins(vault: Vault, name: string): string[] {
  const out: string[] = [];
  for (const l of originLines(vault, name)) {
    const r = parseOrigin(l);
    if ("origin" in r && !out.includes(r.origin)) out.push(r.origin);
  }
  return out;
}

/** Why each dropped origins line was dropped. */
export function siteOriginsIssues(vault: Vault, name: string): string[] {
  const out: string[] = [];
  for (const l of originLines(vault, name)) {
    const r = parseOrigin(l);
    if ("issue" in r) out.push(r.issue);
  }
  return out;
}
