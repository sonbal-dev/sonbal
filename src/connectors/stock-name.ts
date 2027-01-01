// A Korean stock said by its company's name. KIS answers a code it does not have with a price of 0 and no error: "LG" cost 0 won (2027-01-01).
import type { ConnectorContext } from "./api.js";
import type { Envelope } from "../core/types.js";
import { isRecord } from "../core/util.js";

/** 005930, 0001A0, or Q500001 (ETN). */
export const isStockCode = (s: string): boolean => /^(?:[0-9][0-9A-Z]{5}|Q[0-9]{6})$/i.test(s);

/** The code of a stock, by its company's name when it is none itself; or why it could not be had, with what to do. */
export async function stockCodeOf(ctx: ConnectorContext, said: string): Promise<{ code: string; note?: string } | { error: string; next_steps: string[] }> {
  if (isStockCode(said)) return { code: said.toUpperCase() };
  const no = (why: string): { error: string; next_steps: string[] } => ({ error: `"${said}" is no 6-digit stock code (005930)${why}; no price was asked for`, next_steps: [`The code by the company's name: opendart_company({corp_code: "<name>"}) (stock_code); of an ETF or a preferred share: datagokr_product_price or datagokr_stock_price({name: "<its whole name>"}) (srtnCd).`] });
  if (!ctx.usable("opendart")) return no("");
  const env = await ctx.use("opendart_company", { corp_code: said }).catch(() => undefined), d = env?.ok && isRecord(env.data) ? env.data : undefined, code = String(d?.stock_code ?? "").trim();
  if (!isStockCode(code)) return no(env !== undefined && !env.ok && typeof env.error === "string" ? `: ${env.error}` : d !== undefined ? `, and ${String(d.corp_name)} is not listed` : "");
  return { code, note: `${said} is ${String(d!.stock_name ?? d!.corp_name)}, ${code}` };
}

type Ask = (a: Record<string, unknown>, ctx: ConnectorContext) => Promise<Envelope>;
/**
 * A broker's quote of a Korean stock, by code or company name. Kiwoom and DB answer a code they do not have with every field
 * empty, NH with "입력정보 오류입니다.", all as a success, and the day of the last session was told beside it (2027-01-01).
 */
export const koreanQuote = (broker: string, priceOf: (data: unknown) => unknown, ask: Ask): Ask => async (a, ctx) => {
  const said = String(a.symbol ?? "").trim(), at: Awaited<ReturnType<typeof stockCodeOf>> = /^[AQ]?[0-9][0-9A-Z]{5}$/i.test(said) ? { code: said } : await stockCodeOf(ctx, said);
  if ("error" in at) return { ok: false, cause: "bad_request", ...at };
  const env = await ask({ ...a, symbol: at.code }, ctx);
  if (!env.ok) return env;
  if (!(Math.abs(Number(priceOf(env.data))) > 0)) {
    return { ok: false, cause: "bad_request", error: `${broker} has no price for the stock code ${at.code}: it answered with none`, next_steps: ["Check the code: opendart_company({corp_code: \"<name>\"}) gives stock_code. A stock taken off the market has no price here; equity_ohlcv or datagokr_stock_price has its past ones."],
      ...(env.source !== undefined ? { source: env.source } : {}), ...(env.endpoint !== undefined ? { endpoint: env.endpoint } : {}), ...(env.audit_id !== undefined ? { audit_id: env.audit_id } : {}) } as Envelope;
  }
  return at.note === undefined ? env : { ...env, note: [at.note, env.note].filter(Boolean).join("; ") };
};
