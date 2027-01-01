// Declarative http connector engine: turns a ConnectorDef into prepare / softError / tools.
import { withAmounts } from "../core/amounts.js";
import { ofItsOwnCount, rowsIn } from "../core/envelope.js";
import { KEY_EXPIRES } from "../core/key-expiry.js";
import { parseJsonExact } from "../core/json-exact.js";
import type { ConnectorDef, ToolDecl, InputField } from "./schema.js";
import type { ConnectorContext, ConnectorModule, PrepareResult } from "./api.js";
import { plainText } from "../core/plain-text.js";
import { providerNames, validateInput } from "./input.js";
import { splitPath, toParams } from "./paths.js";
import { evalCond, textOf, getPath, renderTemplate, renderTyped, renderValues } from "./template.js";
import { PART_OF, SonbalError, type PartOf } from "../core/types.js";
import type { CallerRequest, Envelope, PreparedRequest, QueryPairs } from "../core/types.js";
import type { UpstreamResponse } from "./api.js";
import { resolveHost } from "../core/effects.js";
import { oauthApplies } from "./oauth.js";

type Compile = (text: string, profile?: string) => string;
type Module = Required<Pick<ConnectorModule, "prepare" | "softError">> & Pick<ConnectorModule, "retryHint" | "rejectedForSure" | "noData"> & { tools: NonNullable<ConnectorModule["tools"]> };

const ownString = (o: Record<string, unknown>, k: string): boolean => Object.hasOwn(o, k);

/** Renders strings inside a JSON-like value; a field whose template has a missing variable is dropped. */
function renderJson(value: unknown, vars: Record<string, unknown>, top = true): unknown {
  if (typeof value === "string") return renderTyped(value, vars);
  if (Array.isArray(value)) return value.map((v) => renderJson(v, vars, false)).filter((v) => v !== undefined);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    let left = false, filled = false;
    for (const [k, v] of Object.entries(value)) {
      const r = renderJson(v, vars, false);
      if (r === undefined) { left = true; continue; }
      out[k] = r;
      if (typeof v === "object" || (typeof v === "string" && v.includes("{{"))) filled = true;
    }
    // A part of the body none of whose arguments was given goes with them: {format: {type: ..., schema: <not given>}}.
    return left && !filled && !top ? undefined : out;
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
    const text = textOf(data);
    for (const rule of def.errors ?? []) {
      if (!evalCond(rule.when, data, text)) continue;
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

const HOW_MANY = /^(?:count|limit|rows|size|num|page_size|per_page|max_results)$/;
/** Arguments that take a list on to its next rows, unlike a day, up to which a series goes. */
const PAGED = ["page", "cursor", "offset", "skip"];
const FROM = /^(?:start|from|since|begin|start_date|start_time|startTime)$/;
const GO_ON = /^(?:to|end|until|before|end_time|endTime|end_date|cursor|page|offset|after)$/;
/**
 * Asked for 500 rows and given 200: a provider cuts such a number to its own most and does not say so. A round number
 * below the one asked for is that; a list that simply ended is seldom one.
 */
export function fewerThanAsked(input: Record<string, InputField> | undefined, args: Record<string, unknown>, given: number): string | undefined {
  const name = Object.keys(input ?? {}).find((k) => HOW_MANY.test(k) && args[k] !== undefined);
  const asked = name === undefined ? NaN : Number(args[name]);
  if (asked === given && given > 0 && PAGED.some((k) => input?.[k] !== undefined)) return `${given} rows, as many as were asked for: there may be more`;
  if (!(asked > given) || given < 50 || given % 50 !== 0) return undefined;
  const on = Object.keys(input ?? {}).filter((k) => GO_ON.test(k));
  return `${asked} rows were asked for and ${given} came, which is most likely all this provider gives in one call, so there may be more${on.length > 0 ? `: the argument ${on.map((k) => `"${k}"`).join(" or ")} goes on from there` : ""}`;
}

/** An answer with as many rows as the provider ever gives in one call, told as what it may be: a part. */
function upToTheMost(most: { rows: string; count: number; next: string } | undefined, env: Envelope): Envelope {
  const list = most !== undefined && env.ok ? getPath(env.data, most.rows) : undefined;
  if (most === undefined || !Array.isArray(list) || list.length < most.count) return env;
  return { ...env, note: [env.note, `${list.length} rows are the most of one call, so there may be more: ${most.next}`].filter(Boolean).join("; "), [PART_OF]: { here: list.length, rest: most.next } satisfies PartOf } as Envelope;
}

/** How to get the rows this call did not bring. */
function theRest(def: ConnectorDef, input: Record<string, InputField> | undefined, total?: number): string {
  // 100 of 729 days of an index: the tool takes a number of rows, so all of them are one call away.
  const size = Object.entries(input ?? {}).find(([k, f]) => HOW_MANY.test(k) && f.type === "integer");
  if (size !== undefined && total !== undefined && total <= Math.min(size[1].max ?? 1000, 1000) && !/\b(?:most|up to|at most)\b|\d-\d/.test(size[1].description ?? "")) return `call it again with ${size[0]}: ${total}`;
  if (def.paginate !== undefined) return "call it again with the same arguments and all: true";
  const on = Object.keys(input ?? {}).filter((k) => GO_ON.test(k));
  // Of a period asked for from both sides, the missing rows may be the newest or the oldest: "end" alone sent an AI the wrong way.
  const from = Object.keys(input ?? {}).find((k) => FROM.test(k)), to = on.find((k) => !PAGED.includes(k));
  if (from !== undefined && to !== undefined && !on.some((k) => PAGED.includes(k))) return `look at the first and last row to see which part of the period is missing, and call it again with "${from}" and "${to}" around that part`;
  return on.length > 0 ? `call it again with the argument ${on.map((k) => `"${k}"`).join(" or ")} for the next ones` : "ask for a narrower part with its arguments";
}

/** A count the provider puts beside its rows, told with this tool's own way to the rest of them. */
function byItsCount(def: ConnectorDef, t: ToolDecl, env: Envelope): Envelope {
  if (!env.ok || (env as { [PART_OF]?: unknown })[PART_OF] !== undefined) return env;
  const rows = rowsIn(env), part = rows === undefined ? undefined : ofItsOwnCount(env.data, rows);
  return part === undefined ? env : { ...env, [PART_OF]: { ...part, rest: theRest(def, t.input, part.total) } satisfies PartOf } as Envelope;
}

function makeTool(def: ConnectorDef, t: ToolDecl): Module["tools"][string] {
  const effect = t.effect ?? "read";
  const names = { ...providerNames(t.input, t.request.params, t.request.form, t.request.json), ...t.names };
  return {
    description: t.description, ...(t.input ? { input: t.input } : {}), ...(Object.keys(names).length > 0 ? { names } : {}), effect,
    handler: async (args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> => byItsCount(def, t, await run(args, ctx)),
  };
  async function run(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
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
      const env: Envelope = upToTheMost(t.result?.most, t.via === "session"
        ? await ctx.get(def.id, path, { ...opts, method, site: true })
        : method === "GET" && opts.body === undefined
          ? await ctx.get(def.id, path, opts)
          : await ctx.send(def.id, path, method, opts));
      if (env.ok && ruleOf(def, true)(env.data) !== undefined) return { ...env, data: [], ...(t.result?.empty_note !== undefined ? { note: [env.note, t.result.empty_note].filter(Boolean).join(". ") } : {}) };   // its note says why (the pipeline's)
      const fewer = (list: unknown): string | undefined => (Array.isArray(list) ? fewerThanAsked(t.input, args, list.length) : undefined);
      const partly = (e: Envelope, here: number, total?: number): Envelope => Object.assign(e, { [PART_OF]: { here, ...(total !== undefined ? { total } : {}), rest: theRest(def, t.input, total) } satisfies PartOf });
      if (!env.ok) return env;
      if (!t.result) {
        const less = fewer(env.data);
        return less === undefined ? env : partly({ ...env, note: [env.note, less].filter(Boolean).join("; ") }, (env.data as unknown[]).length);
      }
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
        const less = total > rows.length ? `${rows.length} of the ${total} rows the provider has for this request` : Number.isNaN(total) ? fewer(rows) : undefined;
        if (less !== undefined) {
          out.note = [out.note, less].filter(Boolean).join("; ");
          partly(out, rows.length, total > rows.length ? total : undefined);
        }
        data = rows;
      } else {
        const less = fewer(data);
        if (less !== undefined) { out.note = [out.note, less].filter(Boolean).join("; "); partly(out, (data as unknown[]).length); }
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
  }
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
