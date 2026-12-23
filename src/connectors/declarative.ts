// Declarative http connector engine: turns a ConnectorDef into prepare / softError / tools.
import { withAmounts } from "../core/amounts.js";
import { KEY_EXPIRES } from "../core/key-expiry.js";
import { parseJsonExact } from "../core/json-exact.js";
import type { ConnectorDef, ToolDecl } from "./schema.js";
import type { ConnectorContext, ConnectorModule, PrepareResult } from "./api.js";
import { plainText } from "../core/plain-text.js";
import { providerNames, validateInput } from "./input.js";
import { splitPath, toParams } from "./paths.js";
import { evalCond, getPath, renderTemplate, renderTyped, renderValues } from "./template.js";
import { SonbalError } from "../core/types.js";
import type { CallerRequest, Envelope, PreparedRequest, QueryPairs } from "../core/types.js";
import type { UpstreamResponse } from "./api.js";
import { resolveHost } from "../core/effects.js";
import { oauthApplies } from "./oauth.js";

type Compile = (text: string, profile?: string) => string;
type Module = Required<Pick<ConnectorModule, "prepare" | "softError">> & Pick<ConnectorModule, "retryHint" | "rejectedForSure" | "noData"> & { tools: NonNullable<ConnectorModule["tools"]> };

const ownString = (o: Record<string, unknown>, k: string): boolean => Object.hasOwn(o, k);

/** Renders strings inside a JSON-like value; a field whose template has a missing variable is dropped. */
function renderJson(value: unknown, vars: Record<string, unknown>): unknown {
  if (typeof value === "string") return renderTyped(value, vars);
  if (Array.isArray(value)) return value.map((v) => renderJson(v, vars)).filter((v) => v !== undefined);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const r = renderJson(v, vars);
      if (r !== undefined) out[k] = r;
    }
    return out;
  }
  return value;
}

function shownOf(pairs: QueryPairs): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of pairs) out[k] = Object.hasOwn(out, k) ? `${out[k]},${v}` : v;
  return out;
}

const OWN_SECRET = /\{\{\s*secret\.([A-Za-z0-9_-]+)\s*\}\}/g;

/**
 * True when an auth value refers to one of the connector's own optional keys (required: false) that is not
 * registered: the whole auth item is then left out, so a public API is called without the key instead of failing.
 */
function optionalMissing(def: ConnectorDef, value: string, ctx: ConnectorContext): boolean {
  const creds = def.credentials ?? {};
  const refs = [...value.matchAll(OWN_SECRET)].map((m) => m[1]!);
  // Only when every key the value names is optional and missing: a required key in the same value must still be
  // sent (or fail as not_configured), never dropped along with the optional one.
  return refs.length > 0 && refs.every((f) => {
    const decl = Object.hasOwn(creds, f) ? creds[f] : undefined;
    return decl?.required === false && ctx.secretId(f) === undefined;
  });
}

function makePrepare(def: ConnectorDef, compile: Compile): Module["prepare"] {
  const allowed = new Set((def.headers_allowed ?? []).map((h) => h.toLowerCase()));
  // key_expires is per profile on every keyed connector; it does not make a connector one with account profiles.
  const hasProfiles = Object.entries(def.credentials ?? {}).some(([f, c]) => c.profiles && f !== KEY_EXPIRES);
  return async (req: CallerRequest, ctx: ConnectorContext): Promise<PrepareResult> => {
    if (req.account !== undefined && !hasProfiles) {
      throw new SonbalError("bad_request", `${def.id} has no profiles, so "account" is not accepted.`);
    }
    const split = splitPath(req.path, req.params);
    const { hostKey } = resolveHost(def, split.path, ctx.profile);

    // Defaults first; anything the caller gave (inline or in params) replaces the default of the same name.
    const given = new Set(split.params.map(([k]) => k));
    const defaults = toParams(def.defaults?.params).filter(([k]) => !given.has(k));
    const userPairs: QueryPairs = [...defaults, ...split.params];

    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(def.defaults?.headers ?? {})) headers[k.toLowerCase()] = v;
    for (const [k, v] of Object.entries(req.headers ?? {})) {
      const name = k.toLowerCase();
      if (!allowed.has(name)) {
        throw new SonbalError("bad_request", `Header "${k}" is not allowed for ${def.id}.`, {
          next_steps: [`Allowed headers: ${[...allowed].join(", ") || "none"}`],
        });
      }
      headers[name] = v;
    }

    let path = split.path;
    const authNames = new Set((def.auth ?? []).filter((a) => a.in === "query" || a.in === "raw_query").map((a) => a.name));
    const userKept = userPairs.filter(([k]) => !authNames.has(k));
    const query: QueryPairs = [...userKept];
    const raw: string[] = [];
    let bodyObj: Record<string, unknown> | undefined;
    let bodyText: string | undefined;
    if (req.body !== undefined && req.body !== null) {
      if (typeof req.body === "string") bodyText = req.body;
      else if (typeof req.body === "object" && !Array.isArray(req.body)) bodyObj = { ...(req.body as Record<string, unknown>) };
      else bodyText = JSON.stringify(req.body);
    }
    let jsonBody = bodyObj !== undefined || (bodyText !== undefined && typeof req.body !== "string");

    // A sign-in path (oauth2.paths) carries the user's access token instead of the connector's keys.
    const signedIn = oauthApplies(def.oauth2, split.path);
    let oauthToken: string | undefined;
    if (signedIn) {
      oauthToken = await ctx.oauthToken();
      headers[(def.oauth2!.header ?? "Authorization").toLowerCase()] = `${def.oauth2!.prefix ?? "Bearer "}${oauthToken}`;
    }
    // Only text from the definition is compiled; caller values are never passed through compile().
    // With several path keys (e.g. two keys of one provider), the path names the one it uses.
    const pathAuth = signedIn ? [] : (def.auth ?? []).filter((a) => a.in === "path");
    const pathNamed = pathAuth.some((a) => path.includes(`{${a.name}}`));
    for (const a of signedIn ? [] : def.auth ?? []) {
      if (a.in === "path" && pathNamed && !path.includes(`{${a.name}}`)) continue;
      if (a.in !== "path" && optionalMissing(def, a.value, ctx)) continue;   // a path placeholder cannot be left out

      const value = compile(a.value, ctx.profile);
      if (a.in === "query") query.push([a.name, value]);
      else if (a.in === "header") headers[a.name.toLowerCase()] = value;
      else if (a.in === "raw_query") raw.push(`${a.name}=${value}`);
      else if (a.in === "path") {
        if (!path.includes(`{${a.name}}`)) {
          throw new SonbalError("bad_request", `${def.id} needs {${a.name}} in the path (the key is placed there).`, { next_steps: [`Put {${a.name}} in the path, e.g. /prefix/{${a.name}}/rest`] });
        }
        path = path.split(`{${a.name}}`).join(value);
      }
      else {
        if (bodyText !== undefined && bodyObj === undefined) {
          let parsed: unknown;
          try { parsed = parseJsonExact(bodyText); } catch { parsed = undefined; }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new SonbalError("bad_request", `${def.id} puts its key in the JSON body, so the body must be a JSON object.`);
          }
          bodyObj = parsed as Record<string, unknown>; bodyText = undefined; jsonBody = true;
        }
        bodyObj ??= {};
        bodyObj[a.name] = value; jsonBody = true;
      }
    }
    let body: string | undefined = bodyText;
    if (bodyObj !== undefined) body = JSON.stringify(bodyObj);
    if (jsonBody && body !== undefined && !Object.hasOwn(headers, "content-type")) headers["content-type"] = "application/json";

    const prepared: PrepareResult = {
      method: req.method.toUpperCase(), host: hostKey, path, query, headers, shown: shownOf(userKept), meta: {},
      cacheTtl: req.cacheTtl ?? def.cache?.ttl ?? 0,
    };
    if (oauthToken !== undefined) prepared.meta.oauth_token = oauthToken;
    if (raw.length) prepared.rawQuery = raw.join("&");
    if (body !== undefined) prepared.body = body;
    return prepared;
  };
}

/** The first error rule an answer meets, with its message: a failure, or (no_data) the provider's word for "nothing matched". */
function ruleOf(def: ConnectorDef, noData: boolean): (data: unknown) => string | undefined {
  return (data) => {
    for (const rule of def.errors ?? []) {
      if (!evalCond(rule.when, data)) continue;
      if ((rule.no_data === true) !== noData) return undefined;
      const vars = data !== null && typeof data === "object" ? (data as Record<string, unknown>) : {};
      return renderTemplate(rule.message, vars) ?? rule.message.replace(/\{\{[^{}]*\}\}/g, (p) => renderTemplate(p, vars) ?? "?");
    }
    return undefined;
  };
}

function pick(row: unknown, fields: string[]): unknown {
  if (row === null || typeof row !== "object" || Array.isArray(row)) return row;
  const out: Record<string, unknown> = {};
  for (const f of fields) if (ownString(row as Record<string, unknown>, f)) out[f] = (row as Record<string, unknown>)[f];
  return out;
}

function plainFields(row: unknown, fields: string[]): unknown {
  if (row === null || typeof row !== "object" || Array.isArray(row)) return row;
  const out = { ...(row as Record<string, unknown>) };
  for (const f of fields) if (Object.hasOwn(out, f) && typeof out[f] === "string") out[f] = plainText(out[f]);
  return out;
}

/** `data` without the value at `path` (keys; a list on the way applies it to every item). The answer itself, which may be cached, is not changed. */
function without(data: unknown, path: string[]): unknown {
  if (Array.isArray(data)) return data.map((x) => without(x, path));
  const [head, ...rest] = path;
  if (data === null || typeof data !== "object" || head === undefined || !Object.hasOwn(data, head)) return data;
  const out = { ...(data as Record<string, unknown>) };
  if (rest.length === 0) delete out[head];
  else out[head] = without(out[head], rest);
  return out;
}

/** YYYYMMDD, `days` before the YYYYMMDD `end` (before today without one). */
function dayBefore(end: unknown, days: number, now: number): string {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(String(end ?? ""));
  const from = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : now;
  return new Date(from - days * 86_400_000).toISOString().slice(0, 10).replaceAll("-", "");
}

function makeTool(def: ConnectorDef, t: ToolDecl): Module["tools"][string] {
  const effect = t.effect ?? "read";
  const names = providerNames(t.input, t.request.params, t.request.form, t.request.json);
  return {
    description: t.description, ...(t.input ? { input: t.input } : {}), ...(Object.keys(names).length > 0 ? { names } : {}), effect,
    async handler(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
      const v = validateInput(t.input, args);
      if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
      const vars = v.value;
      const filled: string[] = [];
      for (const [name, f] of Object.entries(t.input ?? {})) {
        if (f.default_days === undefined || vars[name] !== undefined) continue;
        if (f.default_days.with !== undefined && vars[f.default_days.with] === undefined) continue;
        const day = dayBefore(f.default_days.before !== undefined ? vars[f.default_days.before] : undefined, f.default_days.days, ctx.now());
        vars[name] = f.type === "integer" ? Number(day.slice(0, 4)) : day;   // a whole number is a year
        filled.push(`${name} was not given: ${String(vars[name])} was used`);
      }
      const path = renderTemplate(t.request.path, vars, true);
      if (path === undefined) return { ok: false, cause: "bad_request", error: `Tool ${t.name} needs more arguments to build its path.` };
      const params = renderValues(t.request.params, vars);
      const headers = renderValues(t.request.headers, vars);
      const opts: { params: Record<string, string>; headers?: Record<string, string>; body?: unknown } = { params };
      if (t.request.headers) opts.headers = headers;
      const method = (t.request.method ?? "GET").toUpperCase();
      if (t.request.json !== undefined) opts.body = renderJson(t.request.json, vars);
      if (t.request.form !== undefined) {
        opts.body = new URLSearchParams(renderValues(t.request.form, vars)).toString();
        opts.headers = { ...(opts.headers ?? {}), "content-type": "application/x-www-form-urlencoded" };
      }
      // via: session: a read sent from the session site's tab (a POST too, when it classifies as a read).
      const env: Envelope = t.via === "session"
        ? await ctx.get(def.id, path, { ...opts, method, site: true })
        : method === "GET" && opts.body === undefined
          ? await ctx.get(def.id, path, opts)
          : await ctx.send(def.id, path, method, opts);
      if (env.ok && ruleOf(def, true)(env.data) !== undefined) return { ...env, data: [] };   // its note says why (the pipeline's)
      if (!env.ok || !t.result) return env;
      const out: Envelope = { ...env };
      let data = env.data;
      const said = t.result.note_from !== undefined ? getPath(env.data, t.result.note_from) : undefined;
      const words = (Array.isArray(said) ? said : [said]).filter((s): s is string => typeof s === "string" && s.trim() !== "");
      if (words.length > 0) out.note = [out.note, ...words].filter(Boolean).join("; ");
      if (t.result.rows !== undefined) {
        let rows = getPath(data, t.result.rows);
        // null where the list belongs is the provider's "none"; one that leaves the list out then is declared so.
        if (rows === null || (rows === undefined && t.result.empty_when_absent === true && typeof data === "object" && data !== null)) {
          rows = [];
          if (t.result.empty_note === undefined) out.note = [out.note, "the provider answered with no rows: nothing matched"].filter(Boolean).join("; ");
        }
        if (!Array.isArray(rows)) {
          return { ...env, ok: false, cause: "upstream_error", error: `Expected a list at "${t.result.rows}" in the response of ${t.name}.` };
        }
        // Rows alone would hide that there are more of them.
        const total = t.result.total !== undefined ? Number(getPath(env.data, t.result.total) ?? NaN) : NaN;
        if (total > rows.length) out.note = [out.note, `${rows.length} of the ${total} rows the provider has for this request`].filter(Boolean).join("; ");
        data = rows;
      }
      // What an empty answer means and what to do about it, when the connector says.
      if (t.result.empty_note !== undefined && typeof data === "object" && data !== null && Object.keys(data).length === 0) {
        out.note = [out.note, t.result.empty_note].filter(Boolean).join("; ");
      }
      const fields = t.result.fields;
      if (fields && Array.isArray(data)) data = data.map((r) => pick(r, fields));
      const plain = t.result.plain;
      if (plain && Array.isArray(data)) data = data.map((r) => plainFields(r, plain));
      const units = { ...Object.fromEntries((t.result.man_won ?? []).map((f) => [f, 10_000])), ...Object.fromEntries((t.result.won ?? []).map((f) => [f, 1])) };
      if (Object.keys(units).length > 0) data = withAmounts(data, units);
      for (const p of t.result.drop ?? []) data = without(data, p.split("."));
      out.data = data;
      if (filled.length > 0) out.note = [out.note, ...filled].filter(Boolean).join("; ");
      if (t.result.meta) {
        const meta = renderJson(t.result.meta, vars) as Record<string, unknown>;
        for (const [k, val] of Object.entries(meta)) if (!Object.hasOwn(out, k)) out[k] = val;
      }
      return out;
    },
  };
}

/** The provider refused the access token a sign-in request carried (oauth2.expired_status, default 401). */
export function oauthRefused(def: ConnectorDef, prepared: PreparedRequest, res: UpstreamResponse): boolean {
  return def.oauth2 !== undefined && typeof prepared.meta.oauth_token === "string" && (def.oauth2.expired_status ?? [401]).includes(res.status);
}

export function declarativeModule(def: ConnectorDef, compile: Compile): Module {
  const tools: Module["tools"] = {};
  for (const t of def.tools ?? []) tools[t.name] = makeTool(def, t);
  const m: Module = { prepare: makePrepare(def, compile), softError: ruleOf(def, false), tools };
  if (def.errors?.some((r) => r.no_data === true)) m.noData = ruleOf(def, true);
  if (def.oauth2) {
    // An expired access token: drop it and build the request again once (it renews). The provider did not act on a
    // request it refused for its token, so a write is sent again too.
    m.retryHint = async (prepared, res, _data, ctx) => {
      if (!oauthRefused(def, prepared, res)) return false;
      await ctx.oauthExpired(prepared.meta.oauth_token as string);
      return true;
    };
    m.rejectedForSure = (res) => (def.oauth2!.expired_status ?? [401]).includes(res.status);
  }
  return m;
}
