import { expect, it } from "vitest";
import { PART_OF, type Envelope } from "../../src/core/types.js";
import { withNotes } from "../../src/mcp/tools/get-notes.js";

const env = (data: unknown): Envelope => ({ ok: true, source: "x", connector: "upbit", data });
const rows = (n: number): unknown[] => Array.from({ length: n }, (_, i) => ({ i }));
const noteOf = (data: unknown, path: string, params?: unknown): unknown => withNotes(env(data), path, params).note;

it("fewer rows than asked for, and a round number of them: the provider's own most", () => {
  // Upbit, OKX, Bybit and Binance as they answer a count above their most.
  expect(noteOf(rows(200), "/v1/candles/days", { market: "KRW-BTC", count: 1000 })).toMatch(/count 1000 was asked for and 200 rows came/);
  expect(noteOf({ code: "0", data: rows(300) }, "/api/v5/market/candles?limit=1000")).toMatch(/300 rows came/);
  expect(noteOf({ result: { category: "linear", list: rows(1000) } }, "/v5/market/kline", { limit: "2000" })).toMatch(/1000 rows came/);
  expect(withNotes(env(rows(200)), "/v1/candles/days", { count: 1000 })).toMatchObject({ [PART_OF]: { here: 200 } });
});

it("a list that ended, one as long as asked for and one with its total say nothing", () => {
  expect(noteOf(rows(247), "/x", { limit: 1000 })).toBeUndefined();
  expect(noteOf(rows(200), "/x", { limit: 200 })).toBeUndefined();
  expect(noteOf(rows(10), "/x", { limit: 1000 })).toBeUndefined();
  expect(noteOf(rows(200), "/x", { market: "KRW-BTC" })).toBeUndefined();
  expect(noteOf({ body: { totalCount: 200, items: rows(200) } }, "/x", { numOfRows: 1000 })).toBeUndefined();
  const failed: Envelope = { ok: false, cause: "not_found", error: "no" };
  expect(withNotes(failed, "/x", { limit: 5 })).toBe(failed);
});

it("a web page in place of data names the way to the right path", () => {
  const e = withNotes({ ...env("<!DOCTYPE html><html lang=\"en\"><head>"), connector: "deribit" }, "/public/get_index_price", {});
  expect(e.note).toMatch(/a web page, not data.*describe\("deribit"/);
  expect(noteOf("date,close\n2026-01-02,5", "/x")).toBeUndefined();
});
