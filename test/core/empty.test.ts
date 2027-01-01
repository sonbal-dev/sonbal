import { expect, it } from "vitest";
import { render, saidIfEmpty, saidIfPartly } from "../../src/core/envelope.js";
import { Redactor } from "../../src/core/redact.js";
import type { Envelope } from "../../src/core/types.js";

const env = (data: unknown, more: object = {}): Envelope => ({ ok: true, connector: "x", data, ...more }) as Envelope;
const told = (e: Envelope): boolean => JSON.stringify(saidIfEmpty(e).hints ?? "").includes("does not show that there is none");

it("an empty list says that it is no proof, in either way of writing it", () => {
  for (const d of [[], { response: { body: { items: "", totalCount: 0 } } }, { response: { body: { items: { item: [] }, totalCount: "0" } } }, { response: { body: { totalCount: 0, pageNo: 1 } } }]) expect(told(env(d)), JSON.stringify(d)).toBe(true);
  expect(told(env([], { note: "sales of a new apartment are in a list of their own" }))).toBe(true);
  expect(render(env([]), { max_chars: 5000 }, new Redactor())).toContain("does not show that there is none");
});

it("so does a read whose own part is empty, or that has no body", () => {
  const get = { endpoint: "GET https://x.test/a" };
  for (const d of ["", null, {}, { "Global Quote": {} }, { data: {}, status: { error_code: 0 } }, { ticker: "NOPE", queryCount: 0, resultsCount: 0, status: "OK" }, { rt_cd: "0", output: [] }]) {
    expect(told(env(d, get)), JSON.stringify(d)).toBe(true);
    expect(told(env(d, { endpoint: "POST https://x.test/a" })), JSON.stringify(d)).toBe(false);   // a write is often answered so
  }
  for (const d of [{ id: 1, name: "a", tags: [] }, { data: { a: 1 }, results: [] }, { positions: [], total: { usd: 3 } }, { price: 12.5 }, { results: [], items: [1] }]) expect(told(env(d, get)), JSON.stringify(d)).toBe(false);
});

it("rows, a reason already given, a failure and Sonbal's own lists are left as they are", () => {
  for (const e of [env([1]), env({}), env("text"), env({ response: { body: { items: { item: [] }, totalCount: 316 } } }), env([], { note: "nothing matched" }), env([], { hints: ["None of the 225 is open now"] }), { ok: true, data: [] } as unknown as Envelope, { ...env([]), ok: false } as Envelope]) expect(saidIfEmpty(e)).toBe(e);
});

it("names what was asked for together with others and is not in the answer", () => {
  const gone = (path: string, params: object, data: unknown, more: object = {}): string => /not in this answer: (.*?)\. The/.exec(String((saidIfPartly(env(data, { endpoint: `GET https://x.test${path}`, params, ...more })).hints as string[] | undefined)?.[0]))?.[1] ?? "";
  expect(gone("/v2/country/KOR;TWN/indicator/X", {}, [{ countryiso3code: "KOR", value: 1 }])).toBe("TWN");
  expect(gone("/price", { ids: "bitcoin,zzqq,solana", vs_currencies: "usd,zzz" }, { bitcoin: { usd: 1 }, solana: { usd: 2 } })).toBe("zzqq, zzz");
  expect(gone("/data/EXR/D.USD+ZZZ.EUR.SP00.A", {}, "KEY,CURRENCY\nEXR.D.USD.EUR.SP00.A,USD")).toBe("ZZZ");
  expect(gone("/q", { codes: "005930,999999" }, [{ code: "005930" }])).toBe("999999");
  // All there; none there (written another way); told already; how to answer; ends of a range; a place; a part of a longer word.
  expect(gone("/p", { ids: "btc,eth" }, { BTC: 1, ETH: 2 })).toBe("");
  expect(gone("/p", { ids: "KOR,JPN" }, [{ name: "Korea" }])).toBe("");
  expect(gone("/p", { markets: "KRW-BTC,KRW-ZZ" }, [{ market: "KRW-BTC" }], { note: "KRW-ZZ is no market" })).toBe("");
  expect(gone("/p", { fields: "name,zz", events: "div,split", period: "20260101,20261231", at: "127.02,37.51" }, { name: "div 20260101 127.02" })).toBe("");
  expect(gone("/p", { ids: "bit,coin" }, { bitcoin: 1 })).toBe("");
});
