// The brokers' own API lists (CatalogEntry): describe(connector, search) and find reach the functions that have no
// tool of their own, so an agent can learn a TR code and its path without reading the provider's site.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import type { CatalogEntry } from "../../src/connectors/api.js";
import { searchCatalog } from "../../src/connectors/catalog.js";
import { TOPICS, topicTools } from "../../src/connectors/topics.js";
import { catalogFileOf } from "../../src/connectors/registry.js";
import { brief, briefFor } from "../../src/mcp/tools/find.js";
import { registerCoreTools, type AdminLinks } from "../../src/mcp/tools/index.js";
import { VERSION } from "../../src/version.js";
import { connect, text } from "../helpers/mcp.js";
import { ECHO, ECHO2 } from "../helpers/fixtures.js";

const links: AdminLinks = { secretUrl: () => "http://127.0.0.1:7662/?t=x", open: async () => true, adminUrl: () => "http://127.0.0.1:7662/?t=a", approvalUrl: () => "http://127.0.0.1:7662/?t=p" };
const REGISTER: Parameters<typeof connect>[0] extends infer O ? O extends { register?: infer R } ? R : never : never = (ts, k) => registerCoreTools(ts, k, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
const tc = () => connect({ core: REAL, register: REGISTER });

const REAL = { builtinDir: join(__dirname, "..", "..", "connectors"), builtinModules: BUILTIN_MODULES };
const SIZES: Record<string, number> = { kiwoom: 337, kis: 271, dbsec: 113, nhplug: 55, binance: 727, bybit: 449, okx: 237, upbit: 63, bithumb: 42, hyperliquid: 35, defillama: 29,
  coingecko: 111, twelvedata: 187, deribit: 187, dbnomics: 9, treasury: 186, fred: 31, alphavantage: 127, krx: 31, opendart: 85, massive: 140, finnhub: 117, cmc: 115, openrouter: 213, tiingo: 40, kbland: 568, naverland: 315, naverpresale: 30 };
const catalogOf = (id: string): CatalogEntry[] => {
  const dir = join(REAL.builtinDir, id, "connector.yaml");
  const file = JSON.parse(readFileSync(catalogFileOf(existsSync(dir) ? dir : join(REAL.builtinDir, `${id}.yaml`)), "utf8")) as { as_of: string; source: string; apis: CatalogEntry[] };
  // Every built-in list says when and from what it was generated (scripts/update-catalogs.py).
  expect(file.as_of).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(file.source).toMatch(/\S/);
  return file.apis;
};

describe("connector API catalogs", () => {
  it("each provider's list sits beside its definition (apis.json), with paths that start with / and a name", () => {
    const sizes = Object.fromEntries(Object.keys(SIZES).map((id) => [id, catalogOf(id).length]));
    expect(sizes).toEqual(SIZES);
    for (const id of Object.keys(SIZES)) {
      for (const e of catalogOf(id)) {
        expect(e.path, `${id} ${e.id}`).toMatch(/^\//);
        expect(e.name.length, `${id} ${e.id}`).toBeGreaterThan(0);
      }
    }
  });

  it("the build ships every API list with the definitions (scripts/connector-files.mjs, used by build.mjs)", async () => {
    // @ts-expect-error a plain .mjs build helper without types
    const { shipsConnectorFile } = (await import("../../scripts/connector-files.mjs")) as { shipsConnectorFile: (f: string) => boolean };
    const files = readdirSync(REAL.builtinDir, { recursive: true, encoding: "utf8" }).map((f) => f.replace(/\\/g, "/"));
    const lists = files.filter((f) => f.endsWith("apis.json"));
    expect(lists.length).toBe(Object.keys(SIZES).length);
    for (const f of lists) expect(shipsConnectorFile(f), f).toBe(true);
    expect(shipsConnectorFile("binance/index.ts")).toBe(false);
  });

  it("search: every word must appear; Korean words match inside compound names; an exact id comes first", () => {
    const kiwoom = catalogOf("kiwoom");
    expect(searchCatalog(kiwoom, "ka10001")[0]!.entry).toMatchObject({ id: "ka10001", path: "/api/dostk/stkinfo" });
    const fills = searchCatalog(kiwoom, "체결");
    expect(fills.length).toBeGreaterThan(3);
    for (const h of fills) expect(JSON.stringify(h.entry)).toContain("체결");
    expect(searchCatalog(kiwoom, "체결 zzzz")).toEqual([]);
    expect(searchCatalog(catalogOf("binance"), "funding rate")[0]!.entry.path).toMatch(/fundingRate/i);
  });

  it("a user connector's <id>.apis.json is read too; a file that is not a list of entries is reported and left out", async () => {
    const list = JSON.stringify([{ id: "q1", method: "GET", path: "/q", name: "Quote one", group: "g", fields: {} }]);
    const c = await connect({ core: { user: { "echo.yaml": ECHO, "echo.apis.json": list, "echo2.yaml": ECHO2, "echo2.apis.json": "{\"no\": 1}" } }, register: REGISTER });
    const r = JSON.parse(text(await c.call("describe", { connector: "echo", search: "quote" })));
    expect(r.data.apis[0]).toMatchObject({ id: "q1", path: "/q" });
    const bad = JSON.parse(text(await c.call("describe", { connector: "echo2", search: "x" })));
    expect(bad).toMatchObject({ ok: false, cause: "bad_request" });
    const st = JSON.parse(text(await c.call("status", {})));
    expect(JSON.stringify(st)).toContain("API list left out");
  });

  it("a list with a header says where it came from: describe and find show its date, source and doc links", async () => {
    const list = JSON.stringify({
      as_of: "2026-12-13", source: "example-sdk abc1234", docs: "https://docs.example.test/api",
      apis: [
        { id: "q1", method: "GET", path: "/q", name: "Quote one", group: "g", fields: {}, doc: "https://docs.example.test/api/q1" },
        { id: "q2", method: "GET", path: "/q2", name: "Quote two", group: "g", fields: {} },
      ],
    });
    const c = await connect({ core: { user: { "echo.yaml": ECHO, "echo.apis.json": list } }, register: REGISTER });
    const r = JSON.parse(text(await c.call("describe", { connector: "echo", search: "quote" })));
    expect(r.data.list).toEqual({ as_of: "2026-12-13", source: "example-sdk abc1234", docs: "https://docs.example.test/api" });
    expect(r.data.apis.find((x: { id: string }) => x.id === "q1").doc).toBe("https://docs.example.test/api/q1");
    expect(r.data.apis.find((x: { id: string }) => x.id === "q2").doc).toBeUndefined();
    const plain = JSON.parse(text(await c.call("describe", { connector: "echo" })));
    expect(plain.data.api_catalog).toMatchObject({ count: 2, as_of: "2026-12-13", source: "example-sdk abc1234", docs: "https://docs.example.test/api" });
    const f = JSON.parse(text(await c.call("find", { query: "quote two" })));
    expect(f.data.find((x: { api_id?: string }) => x.api_id === "q2")).toMatchObject({ doc: "https://docs.example.test/api", as_of: "2026-12-13" });
  });

  it("describe(connector, search) answers matching functions with their fields; describe without it names the catalog", async () => {
    const c = await tc();
    const plain = JSON.parse(text(await c.call("describe", { connector: "dbsec" })));
    expect(plain.data.api_catalog).toMatchObject({ count: 113 });
    expect(plain.data.api_catalog.how).toContain('"search"');
    const r = JSON.parse(text(await c.call("describe", { connector: "dbsec", search: "일차트" })));
    expect(r.data.apis[0]).toMatchObject({ id: "CHARTDAY", method: "POST", path: "/api/v1/quote/kr-chart/day" });
    expect(Object.keys(r.data.apis[0].fields)).toContain("InputIscd1");
    const none = JSON.parse(text(await c.call("describe", { connector: "yahoo", search: "x" })));
    expect(none).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("find lists catalog functions after connectors and tools, with where to call them", async () => {
    const c = await tc();
    const r = JSON.parse(text(await c.call("find", { query: "주식기본정보" })));
    const api = r.data.find((e: { type: string; connector?: string }) => e.type === "api" && e.connector === "kiwoom");
    expect(api).toMatchObject({ api_id: "ka10001", path: "/api/dostk/stkinfo", method: "POST" });
    const only = JSON.parse(text(await c.call("find", { query: "balance", kind: "api" })));
    expect(only.data.length).toBeGreaterThan(0);
    for (const e of only.data) expect(e.type).toBe("api");
  });

  it("find answers everyday words, Korean ones too, with the tools for them", async () => {
    const t = await tc();
    const top = async (query: string): Promise<string[]> => (JSON.parse(text(await t.client.callTool({ name: "find", arguments: { query, limit: 6 } }) as never)) as { data: { id: string }[] }).data.map((d) => d.id);
    expect((await top("원달러 환율"))[0]).toBe("yahoo_chart");
    expect((await top("삼성전자 주가 알려줘"))[0]).toBe("kis_quote");
    expect((await top("비트코인 김치 프리미엄")).slice(0, 3)).toEqual(expect.arrayContaining(["upbit_ticker", "binance_ticker"]));
    expect((await top("미국 실업률"))[0]).toBe("fred_series");
    expect((await top("한국 실업률"))[0]).toMatch(/^(?:kosis_data|kosis_search|ecos_series)$/);
    expect((await top("일본 물가상승률"))[0]).toBe("imf_data");
    expect((await top("monthly CPI inflation")).slice(0, 2)).toContain("imf_data");
    expect((await top("코스피 시총 상위 종목"))[0]).toBe("kis_ranking");
    expect((await top("펀딩비 제일 높은 코인"))[0]).toBe("binance_ranking");
    expect((await top("오늘 급등주"))[0]).toBe("kis_ranking");
    expect((await top("삼성전자 외국인 지분율"))[0]).toBe("kis_quote");
    expect((await top("세계 금 보유량 상위 나라"))[0]).toBe("imf_data");
    expect((await top("서울 전세가율"))[0]).toBe("kbland_series");
    expect((await top("전국 미분양 주택"))[0]).toBe("kosis_data");
    expect((await top("외국인 순매수"))[0]).toBe("kis_daily");
    expect((await top("한국 무역수지"))[0]).toBe("kosis_data");
    expect((await top("내일 비 와?"))[0]).toBe("openmeteo_forecast");
    expect((await top("지하철 언제 와"))[0]).toBe("seoul_subway_arrival");
    expect((await top("will it rain tomorrow"))[0]).toBe("openmeteo_forecast");
    for (const [q, tool] of [["우리나라 인구", "kosis_search"], ["출산율", "kosis_search"], ["반도체 수출액", "kosis_data"], ["자동차 수출", "ecos_series"], ["통화량 M2", "ecos_series"], ["대출 이자", "ecos_series"], ["S&P 500", "yahoo_chart"], ["미결제약정", "binance_open_interest"], ["해외여행 추천", "wikivoyage_guide"]] as const) expect((await top(q))[0], q).toBe(tool);
    const answer = async (query: string): Promise<{ data: unknown[]; hints?: string[] }> => JSON.parse(text(await t.client.callTool({ name: "find", arguments: { query } }) as never));
    // What no connector does is done by Sonbal's own tools, and a search that finds nothing says what to do next.
    expect((await answer("웹페이지 읽기")).hints?.join(" ")).toContain("read_url");
    for (const q of ["write file", "save csv to disk", "파일로 저장"]) expect((await answer(q)).hints?.join(" "), q).toContain("save: \"<name>.csv\"");
    expect((await answer("로그인해서 다운로드")).hints?.join(" ")).toContain("browser");
    const none = await answer("쿼카 사육사");
    expect(none.data).toEqual([]);
    expect(none.hints?.join(" ")).toMatch(/find\(""\).*English/);
    // A word that means something else there does not pull in its other subject.
    for (const q of ["binance trade history", "binance exchange info", "binance open interest"]) expect((await top(q))[0], q).toMatch(/^binance/);
    // A single syllable says nothing by itself; a name still leads to its connector.
    expect(await top("와")).not.toContain("richgo_get_apartment_overview");
    expect((await top("fred"))[0]).toBe("fred");
    expect((await top("binance funding"))[0]).toMatch(/^(?:binance|crypto_funding|binance_funding)/);
  });

  it("a connector without keys stays out of the lists, and is still found by its name", async () => {
    const c = await tc();
    const find = async (query: string, more: object = {}): Promise<any> => JSON.parse(text(await c.call("find", { query, ...more })));
    const all = (await find("")).data;
    expect(all.list.every((x: { usable: boolean }) => x.usable)).toBe(true);
    expect(all.notes.join(" ")).toMatch(/\d+ more need a key or a sign-in the user has not added/);
    const fred = await find("fred");
    expect(fred.data[0]).toMatchObject({ id: "fred", usable: false });
    // When it fits best the agent is told to say so once; when something in use fits, nothing is said.
    expect(fred.hints.join(" ")).toContain('fred fits best but needs a key');
    expect((await find("전자공시")).hints?.join(" ")).toContain('secret_request("opendart")');
    expect(((await find("upbit ticker")).hints ?? []).join(" ")).not.toContain("needs a key");
    // One that matches no better than something in use is not worth its words.
    const hits = (await find("candles")).data.filter((e: { type: string }) => e.type !== "map" && e.type !== "api");
    const first = hits.findIndex((e: { usable: boolean }) => e.usable);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(hits.slice(first).every((e: { usable: boolean }) => e.usable)).toBe(true);
  });

  it("a service that does nothing before a sign-in is not in use until then, and find says how to sign in", async () => {
    const c = await tc();
    const find = async (query: string): Promise<any> => JSON.parse(text(await c.call("find", { query })));
    expect((await find("")).data.list.map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining(["trivago"]));
    for (const id of ["slicktrip", "tineo", "otto", "letsfg"]) expect((await find("")).data.list.some((x: { id: string }) => x.id === id), id).toBe(false);
    const r = await find("slicktrip");
    expect(r.data[0]).toMatchObject({ id: "slicktrip", usable: false });
    expect(r.hints.join(" ")).toContain('oauth_connect("slicktrip")');
  });

  it("a wide word (일정) gives way to what the schedule is about", () => {
    expect([...topicTools("ETF 분배금 일정").keys()].slice(0, 2)).toEqual(["yahoo_chart", "seibro_call"]);
    for (const q of ["ETF 분배금 일정", "아파트 청약 일정", "공휴일 일정", "공모주 청약 일정"]) expect([...topicTools(q).keys()].filter((n) => /calendar_(?:events|add)$/.test(n)), q).toEqual([]);
    expect([...topicTools("내일 일정 추가").keys()]).toContain("kakao_calendar_add");
    expect([...topicTools("공모주 청약 일정").keys()][0]).toBe("opendart_filings");
    expect([...topicTools("공모주 청약 일정").keys()].filter((n) => n.startsWith("naverpresale"))).toEqual([]);
  });

  it("every tool a topic names is one of a connector that exists", () => {
    const ids = readdirSync(REAL.builtinDir).map((f) => f.replace(/\.yaml$/, ""));
    for (const topic of TOPICS) for (const name of topic.tools) expect(ids.some((id) => name === id || name.startsWith(`${id}_`)), name).toBe(true);
  });

  it("find gives the start of a very long tool description, whole sentences, and says where the rest is", () => {
    const long = `Search flights once the dates are known. ${"Ask for whatever is missing in one question. ".repeat(40)}`;
    expect(brief(long).length).toBeLessThan(480);
    expect(brief(long)).toMatch(/^Search flights once the dates are known\..*question\. \[\.\.\.\] \(describe shows the rest\)$/);
    expect(brief("Short.")).toBe("Short.");
  });

  it("find shows the part of a long description that was asked for, when its start does not have it", () => {
    const long = `Daily bars of a stock. ${"One more word on bars. ".repeat(30)}Net buying by foreigners (외국인 순매수) is in get({path: "/x"}). The unit is a million won. ${"The rest. ".repeat(150)}`;
    const shown = briefFor(long, ["코스피", "외국인", "순매수"]);
    expect(shown).toMatch(/^Daily bars of a stock\..* \[\.\.\.\] Net buying by foreigners \(외국인 순매수\) is in get\(\{path: "\/x"\}\)\. The unit is a million won\..*\[\.\.\.\] \(describe shows the rest\)$/);
    expect(shown.length).toBeLessThan(1_700);
    expect(briefFor(long, ["bars"])).toBe(brief(long));
    expect(briefFor(long, ["nothing"])).toBe(brief(long));
  });
  it("the way to foreigners' net buying is in find's first answer", async () => {
    const c = await connect({ core: { ...REAL, secrets: { "kis.default.app_key": "k", "kis.default.app_secret": "s" } }, register: REGISTER });
    const r = JSON.parse(text(await c.call("find", { query: "코스피 외국인 순매수" })));
    expect(r.data[0]).toMatchObject({ id: "kis_daily", title: expect.stringContaining("inquire-investor-daily-by-market") });
    expect(r.data[0]).not.toHaveProperty("full");
  });
});
