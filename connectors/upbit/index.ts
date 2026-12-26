// Upbit: public quotation tools come from connector.yaml; the private API (JWT HS512) from the shared exchange module,
// realtime from the shared array-format adapter.
import { exchangeRealtime } from "../../src/connectors/broker/exchange-ws.js";
import { exchangeModule } from "../../src/connectors/broker/jwt-exchange.js";
import { tickerOf } from "../../src/connectors/broker/tickers.js";

const jwt = { alg: "HS512", timestamp: false } as const;

export const upbit = {
  ...exchangeModule({ id: "upbit", title: "Upbit", ...jwt, identifier: true, pocketsAndLending: true, openOrders: { path: "/v1/orders/open", params: {} } }),
  around: { ticker: tickerOf("upbit") },
  realtime: exchangeRealtime({
    jwt, title: "Upbit", perSession: 250,
    publicUrl: "wss://api.upbit.com/websocket/v1", privateUrl: "wss://api.upbit.com/websocket/v1/private",
  }),
};
