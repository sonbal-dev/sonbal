// Binance realtime (design 8 section 6.2): public market streams over the combined-stream endpoints, spot and USD-M
// futures on their own connections. Subscriptions are SUBSCRIBE/UNSUBSCRIBE by stream name; the server sends ping
// frames, which the WebSocket library answers, and drops every connection after 24 h (the hub reconnects and marks
// the gap). The Portfolio Margin user stream (pm_account): a listenKey from POST /papi/v1/listenKey (API key only),
// wss://fstream.binance.com/pm/ws/<listenKey>, renewed with PUT every 30 minutes (it lapses after 60); its messages are
// the bare events (ORDER_TRADE_UPDATE, ACCOUNT_UPDATE, executionReport, balanceUpdate, ...). Checked 2026-12-12.
import type { ConnectorContext } from "../../src/connectors/api.js";
import type { RealtimeAdapter, RtPair, RtParsed, RtParseResult } from "../../src/realtime/types.js";

const SPOT = "wss://stream.binance.com:9443/stream";
// USD-M futures split its streams by route (Binance docs, checked 2026-12-12): market data (aggTrade, markPrice, ticker)
// on /market, book data (bookTicker, depth) on /public. The old /stream route accepts SUBSCRIBE but sends nothing.
const FUTURES_MARKET = "wss://fstream.binance.com/market/stream";
const FUTURES_PUBLIC = "wss://fstream.binance.com/public/stream";

/** channel -> [endpoint, stream suffix] */
const CHANNELS: Record<string, { url: string; suffix: string; description: string }> = {
  spot_trade: { url: SPOT, suffix: "trade", description: "Spot: every trade." },
  spot_ticker: { url: SPOT, suffix: "ticker", description: "Spot: 24 h ticker, every second." },
  spot_book: { url: SPOT, suffix: "bookTicker", description: "Spot: best bid and ask on every change." },
  spot_depth: { url: SPOT, suffix: "depth20@100ms", description: "Spot: top 20 levels every 100 ms." },
  futures_trade: { url: FUTURES_MARKET, suffix: "aggTrade", description: "USD-M futures: aggregated trades." },
  futures_mark: { url: FUTURES_MARKET, suffix: "markPrice@1s", description: "USD-M futures: mark price, index price and funding rate every second." },
  futures_ticker: { url: FUTURES_MARKET, suffix: "ticker", description: "USD-M futures: 24 h ticker." },
  futures_book: { url: FUTURES_PUBLIC, suffix: "bookTicker", description: "USD-M futures: best bid and ask on every change." },
};

const PM = "pm_account";
const PM_WS = "wss://fstream.binance.com/pm/ws/";
const LISTEN_KEY = "/papi/v1/listenKey";

async function listenKey(ctx: ConnectorContext, method: "POST" | "PUT"): Promise<string | undefined> {
  const env = await ctx.get("binance", LISTEN_KEY, { method, ...(ctx.profile === "default" ? {} : { account: ctx.profile }) });
  if (!env.ok) throw new Error(`${method} ${LISTEN_KEY}: ${env.error ?? env.cause}`);
  const key = (env.data as { listenKey?: unknown } | undefined)?.listenKey;
  return typeof key === "string" ? key : undefined;
}

let id = 0;
const stream = (p: RtPair): string => `${p.key.toLowerCase()}@${CHANNELS[p.channel]!.suffix}`;
const message = (method: "SUBSCRIBE" | "UNSUBSCRIBE", all: RtPair[]): string[] => {
  const pairs = all.filter((p) => p.channel !== PM);   // the user stream carries everything without subscribing
  return pairs.length === 0 ? [] : [JSON.stringify({ method, params: pairs.map(stream), id: ++id })];
};

function parse(text: string): RtParseResult {
  let m: Record<string, unknown>;
  try { m = JSON.parse(text) as Record<string, unknown>; } catch { return {}; }
  const err = m.error as { code?: number; msg?: string } | undefined;
  if (err && typeof err === "object") return { error: { message: `binance ${err.code ?? ""}: ${err.msg ?? ""}`.trim() } };
  // The user stream sends bare events with their type in e.
  if (typeof m.e === "string" && m.stream === undefined) {
    if (m.e === "listenKeyExpired") return { error: { message: "binance: the user stream's listenKey expired", channel: PM } };
    return { events: [{ channel: PM, key: "*", fields: m }] };
  }
  if (typeof m.stream !== "string" || m.data === undefined) return {};   // {"result": null, "id": n} acknowledgements
  const at = m.stream.indexOf("@");
  const key = m.stream.slice(0, at).toUpperCase();
  const suffix = m.stream.slice(at + 1);
  // Spot and futures share suffixes (ticker, bookTicker); the hub delivers only to subscriptions on this connection.
  const events: RtParsed[] = Object.entries(CHANNELS).filter(([, c]) => c.suffix === suffix)
    .map(([channel]) => ({ channel, key, fields: m.data as Record<string, unknown> }));
  return { events };
}

export const binanceRealtime: RealtimeAdapter = {
  channels: [
    ...Object.entries(CHANNELS).map(([name, c]) => ({ name, description: c.description, keys: "symbol such as BTCUSDT" })),
    {
      name: PM, account: true, keyless: true, keys: "none: subscribe with [\"*\"]",
      description: "Portfolio Margin account: your own orders, fills, balances and positions as Binance sends them (ORDER_TRADE_UPDATE, ACCOUNT_UPDATE, CONDITIONAL_ORDER_TRADE_UPDATE, executionReport, balanceUpdate, outboundAccountPosition, liabilityChange, ...).",
    },
  ],
  limits: { perSession: 200 },
  // The user stream issues a listenKey: its group is known without connecting.
  group: (channel) => (channel === PM ? "pm" : CHANNELS[channel]!.url),
  endpoint: async (channel, ctx) => {
    if (channel !== PM) return { url: CHANNELS[channel]!.url };
    const key = await listenKey(ctx, "POST");
    if (!key) throw new Error(`POST ${LISTEN_KEY} gave no listenKey`);
    return { url: `${PM_WS}${key}`, group: "pm" };
  },
  subscribe: (add) => message("SUBSCRIBE", add),
  unsubscribe: (remove) => message("UNSUBSCRIBE", remove),
  parse,
  keepalive: { everyMs: 30 * 60_000, channels: [PM], run: async (ctx) => { await listenKey(ctx, "PUT"); } },
};
