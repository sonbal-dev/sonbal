// What each connector category covers, in one line: the server instructions name categories with these instead of
// listing every connector (find("") lists them all). A category with no line here is described by its connectors' titles.

export const CATEGORY_INFO: Readonly<Record<string, string>> = {
  crypto: "coin prices, order books, funding, open interest, DeFi TVL; exchange accounts and orders",
  equity: "global stock, ETF and index prices, profiles, fundamentals",
  equity_kr: "broker quotes, balances, orders; KRX data, DART filings, depository data",
  macro: "economic series: central banks, statistics offices, IMF, OECD, World Bank; CFTC",
  "korea-realestate": "housing prices, listings, asking prices, trades, presales, indices; official trades: korea-public",
  "korea-stats": "official statistics and national indicators",
  "korea-public": "data.go.kr (apartment trades and rents, tourism, travel alerts, visas, weather, holidays, prices), Seoul/Gyeonggi data, laws",
  "korea-portal": "maps, places, transit routes; Kakao/Naver calendars, KakaoTalk memo, Naver cafe, trends",
  ai: "other AI models (spend credits): chat, cheap text judgments, embeddings",
  phone: "the user's Android phone: read its screen, press and type in any app, SMS, calls, notifications, contacts, calendar, camera, files",
  travel: "flight and hotel search, price calendars and alerts, trips, bookings (spend money)",
  "travel-info": "weather forecasts and history, holidays, travel guides, country facts; Korea travel data: korea-public",
};

/** The same in a few words, for the kinds of service nothing is in use of (they only need a key). */
const SHORT: Readonly<Record<string, string>> = {
  ai: "other AI models",
  phone: "the user's Android phone",
  equity: "global stock prices",
  equity_kr: "Korean brokers' accounts and orders, DART filings",
  "korea-portal": "maps, transit routes, Kakao, Naver",
  "korea-public": "Korean government data, subway arrivals, laws",
  "korea-stats": "Korean official statistics",
};

export const categoryShort = (cat: string, titles: readonly string[]): string => SHORT[cat] ?? categoryInfo(cat, titles);

const MAX_FALLBACK = 100;

/** A category's line: its own description, or its connectors' titles when it has none (a user's own category). */
export function categoryInfo(cat: string, titles: readonly string[]): string {
  const own = CATEGORY_INFO[cat];
  if (own !== undefined) return own;
  const joined = [...titles].sort().join("; ");
  return joined.length > MAX_FALLBACK ? `${joined.slice(0, MAX_FALLBACK - 3)}...` : joined;
}
