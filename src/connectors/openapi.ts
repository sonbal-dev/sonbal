// A connector from an OpenAPI description (design 10 section 1): OpenAPI 3.x or Swagger 2.0, JSON or YAML (parsed by the
// caller). The definition gets the API's host, its key in a header or the query (apiKey), or a bearer token (http bearer,
// and OAuth 2 / OpenID Connect, where the user pastes a token they obtained); the API list gets every operation with its
// required fields. Nothing here sends a request.
import type { CatalogEntry } from "./api.js";

const METHODS = ["get", "post", "put", "patch", "delete"] as const;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export interface OpenApiResult {
  definition: Record<string, unknown>;
  catalog: { as_of: string; source: string; docs?: string; apis: CatalogEntry[] };
  notes: string[];
}

function firstSentence(text: string | undefined, max = 300): string | undefined {
  if (!text) return undefined;
  const t = text.replace(/<[^>]+>/g, " ").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[#*_`>|]+/g, " ").replace(/\s+/g, " ").replace(/ ([.,:;!?])/g, "$1").trim();
  const m = /^(.{20,300}?[.!?])(\s|$)/.exec(t);
  return (m ? m[1]! : t.slice(0, max)).trim() || undefined;
}

/** The API's base address: servers[0] (variables at their defaults, a relative one resolved against the spec's address) or host + basePath. */
function baseUrl(spec: Record<string, unknown>, specUrl: string | undefined): URL | undefined {
  const servers = Array.isArray(spec.servers) ? spec.servers.filter(isObj) : [];
  for (const s of servers) {
    let u = str(s.url);
    if (!u) continue;
    if (isObj(s.variables)) for (const [k, v] of Object.entries(s.variables)) if (isObj(v) && v.default !== undefined) u = u.replaceAll(`{${k}}`, String(v.default));
    try { return new URL(u, specUrl); } catch { /* next */ }
  }
  const host = str(spec.host);
  if (host) {
    const scheme = Array.isArray(spec.schemes) && spec.schemes.includes("https") ? "https" : Array.isArray(spec.schemes) && typeof spec.schemes[0] === "string" ? spec.schemes[0] : "https";
    try { return new URL(`${scheme}://${host}${str(spec.basePath) ?? ""}`); } catch { return undefined; }
  }
  return undefined;
}

/** How the API takes its key, from securitySchemes (OpenAPI 3) or securityDefinitions (Swagger 2). */
function authOf(spec: Record<string, unknown>, notes: string[]): { credentials?: Record<string, unknown>; auth?: unknown[] } {
  const comps = isObj(spec.components) ? spec.components : {};
  const schemes = (isObj(comps.securitySchemes) ? comps.securitySchemes : isObj(spec.securityDefinitions) ? spec.securityDefinitions : {}) as Record<string, unknown>;
  const used = new Set<string>();
  for (const req of Array.isArray(spec.security) ? spec.security : []) if (isObj(req)) for (const k of Object.keys(req)) used.add(k);
  const names = [...used].filter((n) => isObj(schemes[n])).concat(Object.keys(schemes).filter((n) => !used.has(n) && isObj(schemes[n])));
  for (const n of names) {
    const s = schemes[n] as Record<string, unknown>;
    const type = str(s.type)?.toLowerCase();
    if (type === "apikey" && (s.in === "header" || s.in === "query") && str(s.name)) {
      return {
        credentials: { api_key: { label: "API key", required: true } },
        auth: [{ in: s.in, name: str(s.name), value: "{{secret.api_key}}" }],
      };
    }
    if ((type === "http" && str(s.scheme)?.toLowerCase() === "bearer") || type === "oauth2" || type === "openidconnect") {
      if (type !== "http") notes.push(`The API signs in with ${type === "oauth2" ? "OAuth 2" : "OpenID Connect"}; Sonbal does not run that flow: the user pastes an access token they obtained.`);
      return {
        credentials: { token: { label: type === "http" ? "Bearer token" : "Access token", required: true } },
        auth: [{ in: "header", name: "Authorization", value: "Bearer {{secret.token}}" }],
      };
    }
    if (type === "http" && str(s.scheme)?.toLowerCase() === "basic") {
      notes.push("The API uses HTTP basic authentication: the user stores the base64 of \"user:password\" as the key.");
      return {
        credentials: { basic: { label: "base64 of user:password", required: true } },
        auth: [{ in: "header", name: "Authorization", value: "Basic {{secret.basic}}" }],
      };
    }
    if (type === "apikey" && s.in === "cookie") notes.push(`The key "${n}" goes in a cookie, which connectors do not send; add an auth line by hand if the API also takes it in a header.`);
  }
  return {};
}

/** Parameters of an operation (path-level ones first, an operation's own replacing them by name and place). */
function paramsOf(pathItem: Record<string, unknown>, op: Record<string, unknown>, spec: Record<string, unknown>): Record<string, unknown>[] {
  const resolve = (p: unknown): Record<string, unknown> | undefined => {
    if (!isObj(p)) return undefined;
    const ref = str(p.$ref);
    if (!ref?.startsWith("#/")) return p;
    let cur: unknown = spec;
    for (const k of ref.slice(2).split("/")) cur = isObj(cur) ? cur[k.replace(/~1/g, "/").replace(/~0/g, "~")] : undefined;
    return isObj(cur) ? cur : undefined;
  };
  const out = new Map<string, Record<string, unknown>>();
  for (const list of [pathItem.parameters, op.parameters]) {
    for (const raw of Array.isArray(list) ? list : []) {
      const p = resolve(raw);
      if (p && str(p.name) && str(p.in)) out.set(`${p.in}:${p.name}`, p);
    }
  }
  return [...out.values()];
}

/**
 * The connector definition and API list for `spec`. `id` is the connector id; `specUrl` resolves a relative server
 * address and is named as the source; `today` (YYYY-MM-DD) dates the list.
 */
export function fromOpenApi(spec: unknown, o: { id: string; specUrl?: string; today: string }): OpenApiResult {
  if (!isObj(spec) || !(str(spec.openapi) || str(spec.swagger))) throw new Error("this is not an OpenAPI description (no \"openapi\" or \"swagger\" field)");
  if (!isObj(spec.paths)) throw new Error("the OpenAPI description has no paths");
  const notes: string[] = [];
  const base = baseUrl(spec, o.specUrl);
  if (!base || !/^https?:$/.test(base.protocol)) throw new Error("the OpenAPI description names no http(s) server address; add hosts by hand");
  const prefix = base.pathname.replace(/\/+$/, "");
  const info = isObj(spec.info) ? spec.info : {};
  const docs = str(isObj(spec.externalDocs) ? spec.externalDocs.url : undefined);
  const apis: CatalogEntry[] = [];
  for (const [path, item] of Object.entries(spec.paths)) {
    if (!isObj(item)) continue;
    for (const m of METHODS) {
      const op = item[m];
      if (!isObj(op)) continue;
      const fields: Record<string, string> = {};
      for (const p of paramsOf(item, op, spec)) {
        if (p.in !== "query" && p.in !== "path") continue;
        const required = p.required === true || p.in === "path";
        const label = firstSentence(str(p.description), 80) ?? String(p.name);
        fields[String(p.name)] = required ? `${label}*` : label;
      }
      const opDocs = str(isObj(op.externalDocs) ? op.externalDocs.url : undefined);
      apis.push({
        id: str(op.operationId) ?? `${m}_${path}`,
        method: m.toUpperCase(),
        path: `${prefix}${path}`,
        name: str(op.summary) ?? firstSentence(str(op.description), 120) ?? str(op.operationId) ?? `${m.toUpperCase()} ${path}`,
        group: Array.isArray(op.tags) && typeof op.tags[0] === "string" ? op.tags[0] : (path.split("/").filter(Boolean)[0] ?? ""),
        fields,
        ...(opDocs ? { doc: opDocs } : {}),
      });
    }
  }
  if (apis.length === 0) throw new Error("the OpenAPI description has no operations");
  const { credentials, auth } = authOf(spec, notes);
  const about = firstSentence(str(info.description));
  const reads = apis.filter((a) => a.method === "GET").length;
  const definition: Record<string, unknown> = {
    sonbal: 1,
    id: o.id,
    kind: "http",
    title: str(info.title) ?? o.id,
    category: "other",
    ...(docs || o.specUrl ? { docs: docs ?? o.specUrl } : {}),
    notes: [about, `Made from its OpenAPI description${o.specUrl ? ` (${o.specUrl})` : ""} on ${o.today}: ${apis.length} operations (${reads} GET). describe("${o.id}", search: "<words>") lists them with their fields. Paths start with ${prefix || "/"}.`, ...notes].filter(Boolean).join(" "),
    hosts: { default: base.origin },
    ...(credentials ? { credentials, auth } : {}),
  };
  return { definition, catalog: { as_of: o.today, source: o.specUrl ? `${o.specUrl} (OpenAPI, read ${o.today})` : `OpenAPI description (read ${o.today})`, ...(docs ? { docs } : {}), apis }, notes };
}
