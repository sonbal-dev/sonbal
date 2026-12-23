// Upbit and Bithumb realtime (design 8 section 6.2): one array-format protocol. A request is
// [{ticket}, {type, codes}..., {format}] and replaces the connection's previous one, so every change sends the whole
// set. Public streams need no key; myOrder and myAsset go to the private address with a JWT in the Authorization
// header, signed afresh on every (re)connect. A "PING" text keeps the link (the server answers {"status":"UP"}).
import { askKey } from "../../core/ask-key.js";
import { randomUUID } from "node:crypto";
import { parseJsonExact } from "../../core/json-exact.js";
import type { ConnectorContext } from "../api.js";
import type { RealtimeAdapter, RtPair, RtParseResult } from "../../realtime/types.js";
import { SonbalError } from "../../core/types.js";
import { signJwt, type ExchangeSpec } from "./jwt-exchange.js";

export interface ExchangeWsSpec {
  jwt: Pick<ExchangeSpec, "alg" | "timestamp">;
  publicUrl: string;
  privateUrl: string;
  /** Codes one connection may carry across ticker, trade and orderbook. */
  perSession: number;
  title: string;
}

const PRIVATE = new Set(["myOrder", "myAsset"]);

function request(all: RtPair[]): string[] {
  if (all.length === 0) return [];
  const byType = new Map<string, string[]>();
  for (const p of all) {
    const list = byType.get(p.channel) ?? [];
    if (p.key !== "*") list.push(p.key.toUpperCase());
    byType.set(p.channel, list);
  }
  const types = [...byType.entries()].map(([type, codes]) => (codes.length > 0 ? { type, codes } : { type }));
  return [JSON.stringify([{ ticket: `sonbal-${randomUUID()}` }, ...types, { format: "DEFAULT" }])];
}

function parse(text: string): RtParseResult {
  let m: Record<string, unknown>;
  try { m = parseJsonExact(text) as Record<string, unknown>; } catch { return {}; }
  if (m.status === "UP") return {};
  const err = m.error as { name?: string; message?: string } | undefined;
  if (err && typeof err === "object") return { error: { message: `${err.name ?? "error"}: ${err.message ?? ""}`.trim() } };
  const type = typeof m.type === "string" ? m.type : undefined;
  if (!type) return {};
  const code = typeof m.code === "string" ? m.code : undefined;
  return { events: [{ channel: type, ...(code !== undefined ? { key: code } : {}), fields: m }] };
}

export function exchangeRealtime(spec: ExchangeWsSpec): RealtimeAdapter {
  return {
    channels: [
      { name: "ticker", description: "Current price and 24 h figures on every change.", keys: "market code such as KRW-BTC" },
      { name: "trade", description: "Every trade.", keys: "market code such as KRW-BTC" },
      { name: "orderbook", description: "Order book snapshots.", keys: "market code such as KRW-BTC" },
      { name: "myOrder", description: "The account's own orders and fills (all markets).", keys: "", account: true, keyless: true },
      { name: "myAsset", description: "The account's balance changes.", keys: "", account: true, keyless: true },
    ],
    limits: { perSession: spec.perSession },
    async endpoint(channel: string, ctx: ConnectorContext) {
      if (!PRIVATE.has(channel)) return { url: spec.publicUrl };
      if (ctx.secretId("access_key") === undefined || ctx.secretId("secret_key") === undefined) {
        throw new SonbalError("not_configured", `${ctx.connector}: ${channel} needs the access key and secret key.`, { next_steps: [askKey(ctx.connector)] });
      }
      const accessKey = await ctx.secretValue("access_key");
      if (accessKey === undefined) throw new SonbalError("not_configured", `${ctx.connector}: the access key is not registered.`);
      return { url: spec.privateUrl, group: "private", headers: { authorization: `Bearer ${signJwt(spec.jwt, ctx, accessKey, [])}` } };
    },
    subscribe: (_add, all) => request(all),
    unsubscribe: (_remove, rest) => request(rest),
    parse,
    ping: { everyMs: 60_000, message: "PING" },
  };
}
