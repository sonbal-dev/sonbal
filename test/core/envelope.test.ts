import { describe, expect, it } from "vitest";
import { DEFAULT_MAX_CHARS, HARD_MAX_CHARS, narrow, render, renderSafe, rowsForSave, tabled } from "../../src/core/envelope.js";
import { whereProblem } from "../../src/core/where.js";
import { Redactor } from "../../src/core/redact.js";

const r = () => new Redactor();
const parse = (s: string) => JSON.parse(s);

describe("render", () => {
  it("pages a text without line breaks by characters, to its end and without gaps", () => {
    const xml = Array.from({ length: 1200 }, (_, i) => `<item><dong>"홍천읍" ${i}😀</dong></item>`).join(""); let got = "", offset: number | undefined = 0, calls = 0;
    while (offset !== undefined) {
      const out = parse(render({ ok: true, data: xml }, { max_chars: 9000, offset }, r())); got += out.data; calls++;
      expect(out.page).toMatchObject({ unit: "characters", offset, total: xml.length }); offset = out.page.next_offset;
      if (offset !== undefined) expect(out.truncated.hint).toContain(`offset=${offset}`); else expect(out).not.toHaveProperty("truncated");
    }
    expect(got).toBe(xml); expect(calls).toBeGreaterThan(3);
    expect(parse(render({ ok: true, data: "short" }, {}, r()))).not.toHaveProperty("page");
  });
  it("pages whole items without gaps", () => {
    const rows = Array.from({ length: 2000 }, (_, i) => ({ i, name: `item${i}`, pad: "x".repeat(100) }));
    const env = { ok: true, data: { rows, meta: "m" } };
    const seen: number[] = [];
    let offset = 0;
    let calls = 0;
    for (;;) {
      const text = render(env, { max_chars: 20_000, offset, fmt: "json" }, r());
      expect(text.length).toBeLessThanOrEqual(20_000);
      const out = parse(text);
      expect(out.data.meta).toBe("m");
      seen.push(...out.data.rows.map((x: { i: number }) => x.i));
      calls++;
      const next = out.page?.next_offset;
      if (next === undefined) break;
      offset = next;
    }
    expect(seen).toEqual(Array.from({ length: 2000 }, (_, i) => i));
    expect(calls).toBeGreaterThan(1);
  });

  it("fields apply to a short list's rows, not to a bigger list nested in one of them", () => {
    const copy = (i: number) => ({ articleNumber: String(i), brokerageName: "x".repeat(40), priceInfo: { dealPrice: i } });
    const row = (n: string) => ({ representativeArticleInfo: { articleNumber: n }, duplicatedArticleInfo: { articleInfoList: Array.from({ length: 16 }, (_, i) => copy(i)) } });
    const out = parse(render({ ok: true, data: { total: 789, rows: [row("1"), row("2")] } }, { fields: ["representativeArticleInfo"] }, r()));
    expect(out.page.list_path).toBe("data['rows']");
    expect(out.data.rows).toEqual([{ representativeArticleInfo: { articleNumber: "1" } }, { representativeArticleInfo: { articleNumber: "2" } }]);
  });

  it("applies fields and where to the rows of a short list of wide records (e.g. a one-market ticker)", () => {
    const wide = (m: string): Record<string, unknown> => ({ market: m, trade_price: 1, ...Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`k${i}`, i])) });
    const env = { ok: true, data: [wide("KRW-BTC")] };
    let out = parse(render(env, { fields: ["market", "trade_price"] }, r()));
    expect(out.data).toEqual([{ market: "KRW-BTC", trade_price: 1 }]);
    expect(out.page.list_path).toBe("data");
    out = parse(render({ ok: true, data: [wide("KRW-BTC"), wide("KRW-ETH")] }, { where: { market: "krw-eth" }, fields: ["market"] }, r()));
    expect(out.data).toEqual([{ market: "KRW-ETH" }]);
    out = parse(render({ ok: true, data: { result: [wide("A")] } }, { fields: ["market"] }, r()));
    expect(out.data.result).toEqual([{ market: "A" }]);
  });

  it("applies fields to the keys of a single record when the answer has no list of records (e.g. a 24h ticker)", () => {
    const wide = { symbol: "BTCUSDT", lastPrice: "1", volume: "2", ...Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`k${i}`, i])) };
    let out = parse(render({ ok: true, data: wide }, { fields: ["symbol", "lastPrice", "nope"] }, r()));
    expect(out.data).toEqual({ symbol: "BTCUSDT", lastPrice: "1" });
    expect(out.page).toMatchObject({ fields: ["symbol", "lastPrice", "nope"], record: true });
    out = parse(render({ ok: true, data: { a: 1, b: 2, c: { d: 3 } } }, { fields: ["a", "c"] }, r()));
    expect(out.data).toEqual({ a: 1, c: { d: 3 } });
    // no field names a key of the record: shown as it is (the fields were meant for rows elsewhere)
    out = parse(render({ ok: true, data: { a: 1, b: 2 } }, { fields: ["x"] }, r()));
    expect(out.data).toEqual({ a: 1, b: 2 });
    const n = narrow({ ok: true, data: wide }, ["symbol"], undefined);
    expect(n.data).toEqual({ symbol: "BTCUSDT" });
    expect(n.narrowed).toMatchObject({ fields: ["symbol"], record: true });
  });

  it("leaves the data out when fields names only what stands beside it (a chart's summary, asked for alone, came with 45,000 characters of prices)", () => {
    const env = { ok: true, summary: { change_pct: 25.98 }, note: "n", data: { chart: { result: [{ timestamp: Array.from({ length: 500 }, (_, i) => i) }] } } };
    for (const fields of [["summary"], ["summary.change_pct"]]) {
      const out = parse(render(env, { fields }, r()));
      expect(out.summary).toEqual({ change_pct: 25.98 });
      expect(out).not.toHaveProperty("data");
      expect(out.page.data_left_out).toContain("without fields");
      const n = narrow(env, fields, undefined) as Record<string, unknown>;
      expect(n).not.toHaveProperty("data");
      expect(n.narrowed).toHaveProperty("data_left_out");
    }
    // Named together with something of the data, or a name the rows have too: the data stays.
    expect(parse(render(env, { fields: ["summary", "timestamp"] }, r()))).toHaveProperty("data");
    expect(parse(render({ ok: true, summary: { a: 1 }, data: [{ summary: "row" }, { summary: "two" }] }, { fields: ["summary"] }, r())).data).toBeDefined();
    // Only a word or a number stands beside it under that name: not what was meant.
    expect(parse(render(env, { fields: ["note"] }, r()))).toHaveProperty("data");
  });

  it("applies fields to the record's own keys when its inner list has none of them (Kiwoom kt00001: 70 amounts and a currency list)", () => {
    const deposit = { entr: "0", ord_alow_amt: "0", ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`amt${i}`, "0"])),
      stk_entr_prst: [{ crnc_cd: "USD", fx_entr: "0.12" }], return_code: 0, return_msg: "done" };
    const out = parse(render({ ok: true, data: deposit }, { fields: ["return_code", "return_msg"] }, r()));
    expect(out.data).toEqual({ return_code: 0, return_msg: "done" });
    expect(out.page).toMatchObject({ record: true });
    expect(narrow({ ok: true, data: deposit }, ["entr", "stk_entr_prst"], undefined).data).toEqual({ entr: "0", stk_entr_prst: [{ crnc_cd: "USD", fx_entr: "0.12" }] });
    // a field of the inner rows: the rows are narrowed, as before
    const rows = parse(render({ ok: true, data: deposit }, { fields: ["crnc_cd"] }, r()));
    expect(rows.data.stk_entr_prst).toEqual([{ crnc_cd: "USD" }]);
  });

  it("applies fields to a one-row list of narrow records nested in a wrapper (e.g. data.go.kr items.item)", () => {
    const row = { basDt: "20261116", itmsNm: "A", clpr: "1", vs: "0", x1: 1, x2: 2 };
    const env = { ok: true, data: { response: { header: { resultCode: "00" }, body: { totalCount: 1686, items: { item: [row] } } } } };
    const out = parse(render(env, { fields: ["basDt", "clpr"] }, r()));
    expect(out.data.response.body.items.item).toEqual([{ basDt: "20261116", clpr: "1" }]);
    expect(out.data.response.header).toEqual({ resultCode: "00" });
    expect(out.page.list_path).toBe("data['response']['body']['items']['item']");
  });

  it("auto shows a provider's uniform rows as a table and leaves the defaults out; mixed rows and Sonbal's own lists stay JSON", () => {
    const red = new Redactor();
    const rows = Array.from({ length: 12 }, (_, i) => ({ date: `2026-12-${String(i + 1).padStart(2, "0")}`, value: i }));
    const base = { ok: true, endpoint: "GET https://x.test/s", http_status: 200, cached: false, effect: "read" as const,
      retrieved_at: { utc: "2026-12-18T00:00:00Z", local: "2026-12-18T09:00:00+09:00" } };
    const t = JSON.parse(render({ ...base, data: rows } as never, {}, red));
    expect(t.data.columns).toEqual(["date", "value"]);
    expect(t.data.rows[11]).toEqual(["2026-12-12", 11]);
    expect(t.page.format).toContain("table");
    expect(t.retrieved_at).toBe("2026-12-18T09:00:00+09:00");
    expect([t.http_status, t.cached, t.effect]).toEqual([undefined, undefined, undefined]);
    const mixed = JSON.parse(render({ ...base, data: [...rows, { date: "x" }] } as never, {}, red));
    expect(Array.isArray(mixed.data)).toBe(true);
    const own = JSON.parse(render({ ok: true, data: rows } as never, {}, red));
    expect(Array.isArray(own.data)).toBe(true);
    const small = JSON.parse(render({ ...base, data: rows.slice(0, 2) } as never, {}, red));   // too few rows to gain
    expect(Array.isArray(small.data)).toBe(true);
  });

  it("supports where, fields and table views", () => {
    const rows = Array.from({ length: 900 }, (_, i) => ({
      ISU_CD: String(i).padStart(6, "0"),
      ISU_NM: `종목${i}`,
      MKT: i % 2 ? "KOSPI" : "KOSDAQ",
      X: "y".repeat(50),
    }));
    const env = { ok: true, data: { OutBlock_1: rows } };
    let out = parse(render(env, { where: { ISU_CD: "000123" } }, r()));
    expect(out.data.OutBlock_1).toEqual([rows[123]]);
    expect(out.page.total).toBe(1);
    out = parse(render(env, { where: { ISU_NM: "~종목12" }, fields: ["ISU_CD"] }, r()));
    expect(out.data.OutBlock_1.every((x: object) => Object.keys(x).join() === "ISU_CD")).toBe(true);
    expect(out.page.total).toBe(11);
    out = parse(render(env, { where: { MKT: ["kospi", "nope"], ISU_CD: ["~00000"] } }, r()));
    expect(out.page.total).toBe(5);
    const j = parse(render(env, { max_chars: 20_000, fmt: "json" }, r())).page.returned;
    const t = parse(render(env, { max_chars: 20_000 }, r())); // auto picks table when it returns more rows
    expect(t.page.format.startsWith("table")).toBe(true);
    expect(t.page.returned).toBeGreaterThan(j);
    expect(t.data.OutBlock_1.columns).toEqual(["ISU_CD", "ISU_NM", "MKT", "X"]);
  });

  it("respects the hard cap and the default", () => {
    const env = { ok: true, data: Array.from({ length: 5000 }, (_, i) => ({ i, pad: "x".repeat(200) })) };
    expect(DEFAULT_MAX_CHARS).toBe(45_000);
    expect(HARD_MAX_CHARS).toBe(140_000);
    expect(render(env, {}, r()).length).toBeLessThanOrEqual(45_000);
    expect(render(env, { max_chars: 10_000_000 }, r()).length).toBeLessThanOrEqual(140_000);
    expect(render(env, { max_chars: 10 }, r()).length).toBeLessThanOrEqual(2_000);
  });

  it("looks through wrapper lists and dicts", () => {
    const env = {
      ok: true,
      data: [{ universe: [{ name: "BTC" }] }, Array.from({ length: 3000 }, (_, i) => ({ c: i, pad: "z".repeat(80) }))],
    };
    let out = parse(render(env, { max_chars: 20_000, fmt: "json" }, r()));
    expect(out.page.list_path).toBe("data[1]");
    expect(out.data[0]).toEqual({ universe: [{ name: "BTC" }] });
    const observations = Object.fromEntries(Array.from({ length: 9000 }, (_, i) => [String(i), [1 + i]]));
    const sdmx = { ok: true, data: { dataSets: [{ series: { "0:0": { observations } } }] } };
    out = parse(render(sdmx, { max_chars: 20_000 }, r()));
    expect(out.page.list_path).toContain("observations");
    expect(out.page.next_offset).toBeGreaterThan(0);
  });

  it("pages text by lines and respects the escaped limit", () => {
    const csv = "date,value\n" + Array.from({ length: 5000 }, (_, i) => `2026-01-${String(i).padStart(5, "0")},"${i}"`).join("\n");
    const out = parse(render({ ok: true, data: csv }, { max_chars: 10_000 }, r()));
    expect(out.data.startsWith("date,value\n")).toBe(true);
    expect(out.page.next_offset).toBeGreaterThan(0);
    const out2 = parse(render({ ok: true, data: csv }, { max_chars: 10_000, offset: out.page.next_offset }, r()));
    expect(out2.data.startsWith("date,value\n")).toBe(true);
    expect(out2.page.offset).toBe(out.page.next_offset);
    const quoted = '"'.repeat(50_000); // each char doubles when escaped
    expect(render({ ok: true, data: quoted }, { max_chars: 10_000 }, r()).length).toBeLessThanOrEqual(10_000);
  });

  it("returns small envelopes whole and falls back to text when nothing is pageable", () => {
    expect(parse(render({ ok: true, data: { a: 1 } }, {}, r()))).toEqual({ ok: true, data: { a: 1 } });
    const big = { ok: true, data: { blob: "q".repeat(10_000) } };
    const out = parse(render(big, { max_chars: 2_000 }, r()));
    expect(out.truncated.data_is_partial_text).toBe(true);
  });

  it("shows an oversized single item as partial text", () => {
    const env = { ok: true, data: [{ a: "w".repeat(5000) }, { a: 1 }, { a: 2 }, { a: 3 }] };
    const text = render(env, { max_chars: 2_000 }, r());
    expect(text.length).toBeLessThanOrEqual(2_000);
    expect(parse(text).truncated.hint).toContain("exceeds max_chars");
  });

  it("redacts after paging", () => {
    const red = new Redactor();
    red.register("fakeBinanceKey1234567890abcdef");
    const out = render(
      { ok: true, data: Array.from({ length: 50 }, (_, i) => ({ i, k: "fakeBinanceKey1234567890abcdef" })) },
      { max_chars: 2000, fmt: "json" },
      red,
    );
    expect(out).not.toContain("fakeBinanceKey");
    expect(parse(out).page.next_offset).toBeGreaterThan(0);
  });

  describe("a key straddling a cut never appears partially", () => {
    const KEY = "QZXstraddleKey123456789";
    const DUMMY = "z".repeat(KEY.length);
    const red = (): Redactor => { const x = new Redactor(); x.register(KEY); return x; };
    // Find where an unredacted text of the same shape is cut, then put the key across that point.
    const cutOf = (data: unknown): number => parse(render({ ok: true, data }, { max_chars: 2000 }, new Redactor())).truncated.chars_returned;

    it("plain text", () => {
      const text = (k: string, at: number) => "x".repeat(at) + k + "y".repeat(3000);
      const at = cutOf(text(DUMMY, 1000)) - 10;
      const out = render({ ok: true, data: text(KEY, at) }, { max_chars: 2000 }, red());
      expect(out).not.toContain("QZX");
    });

    it("JSON without a list, shown as text", () => {
      const obj = (k: string, at: number) => ({ pad: "x".repeat(at - 15), k, more: "y".repeat(3000) });   // key starts at text index `at`
      const at = cutOf(obj(DUMMY, 1000)) - 10;
      const out = render({ ok: true, data: obj(KEY, at) }, { max_chars: 2000 }, red());
      expect(out).not.toContain("QZX");
    });

    it("one item bigger than the budget", () => {
      const item = (k: string, at: number) => ({ pad: "x".repeat(at - 15), k, more: "y".repeat(3000) });
      const list = (k: string, at: number) => [item(k, at), item(k, at), item(k, at), item(k, at)];
      const at = cutOf(list(DUMMY, 1000)) - 10;
      const out = render({ ok: true, data: list(KEY, at) }, { max_chars: 2000 }, red());
      expect(out).not.toContain("QZX");
    });
  });
});

describe("render: dotted fields and fields no row has", () => {
  const rows = [
    { ts: "t1", tool: "get", result: { ok: true, phases: { provider: 120 } } },
    { ts: "t2", tool: "browser", result: { ok: false } },
  ];
  it("a dotted field reaches into nested records and keeps its path as the key", () => {
    const out = parse(render({ ok: true, data: rows }, { fields: ["ts", "result.phases"], fmt: "json" }, r()));
    expect(out.data).toEqual([{ ts: "t1", "result.phases": { provider: 120 } }, { ts: "t2" }]);
    expect(out.page.missing_fields).toBeUndefined();
  });
  it("a condition on a name no row has says so, and where the name does stand, instead of a bare empty answer", () => {
    const rows = [{ tool: "a", result: { ok: true } }, { tool: "b", result: { ok: false, cause: "x" } }];
    const out = parse(render({ ok: true, data: rows }, { where: { cause: "x" } }, r()));
    expect(out.data).toEqual([]);
    expect(out.page).toMatchObject({ missing_where: ["cause"], use_instead: { cause: "result.cause" } });
    const f = parse(render({ ok: true, data: rows }, { fields: ["tool", "cause", "nope"] }, r()));
    expect(f.page).toMatchObject({ missing_fields: ["cause", "nope"], use_instead: { cause: "result.cause" } });
    expect(narrow({ ok: true, data: rows }, undefined, { cause: "x" }).narrowed).toMatchObject({ returned: 0, missing_where: ["cause"], use_instead: { cause: "result.cause" } });
    const right = parse(render({ ok: true, data: rows }, { where: { "result.cause": "zzz" } }, r()));
    expect(right.page.missing_where).toBeUndefined();
  });
  it("fields that leave out the rows' date say which column has it", () => {
    const data = [{ period_end: "2026-07-31", revenue: 1 }, { period_end: "2026-10-31", revenue: 2 }];
    expect(narrow({ ok: true, data }, ["revenue"], undefined).narrowed).toMatchObject({ date_left_out: expect.stringMatching(/^period_end: add it to fields/) });
    expect(narrow({ ok: true, data }, ["period_end", "revenue"], undefined).narrowed).not.toHaveProperty("date_left_out");
    // Rows of one moment are not told apart by it.
    expect(narrow({ ok: true, data: data.map((r) => ({ ...r, period_end: "x" })) }, ["revenue"], undefined).narrowed).not.toHaveProperty("date_left_out");
  });

  it("a field no row has is named in missing_fields, in render and narrow, and on one record", () => {
    const out = parse(render({ ok: true, data: rows }, { fields: ["ts", "result.phase"], fmt: "json" }, r()));
    expect(out.page.missing_fields).toEqual(["result.phase"]);
    expect(narrow({ ok: true, data: rows }, ["tool", "nope"], undefined).narrowed).toMatchObject({ missing_fields: ["nope"] });
    const one = parse(render({ ok: true, data: { id: "x", state: { up: true } } }, { fields: ["id", "state.up", "nope"], fmt: "json" }, r()));
    expect(one.data).toEqual({ id: "x", "state.up": true });
    expect(one.page.missing_fields).toEqual(["nope"]);
  });

  it("a field that names a whole part of one record keeps the lists inside it, also when only its last word is given", () => {
    const law = { ok: true, data: { law: { intro: "x".repeat(50), articles: [{ no: "1", text: "a".repeat(90) }, { no: "2", text: "b".repeat(90) }], closing: { units: [{ date: "2026", text: "in force for 4 years" }, { date: "2025", text: "c" }] } } } };
    for (const field of ["law.closing", "closing"]) {
      const out = parse(render(law, { fields: [field], fmt: "json" }, r()));
      expect(out.data).toEqual({ "law.closing": law.data.law.closing });
      expect(out.page).toMatchObject({ fields: ["law.closing"], record: true });
      expect(narrow(law, [field], undefined)).toMatchObject({ data: { "law.closing": law.data.law.closing }, narrowed: { fields: ["law.closing"], record: true } });
    }
    // A field of the rows still means the rows.
    expect(parse(render(law, { fields: ["no"], fmt: "json" }, r())).data.law.articles).toEqual([{ no: "1" }, { no: "2" }]);
  });
});

describe("where: a filter that matches nothing, and conditions it does not know", () => {
  const rows = [{ tab: 1, url: "https://a.example/x" }, { tab: 2, url: "file:///C:/r.pdf" }];
  it("fields the rows have are not called missing when where leaves no row", () => {
    const out = parse(render({ ok: true, data: rows }, { fields: ["url"], where: { url: "~nothing" }, fmt: "json" }, r()));
    expect(out.data).toEqual([]);
    expect(out.page.missing_fields).toBeUndefined();
    const n = narrow({ ok: true, data: rows }, ["url", "nope"], { url: "~nothing" });
    expect(n.narrowed).toMatchObject({ returned: 0, missing_fields: ["nope"] });
  });
  it("a dotted where key reaches into nested records, as fields does", () => {
    const recs = [{ tool: "get", session: { client: "scope-test (personal)" } }, { tool: "find", session: { client: "Claude" } }];
    const out = parse(render({ ok: true, data: recs }, { where: { "session.client": "~scope-test" }, fields: ["tool"], fmt: "json" }, r()));
    expect(out.data).toEqual([{ tool: "get" }]);
    expect(narrow({ ok: true, data: recs }, ["tool"], { "session.client": "claude" }).data).toEqual([{ tool: "find" }]);
  });
  it("whereProblem names a condition given as an object, and passes values, lists and ~substrings", () => {
    expect(whereProblem({ url: "~pdf", tab: [1, 2], ok: true, none: null })).toBeUndefined();
    expect(whereProblem(undefined)).toBeUndefined();
    expect(whereProblem({ url: { startsWith: "pdf" } })).toContain('"~pdf"');
    expect(whereProblem({ tab: [{ gt: 1 }] })).toContain("tab");
    expect(whereProblem(["url"] as never)).toContain("object");
  });
});

describe("render: an empty page never exceeds the cap", () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ i, name: `n${i}` }));
  const env = { ok: true, data: { rows, note: "y".repeat(400_000), more: Array.from({ length: 5 }, () => "z".repeat(1_000)) } };

  it("offset past the end", () => {
    for (const max_chars of [HARD_MAX_CHARS, 2_000]) {
      const out = render(env, { offset: 100, max_chars }, r());
      expect(out.length).toBeLessThanOrEqual(max_chars);
      expect(parse(out).ok).toBe(true);
    }
  });

  it("a where filter that matches nothing", () => {
    const out = render(env, { where: { name: "nope" }, max_chars: HARD_MAX_CHARS }, r());
    expect(out.length).toBeLessThanOrEqual(HARD_MAX_CHARS);
    expect(parse(out).truncated).toBeDefined();
  });
});

describe("render: character paging (paging: \"chars\")", () => {
  const env = (data: string, extra: Record<string, unknown> = {}) => ({ ok: true, source: "web", notes: [] as string[], paging: "chars", data, ...extra });

  it("cuts at a paragraph break found after 60% of the prefix, and the next call continues exactly", () => {
    const text = "a".repeat(7000) + "\n\n" + "b".repeat(2998);
    expect(text.length).toBe(10_000);
    const first = render(env(text), { max_chars: 9000 }, r());
    expect(first.length).toBeLessThanOrEqual(9000);
    const one = parse(first);
    expect(one.paging).toBeUndefined();   // the marker never reaches the output
    expect(one.data).toBe("a".repeat(7000) + "\n\n");
    expect(one.page).toMatchObject({ offset: 0, next_offset: 7002, total_chars: 10_000 });
    expect(Object.keys(one).indexOf("page")).toBeLessThan(Object.keys(one).indexOf("data"));   // page before the long text
    const two = parse(render(env(text), { max_chars: 9000, offset: one.page.next_offset }, r()));
    expect(two.data).toBe("b".repeat(2998));
    expect(two.page).toEqual({ offset: 7002, total_chars: 10_000 });
    expect(one.data + two.data).toBe(text);
  });

  it("a text with no breaks is cut at the limit; the pages join up to the whole text", () => {
    const text = Array.from({ length: 30_000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
    let offset = 0;
    let joined = "";
    let calls = 0;
    for (;;) {
      const out = render(env(text), { max_chars: 12_000, offset }, r());
      expect(out.length).toBeLessThanOrEqual(12_000);
      const p = parse(out);
      if (p.page.next_offset !== undefined) expect(out.length).toBeGreaterThan(12_000 - 5);   // filled up to the limit
      joined += p.data;
      calls++;
      if (p.page.next_offset === undefined) break;
      expect(p.page.next_offset).toBe(offset + p.data.length);
      offset = p.page.next_offset;
    }
    expect(joined).toBe(text);
    expect(calls).toBe(3);
  });

  it("a break before 60% of the prefix is not used", () => {
    const text = "a".repeat(1000) + "\n\n" + "b".repeat(9000);
    const p = parse(render(env(text), { max_chars: 9000 }, r()));
    expect(p.data.length).toBeGreaterThan(8000);
    expect(p.page.next_offset).toBe(p.data.length);
  });

  it("a short text fits whole and still reports total_chars; no line paging, no header repeated", () => {
    const text = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
    const p = parse(render(env(text), {}, r()));
    expect(p.data).toBe(text);
    expect(p.page).toEqual({ offset: 0, total_chars: text.length });
  });

  it("an offset past the end returns the last part with a note", () => {
    const text = "x".repeat(4000) + "\n\n" + "y".repeat(16_000);
    const out = render(env(text, { notes: ["earlier note"] }), { max_chars: 12_000, offset: 50_000 }, r());
    expect(out.length).toBeLessThanOrEqual(12_000);
    const p = parse(out);
    expect(p.notes).toEqual(["earlier note", "offset is past the end (20,002 characters); showing the last part"]);
    expect(text.endsWith(p.data)).toBe(true);
    expect(p.data.length).toBeGreaterThan(11_000);
    expect(p.page).toEqual({ offset: 20_002 - p.data.length, total_chars: 20_002 });
  });

  it("an empty text: offset 0 is a plain empty page, an offset above 0 gets the past-end note", () => {
    expect(parse(render(env(""), {}, r()))).toMatchObject({ data: "", notes: [], page: { offset: 0, total_chars: 0 } });
    const p = parse(render(env(""), { offset: 5 }, r()));
    expect(p).toMatchObject({ data: "", page: { offset: 0, total_chars: 0 } });
    expect(p.notes).toEqual(["offset is past the end (0 characters); showing the last part"]);
  });

  it("never splits a surrogate pair, and masks keys before cutting", () => {
    const red = new Redactor();
    red.register("QZXpagingKey123456789");
    const text = "😀".repeat(6000) + " QZXpagingKey123456789";
    let offset = 0;
    let joined = "";
    for (;;) {
      const p = parse(render(env(text), { max_chars: 9000, offset }, red));
      expect(p.data).not.toMatch(/^[\udc00-\udfff]|[\ud800-\udbff]$/);
      joined += p.data;
      if (p.page.next_offset === undefined) break;
      offset = p.page.next_offset;
    }
    expect(joined.startsWith("😀".repeat(6000))).toBe(true);
    expect(joined).not.toContain("QZX");
  });

  it("data that is not a string is rendered as usual, without the marker", () => {
    const p = parse(render({ ok: true, paging: "chars", data: { saved: "x.md", chars: 5 } }, {}, r()));
    expect(p).toEqual({ ok: true, data: { saved: "x.md", chars: 5 } });
  });
});

describe("tabled (a batch item's rows)", () => {
  const env = (rows: unknown[]) => ({ ok: true, endpoint: "GET https://a.test/x", data: { list: rows, status: "000" } }) as never;
  const row = (i: number, more: object = {}) => ({ account_name: `n${i}`, this_term_amount: i, currency: "KRW", ...more });

  it("names each key once when nothing is lost, and says what null means where a row lacks a key", () => {
    const same = tabled(env([row(1), row(2), row(3), row(4)]));
    expect(same).toMatchObject({ data: { status: "000", list: { columns: ["account_name", "this_term_amount", "currency"], rows: [["n1", 1, "KRW"], ["n2", 2, "KRW"], ["n3", 3, "KRW"], ["n4", 4, "KRW"]] } }, format: "table (data['list'] is {columns, rows})" });
    const mixed = tabled(env([row(1), row(2, { add: 5 }), row(3), row(4)]));
    expect((mixed.data as { list: { rows: unknown[] } }).list.rows[0]).toEqual(["n1", 1, "KRW", null]);
    expect(mixed.format).toContain("null: the row has no such key");
  });

  it("leaves rows as they are when null would be ambiguous, when there are few, or when the answer is Sonbal's own", () => {
    for (const e of [env([row(1), row(2, { add: null }), row(3), row(4)]), env([row(1), row(2)]), { ok: true, data: [row(1), row(2), row(3)] } as never]) expect(tabled(e)).toBe(e);
  });
});

describe("a where that leaves nothing", () => {
  const data = [{ name: "월별 아파트 거래량" }, { name: "매매지수" }];
  it("says when rows contain the words, and how to ask for that", () => {
    const said = (where: Record<string, unknown>) => (narrow({ ok: true, data }, undefined, where).narrowed as { where_hint?: string }).where_hint;
    expect(said({ name: "거래량" })).toBe('no row equals that, 1 contain it: use where: {"name":"~거래량"}');
    expect(said({ name: "없는 말" })).toBeUndefined();
    expect(said({ name: "매매지수" })).toBeUndefined();
    expect(parse(render({ ok: true, data }, { where: { name: "거래량" } }, r())).page.where_hint).toContain("~거래량");
  });
});

it("fields that name another list's rows mean that list, not the largest one", () => {
  const data = { sizes: [{ spoken_size: "전용 84㎡", pyeong: [11] }], pyeongs: Array.from({ length: 30 }, (_, i) => ({ number: i, name: `${i}A` })) };
  expect(narrow({ ok: true, data }, ["spoken_size"], undefined).data).toMatchObject({ sizes: [{ spoken_size: "전용 84㎡" }], pyeongs: data.pyeongs });
  expect(narrow({ ok: true, data }, ["number"], undefined).data).toMatchObject({ sizes: data.sizes, pyeongs: data.pyeongs.map(({ number }) => ({ number })) });
});

describe("a row too big for one answer", () => {
  const big = { id: 2, copies: "w".repeat(5000), more: "z".repeat(900) }, row = (id: number) => ({ id, copies: "a", more: "b" });
  const at = (rows: unknown[], offset: number, fmt: "json" | "auto" = "json") => parse(render({ ok: true, data: { total: 9, rows } }, { max_chars: 2000, fmt, offset }, r()));
  it("is not counted as returned, and reading on never passes it by without a word", () => {
    const rows = [row(1), big, row(3), row(4)];
    const first = at(rows, 0);
    expect([first.data.rows, first.page.returned, first.page.next_offset]).toEqual([[row(1)], 1, 1]);
    for (const fmt of ["json", "auto"] as const) {
      const o = at(rows, 1, fmt);
      expect(o.truncated.data_is_partial_text).toBe(true);
      expect(o.page).toMatchObject({ offset: 1, returned: 0, total: 4, item_too_large: { offset: 1, largest_fields: { copies: 5002, more: 902 }, offset_after: 2 } });
      expect(o.page).not.toHaveProperty("next_offset"); expect(o.page).not.toHaveProperty("last_row");
      expect(o.page.hint).toContain("offset=2");
    }
    expect(at(rows, 2)).toMatchObject({ data: { rows: [row(3), row(4)] }, page: { returned: 2 } });
    expect(at([row(1), row(3), row(4), big], 3).page.item_too_large).not.toHaveProperty("offset_after");
  });
  it("fields brings it whole", () => {
    const o = parse(render({ ok: true, data: { rows: [big, row(3), row(4)] } }, { max_chars: 2000, fields: ["id", "more"] }, r()));
    expect(o.page.returned).toBe(3);
  });
});
it("a filter or an order on 3 of 951 rows says so when the answer gives a bare total beside them", () => {
  const rows = [{ p: 3 }, { p: 1 }, { p: 2 }], view = { where: { order_by: "p asc 1" } };
  expect(parse(render({ ok: true, data: { total: 951, rows } }, view, r())).page.where_note).toMatch(/3 rows of this one call only.*948/);
  expect(parse(render({ ok: true, data: { total: 3, rows } }, view, r())).page.where_note).toBeUndefined();
  expect(parse(render({ ok: true, data: { sum: { total: 951 }, rows } }, view, r())).page.where_note).toBeUndefined();   // another total
});
it("one or two rows are paged by the row, not by a long list inside the first", () => {
  const copies = Array.from({ length: 40 }, (_, i) => ({ office: `office ${i}`, price: i, text: "t".repeat(30) }));
  for (const n of [1, 2]) {
    const rows = Array.from({ length: n }, (_, i) => ({ id: i, info: { list: copies } }));
    const o = parse(render({ ok: true, data: { total: 55, rows } }, { fmt: "json", max_chars: 100_000, offset: 0, fields: undefined }, r()));
    expect(o.page).toMatchObject({ list_path: "data['rows']", returned: n, total: n });
    expect(o.data.rows).toHaveLength(n);
  }
  const wrapped = parse(render({ ok: true, data: [{ info: "x" }, { series: copies }] }, { fmt: "json", max_chars: 3000 }, r()));
  expect(wrapped.page.list_path).toBe("data[1]['series']");
});

it("an answer whose surroundings leave no room for a row is shown from its start", () => {
  const data = { sizes: [{ spoken_size: "전용 84㎡" }], about: "x".repeat(6000), buildings: Array.from({ length: 80 }, (_, i) => ({ number: i, name: `dong ${i}`, at: "y".repeat(80) })) };
  const o = parse(render({ ok: true, data }, { max_chars: 3000 }, r()));
  expect(o.data.startsWith('{"sizes":[{"spoken_size":"전용 84㎡"')).toBe(true);
  expect(o.truncated).toMatchObject({ data_is_partial_text: true });
});

it("fields pick the rows, not a dictionary of the same column names beside them", () => {
  const cols = Array.from({ length: 40 }, (_, i) => `col_${i}`);
  const row = (v: string) => Object.fromEntries(cols.map((c) => [c, v]));
  const data = { data: [row("a"), row("b")], meta: { labels: Object.fromEntries(cols.map((c) => [c, `The long name of ${c} as the provider says it`])) } };
  const n = narrow({ ok: true, data }, ["col_1", "col_2"], undefined);
  expect(n.narrowed).toMatchObject({ list_path: "data['data']", returned: 2 });
  expect((n.data as typeof data).data).toEqual([{ col_1: "a", col_2: "a" }, { col_1: "b", col_2: "b" }]);
});

it("a long list of a provider's says the sum, mean, lowest and highest of its number columns, of all rows that matched", () => {
  const rows = Array.from({ length: 900 }, (_, i) => ({ dealDate: `2026-10-${String(1 + (i % 28)).padStart(2, "0")}`, deposit: `${1 + i},000`, kind: i % 2 === 0 ? "jeonse" : "rent" }));
  const env = { ok: true, endpoint: "GET https://x", data: rows };
  const o = parse(render(env, { max_chars: 3000, where: { kind: "jeonse" } }, r()));
  expect(o.page.next_offset).toBeGreaterThan(0);
  expect(o.page.numbers).toEqual({ of: "all 450 rows", deposit: { count: 450, sum: 202_500_000, mean: 450_000, median: 450_000, min: 1000, min_at: "2026-10-01", max: 899_000, max_at: "2026-10-03" } });
  // Only with the first part, not for a short list, and not for Sonbal's own lists.
  expect(parse(render(env, { max_chars: 3000, offset: 20 }, r())).page.numbers).toBeUndefined();
  expect(parse(render({ ...env, data: rows.slice(0, 10) }, {}, r())).page?.numbers).toBeUndefined();
  expect(parse(render({ ok: true, data: rows }, { max_chars: 3000 }, r())).page.numbers).toBeUndefined();
});

it("the sums never take the room of the rows: a small answer still holds some of them", () => {
  const cols = Array.from({ length: 12 }, (_, i) => `NUMBER_COLUMN_${i}`);
  const rows = Array.from({ length: 900 }, (_, i) => ({ name: `company ${i}`, ...Object.fromEntries(cols.map((c, k) => [c, String(1000 * k + i)])) }));
  const env = { ok: true, source: "A provider with a name", endpoint: "GET https://api.example.test/some/path/of/it", data: rows };
  for (const max_chars of [2000, 2600, 4000]) {
    const text = render(env, { max_chars }, r()), o = parse(text);
    expect(text.length).toBeLessThanOrEqual(max_chars);
    expect(typeof o.data, `max_chars ${max_chars}`).toBe("object");
    expect(o.page.returned).toBeGreaterThan(0);
  }
  const whole = parse(render(env, { max_chars: 20_000 }, r()));
  expect(Object.keys(whole.page.numbers)).toHaveLength(7);
  expect(parse(render(env, { max_chars: 4000 }, r())).page.top_rows).toContain("NUMBER_COLUMN_5");
});

describe("the end of a cut list", () => {
  it("is told with the first part, with how many rows are here", () => {
    const data = Array.from({ length: 400 }, (_, i) => ({ TIME: `d${i}`, DATA_VALUE: String(i), note: "x".repeat(20) }));
    const first = parse(render({ ok: true, data }, { max_chars: 3000 }, r()));
    expect(first.page.next_offset).toBeGreaterThan(0);
    expect(first.page.last_row).toMatchObject({ TIME: "d399" });
    expect(first.page.hint).toContain(`Rows 1 to ${first.page.returned} of 400`);
    const csv = ["TIME_PERIOD,OBS_VALUE", ...Array.from({ length: 400 }, (_, i) => `2026-01-02,${i}`)].join("\n");
    const text = parse(render({ ok: true, endpoint: "GET https://x.test/", data: csv }, { max_chars: 2000 }, r()));
    expect(text.page).toMatchObject({ numbers: { of: "all 400 rows", OBS_VALUE: { count: 400, mean: 199.5 } }, last_row: { OBS_VALUE: "399" } });
    expect(parse(render({ ok: true, data: data.slice(0, 3) }, { max_chars: 3000 }, r())).page?.last_row).toBeUndefined();
  });
});

it("a long list inside a row of another list is shown in part, not lost with an error (routes and their legs)", () => {
  const routes = Array.from({ length: 3 }, (_, r) => ({ totalTime: 100 + r, transfers: r, legs: Array.from({ length: r === 2 ? 40 : 2 }, (_, i) => ({ mode: "BUS", route: `route ${i}`, stops: "x".repeat(60) })) }));
  for (let max_chars = 1_000; max_chars <= 9_000; max_chars += 500) {
    const out = render({ ok: true, endpoint: "GET https://api.example/routes", data: { plan: { routes } } }, { max_chars }, new Redactor());
    expect(out.length, String(max_chars)).toBeLessThanOrEqual(max_chars + 1_500);
    expect(out, String(max_chars)).toContain("BUS");
  }
});

it("no shape of an answer makes showing it fail (random nested answers)", () => {
  let seed = 7;
  const rnd = (n: number): number => { seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff; return seed % n; };
  const make = (depth: number): unknown => {
    const kind = rnd(depth > 4 ? 3 : 7);
    if (kind < 2) return rnd(1_000);
    if (kind === 2) return "x".repeat(rnd(80));
    if (kind < 5) { const same = rnd(2) === 0, first = make(depth + 1); return Array.from({ length: rnd(7) }, () => (same ? structuredClone(first) : make(depth + 1))); }
    return Object.fromEntries(["a", "b", "c", "list", "row", "0"].slice(0, 1 + rnd(5)).map((k) => [k, make(depth + 1)]));
  };
  for (let i = 0; i < 1_500; i++) {
    const data = make(0);
    for (const view of [{ max_chars: 1_000 }, { max_chars: 1_000, offset: 1 }, { max_chars: 1_500, fields: ["a", "list"] }, { max_chars: 1_200, fmt: "table" as const }]) render({ ok: true, endpoint: "GET x", data }, view, new Redactor());
  }
});

it("fields given as text are names; an answer that cannot be shown as rows is shown as text, and said", () => {
  expect(JSON.parse(render({ ok: true, data: { a: 1, b: 2, c: 3 } }, { fields: "a, c" as never }, new Redactor())).data).toEqual({ a: 1, c: 3 });
  const broken = new Proxy({} as Record<string, unknown>, {});
  const failures: unknown[] = [];
  const out = JSON.parse(renderSafe({ ok: true, data: [{ a: 1 }], endpoint: "GET x" }, { where: new Proxy(broken, { ownKeys: () => { throw new Error("bad view"); } }) }, new Redactor(), undefined, (e) => failures.push(e)));
  expect(failures).toHaveLength(1);
  expect(out).toMatchObject({ ok: true, data: '[{"a":1}]' });
  expect(JSON.stringify(out.hints)).toContain("plain JSON text");
});

it("a field written with the way to its list is the field of the rows there; a dotted key of the rows, or of one record, stays", () => {
  const env = { ok: true, data: { data: { quotes: [{ timestamp: "2026-12-01", share: 58, in: { usd: 1 } }, { timestamp: "2026-12-02", share: 57, in: { usd: 2 } }] }, status: { credit: 1 } } };
  for (const fields of [["data.quotes.timestamp", "data.quotes.share"], ["quotes.timestamp", "quotes.share"], ["timestamp", "share"]]) {
    expect(narrow(env, fields, undefined).data, String(fields)).toMatchObject({ data: { quotes: [{ timestamp: "2026-12-01", share: 58 }, { timestamp: "2026-12-02", share: 57 }] } });
    expect(render(env, { fields }, r()), String(fields)).toContain("58");
  }
  expect(narrow(env, ["quotes.in.usd"], undefined).data).toMatchObject({ data: { quotes: [{ "in.usd": 1 }, { "in.usd": 2 }] } });
  expect(narrow({ ok: true, data: { data: { a: { b: 5 }, c: 1 } } }, ["data.a.b"], undefined).data).toEqual({ "data.a.b": 5 });
  expect(narrow(env, ["quotes.nothing"], undefined).narrowed).toMatchObject({ missing_fields: ["quotes.nothing"] });
});

it("a tool's own list path that the picked fields left out, or that the answer lacks, does not break the view", () => {
  const env = { ok: true, data: { count: 2, routes: [{ minutes: 5, legs: [{ by: "bus" }] }, { minutes: 7, legs: [] }] } };
  for (const [main, fields] of [[["routes"], ["count"]], [["routes", 0, "legs"], ["count"]], [["places"], ["count"]], [["places", 0, "legs"], ["minutes"]]] as Array<[Array<string | number>, string[]]>) {
    const e = JSON.parse(render(env, { fields }, r(), main));
    expect(e.data, `${main} ${fields}`).toBeDefined();
  }
  expect(JSON.parse(render(env, { fields: ["count"] }, r(), ["routes"])).data).toEqual({ count: 2 });
  expect(JSON.parse(render(env, { fields: ["minutes"] }, r(), ["routes"])).data.routes).toEqual([{ minutes: 5 }, { minutes: 7 }]);
  expect(JSON.parse(render({ ok: true, data: { count: 0 } }, { where: { minutes: "<9" } }, r(), ["routes"])).data).toEqual({ count: 0 });
});

it("a field written with the number of a row (chart.result.0.events) is understood, and one that stands nowhere is said", () => {
  const env = { ok: true, source: "s", data: { chart: { result: [{ meta: { price: 34.52 }, events: { dividends: { a: 1 } }, timestamp: Array.from({ length: 300 }, (_, i) => i) }], error: null } } } as never;
  for (const field of ["chart.result.0.events", "chart.result[0].events", "events"]) {
    const text = render(env, { fields: [field] }, new Redactor());
    expect(text, field).toContain("dividends"); expect(text, field).not.toContain("timestamp");
  }
  expect(render(env, { fields: ["chart.result.0.meta.price"] }, new Redactor())).toContain("34.52");
  expect(render(env, { fields: ["nosuch"] }, new Redactor())).toContain('"missing_fields":["nosuch"]');
  // What stands beside data is in the answer: it is not called missing.
  const beside = render({ ...(env as object), summary: { change_pct: 1 } } as never, { fields: ["events", "summary"] }, new Redactor());
  expect(beside).toContain("change_pct"); expect(beside).not.toContain("missing_fields");
});

it("lists side by side are cut alike: a day keeps its own weather on every page", () => {
  const n = 122, days = Array.from({ length: n }, (_, i) => new Date(Date.UTC(2026, 5, 1 + i)).toISOString().slice(0, 10));
  const whole = { latitude: 37.5, daily_units: { time: "iso8601" }, daily: { time: days, temperature_2m_max: days.map((_, i) => i + 0.5), weather: days.map((_, i) => `weather of day number ${i}`) } };
  const seen: string[] = [];
  let offset: number | undefined = 0, calls = 0;
  while (offset !== undefined && calls++ < 20) {
    const r = JSON.parse(render({ ok: true, data: whole, endpoint: "GET https://x.test/a", connector: "x" } as never, { max_chars: 4000, offset }, new Redactor()));
    const d = r.data.daily;
    expect([d.time.length, d.temperature_2m_max.length]).toEqual([d.weather.length, d.weather.length]);
    d.time.forEach((t: string, i: number) => { const k = days.indexOf(t); expect([d.temperature_2m_max[i], d.weather[i]]).toEqual([k + 0.5, `weather of day number ${k}`]); seen.push(t); });
    expect(r.page.cut_alike).toMatch(/time, temperature_2m_max: lists side by side/);
    offset = r.page.next_offset;
  }
  expect(seen).toEqual(days); expect(calls).toBeGreaterThan(1);
  // Yahoo's: times here, prices two objects further down. It came as a piece of JSON text.
  const chart = { chart: { result: [{ meta: { symbol: "AAPL" }, timestamp: days.map((_, i) => 1767364200 + i * 86400), indicators: { quote: [{ close: days.map((_, i) => 100.123456 + i), volume: days.map((_, i) => 1e7 + i) }], adjclose: [{ adjclose: days.map((_, i) => 99.123456 + i) }] } }] } };
  const y = JSON.parse(render({ ok: true, data: chart, endpoint: "GET https://x.test/a", connector: "x" } as never, { max_chars: 3000, offset: 30 }, new Redactor())).data.chart.result[0];
  expect(y.timestamp[0]).toBe(1767364200 + 30 * 86400); expect(y.indicators.quote[0].close[0]).toBe(130.123456); expect(y.indicators.adjclose[0].adjclose.length).toBe(y.timestamp.length);
  // All of it fits: nothing is touched.
  expect(JSON.parse(render({ ok: true, data: whole, endpoint: "GET https://x.test/a", connector: "x" } as never, { max_chars: 60000 }, new Redactor())).data).toEqual(whole);
});

it("a file of rows gets lists side by side as rows, a .json the answer as it came", () => {
  const data = { latitude: 1, daily: { time: ["2026-06-01", "2026-06-02"], high: [20, 21] } }, env = { ok: true, data, connector: "x" } as never;
  expect(rowsForSave(env, {} as never, undefined, true)).toEqual({ data: [{ time: "2026-06-01", high: 20 }, { time: "2026-06-02", high: 21 }], main: [] });
  expect(rowsForSave(env, {} as never).data).toEqual(data);
});

it("an order under another name is order_by, unless the rows have a column of that name", () => {
  const rows = [3, 1, 2, 5, 4].map((v) => ({ value: v })), got = (data: unknown, where: Record<string, unknown>) => JSON.parse(render({ ok: true, data, connector: "x" } as never, { max_chars: 4000, where, fmt: "json" } as never, new Redactor())).data;
  for (const where of [{ order: "-value", limit: 2 }, { order: "value desc", limit: "2" }, { $order: "value desc 2" }, { sort: "-value", top: 2 }, { orderBy: "value desc", limit: 2 }]) expect(got(rows, where), JSON.stringify(where)).toEqual([{ value: 5 }, { value: 4 }]);
  expect(got(rows, { sort: "value", value: ">2" })).toEqual([{ value: 3 }, { value: 4 }, { value: 5 }]);
  expect(got([{ order: "buy", value: 1 }, { order: "sell", value: 2 }], { order: "sell" })).toEqual([{ order: "sell", value: 2 }]);
});
