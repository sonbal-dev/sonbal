// NH PLUG realtime (design 8 section 6.2; PLUG-OpenAPI/nhplug-sdk docs/realtime_channels.md, checked 2026-12-12):
// wss://<the profile's API host>:<port>/websocket (the /websocket path is required). Ports: domestic quotes and all
// notices 7070 (overseas fills too), overseas quotes 7080 (their key is the 15-digit GIC code, not a ticker), mock 17070.
// A registration is {"header":{"token","tr_type":"1"},"body":{"tr_cd","tr_key"}} per key; tr_cd is case-sensitive.
// Pushes are JSON {"header":{tr_cd,tr_key},"body":{...}}; the registration answer carries rsp_cd. No heartbeat.
// Limits: 2 connections per app key, 30 registrations per connection (beyond, the server closes without a message).
import type { ConnectorContext } from "../../src/connectors/api.js";
import type { RealtimeAdapter, RtPair, RtParseResult } from "../../src/realtime/types.js";

const GIC = "the 15-digit GIC code of the stock (not a ticker; see the gbstock master or the NH SDK docs)";
const CODE = "6-digit stock code such as 005930";
const CHANNELS: Record<string, { trCd: string; description: string; account?: true; overseas?: true; keys?: string }> = {
  trade: { trCd: "mc", description: "Domestic stock trades, KRX and NXT combined." },
  quote: { trCd: "mb", description: "Domestic stock order book, KRX and NXT combined." },
  trade_krx: { trCd: "oc", description: "Domestic stock trades, KRX only." },
  trade_nxt: { trCd: "nc", description: "Domestic stock trades, NXT only." },
  fills: { trCd: "d2", description: "The account's domestic stock fills (체결통보).", account: true },
  orders: { trCd: "d3", description: "The account's domestic stock order notices (주문내역통보).", account: true },
  overseas_trade: { trCd: "RC", description: "Overseas stock trades, realtime.", overseas: true, keys: GIC },
  overseas_quote: { trCd: "RH", description: "Overseas stock order book, realtime.", overseas: true, keys: GIC },
  overseas_trade_delayed: { trCd: "rc", description: "Overseas stock trades, delayed (free).", overseas: true, keys: GIC },
  overseas_fills: { trCd: "d0", description: "The account's overseas stock fills (해외주식 체결통보).", account: true },
  overseas_orders: { trCd: "d1", description: "The account's overseas stock order notices (해외주식 주문내역통보).", account: true },
};
const BY_TR = new Map(Object.entries(CHANNELS).map(([name, c]) => [c.trCd, name]));

const HOSTS: Record<string, string> = { real: "api.nhplug.com", mock: "moapi.nhplug.com", n2: "api.n2plug.com", n2mock: "moapi.n2plug.com" };

export function nhplugRealtime(token: (ctx: ConnectorContext) => Promise<string>): RealtimeAdapter {
  const tokens = new WeakMap<ConnectorContext, string>();
  const message = (ctx: ConnectorContext, trType: "1" | "2", p: RtPair): string => JSON.stringify({
    header: { token: tokens.get(ctx) ?? "", tr_type: trType },
    body: { tr_cd: CHANNELS[p.channel]!.trCd, tr_key: p.key === "*" ? "" : p.key },
  });
  return {
    channels: Object.entries(CHANNELS).map(([name, c]) => ({
      name, description: c.description, keys: c.account ? "none: subscribe with [\"*\"]" : c.keys ?? CODE, ...(c.account ? { account: true, keyless: true } : {}),
    })),
    limits: { sessions: 2, perSession: 30 },
    notes: "Notice channels (fills, orders) send nothing until an order happens; quotes send nothing outside market hours.",
    // Overseas quotes have their own port; everything else (notices included) shares the domestic one.
    group: (channel) => (CHANNELS[channel]?.overseas ? "overseas" : "domestic"),
    async endpoint(channel, ctx) {
      tokens.set(ctx, await token(ctx));
      const mock = ctx.profileHost === "mock" || ctx.profileHost === "n2mock";
      const port = mock ? "17070" : CHANNELS[channel]?.overseas ? "7080" : "7070";
      return { url: `wss://${HOSTS[ctx.profileHost ?? "real"] ?? HOSTS.real}:${port}/websocket` };
    },
    subscribe: (add, _all, ctx) => add.map((p) => message(ctx, "1", p)),
    unsubscribe: (remove, _rest, ctx) => remove.map((p) => message(ctx, "2", p)),
    parse(text): RtParseResult {
      let m: { header?: { tr_cd?: string; tr_key?: string; rsp_cd?: string; rsp_msg?: string; tr_type?: string }; body?: Record<string, unknown> };
      try { m = JSON.parse(text) as typeof m; } catch { return {}; }
      const channel = BY_TR.get(String(m.header?.tr_cd ?? ""));
      if (m.header?.rsp_cd !== undefined) {
        return m.header.rsp_cd === "00000" ? {} : { error: { message: `nhplug ${m.header.rsp_cd}: ${m.header.rsp_msg ?? ""}`.trim(), ...(channel ? { channel } : {}) } };
      }
      if (!channel || !m.body) return {};
      const key = typeof m.header?.tr_key === "string" && m.header.tr_key !== "" ? m.header.tr_key : undefined;
      return { events: [{ channel, ...(key ? { key } : {}), fields: m.body }] };
    },
  };
}
