// Built-in catalog connectors (ported from the earlier gateway's provider catalog): every file loads, every tool and
// health request is a read that reaches the connector's own hosts, keys go only where the connector puts them and
// are masked, and HTTP-200 error answers become failures. Offline: a fake fetch answers every request.
import { readdirSync } from "node:fs";
import { oauthApplies } from "../../src/connectors/oauth.js";
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import type { InputField } from "../../src/connectors/schema.js";
import { originOf } from "../../src/core/effects.js";
import { render } from "../../src/core/envelope.js";
import type { FakeReply, Recorded } from "../helpers/fake-fetch.js";
import { GET, readAll, REPO_CONNECTORS, SEND, testCore } from "../helpers/test-core.js";

/** Every built-in id (plain files and folders). */
const ALL_IDS = readdirSync(REPO_CONNECTORS, { withFileTypes: true })
  .map((e) => (e.isDirectory() ? e.name : e.name.endsWith(".yaml") ? e.name.slice(0, -5) : ""))
  .filter(Boolean).sort();

/** Keyed catalog connectors and a fake value for each of their key fields. */
const KEYS: Record<string, Record<string, string>> = {
  alphavantage: { api_key: "fakeAlphaVantage0001" },
  anthropic: { api_key: "sk-ant-fakeAnthropic01" },
  bea: { api_key: "fakeBeaUserId0000001" },
  bls: { api_key: "fakeBlsRegistration01" },
  cmc: { api_key: "fakeCmcProApiKey00001" },
  coingecko: { api_key: "fakeCgDemoApiKey00001" },
  datagokr: { service_key: "fakeDataGoKr+Key/Part==" },
  ecos: { api_key: "fakeEcosApiKey000001" },
  finnhub: { api_key: "fakeFinnhubToken00001" },
  indexgo: { api_key: "fakeIndexGoUserKey001" },
  kakao: { rest_api_key: "fakeKakaoRestKey00001" },
  kosis: { api_key: "fakeKosisApiKey000001" },
  krx: { api_key: "fakeKrxAuthKey000001" },
  massive: { api_key: "fakeMassiveApiKey0001" },
  nasdaq: { api_key: "fakeNasdaqDataLink001" },
  naver: { client_id: "fakeNaverClientId0001", client_secret: "fakeNaverSecret00001" },
  openrouter: { api_key: "sk-or-fakeOpenRouter01" },
  opendart: { api_key: "fakeOpenDartKey000001" },
  seoul: { api_key: "fakeSeoulOpenApiKey01", subway_key: "fakeSeoulSubwayKey0001" },
  gyeonggi: { api_key: "fakeGyeonggiApiKey0001" },
  rone: { api_key: "fakeRoneApiKey00000001" },
  law: { oc: "fakeLawOcValue0000001" },
  culture: { api_key: "fakeCultureKey0000001" },
  eshare: { api_key: "fakeEshareApiKey00001" },
  seibro: { api_key: "fakeSeibroApiKey00001" },
  skopenapi: { app_key: "fakeSkOpenApiAppKey01" },
  tiingo: { api_key: "fakeTiingoToken000001" },
  twelvedata: { api_key: "fakeTwelveDataKey0001" },
};
const KEYLESS = ["worldbank", "oecd", "ecb", "imf", "upbit", "bithumb", "bybit", "okx", "deribit", "cftc", "treasury", "defillama", "hyperliquid", "yahoo", "gateio"];
const CATALOG = [...Object.keys(KEYS), ...KEYLESS, "dbnomics"].sort();

const key = (id: string, field: string): string => KEYS[id]![field]!;
const secretsOf = (id: string): Record<string, string> =>
  Object.fromEntries(Object.entries(KEYS[id] ?? {}).map(([f, v]) => [`${id}.default.${f}`, v]));
const core = (o: Parameters<typeof testCore>[0] = {}) => testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, ...o });

/** Arguments that satisfy a tool's required inputs (first enum value, else a value of the declared type). */
function sampleArgs(input: Record<string, InputField> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, f] of Object.entries(input ?? {})) {
    if (!f.required) continue;
    if (f.enum) { out[name] = f.enum[0]; continue; }
    if (f.pattern) { out[name] = ["JP", "11680", "20261222", "202301"].find((x) => new RegExp(f.pattern!, "u").test(x)); expect(out[name], `${name}: a value for ${f.pattern}`).toBeDefined(); continue; }
    const t = Array.isArray(f.type) ? f.type[0] : f.type;
    out[name] = t === "integer" || t === "number" ? 1 : t === "boolean" ? true : t === "object" ? {} : t === "array" ? [] : "X1";
  }
  return out;
}

/** Where a recorded request carries a value: url (query, path) and headers, decoded and raw. */
function carries(r: Recorded, value: string): string[] {
  const at: string[] = [];
  if (r.url.toString().includes(value) || r.url.toString().includes(encodeURIComponent(value))) at.push("url");
  for (const [k, v] of Object.entries(r.headers)) if (v.includes(value)) at.push(`header:${k.toLowerCase()}`);
  if (r.body?.includes(value)) at.push("body");
  return at;
}

describe("built-in catalog: loading", () => {
  it("covers every catalog connector in the repo folder", () => {
    expect(ALL_IDS).toEqual(expect.arrayContaining(CATALOG));
  });

  it("loads every built-in connector with no errors and exposes every declared tool", async () => {
    const c = await core();
    expect(c.registry.errors()).toEqual([]);
    expect(c.registry.list().map((x) => x.def.id).sort()).toEqual(ALL_IDS);
    const exposed = new Set(c.registry.exposedTools().map((t) => t.name));
    for (const x of c.registry.list()) {
      for (const t of x.def.tools ?? []) expect(exposed, `${x.def.id}_${t.name}`).toContain(`${x.def.id}_${t.name}`);
      expect(x.def.docs, `${x.def.id} docs`).toBeTruthy();
      expect(x.def.category, `${x.def.id} category`).toBeTruthy();
      if (x.def.kind !== "bundle") {   // a bundle sends nothing itself
        expect(x.def.limits?.documented, `${x.def.id} limits.documented`).toBeTruthy();
        // Every connector that sends paces itself: the provider's limit, or a gentle default where none is published.
        expect(x.def.limits?.enforce ?? Object.values(x.def.limits?.hosts ?? {})[0] ?? x.def.limits?.groups?.[0]?.enforce, `${x.def.id} limits.enforce`).toBeTruthy();
      }
    }
  });

  it("keyless connectors (and optional-key ones) are usable at once; keyed ones only with their keys", async () => {
    const c = await core();
    for (const id of [...KEYLESS, "dbnomics", "coingecko", "rone"]) expect(c.registry.usable(id), id).toBe(true);
    for (const id of Object.keys(KEYS).filter((k) => k !== "coingecko" && k !== "rone")) expect(c.registry.usable(id), id).toBe(false);
  });

  it("declares the env names secret import maps", async () => {
    const c = await core();
    const env = (id: string) => Object.values(c.registry.get(id)!.def.credentials ?? {}).flatMap((d) => d.env ?? []);
    const want: Record<string, string> = {
      alphavantage: "ALPHAVANTAGE_API_KEY", anthropic: "ANTHROPIC_API_KEY", bea: "BEA_API_KEY", bls: "BLS_API_KEY", cmc: "CMC_API_KEY", coingecko: "COINGECKO_API_KEY",
      datagokr: "DATAGOKR_SERVICE_KEY_DECODED", dbnomics: "DBNOMICS_API_KEY", ecos: "ECOS_API_KEY", finnhub: "FINNHUB_API_KEY",
      krx: "KRX_API_KEY", massive: "MASSIVE_API_KEY", nasdaq: "NASDAQ_DATA_LINK_API_KEY", opendart: "OPENDART_API_KEY", openrouter: "OPENROUTER_API_KEY",
      tiingo: "TIINGO_API_KEY", twelvedata: "TWELVEDATA_API_KEY",
      indexgo: "INDEXGO_API_KEY", kakao: "KAKAO_REST_API_KEY", kosis: "KOSIS_API_KEY", naver: "NAVER_CLIENT_SECRET",
      seoul: "SEOUL_API_KEY", gyeonggi: "GYEONGGI_API_KEY", rone: "RONE_API_KEY", law: "LAW_OC", culture: "CULTURE_API_KEY", eshare: "ESHARE_API_KEY", seibro: "SEIBRO_API_KEY", skopenapi: "SK_OPENAPI_APP_KEY",
    };
    for (const [id, name] of Object.entries(want)) expect(env(id), id).toContain(name);
  });
});

describe.each(CATALOG)("built-in catalog connector %s", (id) => {
  it("runs every tool and the health request as one read on its own hosts, keys only where declared and masked", async () => {
    const c = await core({ secrets: secretsOf(id) });
    const loaded = c.registry.get(id)!;
    const origins = Object.values(loaded.def.hosts).map(originOf);
    // Upbit and Bithumb private tools need keys and include trades: test/connectors/jwt-exchange.test.ts covers them;
    // the OKX, Bybit and Gate ones: test/connectors/hmac-exchange.test.ts; hyperliquid_account needs a saved address.
    const PRIVATE = new Set(["balance", "order_status", "order", "cancel", "pockets", "pocket_transfer", "lendings", "lending", "positions", "open_orders", "spot_accounts", "account"]);
    const KEYED = ["upbit", "bithumb", "okx", "bybit", "gateio", "hyperliquid"];
    // Tools on sign-in paths (oauth2.paths) need the user's sign-in: test/connectors/oauth.test.ts covers them.
    const signIn = new Set((loaded.def.tools ?? []).filter((t) => oauthApplies(loaded.def.oauth2, t.request.path.split("?")[0]!)).map((t) => t.name));
    // Declared writes (openrouter_chat) are no reads; their request shape has its own test.
    // These read several pages or tables for one answer: test/connectors/ecos-change.test.ts, opendart-holders.test.ts, opendart-quarters.test.ts, skopenapi-transit.test.ts and datagokr*.test.ts.
    // law_tables sends nothing without a law or words: test/connectors/law.test.ts.
    const SEVERAL = new Set(["law_tables", "datagokr_stock_movers", "datagokr_apt_volume", "datagokr_apt_moves", "datagokr_rent_yield", "datagokr_home_deals", "datagokr_land_trades", "datagokr_shop_trades", "datagokr_benefits", "ecos_change", "opendart_holder_changes", "opendart_quarters", "skopenapi_transit_routes", "skopenapi_travel_time"]);
    const writes = new Set((loaded.def.tools ?? []).filter((t) => t.effect !== undefined && t.effect !== "read").map((t) => t.name));
    const tools = Object.entries(loaded.module.tools ?? {}).filter(([name]) => !(KEYED.includes(id) && PRIVATE.has(name)) && !signIn.has(name) && !writes.has(name) && !SEVERAL.has(`${id}_${name}`));
    const runs: Array<{ label: string; run: () => Promise<Record<string, unknown>> }> = tools.map(([name, t]) => ({
      label: `${id}_${name}`, run: () => t.handler({ ...sampleArgs(t.input), ...(t.input?.corp_code ? { corp_code: "00126380" } : {}) }, c.pipeline.context(id, undefined, GET)),
    }));
    const h = loaded.def.health;
    if (h) {
      runs.push({
        label: `${id} health`,
        run: () => c.pipeline.call({ connector: id, method: h.method ?? "GET", path: h.path, ...(h.params ? { params: h.params } : {}), ...(h.json !== undefined ? { body: h.json } : {}) }, GET),
      });
    }
    expect(runs.length, "a tool or a health request").toBeGreaterThan(0);
    for (const { label, run } of runs) {
      const before = c.requests.length;
      const env = await run();
      if (env.cached === true) continue;   // the same read as an earlier tool (e.g. defillama health = defillama_chains)
      // The advisory levels and the special advisories are two lists of the ministry.
      expect(c.requests.length - before, label).toBe(label.startsWith("datagokr_travel_alert") ? 2 : 1);
      const r = c.requests.at(-1)!;
      expect(origins, label).toContain(originOf(r.url.toString()));
      expect(env.effect, label).toBe("read");
      // A connector with several keys (e.g. seoul: general and subway) sends the one the request needs.
      const keys = Object.values(KEYS[id] ?? {});
      if (keys.length) expect(keys.some((v) => carries(r, v).length > 0), `${label} sends a key`).toBe(true);
      for (const v of keys) expect(render(env as never, {}, c.redactor), label).not.toContain(v);
    }
    const kept = readAll(c.paths.audit) + readAll(c.paths.logs);
    for (const v of Object.values(KEYS[id] ?? {})) {
      expect(kept).not.toContain(v);
      expect(kept).not.toContain(encodeURIComponent(v));
    }
  });
});

/** One request through get; returns the recorded request and the envelope. */
async function getOnce(id: string, path: string, params?: Record<string, unknown>, reply?: FakeReply) {
  const c = await core({ secrets: secretsOf(id), ...(reply ? { respond: () => reply } : {}) });
  const env = await c.pipeline.call({ connector: id, method: "GET", path, ...(params ? { params } : {}) }, GET);
  return { c, env, r: c.requests.at(-1)!, text: render(env, {}, c.redactor) };
}

describe("built-in catalog: request shapes", () => {
  it("naver: client id and secret go in their own headers only", async () => {
    const { r } = await getOnce("naver", "/v1/datalab/search", {});
    expect(r.headers["X-Naver-Client-Id"] ?? r.headers["x-naver-client-id"]).toBe(key("naver", "client_id"));
    expect(carries(r, key("naver", "client_secret"))).toEqual(["header:x-naver-client-secret"]);
  });

  it("kakao: the REST key goes in Authorization as KakaoAK <key>", async () => {
    const { r } = await getOnce("kakao", "/v2/search/web", { query: "q" });
    expect(r.headers.Authorization ?? r.headers.authorization).toBe(`KakaoAK ${key("kakao", "rest_api_key")}`);
  });

  it("seoul: the subway tools go to swopenapi with the subway key, not the general key", async () => {
    const c = await core({ secrets: secretsOf("seoul") });
    const tools = c.registry.get("seoul")!.module.tools!;
    await tools.subway_arrival!.handler({ station: "서울", start: 0, end: 5 }, c.pipeline.context("seoul", undefined, GET));
    expect(c.requests.at(-1)!.url.toString()).toBe(`http://swopenapi.seoul.go.kr/api/subway/${key("seoul", "subway_key")}/json/realtimeStationArrival/0/5/${encodeURIComponent("서울")}`);
    await tools.subway_position!.handler({ line: "2호선" }, c.pipeline.context("seoul", undefined, GET));
    expect(c.requests.at(-1)!.url.toString()).toBe(`http://swopenapi.seoul.go.kr/api/subway/${key("seoul", "subway_key")}/json/realtimePosition/0/100/${encodeURIComponent("2호선")}`);
  });
  it("seoul: the key fills {key} in the path; the tool appends extra arguments as path segments", async () => {
    const c = await core({ secrets: secretsOf("seoul") });
    const t = c.registry.get("seoul")!.module.tools!.data!;
    await t.handler({ service: "CardSubwayStatsNew", start: 1, end: 5, args: "20251101" }, c.pipeline.context("seoul", undefined, GET));
    expect(c.requests.at(-1)!.url.toString()).toBe(`http://openapi.seoul.go.kr:8088/${key("seoul", "api_key")}/json/CardSubwayStatsNew/1/5/20251101`);
  });

  it("alphavantage: apikey in the query only", async () => {
    const { r, env } = await getOnce("alphavantage", "/query", { function: "GLOBAL_QUOTE", symbol: "IBM" });
    expect(r.url.searchParams.get("apikey")).toBe(key("alphavantage", "api_key"));
    expect(carries(r, key("alphavantage", "api_key"))).toEqual(["url"]);
    expect(env.params).toEqual({ function: "GLOBAL_QUOTE", symbol: "IBM" });
  });

  it("bea: UserID in the query, ResultFormat=JSON added", async () => {
    const { r, env } = await getOnce("bea", "/api/data", { method: "GETDATASETLIST" });
    expect(r.url.origin).toBe("https://apps.bea.gov");
    expect(r.url.searchParams.get("UserID")).toBe(key("bea", "api_key"));
    expect(r.url.searchParams.get("ResultFormat")).toBe("JSON");
    expect(env.params).not.toHaveProperty("UserID");
  });

  it("bls: registrationkey in the query; bls_series builds the series path", async () => {
    const c = await core({ secrets: secretsOf("bls"), respond: () => ({ status: 200, json: { status: "REQUEST_SUCCEEDED", Results: { series: [{ data: [{ year: "2026", period: "M10", value: "1", extra: 1 }] }] } } }) });
    const env = await c.registry.get("bls")!.module.tools!.series!.handler({ series_id: "cuur0000sa0", start_year: 2024, end_year: 2026 }, c.pipeline.context("bls", undefined, GET));
    const r = c.requests[0]!;
    expect(r.url.pathname).toBe("/publicAPI/v2/timeseries/data/CUUR0000SA0");
    expect(r.url.searchParams.get("registrationkey")).toBe(key("bls", "api_key"));
    expect(r.url.searchParams.get("startyear")).toBe("2024");
    expect(env.data).toEqual([{ year: "2026", period: "M10", value: "1" }]);
  });

  it("openrouter: decide sends the state and questions as given; chat is one write without the options left out", async () => {
    const c = await core({ secrets: secretsOf("openrouter"), respond: () => ({ status: 200, json: { id: "gen-1", answers: {}, usage: { cost: 0.00001 } } }) });
    const tools = c.registry.get("openrouter")!.module.tools!;
    const questions = { ad: { type: "noul", instructions: "광고인가?" }, urgency: { type: "score", instructions: "?", criteria: ["low", "high"] } };
    const d = await tools.decide!.handler({ state: "지금 구매하세요", questions, model: "typesafe/jev-1.16" }, c.pipeline.context("openrouter", undefined, GET));
    expect(d).toMatchObject({ ok: true, effect: "read" });
    expect(c.requests[0]!.url.pathname).toBe("/api/v1/decisions");
    expect(JSON.parse(c.requests[0]!.body!)).toEqual({ model: "typesafe/jev-1.16", state: "지금 구매하세요", questions });
    expect(carries(c.requests[0]!, key("openrouter", "api_key"))).toEqual(["header:authorization"]);
    const messages = [{ role: "user", content: "hi" }];
    const m = await tools.chat!.handler({ model: "a/b", messages, max_tokens: 50 }, c.pipeline.context("openrouter", undefined, SEND));
    expect(m).toMatchObject({ ok: true, effect: "write" });
    expect(JSON.parse(c.requests[1]!.body!)).toEqual({ model: "a/b", messages, max_tokens: 50 });
  });

  it("anthropic: the key and the API version go in headers; chat is one write without the options left out", async () => {
    const c = await core({ secrets: secretsOf("anthropic"), respond: () => ({ status: 200, json: { id: "msg_1", content: [{ type: "text", text: "hi" }], stop_reason: "end_turn", usage: { input_tokens: 8, output_tokens: 2 } } }) });
    const tools = c.registry.get("anthropic")!.module.tools!, messages = [{ role: "user", content: "hi" }];
    const m = await tools.chat!.handler({ messages, model: "claude-haiku-5-5", max_tokens: 16000 }, c.pipeline.context("anthropic", undefined, SEND));
    expect(m).toMatchObject({ ok: true, effect: "write", data: { stop_reason: "end_turn" } });
    expect(c.requests[0]!.url.href).toBe("https://api.anthropic.com/v1/messages");
    expect(carries(c.requests[0]!, key("anthropic", "api_key"))).toEqual(["header:x-api-key"]);
    expect(c.requests[0]!.headers["anthropic-version"]).toBe("2026-10-21");
    expect(JSON.parse(c.requests[0]!.body!)).toEqual({ model: "claude-haiku-5-5", max_tokens: 16000, messages });
    const schema = { type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false };
    await tools.chat!.handler({ messages, model: "claude-opus-5-6", max_tokens: 500, effort: "low", schema }, c.pipeline.context("anthropic", undefined, SEND));
    expect(JSON.parse(c.requests[1]!.body!)).toMatchObject({ output_config: { effort: "low", format: { type: "json_schema", schema } } });
    await tools.chat!.handler({ messages, model: "claude-opus-5-6", max_tokens: 500, effort: "low" }, c.pipeline.context("anthropic", undefined, SEND));
    expect(JSON.parse(c.requests[2]!.body!).output_config).toEqual({ effort: "low" });
    expect(await tools.count_tokens!.handler({ messages, model: "claude-haiku-5-5" }, c.pipeline.context("anthropic", undefined, GET))).toMatchObject({ ok: true, effect: "read" });
  });

  it("openrouter: usage keeps the key's object; chat leaves out the encrypted reasoning blocks and keeps the rest", async () => {
    const answer = { id: "gen-2", choices: [{ index: 0, message: { role: "assistant", content: "136", reasoning_details: [{ type: "reasoning.encrypted", data: "gAAAA" }] } }], usage: { cost: 0.00002 } };
    const c = await core({ secrets: secretsOf("openrouter"), respond: (r) => ({ status: 200, json: r.url.pathname.endsWith("/key") ? { data: { usage: 1.5, limit: null } } : answer }) });
    const tools = c.registry.get("openrouter")!.module.tools!;
    const u = await tools.usage!.handler({}, c.pipeline.context("openrouter", undefined, GET));
    expect(u).toMatchObject({ ok: true, data: { data: { usage: 1.5, limit: null } } });
    const m = await tools.chat!.handler({ model: "a/b", messages: [] }, c.pipeline.context("openrouter", undefined, SEND));
    expect(m.data).toEqual({ id: "gen-2", choices: [{ index: 0, message: { role: "assistant", content: "136" } }], usage: { cost: 0.00002 } });
  });

  it("cmc: X-CMC_PRO_API_KEY header only", async () => {
    const { r } = await getOnce("cmc", "/v1/cryptocurrency/quotes/latest", { symbol: "BTC" });
    expect(carries(r, key("cmc", "api_key"))).toEqual(["header:x-cmc_pro_api_key"]);
  });

  it("coingecko: demo header with a key; without a key the auth item is left out and the call still goes", async () => {
    const withKey = await getOnce("coingecko", "/api/v3/simple/price", { ids: "bitcoin", vs_currencies: "usd" });
    expect(carries(withKey.r, key("coingecko", "api_key"))).toEqual(["header:x-cg-demo-api-key"]);
    const c = await core();
    const env = await c.pipeline.call({ connector: "coingecko", method: "GET", path: "/api/v3/ping" }, GET);
    expect(env.ok).toBe(true);
    expect(Object.keys(c.requests[0]!.headers).map((k) => k.toLowerCase())).not.toContain("x-cg-demo-api-key");
  });

  it("datagokr: the Decoding key is percent-encoded exactly once and replaces a caller serviceKey", async () => {
    const k = key("datagokr", "service_key");
    const { r, env, text } = await getOnce("datagokr", "/1160100/GetStockSecuritiesInfoService_V2/getStockPriceInfo_V2", { resultType: "json", serviceKey: "CALLER" });
    const raw = r.url.search;
    expect(raw).toContain(`serviceKey=${encodeURIComponent(k)}`);
    expect(raw).not.toContain("%25");                    // never encoded twice
    expect(r.url.searchParams.getAll("serviceKey")).toEqual([k]);
    expect(env.params).toEqual({ resultType: "json" });
    expect(text).not.toContain(k);
    expect(text).not.toContain(encodeURIComponent(k));
  });

  it("ecos: the key fills {key} in the path; the tool builds StatisticSearch with item codes kept as segments", async () => {
    const c = await core({ secrets: secretsOf("ecos"), respond: () => ({ status: 200, json: { StatisticSearch: { row: [{ STAT_NAME: "s", TIME: "20260101", DATA_VALUE: "3.0", WGT: "x" }] } } }) });
    const env = await c.registry.get("ecos")!.module.tools!.series!.handler(
      { stat_code: "722Y001", cycle: "D", start: "20260101", end: "20261116", items: "0101000/A" }, c.pipeline.context("ecos", undefined, GET));
    const r = c.requests[0]!;
    expect(r.url.pathname).toBe(`/api/StatisticSearch/${key("ecos", "api_key")}/json/kr/1/10000/722Y001/D/20260101/20261116/0101000/A`);
    expect(carries(r, key("ecos", "api_key"))).toEqual(["url"]);
    expect(r.url.search).toBe("");
    expect(env.data).toEqual([{ STAT_NAME: "s", TIME: "20260101", DATA_VALUE: "3.0" }]);
    expect(String(env.endpoint)).not.toContain(key("ecos", "api_key"));
  });

  it("ecos: a path without {key} is refused before sending", async () => {
    const c = await core({ secrets: secretsOf("ecos") });
    const env = await c.pipeline.call({ connector: "ecos", method: "GET", path: "/api/StatisticTableList/json/kr/1/1/" }, GET);
    expect(env).toMatchObject({ ok: false, cause: "bad_request" });
    expect(c.requests).toHaveLength(0);
  });

  it("finnhub: X-Finnhub-Token header only", async () => {
    const { r } = await getOnce("finnhub", "/api/v1/quote", { symbol: "AAPL" });
    expect(carries(r, key("finnhub", "api_key"))).toEqual(["header:x-finnhub-token"]);
  });

  it("krx: AUTH_KEY header only; krx_stock_daily picks the market path", async () => {
    const c = await core({ secrets: secretsOf("krx"), respond: () => ({ status: 200, json: { OutBlock_1: [{ ISU_CD: "005930" }] } }) });
    const env = await c.registry.get("krx")!.module.tools!.stock_daily!.handler({ date: "20261113", market: "ksq" }, c.pipeline.context("krx", undefined, GET));
    const r = c.requests[0]!;
    expect(r.url.pathname).toBe("/svc/apis/sto/ksq_bydd_trd");
    expect(r.url.searchParams.get("basDd")).toBe("20261113");
    expect(carries(r, key("krx", "api_key"))).toEqual(["header:auth_key"]);
    expect(env.data).toEqual([{ ISU_CD: "005930" }]);
  });

  it("datagokr: the FSC tools that replace the KRX OPEN API pick the operation from kind", async () => {
    const c = await core({ secrets: secretsOf("datagokr"), respond: () => ({ status: 200, json: { response: { header: { resultCode: "00" }, body: { items: { item: [] }, totalCount: 0 } } } }) });
    const tools = c.registry.get("datagokr")!.module.tools!;
    const ctx = () => c.pipeline.context("datagokr", undefined, GET);
    await tools.index_price!.handler({ kind: "Bond", date: "20261215" }, ctx());
    await tools.index_price!.handler({ index: "코스피" }, ctx());
    await tools.product_price!.handler({ kind: "ETN", code: "500067" }, ctx());
    await tools.commodity_price!.handler({}, ctx());
    await tools.stock_price!.handler({ kind: "PreemptiveRightCertificate" }, ctx());
    await tools.derivative_price!.handler({ kind: "Options", date: "20261215" }, ctx());
    expect(c.requests.map((r) => r.url.pathname)).toEqual([
      "/1160100/GetMarketIndexInfoService_V2/getBondMarketIndex_V2",
      "/1160100/GetMarketIndexInfoService_V2/getStockMarketIndex_V2",
      "/1160100/GetSecuritiesProductInfoService_V2/getETNPriceInfo_V2",
      "/1160100/GetGeneralProductInfoService_V2/getGoldPriceInfo_V2",
      "/1160100/GetStockSecuritiesInfoService_V2/getPreemptiveRightCertificatePriceInfo_V2",
      "/1160100/GetDerivativeProductInfoService_V2/getOptionsPriceInfo_V2",
    ]);
    expect(c.requests[0]!.url.searchParams.get("basDt")).toBe("20261215");
    expect(c.requests[1]!.url.searchParams.get("idxNm")).toBe("코스피");
    expect(c.requests[2]!.url.searchParams.get("likeSrtnCd")).toBe("500067");
    expect(c.requests[1]!.url.searchParams.has("basDt")).toBe(false);
  });

  it("massive: Bearer token header; massive_bars builds the aggregates path", async () => {
    const c = await core({ secrets: secretsOf("massive") });
    await c.registry.get("massive")!.module.tools!.bars!.handler({ symbol: "aapl", from: "2026-01-01", to: "2026-11-14" }, c.pipeline.context("massive", undefined, GET));
    const r = c.requests[0]!;
    expect(r.url.pathname).toBe("/v2/aggs/ticker/AAPL/range/1/day/2026-01-01/2026-11-14");
    expect(r.url.searchParams.get("adjusted")).toBe("true");
    expect(r.headers.authorization).toBe(`Bearer ${key("massive", "api_key")}`);
    expect(carries(r, key("massive", "api_key"))).toEqual(["header:authorization"]);
  });

  it("nasdaq: api_key in the query; the datatable tool keeps publisher/table as two segments", async () => {
    const c = await core({ secrets: secretsOf("nasdaq") });
    await c.registry.get("nasdaq")!.module.tools!.datatable!.handler({ table: "wiki/prices", ticker: "aapl" }, c.pipeline.context("nasdaq", undefined, GET));
    const r = c.requests[0]!;
    expect(r.url.pathname).toBe("/api/v3/datatables/WIKI/PRICES.json");
    expect(r.url.searchParams.get("ticker")).toBe("AAPL");
    expect(r.url.searchParams.get("qopts.per_page")).toBe("1000");
    expect(carries(r, key("nasdaq", "api_key"))).toEqual(["url"]);
  });

  it("opendart: crtfc_key in the query", async () => {
    const { r } = await getOnce("opendart", "/api/list.json", { corp_code: "00126380" });
    expect(r.url.searchParams.get("crtfc_key")).toBe(key("opendart", "api_key"));
    expect(carries(r, key("opendart", "api_key"))).toEqual(["url"]);
  });

  it("tiingo: Token header; tiingo_daily lowercases the ticker", async () => {
    const c = await core({ secrets: secretsOf("tiingo") });
    await c.registry.get("tiingo")!.module.tools!.daily!.handler({ symbol: "AAPL", start: "2026-01-01" }, c.pipeline.context("tiingo", undefined, GET));
    const r = c.requests[0]!;
    expect(r.url.pathname).toBe("/tiingo/daily/aapl/prices");
    expect(r.headers.authorization).toBe(`Token ${key("tiingo", "api_key")}`);
    expect(carries(r, key("tiingo", "api_key"))).toEqual(["header:authorization"]);
  });

  it("twelvedata: apikey Authorization header", async () => {
    const { r } = await getOnce("twelvedata", "/quote", { symbol: "AAPL" });
    expect(r.headers.authorization).toBe(`apikey ${key("twelvedata", "api_key")}`);
    expect(carries(r, key("twelvedata", "api_key"))).toEqual(["header:authorization"]);
  });

  it("dbnomics: no key is ever sent, even when one is registered; the series id keeps its slashes", async () => {
    const c = await core({ secrets: { "dbnomics.default.api_key": "fakeDbnomicsKey00001" } });
    await c.registry.get("dbnomics")!.module.tools!.series!.handler({ series_id: "IMF/IFS/M.KR.PCPI_IX" }, c.pipeline.context("dbnomics", undefined, GET));
    const r = c.requests[0]!;
    expect(r.url.pathname).toBe("/v22/series/IMF/IFS/M.KR.PCPI_IX");
    expect(carries(r, "fakeDbnomicsKey00001")).toEqual([]);
  });

  it("a path-filter value with dot segments is refused before sending", async () => {
    const c = await core();
    const env = await c.registry.get("dbnomics")!.module.tools!.series!.handler({ series_id: "../../v22/providers" }, c.pipeline.context("dbnomics", undefined, GET));
    expect(env).toMatchObject({ ok: false, cause: "bad_request" });
    expect(c.requests).toHaveLength(0);
  });

  it("an auth item mixing an optional and a required key is never skipped, and a path key is never skipped", async () => {
    const def = (auth: string, path = "/v1/ping"): string => [
      "sonbal: 1", "id: mix", "kind: http", "title: Mix", "hosts:", "  default: https://mix.test",
      "credentials:", "  opt: { label: Opt, required: false }", "  req: { label: Req, required: true }",
      `auth:`, `  - ${auth}`, "tools:", "  - name: ping", "    description: Ping.", `    request: { path: ${path} }`, "",
    ].join("\n");
    const c = await core({ user: { "mix.yaml": def(`{ in: header, name: x-auth, value: "{{secret.opt}}:{{secret.req}}" }`) }, secrets: { "mix.default.req": "fakeMixRequired0001" } });
    const env = await c.registry.get("mix")!.module.tools!.ping!.handler({}, c.pipeline.context("mix", undefined, GET));
    for (const r of c.requests) expect(carries(r, "fakeMixRequired0001")).not.toEqual([]);   // sent only with the required key
    if (c.requests.length === 0) expect(env).toMatchObject({ ok: false });
    const p = await core({ user: { "mix.yaml": def(`{ in: path, name: key, value: "{{secret.opt}}" }`, "\"/v1/{key}/ping\"") } });
    const penv = await p.registry.get("mix")!.module.tools!.ping!.handler({}, p.pipeline.context("mix", undefined, GET));
    expect(p.requests.map((r) => r.url.pathname)).not.toContain("/v1/%7Bkey%7D/ping");
    expect(p.requests.map((r) => r.url.pathname)).not.toContain("/v1/{key}/ping");
    if (p.requests.length === 0) expect(penv).toMatchObject({ ok: false });
  });

  it("a dot segment with matrix parameters ('..;') is refused too", async () => {
    const c = await core();
    const env = await c.registry.get("dbnomics")!.module.tools!.series!.handler({ series_id: "IMF/..;/..;/providers" }, c.pipeline.context("dbnomics", undefined, GET));
    expect(env).toMatchObject({ ok: false, cause: "bad_request" });
    expect(c.requests).toHaveLength(0);
  });

  it("worldbank: format=json added; several countries stay joined with ';'", async () => {
    const c = await core();
    await c.registry.get("worldbank")!.module.tools!.indicator!.handler({ indicator: "NY.GDP.MKTP.CD", country: "KR;US" }, c.pipeline.context("worldbank", undefined, GET));
    const r = c.requests[0]!;
    expect(r.url.pathname).toBe("/v2/country/KR;US/indicator/NY.GDP.MKTP.CD");
    expect(r.url.searchParams.get("format")).toBe("json");
  });

  it("oecd: dataflow commas kept, '@' encoded so the path check accepts it", async () => {
    const c = await core();
    await c.registry.get("oecd")!.module.tools!.data!.handler({ dataflow: "OECD.SDD.STES,DSD_STES@DF_CLI,4.1", key: "KOR+USA.M" }, c.pipeline.context("oecd", undefined, GET));
    const r = c.requests[0]!;
    expect(r.url.pathname).toBe("/public/rest/data/OECD.SDD.STES,DSD_STES%40DF_CLI,4.1/KOR+USA.M");
    expect(r.headers["accept-language"]).toBe("en");   // the server answers 500 to the "*" that fetch sends otherwise
    expect(r.url.searchParams.get("format")).toBe("csvfile");
  });

  it("ecb_series joins whole keys that differ in one place, as the ECB joins values", async () => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: () => ({ status: 200, text: "KEY,OBS_VALUE\n" }) });
    const path = async (key: string) => { await core.registry.get("ecb")!.module.tools!.series!.handler({ flow: "IRS", key }, core.pipeline.context("ecb", undefined, GET)); return decodeURIComponent(core.requests.at(-1)!.url.pathname).split("/").pop(); };
    expect(await path("M.DE.L.Z+M.FR.L.Z+M.IT.L.Z")).toBe("M.DE+FR+IT.L.Z");
    for (const same of ["M.DE+FR.L.Z", "M.DE.L.Z", "M.DE.L.Z+D.FR.L.Z", "M.DE.L.Z+M.FR.L"]) expect(await path(same)).toBe(same);
  });

  it("ecb: csvdata/dataonly defaults, caller may override", async () => {
    const { r } = await getOnce("ecb", "/service/data/EXR/D.USD.EUR.SP00.A", { format: "jsondata" });
    expect(r.url.searchParams.get("format")).toBe("jsondata");
    expect(r.url.searchParams.get("detail")).toBe("dataonly");
  });

  it("defillama: the path prefix picks the host", async () => {
    const c = await core();
    const host = async (path: string) => {
      await c.pipeline.call({ connector: "defillama", method: "GET", path }, GET);
      return c.requests.at(-1)!.url.host;
    };
    expect(await host("/v2/chains")).toBe("api.llama.fi");
    expect(await host("/stablecoins")).toBe("stablecoins.llama.fi");
    expect(await host("/stablecoincharts/all")).toBe("stablecoins.llama.fi");
    expect(await host("/prices/current/coingecko:bitcoin")).toBe("coins.llama.fi");
    expect(await host("/pools")).toBe("yields.llama.fi");
    await c.registry.get("defillama")!.module.tools!.prices!.handler({ coins: "coingecko:bitcoin,ethereum:0xabc" }, c.pipeline.context("defillama", undefined, GET));
    expect(c.requests.at(-1)!.url.pathname).toBe("/prices/current/coingecko:bitcoin,ethereum:0xabc");
    expect(c.requests.at(-1)!.url.host).toBe("coins.llama.fi");
  });

  it("hyperliquid: hyperliquid_info posts a JSON body with only the given fields, as a read", async () => {
    const c = await core();
    const env = await c.registry.get("hyperliquid")!.module.tools!.info!.handler(
      { type: "candleSnapshot", req: { coin: "BTC", interval: "1h", startTime: 1 } }, c.pipeline.context("hyperliquid", undefined, GET));
    const r = c.requests[0]!;
    expect(r.method).toBe("POST");
    expect(r.url.toString()).toBe("https://api.hyperliquid.xyz/info");
    expect(JSON.parse(r.body!)).toEqual({ type: "candleSnapshot", req: { coin: "BTC", interval: "1h", startTime: 1 } });
    expect(env).toMatchObject({ ok: true, effect: "read" });
  });

  it("treasury: endpoint segments kept, page[size] and the fields parameter from columns", async () => {
    const c = await core();
    await c.registry.get("treasury")!.module.tools!.dataset!.handler({ endpoint: "v2/accounting/od/debt_to_penny", columns: "record_date,tot_pub_debt_out_amt", sort: "-record_date" }, c.pipeline.context("treasury", undefined, GET));
    const r = c.requests[0]!;
    expect(r.url.pathname).toBe("/services/api/fiscal_service/v2/accounting/od/debt_to_penny");
    expect(r.url.searchParams.get("fields")).toBe("record_date,tot_pub_debt_out_amt");
    expect(r.url.searchParams.get("page[size]")).toBe("100");
  });

  it("yahoo_ranking gives one row per company, largest first; yahoo_financials joins the items by period", async () => {
    const q = (symbol: string, longName: string, marketCap: number) => ({ symbol, longName, marketCap, regularMarketPrice: 10, regularMarketChangePercent: 1, regularMarketVolume: 5, currency: "USD" });
    const pt = (asOfDate: string, raw: number) => ({ asOfDate, currencyCode: "KRW", reportedValue: { raw } });
    const c = await core({ respond: (r) => r.url.pathname.includes("screener")
      ? { status: 200, json: { finance: { result: [{ quotes: [q("AAPL", "Apple", 9), q("GOOGL", "Alphabet", 8), q("GOOG", "Alphabet", 7), q("MSFT", "Microsoft", 6)] }] } } }
      : { status: 200, json: { timeseries: { result: [
        { meta: { type: ["annualNetIncome"] }, annualNetIncome: [pt("2025-12-31", 3), pt("2024-12-31", 2)] },
        { meta: { type: ["annualTotalRevenue"] }, annualTotalRevenue: [null, pt("2025-12-31", 30)] },
        { meta: { type: ["annualGrossProfit"] }, annualGrossProfit: [pt("2024-12-31", 9)] }, { meta: { type: ["annualCostOfRevenue"] }, annualCostOfRevenue: [pt("2024-12-31", 11)] },
        { meta: { type: ["annualOperatingIncome"] }, annualOperatingIncome: [pt("2024-12-31", 5), pt("2025-12-31", 6)] }, { meta: { type: ["annualTotalOperatingIncomeAsReported"] }, annualTotalOperatingIncomeAsReported: [pt("2024-12-31", -4)] }] } } } });
    const t = c.registry.get("yahoo")!.module.tools!, ctx = c.pipeline.context("yahoo", undefined, GET);
    const top = await t.ranking!.handler({ limit: 3 }, ctx) as unknown as { data: Array<Record<string, unknown>> };
    expect(top.data.map((x) => x.symbol)).toEqual(["AAPL", "GOOGL", "MSFT"]);
    expect(top.data[1]!.other_symbols).toEqual(["GOOG"]);
    expect(c.requests[0]!.url.searchParams.get("scrIds")).toBe("largest_market_cap");
    const fin = await t.financials!.handler({ symbol: "005930.ks", period: "annual" }, ctx) as unknown as { data: unknown; unit: string; note: string };
    expect(fin.data).toEqual([
      { period_end: "2024-12-31", revenue: 20, gross_profit: 9, operating_income: -4, operating_income_without_one_offs: 5, net_income: 2 },
      { period_end: "2025-12-31", revenue: 30, gross_profit: null, operating_income: 6, net_income: 3 }]);
    expect(fin.note).toContain("for 2025-12-31 Yahoo has only its own");
    expect(fin.unit).toBe("KRW");
    expect(c.requests[1]!.url.pathname).toMatch(/timeseries\/005930\.KS$/);
  });

  it("yahoo: chart path with an encoded symbol and a browser-like user agent", async () => {
    const c = await core();
    await c.registry.get("yahoo")!.module.tools!.chart!.handler({ symbol: "^GSPC", range: "1mo" }, c.pipeline.context("yahoo", undefined, GET));
    const r = c.requests[0]!;
    expect(r.url.pathname).toBe("/v8/finance/chart/%5EGSPC");
    expect(r.headers["user-agent"]).toBe("Mozilla/5.0");
  });

  it("upbit: upbit_candles keeps minutes/<unit> as a path", async () => {
    const c = await core();
    await c.registry.get("upbit")!.module.tools!.candles!.handler({ market: "krw-btc", interval: "minutes/60" }, c.pipeline.context("upbit", undefined, GET));
    const r = c.requests[0]!;
    expect(r.url.pathname).toBe("/v1/candles/minutes/60");
    expect(r.url.searchParams.get("market")).toBe("KRW-BTC");
    expect(r.url.searchParams.get("count")).toBe("200");
  });
});

it("datagokr_stock_price asks for one market only when told to", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "datagokr.default.service_key": "fakeServiceKey123456" }, respond: () => ({ status: 200, json: { response: { header: { resultCode: "00", resultMsg: "NORMAL SERVICE." }, body: { totalCount: 0, items: "" } } } }) });
  const ask = async (args: Record<string, unknown>) => { await core.registry.get("datagokr")!.module.tools!.stock_price!.handler(args, core.pipeline.context("datagokr", undefined, GET)); return core.requests.at(-1)!.url.searchParams.get("mrktCls"); };
  expect(await ask({ date: "20261130", market: "KOSDAQ" })).toBe("KOSDAQ");
  expect(await ask({ date: "20261127" })).toBeNull();
});

describe("built-in catalog: HTTP-200 errors", () => {
  const cases: Array<[string, string, FakeReply, RegExp]> = [
    ["alphavantage", "/query", { status: 200, json: { Note: "Thank you for using Alpha Vantage! Our standard API rate limit is 25 requests per day." } }, /Alpha Vantage: Thank you/],
    ["alphavantage", "/query", { status: 200, json: { "Error Message": "Invalid API call." } }, /Alpha Vantage: Invalid API call/],
    ["anthropic", "/v1/models", { status: 400, json: { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low" }, request_id: "req_1" } }, /Claude API invalid_request_error: Your credit balance/],
    ["bea", "/api/data", { status: 200, json: { BEAAPI: { Results: { Error: { APIErrorCode: "3" } } } } }, /BEA error: .*APIErrorCode/],
    ["bls", "/publicAPI/v2/timeseries/data/X", { status: 200, json: { status: "REQUEST_NOT_PROCESSED", message: ["daily threshold"] } }, /BLS REQUEST_NOT_PROCESSED: .*daily threshold/],
    ["cmc", "/v1/key/info", { status: 200, json: { status: { error_code: 1002, error_message: "API key missing." } } }, /CoinMarketCap 1002: API key missing/],
    ["datagokr", "/1160100/x", { status: 200, text: "<OpenAPI_ServiceResponse><cmmMsgHeader><returnReasonCode>05</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>" }, /data\.go\.kr (?:error|05: SERVICETIMEOUT_ERROR\. The agency)/],
    ["datagokr", "/1160100/x", { status: 200, text: "<OpenAPI_ServiceResponse><cmmMsgHeader><returnReasonCode>30</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>" }, /not approved for this service.*활용신청/],
    ["datagokr", "/1160100/x", { status: 200, json: { response: { header: { resultCode: "10", resultMsg: "INVALID" } } } }, /data\.go\.kr 10: INVALID/],
    ["ecos", "/api/StatisticSearch/{key}/json/kr/1/1/X", { status: 200, json: { RESULT: { CODE: "ERROR-100", MESSAGE: "bad key" } } }, /ECOS ERROR-100: bad key/],
    ["finnhub", "/api/v1/quote", { status: 200, json: { error: "You don't have access to this resource." } }, /Finnhub: You don't have access/],
    ["massive", "/v1/marketstatus/now", { status: 200, json: { status: "NOT_AUTHORIZED", message: "Your plan doesn't include this data timeframe" } }, /Massive NOT_AUTHORIZED: Your plan/],
    ["opendart", "/api/list.json", { status: 200, json: { status: "010", message: "bad key" } }, /OpenDART 010: bad key/],
    ["openrouter", "/api/v1/key", { status: 200, json: { error: { code: 402, message: "Insufficient credits" } } }, /OpenRouter 402: Insufficient credits/],
    ["tiingo", "/api/test", { status: 200, json: { detail: "Invalid token." } }, /Tiingo: Invalid token/],
    ["twelvedata", "/quote", { status: 200, json: { status: "error", code: 400, message: "symbol not found" } }, /Twelve Data 400: symbol not found/],
    ["worldbank", "/v2/country/XX/indicator/NOPE", { status: 200, json: [{ message: [{ id: "120", key: "Invalid value" }] }] }, /World Bank: .*Invalid value/],
    ["bybit", "/v5/market/tickers", { status: 200, json: { retCode: 10001, retMsg: "params error" } }, /Bybit 10001: params error/],
    ["okx", "/api/v5/public/funding-rate", { status: 200, json: { code: "51001", msg: "Instrument ID does not exist" } }, /OKX 51001: Instrument/],
    ["deribit", "/api/v2/public/get_index_price", { status: 200, json: { error: { code: 10028, message: "too_many_requests" } } }, /Deribit 10028: too_many_requests/],
    ["yahoo", "/v8/finance/chart/NOPE", { status: 200, json: { chart: { result: null, error: { code: "Not Found", description: "No data found" } } } }, /Yahoo Not Found: No data found/],
  ];
  it.each(cases)("%s %s", async (id, path, reply, message) => {
    const { env } = await getOnce(id, path, undefined, reply);
    expect(env).toMatchObject({ ok: false, cause: "upstream_error" });
    expect(String(env.error)).toMatch(message);
  });

  it("successful answers are not mistaken for errors", async () => {
    const ok: Array<[string, string, unknown]> = [
      ["bybit", "/v5/market/time", { retCode: 0, retMsg: "OK", result: {} }],
      ["okx", "/api/v5/public/time", { code: "0", msg: "", data: [] }],
      ["opendart", "/api/company.json", { status: "000", message: "정상" }],
      ["cmc", "/v1/key/info", { status: { error_code: 0, error_message: null }, data: {} }],
      ["datagokr", "/1160100/x", { response: { header: { resultCode: "00", resultMsg: "NORMAL SERVICE." }, body: {} } }],
      ["bls", "/publicAPI/v2/timeseries/data/X", { status: "REQUEST_SUCCEEDED", Results: {} }],
      ["yahoo", "/v8/finance/chart/AAPL", { chart: { result: [], error: null } }],
      ["worldbank", "/v2/country/KR/indicator/X", [{ page: 1 }, []]],
    ];
    for (const [id, path, json] of ok) {
      const { env } = await getOnce(id, path, undefined, { status: 200, json });
      expect(env.ok, id).toBe(true);
    }
  });
});

describe("built-in catalog: effects", () => {
  // One core for all: classifying reads the definitions only, and a core for each of the connectors took 20 s on a busy PC.
  let shared: ReturnType<typeof core> | undefined;
  const classify = async (id: string, method: string, path: string) => {
    const c = await (shared ??= core());
    const origin = Object.values(c.registry.get(id)!.def.hosts)[0]!;
    return c.effects.classify({ origin, method, path, connector: id }).effect;
  };

  it("reads with GET everywhere, and hyperliquid POST /info is a read", async () => {
    for (const id of CATALOG) expect(await classify(id, "GET", "/anything"), id).toBe("read");
    expect(await classify("hyperliquid", "POST", "/info")).toBe("read");
  });

  it("anthropic: counting tokens is a read, answers, batches and files are writes", async () => {
    expect(await classify("anthropic", "POST", "/v1/messages/count_tokens")).toBe("read");
    for (const p of ["messages", "messages/batches", "files"]) expect(await classify("anthropic", "POST", `/v1/${p}`), p).toBe("write");
  });

  it("openrouter: calls that only compute are reads, charged generations are writes, buying credits waits for approval", async () => {
    for (const p of ["decisions", "embeddings", "rerank"]) expect(await classify("openrouter", "POST", `/api/v1/${p}`), p).toBe("read");
    for (const p of ["chat/completions", "responses", "messages", "images", "videos", "keys"]) expect(await classify("openrouter", "POST", `/api/v1/${p}`), p).toBe("write");
    expect(await classify("openrouter", "POST", "/api/v1/credits/purchases")).toBe("trade");
  });

  it("only the exchanges' real order paths are trades", async () => {
    expect(await classify("hyperliquid", "POST", "/exchange")).toBe("trade");
    expect(await classify("upbit", "POST", "/v1/orders")).toBe("trade");
    expect(await classify("deribit", "GET", "/api/v2/private/buy")).toBe("trade");
    expect(await classify("deribit", "GET", "/api/v2/private/get_positions")).toBe("read");
    expect(await classify("yahoo", "POST", "/v8/finance/chart/AAPL")).toBe("write");   // money: false
  });

  it("get on hyperliquid with POST /info is sent; POST /exchange through send is held as a trade", async () => {
    const c = await core();
    const read = await c.pipeline.call({ connector: "hyperliquid", method: "POST", path: "/info", body: { type: "allMids" } }, GET);
    expect(read).toMatchObject({ ok: true, effect: "read" });
    const trade = await c.pipeline.call({ connector: "hyperliquid", method: "POST", path: "/exchange", body: { action: {} } }, SEND);
    expect(trade).toMatchObject({ ok: false, cause: "needs_approval", effect: "trade" });
    expect(c.requests.map((r) => r.url.pathname)).toEqual(["/info"]);
  });
});

describe("the inputs of the built-in tools", () => {
  it("none has the name of an option every answer takes: both would act on it", async () => {
    // valuemap_trades({offset: 200}) left out 200 sales itself, then 200 of the rest were left out of its answer: nothing was left.
    const c = await core({}), taken = ["offset", "fields", "where", "fmt", "max_chars", "save", "all", "max_pages"], both: string[] = [];
    for (const id of ALL_IDS) {
      const loaded = c.registry.get(id); if (loaded === undefined) continue;
      for (const [name, t] of Object.entries(loaded.module.tools ?? {})) for (const k of Object.keys(t.input ?? {})) if (taken.includes(k)) both.push(`${id}_${name}.${k}`);
    }
    expect(both).toEqual([]);
  });
});
