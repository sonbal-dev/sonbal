// The price a Korean broker gives on a day without trading is the close of an earlier day, and nothing in the answer says
// so: on New Year's Day 2027 it was that of 30 December, marked as a real-time snapshot.
import type { Envelope } from "../core/types.js";
import { isRecord } from "../core/util.js";
import type { ConnectorContext } from "./api.js";

const KST_MS = 9 * 3_600_000, DAY_MS = 86_400_000;
const dayOf = (ms: number): string => new Date(ms + KST_MS).toISOString().slice(0, 10);
const weekday = (day: string): number => new Date(`${day}T00:00:00Z`).getUTCDay();
const before = (day: string): string => new Date(Date.parse(`${day}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);

/** Why KRX does not trade on a day; undefined on a trading day. `holidays` are the public holidays by date. */
export function closedOn(day: string, holidays: ReadonlyMap<string, string>): string | undefined {
  const w = weekday(day);
  if (w === 0 || w === 6) return "a weekend";
  const name = holidays.get(day);
  if (name !== undefined) return `a public holiday (${name})`;
  if (day.endsWith("-05-01")) return "Labour Day";
  // The exchange also rests on the last weekday of the year.
  if (day.slice(5) >= "12-29") {
    let last = `${day.slice(0, 4)}-12-31`;
    while (weekday(last) === 0 || weekday(last) === 6) last = before(last);
    if (day === last) return "the exchange's year-end closing";
  }
  return undefined;
}

async function holidaysOf(ctx: ConnectorContext, year: string, into: Map<string, string>): Promise<boolean> {
  const env = await ctx.use("nagerdate_holidays", { country: "KR", year: Number(year) }).catch(() => undefined);
  if (env === undefined || !env.ok || !Array.isArray(env.data)) return false;
  for (const r of env.data.filter(isRecord)) if (r.day_off !== false) into.set(String(r.date), String(r.localName ?? r.name ?? ""));
  return true;
}

/** While KRX is not trading: why, and the day the last price is of. Undefined during a trading day, and when the holidays could not be learned. */
export async function lastSession(ctx: ConnectorContext, opens = true): Promise<{ day: string; why: string } | undefined> {
  const now = ctx.now(), today = dayOf(now), holidays = new Map<string, string>();
  if (!(await holidaysOf(ctx, today.slice(0, 4), holidays))) return undefined;
  const closed = closedOn(today, holidays), early = new Date(now + KST_MS).getUTCHours() < 9;
  if (closed === undefined && !(opens && early)) return undefined;
  let day = before(today);
  if (day.slice(0, 4) !== today.slice(0, 4) || today.slice(5) <= "01-05") if (!(await holidaysOf(ctx, String(Number(today.slice(0, 4)) - 1), holidays))) return undefined;
  while (closedOn(day, holidays) !== undefined) day = before(day);
  return { day, why: closed === undefined ? "KRX opens at 09:00 Korean time and has not opened yet" : `KRX does not trade today (${today}, ${closed})` };
}

/** The answer with what day its price is of, when that is not today. `opens`: the venue is KRX itself, which opens at 09:00. */
export async function saysWhichDay(env: Envelope, ctx: ConnectorContext, opens = true): Promise<Envelope> {
  const s = env.ok ? await lastSession(ctx, opens) : undefined;
  if (s === undefined) return env;
  return { ...env, as_of: { trading_day: s.day, timezone: "Asia/Seoul" }, note: [`${s.why}: the price, the change and the volume are those of the last trading day, ${s.day}, not of today`, env.note].filter(Boolean).join("; ") };
}

/** The day whose regular session (to 15:30) is over while no later one has begun; undefined while KRX trades. */
async function settledDay(ctx: ConnectorContext): Promise<string | undefined> {
  const s = await lastSession(ctx);
  if (s !== undefined) return s.day;
  const today = dayOf(ctx.now()), clock = new Date(ctx.now() + KST_MS).toISOString().slice(11, 16);
  // The closing auction ends within some minutes after 15:30.
  return clock >= "15:40" && weekday(today) !== 0 && weekday(today) !== 6 ? today : undefined;
}

/**
 * KRX trades again from 16:00 to 20:00, and from then to the next morning every broker gives the last price of that
 * after-market as the price, and as the close of the day's bar: 삼성전자 176,500 on 30 December 2026, closed at 176,100.
 * The official close is in KIS' minute bars: the last one of the regular session.
 */
export async function officialClose(ctx: ConnectorContext, code: string): Promise<{ date: string; price?: number } | undefined> {
  const date = await settledDay(ctx);
  if (date === undefined) return undefined;
  if (!/^[0-9A-Z]{6}$/.test(code) || !ctx.usable("kis")) return { date };
  const env = await ctx.get("kis", "/uapi/domestic-stock/v1/quotations/inquire-time-dailychartprice", {
    headers: { tr_id: "FHKST03010230" }, cacheTtl: 3600,
    params: { FID_COND_MRKT_DIV_CODE: "J", FID_INPUT_ISCD: code, FID_INPUT_HOUR_1: "153900", FID_INPUT_DATE_1: date.replaceAll("-", ""), FID_PW_DATA_INCU_YN: "N", FID_FAKE_TICK_INCU_YN: "" },
  }).catch(() => undefined);
  const rows = env?.ok === true && isRecord(env.data) && Array.isArray(env.data.output2) ? env.data.output2.filter(isRecord) : [];
  const last = rows.filter((r) => String(r.stck_bsop_date) === date.replaceAll("-", "") && String(r.stck_cntg_hour) <= "153959").sort((a, b) => String(b.stck_cntg_hour).localeCompare(String(a.stck_cntg_hour)))[0];
  const price = Number(last?.stck_prpr);
  return price > 0 ? { date, price } : { date };
}

const AFTER = "KRX trades again from 16:00 to 20:00, and until the next session brokers give the last price of that after-market";
/** What a broker's answer says: the stock (left out for a list of them), its price, the close of the day before, and the official close where the broker gives it. */
interface Said { code?: string; price?: number; base?: number; close?: number }
/** A broker's answer after the close, with the official close where its price is another. */
export async function saysClose(env: Envelope, ctx: ConnectorContext, { code, price, base, close }: Said = {}): Promise<Envelope> {
  const c = !env.ok ? undefined : close !== undefined && close > 0 ? await settledDay(ctx).then((date) => (date === undefined ? undefined : { date, price: close })) : await officialClose(ctx, code ?? "");
  if (c === undefined || (c.price !== undefined && c.price === price)) return env;
  const said = c.price === undefined ? `${AFTER}: the price here can differ from the official close of ${c.date} (krx_stock_daily has it from the next morning)`
    : `${AFTER}: the official close of ${c.date} (15:30) is ${c.price}, in official_close; give that one as the close (종가)`;
  return { ...env, ...(c.price !== undefined ? { official_close: { ...c, ...(base !== undefined && base > 0 ? { change_pct: Math.round((c.price / base - 1) * 10_000) / 100 } : {}) } } : {}), note: [env.note, said].filter(Boolean).join("; ") };
}

/** The same for a list of stocks: each row gets its official close and the change to it, when every one could be read. `changeOf` is the change in won that stands beside the price. */
export async function saysCloses<T extends { code?: unknown; price?: unknown }>(env: Envelope, ctx: ConnectorContext, rows: readonly T[], changeOf: (row: T, i: number) => number): Promise<Envelope> {
  if (!env.ok || rows.length === 0 || rows.length > 30 || !ctx.usable("kis") || (await settledDay(ctx)) === undefined) return saysClose(env, ctx);
  const closes: ({ date: string; price?: number } | undefined)[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => { while (next < rows.length) { const i = next++; closes[i] = await officialClose(ctx, String(rows[i]!.code)); } }));
  if (closes.some((c) => c?.price === undefined)) return saysClose(env, ctx);
  const data = rows.map((r, i) => {
    const close = closes[i]!.price!, base = Number(r.price) - changeOf(r, i);
    return { ...r, official_close: close, ...(base > 0 ? { official_change_pct: Math.round((close / base - 1) * 10_000) / 100 } : {}) };
  });
  return { ...env, data, note: [env.note, `${AFTER}: price and change_pct are of then. official_close and official_change_pct are of the regular session of ${closes[0]!.date}, to 15:30: give those as the close (종가)`].filter(Boolean).join("; ") };
}
