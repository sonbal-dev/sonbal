// massive_bars: a range that begins before the plan's reach is answered from where the reach begins, with nothing said:
// Apple from 2010 on came back as the last two years.
import type { ConnectorModule } from "../src/connectors/api.js";

const DAY = 86_400_000;
const inNewYork = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York" });
/**
 * The trading day of a bar of a day or longer. Since the overnight session of US stocks began (the bar of 7 December
 * 2026) it starts at 21:00 of the evening before, not at midnight: by its start alone every day stood one too early.
 */
export function barDay(t: number, span = "day"): string {
  const day = inNewYork.format(t + 6 * 3_600_000);
  // A week began on the Sunday before, and on Monday since then.
  return span === "week" && new Date(`${day}T00:00:00Z`).getUTCDay() === 0 ? inNewYork.format(t + 30 * 3_600_000) : day;
}
/** The spare days before the first bar: weekends and holidays, or one whole bar of the longer kinds. */
const SPARE: Record<string, number> = { week: 14, month: 40, quarter: 110, year: 380 };

const DATE_SAID = "date is the trading day of the bar (New York); t is when it starts, since 7 December 2026 at 21:00 of the evening before";
/** The newest weekday whose regular session (to 16:00 in New York) is over. */
function lastWeekday(now: number): string {
  for (let t = now - 16 * 3_600_000; ; t -= DAY) { const day = inNewYork.format(t), w = new Date(`${day}T00:00:00Z`).getUTCDay(); if (w !== 0 && w !== 6) return day; }
}

export const massive: ConnectorModule = {
  around: {
    bars: async (run, args) => {
      const got = await run(args), all = got.data as { results?: Array<{ t?: unknown }> } | undefined;
      const dated = got.ok && Array.isArray(all?.results) && /^(?:day|week|month|quarter|year)$/.test(String(args.timespan ?? "day"));
      const env = dated ? { ...got, data: { ...all, results: all!.results!.map((r) => ({ date: barDay(Number(r.t), String(args.timespan ?? "day")), ...r })) }, note: [got.note, DATE_SAID].filter(Boolean).join("; ") } : got;
      const rows = all?.results;
      const first = Number(rows?.[0]?.t), from = Date.parse(String(args.from ?? ""));
      if (!env.ok || !Number.isFinite(first) || !Number.isFinite(from) || first - from <= (SPARE[String(args.timespan ?? "day")] ?? 7) * Math.max(1, Number(args.multiplier ?? 1)) * DAY) return env;
      const day = barDay(first);
      return { ...env, note: [env.note, `the bars begin on ${day}, not at from (${String(args.from)}): this plan reaches no further back (the free one two years), or the ticker was not traded before. Older days: equity_ohlcv({"symbol": "${String(args.symbol ?? "").toUpperCase()}", "start": "${String(args.from)}"})`].filter(Boolean).join("; ") };
    },
    previous_close: async (run, args, ctx) => {
      const env = await run(args), all = env.data as { results?: Array<{ t?: unknown }> } | undefined, t = Number(all?.results?.[0]?.t);
      if (!env.ok || !Number.isFinite(t)) return env;
      const day = barDay(t), last = lastWeekday(ctx.now());
      return { ...env, data: { ...all, results: all!.results!.map((r) => ({ date: barDay(Number(r.t)), ...r })) }, as_of: { trading_day: day, timezone: "America/New_York" },
        ...(day < last ? { note: [env.note, `these are the prices of ${day}, and ${last} may have been a trading day too: the free plan gives a day some hours after it ends. finnhub_quote has the last close`].filter(Boolean).join("; ") } : {}) };
    },
  },
};
