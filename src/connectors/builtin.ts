// Code modules of the built-in connectors, keyed by connector id. Filled in as built-ins that need code are added.
import { applyhome } from "../../connectors/applyhome.js";
import { asil } from "../../connectors/asil.js";
import { disco } from "../../connectors/disco.js";
import { hogangnono } from "../../connectors/hogangnono.js";
import { richgosite } from "../../connectors/richgosite.js";
import { valuemap } from "../../connectors/valuemap.js";
import { binance } from "../../connectors/binance/index.js";
import { bithumb } from "../../connectors/bithumb/index.js";
import { cftc } from "../../connectors/cftc/index.js";
import { coingecko } from "../../connectors/coingecko/index.js";
import { crypto } from "../../connectors/crypto/index.js";
import { datagokr } from "../../connectors/datagokr.js";
import { ecb } from "../../connectors/ecb.js";
import { kakao } from "../../connectors/kakao.js";
import { bybit as bybitTools } from "../../connectors/bybit.js";
import { deribit } from "../../connectors/deribit.js";
import { gateio as gateioTools } from "../../connectors/gateio.js";
import { eshare } from "../../connectors/eshare.js";
import { indexgo } from "../../connectors/indexgo.js";
import { seibro } from "../../connectors/seibro.js";
import { kamis } from "../../connectors/kamis.js";
import { kobus } from "../../connectors/kobus.js";
import { law } from "../../connectors/law.js";
import { dbsec } from "../../connectors/dbsec/index.js";
import { equity } from "../../connectors/equity/index.js";
import { hyperliquid } from "../../connectors/hyperliquid/index.js";
import { imf } from "../../connectors/imf/index.js";
import { kbland } from "../../connectors/kbland/index.js";
import { naverland } from "../../connectors/naverland/index.js";
import { naverpresale } from "../../connectors/naverpresale.js";
import { kis } from "../../connectors/kis/index.js";
import { kiwoom } from "../../connectors/kiwoom/index.js";
import { ecos } from "../../connectors/ecos.js";
import { fred } from "../../connectors/fred.js";
import { egen } from "../../connectors/egen/index.js";
import { krairport } from "../../connectors/krairport/index.js";
import { kosis } from "../../connectors/kosis.js";
import { dbnomics } from "../../connectors/dbnomics.js";
import { oecd } from "../../connectors/oecd.js";
import { treasury } from "../../connectors/treasury.js";
import { macro } from "../../connectors/macro/index.js";
import { nhplug } from "../../connectors/nhplug/index.js";
import { massive } from "../../connectors/massive.js";
import { bls } from "../../connectors/bls.js";
import { finnhub } from "../../connectors/finnhub.js";
import { defillama } from "../../connectors/defillama/index.js";
import { nagerdate } from "../../connectors/nagerdate/index.js";
import { openmeteo } from "../../connectors/openmeteo/index.js";
import { opinet } from "../../connectors/opinet/index.js";
import { opendart } from "../../connectors/opendart/index.js";
import { rone } from "../../connectors/rone.js";
import { seoulair } from "../../connectors/seoulair/index.js";
import { skopenapi } from "../../connectors/skopenapi.js";
import { upbit } from "../../connectors/upbit/index.js";
import { wikivoyage } from "../../connectors/wikivoyage/index.js";
import { yahoo } from "../../connectors/yahoo/index.js";
import { hmacExchangeModule } from "./broker/hmac-exchange.js";
import type { ConnectorModule } from "./api.js";

const okx = hmacExchangeModule({ id: "okx", title: "OKX", scheme: "okx", publicPaths: /^\/api\/v5\/(public|market)\// });
const bybit = { ...hmacExchangeModule({ id: "bybit", title: "Bybit", scheme: "bybit", publicPaths: /^\/v5\/(market|announcements)\// }), ...bybitTools };
const gateio = { ...hmacExchangeModule({
  id: "gateio", title: "Gate", scheme: "gate",
  publicPaths: /^\/api\/v4\/(spot\/(time|currencies|currency_pairs|tickers|order_book|trades|candlesticks)|futures\/[^/]+\/(contracts|order_book|trades|candlesticks|premium_index|tickers|funding_rate|insurance|contract_stats|index_constituents|liq_orders)|delivery\/[^/]+\/(contracts|order_book|trades|candlesticks|tickers|insurance)|options\/(underlyings|expirations|contracts|settlements|order_book|tickers|candlesticks|underlying\/)|margin\/(currency_pairs|funding_book|uni\/currency_pairs)|wallet\/currency_chains)/,
}), ...gateioTools };

export const BUILTIN_MODULES: Record<string, ConnectorModule> = { applyhome, asil, binance, bithumb, bls, bybit, cftc, coingecko, crypto, datagokr, dbnomics, dbsec, defillama, deribit, disco, ecb, ecos, egen, equity, eshare, finnhub, fred, indexgo, seibro, gateio, hogangnono, richgosite, hyperliquid, imf, kakao, kamis, kbland, kis, kiwoom, kobus, kosis, law, krairport, macro, massive, nagerdate, naverland, naverpresale, nhplug, opendart, opinet, openmeteo, oecd, okx, rone, seoulair, skopenapi, treasury, upbit, valuemap, yahoo, wikivoyage };
