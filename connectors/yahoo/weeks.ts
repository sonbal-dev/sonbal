// Yahoo counts weeks from the weekday of the first day asked for when the Monday before it lies in the year before: "from
// 1 January 2026", a Thursday, gave weeks of Thursday to Wednesday for the whole year, and Apple's week of 26 January closed at
// 276.49 where every other source has 259.48 (2027-01-01). Quarters are counted from the first month asked for. A start on the
// bar's own first day gives the bars everyone else has.
const DAY_MS = 86_400_000;

/** The first day of the week (its Monday), month or calendar quarter that holds `day` (YYYY-MM-DD); the day itself for shorter bars. */
export function firstDayOfBar(day: string, interval: string): string {
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(ms)) return day;
  const d = new Date(ms), from = (m: number): string => new Date(Date.UTC(d.getUTCFullYear(), m, 1)).toISOString().slice(0, 10);
  if (interval === "1wk") return new Date(ms - ((d.getUTCDay() + 6) % 7) * DAY_MS).toISOString().slice(0, 10);
  if (interval === "1mo") return from(d.getUTCMonth());
  if (interval === "3mo") return from(Math.floor(d.getUTCMonth() / 3) * 3);
  return day;
}

/** The first day of a span named as Yahoo names it (1y, 6mo, ytd), or undefined for one that has none (max, 5d). */
export function startOfRange(range: string, now: number): string | undefined {
  const d = new Date(now), m = /^(\d+)(mo|y)$/.exec(range);
  if (range === "ytd") return `${d.getUTCFullYear()}-01-01`;
  if (!m) return undefined;
  d.setUTCMonth(d.getUTCMonth() - Number(m[1]) * (m[2] === "y" ? 12 : 1));
  return d.toISOString().slice(0, 10);
}

/**
 * Yahoo's daily close of a currency is the rate at the start of its day, 00:00 in London: over three months of EURUSD=X,
 * KRW=X and JPY=X it was nearest to the hourly rate of that very hour, and high and low were the day's own (2027-01-01).
 * Beside share prices the rate stood a day late, up to 1.2% from the day's real close.
 */
export function currencyAtStart(symbol: string, interval: string): string | undefined {
  const m = /^([A-Z]{3})?([A-Z]{3})=X$/.exec(symbol.toUpperCase());
  if (m === null || interval !== "1d") return undefined;
  const pair = `${m[1] ?? "USD"}/${m[2]}`;
  return `a currency's daily close at Yahoo is the rate of that day when it began (00:00 in London), so it is the close of the day BEFORE, while high and low are the day's own; only the newest row has the latest rate. For the close of the day itself (New York, 17:00): equity_ohlcv({symbol: "${pair}", provider: "twelvedata"})`;
}
