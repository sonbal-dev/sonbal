/**
 * Yahoo's newest close of a Korean share is the price just before the closing auction ends (regularMarketTime 15:30:11), and is put right
 * the next trading day: on 2026-12-30 it differed from the exchange's for all of eight shares (SK하이닉스 1,124,000 for 1,129,000 won).
 */
export function newestKoreanClose(symbol: string, meta: { regularMarketTime?: unknown }, lastDay: string | undefined): string | undefined {
  if (!/\.K[SQ]$/i.test(symbol) || typeof meta.regularMarketTime !== "number" || lastDay === undefined) return undefined;
  const at = new Date(meta.regularMarketTime * 1000 + 9 * 36e5).toISOString(), minutes = Number(at.slice(11, 13)) * 60 + Number(at.slice(14, 16));
  if (at.slice(0, 10) !== lastDay || minutes < 15 * 60 + 20) return undefined;
  return `the close of ${lastDay} is not the official one: Yahoo has the price from just before the closing auction, and puts it right the next trading day. The official close: equity_ohlcv with provider kis, or datagokr_stock_price`;
}
