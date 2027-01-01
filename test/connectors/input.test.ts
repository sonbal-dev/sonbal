import { describe, expect, it } from "vitest";
import { providerNames, underNearName, toJsonSchema, underOwnNames, validateInput, inTheirCase, withoutRowCount, takenAs } from "../../src/connectors/input.js";

describe("input validation", () => {
  it("a text of another form is refused with what is wanted; separators in a date or a code are taken out", () => {
    const s = { country: { type: "string", pattern: "^[A-Za-z]{2}$", description: "ISO code, e.g. JP" }, date: { type: "string", pattern: "^\\d{8}$" } } as const;
    expect(validateInput(s, { country: "JP", date: "2026-12-22" })).toEqual({ ok: true, value: { country: "JP", date: "20261222" } });
    expect(validateInput(s, { country: "", date: 20261222 })).toEqual({ ok: true, value: { country: "", date: "20261222" } });
    expect(validateInput(s, { country: "일본" })).toEqual({ ok: false, errors: ['"country" has not the form it needs: "일본" (ISO code, e.g. JP)'] });
    expect(validateInput(s, { date: "22 Dec" })).toMatchObject({ ok: false });
  });
  it("a bare date is written with dashes where the field asks for them, and only there", () => {
    const f = (description: string) => ({ d: { type: "string", description } }) as const, as = (description: string, d: unknown) => { const r = validateInput(f(description), { d }); return r.ok ? r.value.d : r.errors; };
    expect(as("First day, YYYY-MM-DD", "20261230")).toBe("2026-12-30"); expect(as("First day, YYYY-MM-DD", "2026.12.30")).toBe("2026-12-30"); expect(as("YYYY-MM. Left out: the newest", "202612")).toBe("2026-12");
    expect(as("First month, YYYY-MM (or a day, YYYY-MM-DD)", "202612")).toBe("2026-12");
    expect([as("DEAL_YMD: YYYYMM, e.g. 202611", "2026-11"), as("First day, YYYYMMDD", "2026.12.30"), as("First day, YYYYMMDD", "20261230"), as("YYYYMM", "2026-13"), as("a code", "2026-11")]).toEqual(["202611", "20261230", "20261230", "2026-13", "2026-11"]);
    for (const [said, d] of [["First day, YYYY-MM-DD", "2026-12-30"], ["First day, YYYY-MM-DD", "202612"], ["YYYY-MM", "20261230"], ["YYYY-MM-DD (also YYYYMMDD)", "20261230"], ["YYYY-MM-DD", "20261340"], ["a code", "20261230"], ["YYYY-MM-DD or epoch ms", "1798588800000"]] as const) expect(as(said, d)).toBe(d);
  });
  it("a month in Korean words, and a month's first or last day where a month is wanted", () => {
    const as = (description: string, d: string, pattern?: string) => { const r = validateInput({ d: { type: "string", description, ...(pattern ? { pattern } : {}) } }, { d }); return r.ok ? r.value.d : "refused"; };
    expect(as("First month, YYYYMM", "2026년 11월", "^\\d{6}$")).toBe("202611"); expect(as("First month, YYYYMM", "2026-11-01", "^\\d{6}$")).toBe("202611"); expect(as("Last month, YYYYMM", "2026-11-30", "^\\d{6}$")).toBe("202611");
    expect(as("Last month, YYYYMM", "2026-11-15", "^\\d{6}$")).toBe("refused"); expect(as("YYYY-MM. Left out: now", "20240229")).toBe("2024-02"); expect(as("YYYY-MM. Left out: now", "2026년 3월")).toBe("2026-03");
    expect(as("First day, YYYY-MM-DD", "2026년 3월 5일")).toBe("2026-03-05"); expect(as("First day, YYYYMMDD", "2026년 3월 5일", "^\\d{8}$")).toBe("20260305"); expect(as("a name", "2026년 3월")).toBe("2026년 3월");
  });
  it("takes a price in Korean words in the unit the field names, and leaves one that is not plain", () => {
    const input = { price_max: { type: "integer", description: "매매가 at most, in 만원 as KB answers (50000 = 5억)" }, deposit_max: { type: "integer", description: "At most, in 원 (30억 = 3000000000)" }, gap_max: { type: "integer", description: "at most" }, size: { type: "integer", description: "How many, not 만원" } } as const;
    const as = (k: string, v: unknown) => (inTheirCase({ [k]: v }, input as never) as Record<string, unknown>)[k];
    expect(["10억", "3억 5천", "3억5,000만원", "3억 5000", "1.5억", "5천만", "5,000만 원"].map((v) => as("price_max", v))).toEqual([100000, 35000, 35000, 35000, 15000, 5000, 5000]);
    expect(["10억", "3억 5천만원"].map((v) => as("deposit_max", v))).toEqual([1_000_000_000, 350_000_000]);
    for (const [k, v] of [["price_max", "50000"], ["price_max", "5천"], ["price_max", "10억~12억"], ["price_max", 100000], ["gap_max", "1억"], ["size", "1억"]] as const) expect(as(k, v)).toBe(v);
    expect(takenAs({ price_max: "10억" }, { price_max: 100000 })).toContain('"10억" as 100000');
  });
  it("takes a size with its unit where a size people say is asked for, and not where the unit would be lost", () => {
    const input = { area: { type: "integer", description: "A size people say, its exclusive area" }, pyeong: { type: "array", items: { type: "integer" }, description: "Sizes people say (84 = 전용 84㎡)" }, area_min: { type: "number", description: "전용면적 ㎡, at least" } } as const;
    expect(validateInput(input as never, { area: "33평" })).toMatchObject({ ok: true, value: { area: 33 } });
    expect(validateInput(input as never, inTheirCase({ area: "전용 84.9㎡", pyeong: ["59㎡", "34평형"] }, input as never) as never)).toMatchObject({ ok: true, value: { area: 84, pyeong: [59, 34] } });
    for (const area of [84.96, "84.96"]) expect(validateInput(input as never, { area })).toMatchObject({ ok: true, value: { area: 84 } });
    expect(validateInput({ n: { type: "integer" } } as never, { n: 84.96 })).toMatchObject({ ok: false });
    expect(validateInput(input as never, { area_min: "100평" })).toMatchObject({ ok: false });
    expect(validateInput(input as never, { area: "33층" })).toMatchObject({ ok: false });
  });
  it("coerces, defaults and rejects input", () => {
    const s = { n: { type: "integer", required: true }, f: { type: "boolean", default: false }, m: { type: "string", enum: ["spot", "um"] } } as const;
    expect(validateInput(s, { n: "5", m: "um" })).toEqual({ ok: true, value: { n: 5, f: false, m: "um" } });
    expect(validateInput(s, { m: "x", z: 1 })).toMatchObject({ ok: false }); expect(toJsonSchema(s).required).toEqual(["n"]);
  });
  it("knows the provider's names for arguments: only a value that is the argument itself, no name twice or already taken", () => {
    const input = { start: { type: "string" }, end: { type: "string" }, id: { type: "string" }, sort: { type: "string" }, page: { type: "integer" } } as const;
    const names = providerNames(input, { observation_start: "{{start}}", observation_end: "{{end|upper}}", id: "{{id}}", range: "{{start}}-{{end}}", kind: "fixed", page: "{{sort}}", two: "{{start}}" },
      { a: { deep: "{{id}}" }, two: "{{end}}" });
    expect(names).toEqual({ observation_start: "start", observation_end: "end", deep: "id" });
    expect(underOwnNames({ observation_start: "2026", id: "x" }, names, input)).toEqual({ start: "2026", id: "x" });
    expect(underOwnNames({ observation_start: "2026", start: "2025" }, names, input)).toEqual({ observation_start: "2026", start: "2025" });
    expect(underOwnNames("text", names, input)).toBe("text");
  });
  it("accepts any of several listed types", () => {
    const s = { body: { type: ["object", "string"] } } as const;
    expect(validateInput(s, { body: { a: 1 } })).toMatchObject({ ok: true }); expect(validateInput(s, { body: "x" })).toMatchObject({ ok: true });
    expect(validateInput(s, { body: 3 })).toMatchObject({ ok: false }); expect(toJsonSchema(s).properties.body).toMatchObject({ type: ["object", "string"] });
  });
  it("handles missing schema, non-object args and bad values", () => {
    expect(validateInput(undefined, undefined)).toEqual({ ok: true, value: {} });
    expect(validateInput(undefined, { a: 1 })).toMatchObject({ ok: false });
    expect(validateInput({}, "x")).toMatchObject({ ok: false });
    const s = { n: { type: "number" }, b: { type: "boolean" }, l: { type: "array" } } as const;
    expect(validateInput(s, { n: "1.5", b: "true", l: [1] })).toEqual({ ok: true, value: { n: 1.5, b: true, l: [1] } });
    expect(validateInput(s, { n: "abc" })).toMatchObject({ ok: false }); expect(validateInput(s, { l: "x" })).toMatchObject({ ok: false });
    expect(validateInput({ a: { type: "string", required: true } }, {})).toMatchObject({ ok: false });
    expect(toJsonSchema(undefined)).toEqual({ type: "object", properties: {} });
  });
  it("does not treat inherited properties as declared arguments", () => {
    expect(validateInput({ a: { type: "string" } }, { constructor: "x" })).toMatchObject({ ok: false });
    expect(validateInput({ toString: { type: "string", required: true } } as const, {})).toMatchObject({ ok: false });
  });
  it("emits items for every array schema and checks declared item types", () => {
    const s = { l: { type: "array" }, tags: { type: "array", items: { type: "string" } }, body: { type: ["object", "array"] },
      pick: { type: "array", items: { type: "string", enum: ["a", "b"] } }, n: { type: "number" } } as const;
    const p = toJsonSchema(s).properties as Record<string, Record<string, unknown>>;
    expect(p.l!.items).toEqual({}); expect(p.tags!.items).toEqual({ type: "string" }); expect(p.body!.items).toEqual({});
    expect(p.pick!.items).toEqual({ type: "string", enum: ["a", "b"] }); expect(p.n).not.toHaveProperty("items");
    expect(validateInput(s, { tags: ["x", "y"], pick: ["a"] })).toMatchObject({ ok: true });
    const bad = validateInput(s, { tags: ["x", 2] }); expect(bad).toMatchObject({ ok: false });
    expect((bad as { errors: string[] }).errors[0]).toMatch(/items must be string \(item 1/);
    expect(validateInput(s, { pick: ["c"] })).toMatchObject({ ok: false });
  });
  it("a wrong name gets the names there are, and a wrong type of a choice gets the choices", () => {
    const s = { connector: { type: "string", required: true }, mode: { type: "string", enum: ["a", "b"] } } as const;
    expect(validateInput(s, { id: "x" })).toEqual({ ok: false, errors: ['unknown argument "id"', 'missing required argument "connector"', "the arguments are connector, mode"] });
    expect(validateInput(s, { connector: "x", mode: true })).toEqual({ ok: false, errors: ['"mode" must be one of "a", "b"'] });
    expect(validateInput({}, { x: 1 })).toEqual({ ok: false, errors: ['unknown argument "x"', "it takes no arguments"] });
    // A column of the answer given as an argument: the tool that can narrow rows says how.
    expect(validateInput({ year: { type: "string" }, where: { type: "object" } }, { fs_div: "CFS" })).toEqual({ ok: false, errors: ['unknown argument "fs_div"', "the arguments are year, where", 'if fs_div is a column of the answer, keep the rows you want with where: {"fs_div":"CFS"}'] });
  });
  it("true and false for a choice with a word for off are its words; without a word for on, true is the default", () => {
    const s = { render: { type: "string", enum: ["auto", "always", "never"] }, links: { type: "string", enum: ["short", "none", "full"] } } as const;
    expect(validateInput(s, { render: true, links: true })).toEqual({ ok: true, value: { render: "always" } });
    expect(validateInput(s, { render: "false", links: false })).toEqual({ ok: true, value: { render: "never", links: "none" } });
  });
  it("a missing argument is named with what it is", () => {
    const s = { api: { type: "string", required: true, description: "The dataset's id" }, q: { type: "string", required: true, description: "x".repeat(300) } } as const;
    const r = validateInput(s, {});
    expect(r).toMatchObject({ ok: false, errors: ['missing required argument "api" (The dataset\'s id)', expect.stringMatching(/^missing required argument "q" \(x{157}\.\.\.\)$/)] });
  });
  it("a date sent as a number is its text; a code never", () => {
    const s = { year: { type: "string" }, start: { type: "string" }, month: { type: "string" }, code: { type: "string" } } as const;
    expect(validateInput(s, { year: 2027, start: 20270131 })).toEqual({ ok: true, value: { year: "2027", start: "20270131" } });
    for (const bad of [{ month: 1 }, { code: 2027 }, { start: 5930 }, { year: 2027.5 }]) expect(validateInput(s, bad), JSON.stringify(bad)).toMatchObject({ ok: false });
  });
  it("a number where only text is taken is refused, saying how to send it (it could have lost leading zeros)", () => {
    expect(validateInput({ code: { type: "string" } }, { code: 2027 })).toEqual({ ok: false, errors: ['"code" must be string (in quotes, with any leading zeros: "2027")'] });
  });
  it("a name that is almost the missing one is taken as it, and nothing else is", () => {
    const s = { series_id: { type: "string", required: true }, limit: { type: "integer" } } as const;
    expect(underNearName({ series: "A", limit: 1 }, s)).toEqual({ series_id: "A", limit: 1 });
    expect(underNearName({ symbols: "A" }, { symbol: { type: "string", required: true } })).toEqual({ symbol: "A" });
    expect(underNearName({ code: "005930" }, { symbol: { type: "string", required: true } })).toEqual({ symbol: "005930" });
    expect(underNearName({ query: "GOLD" }, { name: { type: "string", required: true } })).toEqual({ name: "GOLD" });
    // KB's tools take area and region, Naver's pyeong and near, for the same thing.
    const trades = { complex: { type: "integer" as const, required: true }, pyeong: { type: "integer" as const, required: true } }, listings = { near: { type: "string" as const }, size: { type: "integer" as const }, pyeong: { type: "array" as const } };
    expect(underNearName({ complex: 1, area: 84 }, trades)).toEqual({ complex: 1, pyeong: 84 }); expect(underNearName({ complex: 1, size: 84 }, trades)).toEqual({ complex: 1, pyeong: 84 });
    expect(underNearName({ complex: 1, size: 5 }, trades)).toEqual({ complex: 1, size: 5 }); expect(underNearName({ complex: 1, size: 5, days: 3 }, trades)).toEqual({ complex: 1, size: 5, days: 3 });   // five rows, no type no. 5
    expect(underNearName({ complex: 1, pyeong: 84, size: 20 }, trades)).toEqual({ complex: 1, pyeong: 84, size: 20 });
    expect(underNearName({ region: "마포구", size: 20 }, listings)).toEqual({ near: "마포구", size: 20 }); expect(underNearName({ near: "마포구" }, { region: { type: "string", required: true } })).toEqual({ region: "마포구" });
    expect(underNearName({ complex: 1, ho: "401" }, { complex: trades.complex, home: { type: "string" } })).toEqual({ complex: 1, home: "401" });
    for (const same of [{ series: "A", foo: 1 }, { title: "A" }, { series_title: "A" }, { series: "A", series_id: "B" }]) expect(underNearName(same, s)).toEqual(same);
    // The usual names of a period's start and end and of a number of rows, also for optional arguments.
    const span = { endpoint: { type: "string", required: true }, start: { type: "string" }, end: { type: "string" }, rows: { type: "integer" } } as const;
    expect(underNearName({ dataset: "v2/x", startDate: "2026-01-01", to: "2026-02-01", page_size: 2 }, span)).toEqual({ endpoint: "v2/x", start: "2026-01-01", end: "2026-02-01", rows: 2 });
    for (const same of [{ endpoint: "a", from: "1", since: "2" }, { endpoint: "a", start: "1", from: "2" }]) expect(underNearName(same, span)).toEqual(same);
    expect(underNearName({ dataflow: "EXR", start: "2026" }, { flow: { type: "string", required: true }, start: { type: "string" } })).toEqual({ flow: "EXR", start: "2026" });
    // An optional argument under its plural or another word for it, when only one can be meant.
    const funding = { base: { type: "string", default: "BTC" } } as const, blog = { query: { type: "string", required: true }, type: { type: "string", enum: ["web", "blog"] } } as const;
    expect(underNearName({ symbol: "ETH" }, funding)).toEqual({ base: "ETH" });
    expect(underNearName({ query: "x", kind: "blog" }, blog)).toEqual({ query: "x", type: "blog" });
    expect(underNearName({ query: "아파트" }, { name: { type: "string" }, page: { type: "integer" } })).toEqual({ name: "아파트" });
    expect(underNearName({ countries: "KR;US" }, { country: { type: "string" } })).toEqual({ country: "KR;US" });
    expect(underNearName({ item_code1: "0101000" }, { items: { type: "string", required: true } })).toEqual({ items: "0101000" });
    for (const [args, input] of [[{ query: "x", kind: "blog", type: "web" }, blog], [{ query: "x", colour: "red" }, blog], [{ kind: "a" }, { type: { type: "string" }, category: { type: "string" } }]] as const) expect(underNearName(args, input)).toEqual(args);
    // The World Bank takes a period as one range of years.
    const years = { country: { type: "string" }, date: { type: "string", description: "Year or range, e.g. 2015:2025" } } as const;
    expect(underNearName({ country: "KR", start: 2022, end: "2024-12-31" }, years)).toEqual({ country: "KR", date: "2022:2024" });
    expect(underNearName({ start: "2022" }, years)).toEqual({ date: `2022:${new Date().getUTCFullYear()}` });
    for (const same of [{ start: "soon" }, { start: "2022", date: "2023" }, { end: "2022" }]) expect(underNearName(same, years)).toEqual(same);
    expect(underNearName({ since: "WGS" }, { from: { type: "string", enum: ["WGS"] } })).toEqual({ since: "WGS" });
    expect(underNearName({ start_date: "2026" }, { start: { type: "integer" } })).toEqual({ start_date: "2026" });
    // A span of time by its unit is the tool's one span in that unit.
    const days = { lat: { type: "number", required: true }, forecast_days: { type: "integer", default: 7 } } as const;
    expect(underNearName({ lat: 1, days: 2 }, days)).toEqual({ lat: 1, forecast_days: 2 });
    for (const same of [{ lat: 1, days: 2, forecast_days: 3 }]) expect(underNearName(same, days)).toEqual(same);
    expect(underNearName({ days: 2 }, { past_days: { type: "integer" }, forecast_days: { type: "integer" } })).toEqual({ days: 2 });
    expect(underNearName({ size: 1 }, { rows: { type: "integer" }, limit: { type: "integer" } })).toEqual({ size: 1 });
    expect(underNearName({ series: "A" }, { series_id: s.series_id, other: { type: "string", required: true } })).toEqual({ series: "A" });
  });
  it("several names not the tool's own are each taken for the one argument they can mean", () => {
    const weather = { place: { type: "string" }, latitude: { type: "number" }, forecast_days: { type: "integer", default: 7 } } as const;
    expect(underNearName({ city: "Busan", days: 2 }, weather)).toEqual({ place: "Busan", forecast_days: 2 });
    expect(underNearName({ city: "Busan", colour: "red" }, weather)).toEqual({ place: "Busan", colour: "red" });
    // Two names for one argument, a name for two, one given already: left as they are.
    for (const same of [{ city: "a", location: "b" }, { city: "a", days: 2, place: "b", forecast_days: 1 }]) expect(underNearName(same, weather)).toEqual(same);
    expect(underNearName({ company: "005930", fs_div: "CFS" }, { corp_code: { type: "string", required: true }, year: { type: "string" } })).toEqual({ corp_code: "005930", fs_div: "CFS" });
    const path = { series_id: { type: "string", required: true, description: "provider/dataset/series, e.g. ECB/EXR/M.USD" } } as const;
    expect(underNearName({ provider: "ECB", dataset: "EXR", series: "M.USD" }, path)).toEqual({ series_id: "ECB/EXR/M.USD" });
    expect(underNearName({ provider: "ECB", dataset: "EXR" }, path)).toEqual({ provider: "ECB", dataset: "EXR" });
  });

  it("a length of time is the choice of that length however it is written, and a usual word the choice it stands for", () => {
    const s = { interval: { type: "string", enum: ["days", "weeks", "months", "minutes/1", "minutes/60"] }, bar: { type: "string", enum: ["1m", "1h", "1d", "1M"] },
      flag: { type: "string", enum: ["0", "1"] }, market: { type: "string", enum: ["home", "abroad"], words: { KOSPI: "home" } } } as never;
    for (const w of ["1h", "60m", "60", 60, "hour", "60min"]) expect(inTheirCase({ interval: w }, s)).toEqual({ interval: "minutes/60" });
    expect(["1d", "day", "daily", "1w", "1M", "1m", "monthly"].map((interval) => (inTheirCase({ interval }, s) as { interval: string }).interval)).toEqual(["days", "days", "days", "weeks", "months", "minutes/1", "months"]);
    expect(["60min", "daily", "month"].map((bar) => (inTheirCase({ bar }, s) as { bar: string }).bar)).toEqual(["1h", "1d", "1M"]);
    for (const same of [{ interval: "2h" }, { interval: "7" }, { flag: "1m" }, { flag: 2 }, { market: "kosda" }]) expect(inTheirCase(same, s)).toEqual(same);
    expect(inTheirCase({ market: "kospi", flag: 1 }, s)).toEqual({ market: "home", flag: "1" });
  });

  it("a number of rows a tool cannot take is left out; its own is not", () => {
    expect(withoutRowCount({ a: 1, limit: "3" }, { a: { type: "integer" } })).toEqual({ args: { a: 1 }, dropped: "limit" });
    for (const [args, input] of [[{ limit: 3 }, { limit: { type: "integer" } }], [{ limit: 3 }, { count: { type: "integer" } }], [{ limit: "low" }, {}], [{ limit: 1, top: 2 }, {}]] as const) expect(withoutRowCount(args, input as never)).toEqual({ args });
    expect(validateInput({ id: { type: "string" } }, { id: ["a_1"] })).toEqual({ ok: true, value: { id: "a_1" } });
    expect(validateInput({ id: { type: "string" } }, { id: ["a_1", "a_2"] })).toMatchObject({ ok: false });
  });

  it("a country's name is its two-letter code where one is asked for, in Korean or English", () => {
    const country = { type: "string", pattern: "^[A-Za-z]{2}$", description: "ISO alpha-2 code" } as const;
    const code = (v: string) => { const r = validateInput({ country }, { country: v }); return r.ok ? r.value.country : r.errors[0]; };
    expect(["태국", "베트남", "홍콩", "한국", "대한민국", "미국", "Japan", "south korea", "USA", "UK", "jp", "Viet Nam"].map(code)).toEqual(["TH", "VN", "HK", "KR", "KR", "US", "JP", "KR", "US", "GB", "jp", "VN"]);
    expect(code("아틀란티스")).toMatch(/has not the form it needs/);
    // Two letters asked for something else are no country.
    expect(validateInput({ lang: { type: "string", pattern: "^[A-Za-z]{2}$", description: "language" } }, { lang: "태국" }).ok).toBe(false);
    const needed = { code: { ...country, required: true } } as const;
    for (const k of ["name", "country", "country_code"]) expect(underNearName({ [k]: "베트남" }, needed)).toEqual({ code: "베트남" });
    expect(underNearName({ name: "삼성전자" }, { code: { type: "string", required: true } })).toEqual({ name: "삼성전자" });
  });

  it("a word in other letter case is put right for a read, a unit is not: 1M is a month and 1m a minute; the check itself stays exact", () => {
    const s = { market: { type: "string", enum: ["kospi", "kosdaq"] }, period: { type: "string", enum: ["D", "W"] }, interval: { type: "string", enum: ["1m", "1h"] } } as never;
    expect(inTheirCase({ market: "KOSDAQ", x: "Y" }, s)).toEqual({ market: "kosdaq", x: "Y" });
    for (const as of [{ interval: "1M" }, { period: "d" }, { market: "kosda" }]) expect(inTheirCase(as, s)).toEqual(as);
    expect(validateInput(s, { market: "KOSDAQ" })).toMatchObject({ ok: false });
    // A choice by the name its description gives it; never a guess, and the check itself stays exact.
    const n = { market: { type: "string", enum: ["stk", "ksq"], description: "stk KOSPI, ksq KOSDAQ" }, cycle: { type: "string", enum: ["A", "S", "M", "SM"], description: "A year, S half, M month, SM half month" }, kind: { type: "string", enum: ["Oil", "Gold"], description: "Oil (석유), Gold (금)" }, prd: { type: "string", enum: ["Y", "M"], description: "prdSe: Y year, M month" } } as never;
    expect(inTheirCase({ market: "KOSPI", cycle: "monthly", kind: "금", prd: "annual" }, n)).toEqual({ market: "stk", cycle: "M", kind: "Gold", prd: "Y" });
    expect(inTheirCase({ cycle: "half" }, n)).toEqual({ cycle: "S" });
    for (const as of [{ market: "kosp" }, { market: "KONEX" }, { cycle: "m" }, { cycle: "weekly" }, { cycle: "" }]) expect(inTheirCase(as, n)).toEqual(as);
    expect(validateInput(n, { market: "KOSPI" })).toMatchObject({ ok: false });
    const l = { markets: { type: "string", description: "Market codes joined with ',', e.g. KRW-BTC,KRW-ETH" }, name: { type: "string" } } as never;
    expect(inTheirCase({ markets: ["KRW-BTC", "KRW-ETH"], name: ["a"] }, l)).toEqual({ markets: "KRW-BTC,KRW-ETH", name: ["a"] });
  });

  it("one value where a list is wanted is a list of it, with the list's own words; a number over the most the provider takes is the most", () => {
    const s = { trade: { type: "array", items: { type: "string", enum: ["A1", "B1"] }, words: { 매매: "A1" } }, sizes: { type: "array", items: { type: "integer" } }, groups: { type: "array", items: { type: "object" } }, limit: { type: "integer", max: 20 } } as never;
    for (const [given, list] of [["A1", ["A1"]], ["a1, b1", ["A1", "B1"]], ["매매", ["A1"]], [["매매", "B1"], ["A1", "B1"]], ['["B1"]', ["B1"]]] as const) expect(inTheirCase({ trade: given }, s)).toEqual({ trade: list });
    expect(inTheirCase({ sizes: 84, limit: 50 }, s)).toEqual({ sizes: [84], limit: 20 });
    expect(inTheirCase({ sizes: "59,84", limit: "50" }, s)).toEqual({ sizes: [59, 84], limit: 20 });
    expect(takenAs({ limit: 50 }, { limit: 20 })).toBe("limit 50 as 20");
    for (const as of [{ trade: ["A1"] }, { groups: "a,b" }, { limit: 20 }]) expect(inTheirCase(as, s)).toEqual(as);
    expect(validateInput(s, inTheirCase({ trade: "전세" }, s) as object)).toMatchObject({ ok: false });
    expect(validateInput(s, { trade: "A1" })).toMatchObject({ ok: false });   // the check itself, and with it every order, stays exact
    expect(validateInput(s, { limit: 50 })).toMatchObject({ ok: false, errors: ['"limit" is at most 20'] });
  });
});

describe("what an argument was taken as is told", () => {
  it("another name and another word for a choice; not letter case, a number as text or an equal call", () => {
    expect(takenAs({ city: "서울", days: 3 }, { place: "서울", forecast_days: 3 })).toBe("city as place, days as forecast_days");
    expect(takenAs({ market: "kospi" }, { market: "stk" })).toBe('market "kospi" as "stk"');
    expect(takenAs({ from: "2015-01-01", to: "2020-12-31" }, { date: "2015:2020" })).toBe('from, to as date "2015:2020"');
    for (const [a, b] of [[{ market: "KOSPI" }, { market: "kospi" }], [{ y: 1 }, { y: "1" }], [{ l: ["a", "b"] }, { l: "a,b" }], [{ a: 1 }, { a: 1 }]] as const) expect(takenAs(a, b)).toBeUndefined();
  });
});
