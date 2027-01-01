// finnhub_profile: in what money the market value stands. Finnhub's `currency` is the one the company reports in, and
// the value is in the one its `ticker` trades in: BABA said CNY beside a value in US dollars, HSBC said USD beside pounds.
import type { ConnectorModule } from "../src/connectors/api.js";

/** The money of a listing by the end of its symbol; Hong Kong and the rest are not named: not every one was checked. */
const TRADES_IN: Record<string, string> = { TW: "TWD", T: "JPY", KS: "KRW", KQ: "KRW", TO: "CAD", NS: "INR", BO: "INR", L: "GBP (pounds, not pence)", CO: "DKK", TA: "ILS", AS: "EUR", PA: "EUR", DE: "EUR" };

export function valueIn(asked: string, ticker: string, currency: string): string | undefined {
  if (ticker === "" || currency === "") return undefined;
  const end = /\.([A-Z]{1,3})$/.exec(ticker)?.[1];
  const home = end !== undefined && ticker !== asked && !/^[AB]$/.test(end);
  if (!home) return currency === "USD" ? undefined : `marketCapitalization is in million US dollars: ${currency} is only the currency the company reports in`;
  const money = TRADES_IN[end];
  return `this is the home listing ${ticker} of ${asked}: marketCapitalization is in millions of ${money ?? "the currency that listing trades in"}, not in US dollars${currency === money ? "" : `; currency (${currency}) is only the one the company reports in`}. For US dollars take the exchange rate from yahoo_chart (e.g. symbol JPY=X)`;
}

export const finnhub: ConnectorModule = {
  around: {
    profile: async (run, args) => {
      const env = await run(args), d = env.data as { ticker?: unknown; currency?: unknown } | undefined;
      const said = env.ok ? valueIn(String(args.symbol ?? "").trim().toUpperCase(), String(d?.ticker ?? ""), String(d?.currency ?? "")) : undefined;
      return said === undefined ? env : { ...env, note: [env.note, said].filter(Boolean).join("; ") };
    },
  },
};
