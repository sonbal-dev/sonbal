// DB Securities realtime (design 8 section 6.2; DBsecurities/dbsec-open-api dbsec_sdk, checked 2026-12-12):
// wss://openapi.dbsec.co.kr:7070/websocket (paper 17070). A registration is
// {"header":{"token","tr_type"},"body":{"tr_cd","tr_key"}}: tr_type 1 subscribes a quote by stock code, 2 removes it,
// 3 registers an account notice (tr_key empty). Pushes are JSON {"header":{"tr_cd",...},"body":{...}}; control and
// error answers carry rsp_cd and rsp_msg. At most 50 codes per connection.
import type { ConnectorContext } from "../../src/connectors/api.js";
import type { RealtimeAdapter, RtPair, RtParseResult } from "../../src/realtime/types.js";

const OV = "DB overseas symbol: F + market letter + ticker, e.g. FNTSLA";
const CHANNELS: Record<string, { trCd: string; description: string; account?: true; keys?: string }> = {
  trade: { trCd: "S00", description: "Domestic stock trades (주식체결가)." },
  quote: { trCd: "S01", description: "Domestic stock order book (주식호가)." },
  orders: { trCd: "IS0", description: "The account's domestic stock order acceptances (주식주문접수).", account: true },
  fills: { trCd: "IS1", description: "The account's domestic stock fills (주식주문체결).", account: true },
  // Overseas (US) stocks: keys are DB symbols, F + market letter + ticker, e.g. FNTSLA (dbsec_sdk websocket/stream.py).
  overseas_trade: { trCd: "V60", description: "US stock trades, realtime (needs DB's free realtime quote subscription: HTS 7325 or MTS).", keys: OV },
  overseas_quote: { trCd: "V61", description: "US stock order book, realtime (same subscription).", keys: OV },
  overseas_trade_delayed: { trCd: "V10", description: "US stock trades, delayed (no subscription needed).", keys: OV },
  overseas_quote_delayed: { trCd: "V11", description: "US stock order book, delayed.", keys: OV },
  overseas_fills: { trCd: "IS2", description: "The account's overseas stock orders and fills (해외주식 주문체결).", account: true },
};
// A stock quote's tr_key is DB's two-byte market class plus the code: "J " (J and a space) for KRX stocks and ETFs,
// "NJ" for NXT, "UJ" for the combined price, "EN" for ETNs. A bare 6-digit code means KRX; a prefixed one is sent as is.
const toTrKey = (key: string): string => (/^[0-9A-Z]{6}$/.test(key) && /^[0-9]/.test(key) ? `J ${key}` : key);
const fromTrKey = (key: string): string => (key.startsWith("J ") ? key.slice(2) : key);
const BY_TR = new Map(Object.entries(CHANNELS).map(([name, c]) => [c.trCd, name]));

export function dbsecRealtime(token: (ctx: ConnectorContext) => Promise<string>): RealtimeAdapter {
  const tokens = new WeakMap<ConnectorContext, string>();
  const message = (ctx: ConnectorContext, remove: boolean, p: RtPair): string => {
    const c = CHANNELS[p.channel]!;
    // Account notices have no separate removal: the hub closes the connection when nothing else uses it.
    const trType = remove ? "2" : c.account ? "3" : "1";
    return JSON.stringify({ header: { token: tokens.get(ctx) ?? "", tr_type: trType }, body: { tr_cd: c.trCd, tr_key: p.key === "*" || c.account ? "" : toTrKey(p.key) } });
  };
  return {
    channels: Object.entries(CHANNELS).map(([name, c]) => ({
      name, description: c.description, keys: c.account ? "none: subscribe with [\"*\"]" : c.keys ?? "6-digit stock code such as 005930 (KRX); NJ005930 for NXT, UJ005930 for the combined price", ...(c.account ? { account: true, keyless: true } : {}),
    })),
    limits: { perSession: 50 },
    group: () => "domestic",
    async endpoint(_channel, ctx) {
      tokens.set(ctx, await token(ctx));
      return { url: `wss://openapi.dbsec.co.kr:${ctx.profileHost === "paper" ? "17070" : "7070"}/websocket` };
    },
    subscribe: (add, _all, ctx) => add.map((p) => message(ctx, false, p)),
    unsubscribe: (remove, _rest, ctx) => remove.filter((p) => !CHANNELS[p.channel]!.account).map((p) => message(ctx, true, p)),
    parse(text): RtParseResult {
      let m: { header?: Record<string, unknown> | null; body?: Record<string, unknown> | null };
      try { m = JSON.parse(text) as typeof m; } catch { return {}; }
      const header = m.header ?? {};
      const body = m.body ?? {};
      const rsp = String(header.rsp_cd ?? body.rsp_cd ?? "");
      const channel = BY_TR.get(String(header.tr_cd ?? ""));
      if (rsp !== "" || header.rsp_msg !== undefined || body.rsp_msg !== undefined) {
        return rsp === "" || rsp === "0" || rsp === "00000" ? {} : { error: { message: `dbsec ${rsp}: ${String(header.rsp_msg ?? body.rsp_msg ?? "")}`.trim(), ...(channel ? { channel } : {}) } };
      }
      if (!channel) return {};
      const key = typeof header.tr_key === "string" && header.tr_key !== "" ? fromTrKey(header.tr_key) : undefined;
      return { events: [{ channel, ...(key ? { key } : {}), fields: body }] };
    },
  };
}
