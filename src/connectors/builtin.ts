// Code modules of the built-in connectors, keyed by connector id. Filled in as built-ins that need code are added.
import { binance } from "../../connectors/binance/index.js";
import { bithumb } from "../../connectors/bithumb/index.js";
import { cftc } from "../../connectors/cftc/index.js";
import { coingecko } from "../../connectors/coingecko/index.js";
import { crypto } from "../../connectors/crypto/index.js";
import { dbsec } from "../../connectors/dbsec/index.js";
import { equity } from "../../connectors/equity/index.js";
import { hyperliquid } from "../../connectors/hyperliquid/index.js";
import { imf } from "../../connectors/imf/index.js";
import { kbland } from "../../connectors/kbland/index.js";
import { naverland } from "../../connectors/naverland/index.js";
import { kis } from "../../connectors/kis/index.js";
import { kiwoom } from "../../connectors/kiwoom/index.js";
import { macro } from "../../connectors/macro/index.js";
import { nhplug } from "../../connectors/nhplug/index.js";
import { defillama } from "../../connectors/defillama/index.js";
import { nagerdate } from "../../connectors/nagerdate/index.js";
import { openmeteo } from "../../connectors/openmeteo/index.js";
import { opendart } from "../../connectors/opendart/index.js";
import { upbit } from "../../connectors/upbit/index.js";
import { wikivoyage } from "../../connectors/wikivoyage/index.js";
import { yahoo } from "../../connectors/yahoo/index.js";
import { hmacExchangeModule } from "./broker/hmac-exchange.js";
import type { ConnectorModule } from "./api.js";

const okx = hmacExchangeModule({ id: "okx", title: "OKX", scheme: "okx", publicPaths: /^\/api\/v5\/(public|market)\// });
const bybit = hmacExchangeModule({ id: "bybit", title: "Bybit", scheme: "bybit", publicPaths: /^\/v5\/(market|announcements)\// });
const gateio = hmacExchangeModule({
  id: "gateio", title: "Gate", scheme: "gate",
  publicPaths: /^\/api\/v4\/(spot\/(time|currencies|currency_pairs|tickers|order_book|trades|candlesticks)|futures\/[^/]+\/(contracts|order_book|trades|candlesticks|premium_index|tickers|funding_rate|insurance|contract_stats|index_constituents|liq_orders)|delivery\/[^/]+\/(contracts|order_book|trades|candlesticks|tickers|insurance)|options\/(underlyings|expirations|contracts|settlements|order_book|tickers|candlesticks|underlying\/)|margin\/(currency_pairs|funding_book|uni\/currency_pairs)|wallet\/currency_chains)/,
});

export const BUILTIN_MODULES: Record<string, ConnectorModule> = { binance, bithumb, bybit, cftc, coingecko, crypto, dbsec, defillama, equity, gateio, hyperliquid, imf, kbland, kis, kiwoom, macro, nagerdate, naverland, nhplug, opendart, openmeteo, okx, upbit, yahoo, wikivoyage };
