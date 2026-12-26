// Bithumb: public quotation tools come from connector.yaml; the private API 2.0 (JWT HS256 with a millisecond
// timestamp claim) from the shared exchange module, realtime from the shared array-format adapter (private v2).
import { exchangeRealtime } from "../../src/connectors/broker/exchange-ws.js";
import { exchangeModule } from "../../src/connectors/broker/jwt-exchange.js";
import { tickerOf } from "../../src/connectors/broker/tickers.js";

const jwt = { alg: "HS256", timestamp: true } as const;

export const bithumb = {
  ...exchangeModule({ id: "bithumb", title: "Bithumb", ...jwt, identifier: false, openOrders: { path: "/v1/orders", params: { state: "wait" } } }),
  // Public codes per connection are capped at 250 from 2026-12-29 (Bithumb notice).
  around: { ticker: tickerOf("bithumb") },
  realtime: exchangeRealtime({
    jwt, title: "Bithumb", perSession: 250,
    publicUrl: "wss://ws-api.bithumb.com/websocket/v1", privateUrl: "wss://ws-api.bithumb.com/websocket/v2/private",
  }),
};
