// Signed private REST APIs of exchanges that sign each request with an HMAC of its text (OKX v5, Bybit v5, Gate v4).
// The secret never reaches this code: ctx.sign computes the HMAC over placeholders that the core resolves. Public
// market-data paths go out unsigned; every other path needs the keys. A trade is re-signed after its approval (refresh).
import { askKey } from "../../core/ask-key.js";
import { createHash } from "node:crypto";
import type { ConnectorContext, ConnectorModule, PrepareResult } from "../api.js";
import { SonbalError } from "../../core/types.js";
import type { CallerRequest, PreparedRequest } from "../../core/types.js";

export type HmacScheme = "okx" | "bybit" | "gate";

export interface HmacExchangeSpec {
  id: string;
  title: string;
  scheme: HmacScheme;
  /** Paths that need no signature (public market data). */
  publicPaths: RegExp;
}

/** Credential fields each scheme needs. */
const FIELDS: Record<HmacScheme, string[]> = {
  okx: ["api_key", "api_secret", "passphrase"],
  bybit: ["api_key", "api_secret"],
  gate: ["api_key", "api_secret"],
};

/** Header names that change on every build (left out of a trade's approval hash). */
const VOLATILE: Record<HmacScheme, string[]> = {
  okx: ["OK-ACCESS-SIGN", "OK-ACCESS-TIMESTAMP"],
  bybit: ["X-BAPI-SIGN", "X-BAPI-TIMESTAMP"],
  gate: ["SIGN", "Timestamp"],
};

const enc = (pairs: Array<[string, string]>): string =>
  pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");

function splitPath(path: string, params: Record<string, unknown> | undefined): { path: string; pairs: Array<[string, string]> } {
  const [bare, qs] = path.split("?", 2) as [string, string | undefined];
  const pairs: Array<[string, string]> = [];
  if (qs) for (const [k, v] of new URLSearchParams(qs)) pairs.push([k, v]);
  for (const [k, v] of Object.entries(params ?? {})) {
    if (v === undefined || v === null || v === "") continue;
    pairs.push([k, typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v)]);
  }
  return { path: bare, pairs };
}

interface Unsigned { method: string; path: string; query: string; body: string }

/** The signature headers for one request, at time `now` (ms). */
function signHeaders(scheme: HmacScheme, u: Unsigned, ctx: ConnectorContext, now: number): Record<string, string> {
  const key = ctx.secret("api_key"), secret = ctx.secret("api_secret");
  const target = u.query ? `${u.path}?${u.query}` : u.path;
  if (scheme === "okx") {
    const ts = new Date(now).toISOString();
    return {
      "OK-ACCESS-KEY": key,
      "OK-ACCESS-PASSPHRASE": ctx.secret("passphrase"),
      "OK-ACCESS-TIMESTAMP": ts,
      "OK-ACCESS-SIGN": ctx.sign({ algorithm: "hmac-sha256", key: secret, payload: `${ts}${u.method}${target}${u.body}`, encoding: "base64" }),
    };
  }
  if (scheme === "bybit") {
    const ts = String(now), recv = "5000";
    const payload = u.method === "GET" ? u.query : u.body;
    return {
      "X-BAPI-API-KEY": key,
      "X-BAPI-TIMESTAMP": ts,
      "X-BAPI-RECV-WINDOW": recv,
      "X-BAPI-SIGN": ctx.sign({ algorithm: "hmac-sha256", key: secret, payload: `${ts}${key}${recv}${payload}`, encoding: "hex" }),
    };
  }
  const ts = String(Math.floor(now / 1000));
  const bodyHash = createHash("sha512").update(u.body).digest("hex");
  return {
    KEY: key,
    Timestamp: ts,
    SIGN: ctx.sign({ algorithm: "hmac-sha512", key: secret, payload: `${u.method}\n${u.path}\n${u.query}\n${bodyHash}\n${ts}`, encoding: "hex" }),
  };
}

export function hmacExchangeModule(spec: HmacExchangeSpec): Pick<ConnectorModule, "prepare" | "refresh"> {
  return {
    async prepare(req: CallerRequest, ctx: ConnectorContext): Promise<PrepareResult> {
      const method = req.method.toUpperCase();
      const split = splitPath(req.path, req.params);
      const query = enc(split.pairs);
      const body = req.body === undefined || req.body === null ? "" : typeof req.body === "string" ? req.body : JSON.stringify(req.body);
      const shown: Record<string, string> = {};
      for (const [k, v] of split.pairs) shown[k] = Object.hasOwn(shown, k) ? `${shown[k]},${v}` : v;
      const headers: Record<string, string> = body ? { "content-type": "application/json" } : {};
      if (spec.publicPaths.test(split.path)) {
        return { method, path: split.path, query: split.pairs, headers, ...(body ? { body } : {}), shown, meta: { signed: false }, ...(req.cacheTtl !== undefined ? { cacheTtl: req.cacheTtl } : {}) };
      }
      const missing = FIELDS[spec.scheme].filter((f) => ctx.secretId(f) === undefined);
      if (missing.length > 0) {
        throw new SonbalError("not_configured", `${spec.id} ${split.path} is a private API and needs ${FIELDS[spec.scheme].join(", ")}; missing: ${missing.join(", ")}.`, {
          next_steps: [askKey(spec.id)],
        });
      }
      const unsigned: Unsigned = { method, path: split.path, query, body };
      Object.assign(headers, signHeaders(spec.scheme, unsigned, ctx, ctx.now()));
      return {
        method, path: split.path, query: [], rawQuery: query, headers, ...(body ? { body } : {}), shown,
        meta: { signed: true, unsigned }, cacheTtl: 0, volatileParams: [...VOLATILE[spec.scheme]],
      };
    },
    async refresh(p: PreparedRequest, ctx: ConnectorContext): Promise<PreparedRequest> {
      const u = p.meta.unsigned as Unsigned | undefined;
      if (p.meta.signed !== true || u === undefined) return { ...p };
      return { ...p, headers: { ...p.headers, ...signHeaders(spec.scheme, u, ctx, ctx.now()) } };
    },
  };
}
