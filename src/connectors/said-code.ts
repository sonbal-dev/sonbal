// A coin or a stock said as people say it (BTC, 비트코인, 테슬라) where a provider wants its own code. Left as they were,
// Binance gave no funding at all for BTC, CoinGecko nothing for 비트코인 and Finnhub a price of 0 for 테슬라, none of them
// with an error (2027-01-01). How the code is written is read from the example in the field's own description.
import type { InputField } from "./schema.js";

/** Korean name, ticker and CoinGecko id of the coins people name. */
const COINS: ReadonlyArray<readonly [string, string, string]> = [
  ["비트코인", "BTC", "bitcoin"], ["이더리움", "ETH", "ethereum"], ["리플", "XRP", "ripple"], ["엑스알피", "XRP", "ripple"], ["솔라나", "SOL", "solana"],
  ["도지코인", "DOGE", "dogecoin"], ["도지", "DOGE", "dogecoin"], ["에이다", "ADA", "cardano"], ["트론", "TRX", "tron"], ["체인링크", "LINK", "chainlink"],
  ["아발란체", "AVAX", "avalanche-2"], ["수이", "SUI", "sui"], ["스텔라루멘", "XLM", "stellar"], ["비트코인캐시", "BCH", "bitcoin-cash"],
  ["이더리움클래식", "ETC", "ethereum-classic"], ["폴카닷", "DOT", "polkadot"], ["시바이누", "SHIB", "shiba-inu"], ["테더", "USDT", "tether"],
  ["비앤비", "BNB", "binancecoin"], ["바이낸스코인", "BNB", "binancecoin"], ["라이트코인", "LTC", "litecoin"], ["유니스왑", "UNI", "uniswap"], ["페페", "PEPE", "pepe"],
  ["앱토스", "APT", "aptos"], ["아비트럼", "ARB", "arbitrum"], ["코스모스", "ATOM", "cosmos"], ["헤데라", "HBAR", "hedera-hashgraph"], ["하이퍼리퀴드", "HYPE", "hyperliquid"],
];
const byName = new Map(COINS.map(([ko, t, id]) => [ko, { t, id }])), byTicker = new Map(COINS.map(([, t, id]) => [t, id]));

/** How a field writes one coin, by the example it gives; undefined when it is no coin's field. */
function writes(said: string): ((t: string) => string) | undefined {
  if (/\bBTC-USDT\b(?!-)/.test(said)) return (t) => `${t}-USDT`;
  if (/\bBTC-USDT-SWAP\b/.test(said)) return (t) => `${t}-USDT-SWAP`;
  if (/\bKRW-BTC\b/.test(said)) return (t) => `KRW-${t}`;
  if (/\bBTC_USDT\b/.test(said)) return (t) => `${t}_USDT`;
  if (/\bbtc_usd\b/.test(said)) return (t) => `${t.toLowerCase()}_usd`;
  if (/\bBTCUSDT\b/.test(said)) return (t) => `${t}USDT`;
  return undefined;
}
/** Whether a field takes coins, by its example. */
export const ofCoins = (f: InputField): boolean => /\bBTC\b|BTC[-_]?USD|\bbtc_usd\b|\bbitcoin\b/.test(f.description ?? "");
/** BTCUSDT, ETHBTC and WBTC end alike: what may be a pair already is left as it is. */
const MAYBE_PAIR = /.(?:USDT?|USDC|FDUSD|KRW|EUR|TRY|BTC|ETH|BNB)$|PERP$/;
const HANGUL = /[가-힣]/;
/** An order or a cancel takes what was written and nothing guessed. */
const ORDERS = /^(?:side|order_?id|order_no|uuid|identifier|ord_type)$/i;

/** The value as the provider writes it; or why it cannot be one. */
export function saidCode(defs: Record<string, InputField>, f: InputField, given: string, args: Record<string, unknown>): { value: string } | { error: string } {
  const said = f.description ?? "";
  if (f.enum !== undefined || Object.keys(defs).some((k) => ORDERS.test(k))) return { value: given };
  const how = writes(said), ids = /\bbitcoin,\s?ethereum\b|\bid, e\.g\. bitcoin\b/.test(said), bare = /\be\.g\. BTC\b(?![-_])/.test(said);
  // A contract paid in the coin is written in another way (BTCUSD_PERP).
  const inverse = ["market", "category"].some((k) => /^(?:cm|inverse|option|coin-?m)$/i.test(String(args[k] ?? "")));
  if (how !== undefined || ids || bare) {
    return { value: given.split(",").map((part) => {
      const s = part.trim(), coin = byName.get(s.replace(/\s/g, ""));
      if (ids) return coin?.id ?? byTicker.get(s.toUpperCase()) ?? part;
      if (how === undefined) return coin?.t ?? part;
      if (coin === undefined && (!/^[A-Za-z0-9]{2,12}$/.test(s) || MAYBE_PAIR.test(s.toUpperCase()))) return part;
      return inverse ? coin?.t ?? part : how(coin?.t ?? s.toUpperCase());
    }).join(",") };
  }
  if (HANGUL.test(given) && /\be\.g\. (?:AAPL|IBM|aapl)\b/.test(said)) return { error: `takes the ticker of a stock, such as AAPL, not its name "${given}"; nothing was sent` };
  return { value: given };
}
