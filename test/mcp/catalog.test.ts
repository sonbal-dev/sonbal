// The brokers' own API lists (CatalogEntry): describe(connector, search) and find reach the functions that have no
// tool of their own, so an agent can learn a TR code and its path without reading the provider's site.
import { ownTools } from "../../src/connectors/topics.js";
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
  coingecko: 111, twelvedata: 187, deribit: 187, dbnomics: 9, treasury: 186, fred: 31, alphavantage: 127, krx: 31, opendart: 85, massive: 140, finnhub: 117, cmc: 115, openrouter: 213, tiingo: 40, kbland: 603, naverland: 315, naverpresale: 30 };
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
    // No API list: the connector's own tools are looked through, those whose name matches first.
    const own = JSON.parse(text(await c.call("describe", { connector: "yahoo", search: "chart" })));
    expect(own.data.tools[0]).toMatchObject({ name: "yahoo_chart", input: { symbol: expect.anything() } });
    const none = JSON.parse(text(await c.call("describe", { connector: "yahoo", search: "zzqq" })));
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
    expect((await top("서울 전세가율"))[0]).toMatch(/^(?:kbland_region_price|rone_data)$/);
    expect((await top("강남구 평당가 비싼 동"))[0]).toBe("kbland_region_price");
    expect((await top("전국 미분양 주택"))[0]).toBe("kosis_data");
    expect((await top("외국인 순매수"))[0]).toBe("kis_daily");
    expect((await top("한국 무역수지"))[0]).toBe("kosis_data");
    expect((await top("내일 비 와?"))[0]).toBe("openmeteo_forecast");
    expect((await top("지하철 언제 와"))[0]).toBe("seoul_subway_arrival");
    expect((await top("will it rain tomorrow"))[0]).toBe("openmeteo_forecast");
    for (const [q, tool] of [["우리나라 인구", "kosis_search"], ["출산율", "kosis_search"], ["반도체 수출액", "kosis_data"], ["자동차 수출", "ecos_series"], ["수출 품목별 증감", "ecos_change"], ["고속버스 요금", "kobus_timetable"], ["국민연금이 산 종목", "opendart_holder_changes"], ["서울 아파트 거래량", "datagokr_apt_volume"], ["통화량 M2", "ecos_series"], ["대출 이자", "ecos_series"], ["S&P 500", "yahoo_chart"], ["미결제약정", "binance_open_interest"], ["해외여행 추천", "wikivoyage_guide"]] as const) expect((await top(q))[0], q).toBe(tool);
    const answer = async (query: string): Promise<{ data: unknown[]; hints?: string[] }> => JSON.parse(text(await t.client.callTool({ name: "find", arguments: { query } }) as never));
    // The exchange's own table of offering prices is a web page, and correlations are align's work.
    for (const q of ["새로 상장한 회사 공모가", "공모주 첫날 수익률", "신규상장 종목"]) expect(JSON.stringify((await answer(q)).hints), q).toMatch(/pubprcCmpStkprcByIssueSub.*38\.co\.kr/);
    for (const q of ["강서구 공공 전세집 보증금 1억 5천", "LH SH 전세임대 장기전세 입주자모집공고", "행복주택 모집 공고"]) expect(JSON.stringify((await answer(q)).hints), q).toMatch(/kbland_hug_leases.*apply\.lh\.or\.kr/);
    for (const q of ["강남구 전세 시세", "전세가율 순위"]) expect(JSON.stringify((await answer(q)).hints) ?? "", q).not.toContain("kbland_hug_leases");
    for (const q of ["내일 서울 부산 KTX 첫차", "SRT 시간표", "기차 막차 시간"]) expect(JSON.stringify((await answer(q)).hints), q).toContain("makka.co.kr/train/seoul/busan?date=");
    expect(JSON.stringify((await answer("지하철 막차")).hints) ?? "").not.toContain("makka");
    for (const [q, site] of [["전국 평균 휘발유 가격", "opinet.co.kr"], ["김포공항 주차장 지금 자리 있어?", "airport.co.kr/gimpo"], ["제주공항 주차", "jeju/cms"], ["택배 송장번호로 조회", "trace.cjlogistics.com"], ["강원도 산불 위험", "forestfire.nifos.go.kr"], ["지난주 로또 당첨번호", "dhlottery.co.kr"], ["인천공항 출국장 혼잡 실시간", "airport.kr/ap_ko/6651"], ["강남역 근처 지금 문 연 약국", "search.naver.com"], ["일요일에 여는 약국", "search.naver.com"], ["강남역 근처 지금 문 연 약국", "place_url"], ["올해 최저임금", "minimumwage.go.kr"], ["디딤돌대출 금리랑 조건 알려줘", "FP05030101.jsp"], ["어젯밤 나스닥 왜 떨어졌어?", "ssc=tab.news.all"], ["엔비디아 급등 이유", "ssc=tab.news.all"], ["청년 전세대출 조건", "enhuf.molit.go.kr"], ["올해 서울시 전기차 보조금 얼마야?", "initPsLocalCarPirceAction"], ["올해 근로장려금 신청 조건이 어떻게 돼?", "nts.go.kr"], ["이번 주말 영화 예매율 1위", "kobis.or.kr"], ["요즘 베스트셀러", "yes24.com"], ["다음 주 실적 발표 일정", "api.nasdaq.com"], ["이번 주 경제지표 발표 일정", "ff_calendar_thisweek"], ["하이닉스 영업이익 컨센서스", "comp.wisereport.co.kr"], ["지난달 수출에서 반도체 비중", "korea.kr/briefing"], ["금통위 다음 일정", "crncyPolicyDrcMtg"], ["공공데이터 지하철 승하차 엑셀 파일", "selectDataSetList.do"]] as const) expect(JSON.stringify((await answer(q)).hints), q).toContain(site);
    const own = (q: string): string => ownTools(q, () => true).join(" ");
    for (const [q, said] of [["자동차세 배기량 세율", "지방세법/제127조"], ["6억 아파트 취득세", "지방세법/제11조"], ["증여세 얼마", "제53조"], ["1주택 비과세 아파트", "제89조"], ["임차권등기명령 신청 서류", "easylaw.go.kr"], ["집주인이 보증금을 안 줘요", "easylaw.go.kr"], ["개명 신청 방법", "easylaw.go.kr"], ["여권 재발급 며칠 걸려", "plus.gov.kr/search"], ["전입신고 방법", "plus.gov.kr/search"], ["우체국 택배 5kg 제주 요금", "parcel.epost.go.kr"], ["전세보증보험 보증료", "khug.or.kr"], ["운전면허 갱신 수수료", "selectDiGuide01"], ["헬스장 환불 규정", "소비자분쟁해결기준"], ["아기 예방접종 일정", "예방접종의 실시기준 및 방법"], ["국민연금 예상 수령액", "UHKD7202P0"], ["국민연금 노후 연금액 계산", "UHKD7202P0"], ["korea national pension benefit estimate", "UHKD7202P0"], ["정보처리기사 시험 일정", "crf021"], ["정보처리기사 내년 시험", "announced every late November"], ["수능 일정", "suneung.re.kr"], ["공공기관 채용 공고", "job.alio.go.kr"], ["식품 리콜 회수", "foodsafetykorea"], ["arxiv papers search", "export.arxiv.org"], ["pubmed literature search", "pubmed.ncbi"], ["뮤지컬 예매 순위", "kopis.or.kr"], ["서울 문화행사", "culture.seoul.go.kr"], ["전기차 완속 충전 요금", "148967451"]] as const) expect(own(q), q).toContain(said);
    expect(own("아파트 실거래가")).not.toContain("law.go.kr");
    for (const q of ["울산 남구에서 올해 제일 많이 떨어진 아파트 34평", "세종시에서 올해 제일 많이 오른 아파트 25평", "전세가 많이 오른 단지"]) expect(own(q), q).toContain("datagokr_apt_moves");
    for (const q of ["부천 중동 구축 아파트 중에 주차 넉넉한 데", "계단식 아파트 전세"]) expect(own(q), q).toContain("parking_min");
    expect(own("아파트 이중주차 견인")).not.toContain("parking_min");
    for (const q of ["올해 많이 오른 종목", "아파트 34평 시세", "왜 집값이 올랐어"]) expect(own(q), q).not.toContain("datagokr_apt_moves");
    for (const [q, part] of [["강남역 2호선 막차 시간", "SearchLastTrainTimeByIDService"], ["지하철 첫차", "SearchSTNTimeTableByIDService"], ["350kWh 전기요금", "CYEEHP00101"], ["타이레놀 이부프로펜 같이 먹어도 돼", "nedrug.mfds.go.kr/searchDrug"],
      ["나라장터 인공지능 용역 입찰공고", "getBidPblancListInfoServcPPSSrch"], ["ECB monetary policy decision", "govcdec/mopo"], ["유럽중앙은행 금리 결정", "govcdec/mopo"], ["KODEX 200 구성종목 비중", "inquire-component-stock-price"], ["ETF 구성종목", "inquire-component-stock-price"]] as const) expect(own(q), q).toContain(part);
    for (const [q, part] of [["서울역 근처 맛집", "SearchLastTrain"], ["KTX 막차 부산역", "SearchLastTrain"], ["한전 주가", "CYEEHP"], ["예약 방법", "nedrug"], ["계약 효능", "nedrug"], ["ETF 순자산", "inquire-component"], ["연말정산 환급", "소비자분쟁"], ["전기차 판매량", "148967451"], ["개인연금 상품", "UHKD7202P0"], ["국민연금 보유 지분", "UHKD7202P0"], ["국민연금 삼성전자 지분율", "UHKD7202P0"], ["IT 회사 채용 공고", "job.alio"], ["자동차 리콜", "foodsafetykorea"], ["시험 성적", "crf021"]] as const) expect(own(q), q).not.toContain(part);
    for (const q of ["Bank of England next decision date", "영국은행 금리 결정 언제", "BoE MPC dates 2027"]) expect(own(q), q).toContain("upcoming-mpc-dates");
    for (const q of ["일본은행 금리 결정 회의 일정", "BOJ meeting schedule"]) expect(own(q), q).toContain("mpmsche_minu");
    for (const q of ["월세 세액공제", "연말정산 의료비 공제 한도", "신용카드 소득공제 얼마까지", "연말정산 바뀐 점", "기부금 세액공제율"]) expect(own(q), q).toContain("law_articles");
    for (const q of ["세금 뉴스", "삼성전자 공제회"]) expect(own(q), q).not.toContain("law_articles");
    expect(own("이번 달 전기요금 350kWh")).toContain("연료비조정단가");
    for (const q of ["12월 1~20일 수출 반도체", "이달 1~10일 수출입 현황", "관세청 수출 잠정치"]) expect(own(q), q).toContain("korea.kr/briefing/pressReleaseList.do");
    for (const q of ["손흥민 최근 경기 골", "토트넘 다음 경기 일정", "soccer football match results schedule", "NBA scores last night", "오타니 홈런 몇 개", "프리미어리그 경기 결과"]) expect(own(q), q).toContain("espn.com");
    for (const q of ["경기도 아파트 매매", "경기 침체 지표", "경기선행지수", "골프장 예약", "골드 시세", "미국 경기 전망", "경기도 날씨 일정", "어제 경기 침체 뉴스", "다음 경기 부양책"]) expect(own(q), q).not.toContain("espn.com");
    for (const q of ["예금 금리 높은 은행", "1년 정기예금 금리 비교", "저축은행 적금 금리"]) expect(own(q), q).toContain("topFinGrpNo=020000");
    expect(own("한국 예금 금리 통계 추이")).not.toContain("topFinGrpNo");
    expect(own("공매도 많은 코스피 종목")).toContain("short_sale");
    for (const q of ["주담대 금리 은행별", "주택담보대출 금리 비교", "전세대출 금리 제일 낮은 은행", "신용대출 은행 금리"]) expect(own(q), q).toContain("portal.kfb.or.kr");
    for (const q of ["8억 아파트 사면 대출 얼마 나와", "수지 규제지역이야?", "주담대 대출 한도 계산", "LTV 서울"]) expect(own(q), q).toContain("naverland_loan_limit(");
    for (const q of ["주담대 한도 계산", "가계대출 잔액 추이"]) expect(own(q), q).not.toContain("portal.kfb.or.kr");
    for (const q of ["요즘 독감 유행", "인플루엔자 독감 환자수 감시", "influenza Korea weekly"]) expect(own(q), q).toContain("influChartAjax.do");
    expect(own("독감 예방접종 비용")).not.toContain("influChartAjax.do");
    expect(own("여권 재발급 비용")).toContain("contents.do?menuPos=41");
    expect(own("등본 발급 수수료")).not.toContain("menuPos=41");
    expect(own("내년 건강보험료율")).toContain("건정심");
    for (const q of ["국민연금 조기수령 감액", "국민연금 몇 살부터 받아", "조기노령연금", "국민연금 지급 연령 출생연도", "1968년생 국민연금 몇 세부터", "1968년생 연금 수령 시기"]) expect(own(q), q).toContain("1969");
    expect(own("국민연금 기금 수익률")).not.toContain("1969");
    expect(own("자동차세 연납 할인")).toContain("제125조");
    expect(own("2027년 실업급여 상한액")).toContain("제68조");
    for (const q of ["next US CPI release date", "미국 고용보고서 발표일", "미국 물가 발표 언제"]) expect(own(q), q).toContain("bls.gov/schedule/news_release/");
    expect(own("미국 물가 추이")).not.toContain("news_release");
    for (const q of ["G7 quarterly real GDP growth", "나라별 분기 GDP 성장률"]) expect(own(q), q).toContain("NGDPRSAXDCGBQ");
    for (const q of ["TIGER 미국S&P500 KODEX 미국S&P500 수익률 비교", "SCHD VOO total return comparison"]) expect(own(q), q).toContain("with_dividends_pct");
    expect(own("아파트 이중주차 견인")).toContain("주차장법/제19조의3");
    for (const q of ["지금 규제지역 어디야", "조정대상지역 투기과열지구 현황", "청약 1순위 조건 서울"]) expect(own(q), q).toContain("행정규칙/투기과열지구지정");
    expect(own("이번 주 청약 일정")).not.toContain("투기과열지구지정");
    expect(own("공모주 청약 조건")).not.toContain("투기과열지구지정");
    for (const q of ["서울 집 사면 실거주 해야 하나", "토지거래허가구역", "부동산 거래신고 등에 관한 법률 토지거래허가 실거주 의무 2년 거주"]) expect(own(q), q).toContain("토지거래허가구역 연장");
    expect(own("양도세 비과세 거주 요건")).not.toContain("토지거래허가구역 연장");
    expect(own("부산 재개발 관리처분인가 구역")).toContain("naverland_redevelopment_areas(");
    for (const q of ["서울 재건축 단지 진행 단계", "강남구 재개발 구역", "seoul reconstruction projects"]) expect(own(q), q).toContain("cleanup.seoul.go.kr/cleanup/bsnssttus");
    expect(own("서울 아파트 실거래가")).not.toContain("cleanup.seoul");
    for (const q of ["길음뉴타운 매물 한 달 전보다 늘었어?", "아파트 매물 증감", "매물 수 추이"]) expect(own(q), q).toContain("asil_listing_change");
    expect(own("잠실엘스 전세 매물")).not.toContain("asil_listing_change");
    for (const q of ["해운대구 신고가 나온 아파트", "최근 아파트 신고가"]) expect((await top(q)).slice(0, 2), q).toContain("asil_new_highs");
    for (const q of ["52주 신고가 종목", "코스닥 신저가 종목"]) expect(own(q), q).toContain("ranking/near-new-highlow");
    expect(own("해운대구 신고가 나온 아파트")).not.toContain("near-new-highlow");
    for (const q of ["비트코인 도미넌스", "bitcoin dominance history"]) expect(ownTools(q, () => true).join(" "), q).toContain("global-metrics/quotes/historical");
    expect(ownTools("비트코인 도미넌스", (id) => id !== "cmc").join(" ")).not.toContain("global-metrics");
    // A model puts a Korean question into English before it searches: the same hints must come.
    for (const [q, part] of [["economic release calendar schedule", "ff_calendar"], ["release dates calendar CPI employment", "ff_calendar"], ["economic indicators release schedule upcoming calendar US", "ff_calendar"], ["next FOMC meeting date", "ff_calendar"],
      ["Korea train timetable Seoul Busan", "makka.co.kr"], ["Seoul subway last train time", "SearchLastTrain"], ["Korea electricity bill rates residential", "CYEEHP00101"], ["electricity price Korea households", "CYEEHP00101"], ["tylenol ibuprofen interactions", "nedrug"],
      ["Korea public procurement bid notices AI", "getBidPblancListInfoServcPPSSrch"], ["KODEX 200 ETF holdings weights", "inquire-component-stock-price"], ["Korea gasoline price average today", "opinet"], ["Korean box office ranking", "kobis"], ["bestselling books Korea", "yes24"],
      ["recent IPOs in Korea offering price", "pubprcCmpStkprcByIssueSub"], ["Samsung Electronics target price analysts", "invest-opinion"], ["analyst recommendations SK hynix", "invest-opinion"], ["Bank of Korea rate decision schedule 2027", "crncyPolicyDrcMtg"], ["Korea exports November press release", "korea.kr/briefing"],
      ["pharmacy open now Gangnam", "search.naver.com"], ["how to get from Tokyo Station to Narita", "travelmode=transit"], ["directions by public transport", "travelmode=transit"], ["track registered mail Korea Post", "epost"], ["investor deposits Korea stock market", "mktfunds"]] as const) expect(own(q), q).toContain(part);
    for (const [q, part] of [["gdp growth rate korea", "ff_calendar"], ["US gasoline price history", "opinet"], ["stock price of a drug company", "nedrug"], ["bitcoin etf price", "inquire-component"], ["train a model", "makka"], ["press release apple", "korea.kr"]] as const) expect(own(q), q).not.toContain(part);
    for (const [q, part] of [["제주도 기상특보", "weather/warning.do"], ["지금 대설특보 지역", "weather/warning.do"], ["강풍주의보 어디", "weather/warning.do"], ["Jeju weather warning", "weather/warning.do"], ["Korea typhoon alert", "weather/warning.do"], ["제주공항 결항", "krairport_flights"], ["김포공항 지연 현황", "krairport_flights"], ["Jeju airport flight cancellations", "krairport_flights"],
      ["국회 본회의 통과 법안", "finishBillPage"], ["지난달 통과된 법안 부동산", "finishBillPage"], ["Korea National Assembly bills passed", "finishBillPage"]] as const) expect(own(q), q).toContain(part);
    for (const q of ["강남구 이번 주 분양 일정", "청약 일정", "다음 주 청약 접수", "Seoul apartment subscription schedule"]) expect(own(q), q).toContain("applyhome.co.kr");
    for (const [q, part] of [["이번 달 청년 실업률", "DT_1DA7002S"], ["30대 고용률", "DT_1DA7002S"], ["Korea youth unemployment", "DT_1DA7002S"], ["서울 구별 전세가율", "A_2024_00072"], ["jeonse ratio Seoul", "A_2024_00072"]] as const) expect(own(q), q).toContain(part);
    for (const q of ["US unemployment rate", "전세 시세"]) expect(own(q), q).not.toMatch(/DT_1DA7002S|A_2024_00072/);
    for (const q of ["공모주 청약 일정", "미분양 아파트"]) expect(own(q), q).not.toContain("applyhome.co.kr");
    for (const q of ["일본 기준금리", "각국 기준금리 비교", "Japan policy rate", "Bank of Japan interest rate", "policy rates of countries", "Japan policy rate consumer price index inflation"]) expect(own(q), q).toContain("country-list/interest-rate");
    for (const q of ["한국은행 기준금리 추이", "federal funds rate", "Bitcoin funding rate", "Korea base rate decision"]) expect(own(q), q).not.toContain("country-list/interest-rate");
    for (const [q, part] of [["여행경보 태국", "weather/warning.do"], ["제주 항공권 가격", "krairport"], ["공항 주차장", "krairport"], ["배송 지연", "krairport"], ["주택임대차보호법 조문", "finishBillPage"]] as const) expect(own(q), q).not.toContain(part);
    // Also when only one kind of result was asked for.
    expect(JSON.stringify(JSON.parse(text(await t.client.callTool({ name: "find", arguments: { query: "economic release calendar", kind: "map" } }) as never)).hints)).toContain("ff_calendar");
    expect(JSON.stringify((await answer("경유 항공편")).hints) ?? "").not.toContain("opinet");
    expect(JSON.stringify((await answer("반도체 수출액")).hints) ?? "").not.toContain("korea.kr/briefing");
    for (const q of ["tesla options open interest", "테슬라 옵션 미결제약정", "AAPL option chain"]) expect(JSON.stringify((await answer(q)).hints), q).toContain("api.nasdaq.com/api/quote/");
    for (const q of ["비트코인 옵션 미결제약정", "코스피200 옵션"]) expect(JSON.stringify((await answer(q)).hints) ?? "", q).not.toContain("api.nasdaq.com");
    expect(JSON.stringify((await answer("두 지수 상관관계")).hints)).toContain("align(");
    // What no connector does is done by Sonbal's own tools, and a search that finds nothing says what to do next.
    // Only one word of several matches: said, with a search page to read. Words that lead to a tool get no such advice.
    const weak = await answer("코엑스 전시장 혼잡 실시간");
    expect(weak.hints?.join(" ")).toContain("read_url({url: \"https://search.naver.com/search.naver?query=코엑스+전시장+혼잡+실시간\"");
    // "전기차" has "기차" in it.
    expect((await answer("올해 서울시 전기차 보조금 얼마야?")).hints?.join(" ")).not.toContain("makka.co.kr");
    expect((await answer("museum opening hours & tickets louvre")).hints?.join(" ")).toContain("https://html.duckduckgo.com/html/?q=museum+opening+hours+%26+tickets+louvre");
    for (const q of ["binance funding rate history quarterly", "서울 아파트 실거래가 추이", "환율"]) expect(JSON.stringify((await answer(q)).hints) ?? "", q).not.toContain("searches the web");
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

  it("a question only a broker's own function answers gets the whole call, when its key is there", async () => {
    const c = await connect({ core: { ...REAL, secrets: { "kis.default.app_key": "k", "kis.default.app_secret": "s", "opendart.default.api_key": "d", "kosis.default.api_key": "k", "rone.default.api_key": "r" } }, register: REGISTER });
    const find = async (query: string): Promise<any> => JSON.parse(text(await c.call("find", { query })));
    // Broker functions that have no tool of their own: the hint is the whole call.
    for (const [q, path] of [["SK하이닉스 신용잔고", "daily-credit-balance"], ["빚투 규모", "mktfunds"], ["투자자 예탁금", "mktfunds"], ["대차잔고", "daily-loan-trans"], ["삼성전자 목표주가", "invest-opinion"], ["주주총회 일정", "sharehld-meet"]] as const) {
      const r = await find(q);
      expect(JSON.stringify(r.hints), q).toContain(path);
      expect(JSON.stringify((r.data as { id: string }[]).map((x) => x.id)), q).not.toContain("_balance");
    }
    expect(JSON.stringify((await find("내 계좌 잔고")).hints) ?? "").not.toContain("daily-credit-balance");
    for (const q of ["지난 10년 서울 1월 평균기온", "서울 월별 평균기온 기상청 ASOS", "seoul historical monthly temperature"]) expect(JSON.stringify((await find(q)).hints), q).toContain("DT_14102_B001");
    for (const q of ["오늘 서울 날씨", "내일 비 오나"]) expect(JSON.stringify((await find(q)).hints) ?? "", q).not.toContain("DT_14102_B001");
    expect((await find("내 계좌 잔고")).data[0].id).toMatch(/_balance$/);
    for (const q of ["마포구 아파트 전세 평균 가격 추이", "서울 아파트 중위 매매가격"]) expect(JSON.stringify((await find(q)).hints), q).toContain("A_2024_00064");
    for (const q of ["이더리움 스테이킹 총량", "ethereum total staked ETH beacon chain validators"]) expect(JSON.stringify((await find(q)).hints), q).toContain("validatorqueue.com");
    expect(JSON.stringify((await find("지난 1년 서울 미세먼지 나쁨 일수")).data.slice(0, 3))).toContain("seoulair_days");
    // A company's name counts only when the question names no subject.
    expect((await find("삼성전자 자사주 매입")).data[0].id).toBe("opendart_filings");
    expect((await find("삼성전자")).data[0].id).toBe("kis_quote");
    for (const q of ["삼성전자 목표주가", "증권사 리포트"]) expect((await find(q)).data[0].id, q).toBe("kis");
  });

  it("a connector without keys stays out of the lists, and is still found by its name", async () => {
    const c = await tc();
    const find = async (query: string, more: object = {}): Promise<any> => JSON.parse(text(await c.call("find", { query, ...more })));
    const all = (await find("")).data;
    expect(all.list.every((x: { usable: boolean }) => x.usable)).toBe(true);
    expect(all.notes.join(" ")).toMatch(/\d+ more need a key or a sign-in the user has not added/);
    const fred = await find("fred");
    expect(fred.data[0]).toMatchObject({ id: "fred", usable: false });
    expect(JSON.stringify((await find("투자자 예탁금")).hints)).not.toContain("mktfunds");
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

describe("find when only a wide or common word matched", () => {
  const ask = async (q: string): Promise<{ data: Array<{ id: string }>; hints: string }> => {
    const h = await tc();
    const r = JSON.parse(text(await h.call("find", { query: q }))) as { data: Array<{ id: string }>; hints?: string[] };
    return { data: r.data, hints: (r.hints ?? []).join(" ") };
  };
  it("the web is named beside a calendar for an exam's date, a farm price for a book, a phone for its plan", async () => {
    for (const q of ["축구 경기 일정", "책 가격", "휴대폰 요금제 비교", "대학 등록금 분할 납부"]) expect((await ask(q)).hints, q).toContain("search.naver.com");
    for (const q of ["내일 일정 알려줘", "내 일정", "휴대폰 화면 보여줘", "환율", "삼성전자 시총"]) expect((await ask(q)).hints, q).not.toContain("search.naver.com");
    expect((await ask("휴대폰 요금제 비교")).data.map((x) => x.id)).not.toContain("android_get_screen_state");
    expect((await ask("청년 월세 지원")).data[0]!.id).toBe("datagokr_benefits");
  });
  it("an agent's fee leads to the table of rates, a ferry to the day's sailings; words that only look alike do not", () => {
    const own = (q: string): string => ownTools(q, () => true).join(" ");
    for (const q of ["전세 3억 중개수수료", "복비 얼마", "중개보수 요율"]) expect(own(q), q).toContain("공인중개사법 시행규칙");
    for (const q of ["제주 여객선 운항", "이번 주말 제주도 배 뜰까", "울릉도 배편"]) expect(own(q), q).toContain("mtis.komsa.or.kr");
    for (const q of ["배당 일정", "2배 레버리지 etf", "택배 조회", "주식 수수료", "분배금"]) expect(own(q), q).not.toMatch(/mtis|공인중개사/);
  });
  it("next year's rate meetings are looked for where they are announced, not taken as undecided", () => {
    expect(ownTools("다음 금통위 언제", () => true).join(" ")).toContain("금융통화위원회+정기회의");
  });
  it("a traffic fine leads to both tables, a holiday's train tickets to the announcement", () => {
    const own = (q: string): string => ownTools(q, () => true).join(" ");
    for (const q of ["과속 20km 초과 과태료", "신호위반 벌금", "주차위반 과태료"]) expect(own(q), q).toContain("도로교통법 시행령");
    for (const q of ["설날 연휴 KTX 예매 언제", "추석 기차표 예매", "코레일 설 승차권 예매"]) expect(own(q), q).toContain("승차권+예매");
    for (const q of ["과태료 처분 공시", "오늘 부산 KTX 시간표", "설 연휴 항공권"]) expect(own(q), q).not.toMatch(/도로교통법|승차권\+예매/);
  });
  it("labour law questions lead to the articles", async () => {
    for (const [q, art] of [["연차 며칠", "근로기준법/제60조"], ["퇴직금 계산", "근로자퇴직급여보장법/제8조"], ["주휴수당", "근로기준법/제55조"], ["실업급여 조건", "고용보험법/제40조"]] as const) {
      expect(ownTools(q, () => true).join(" "), q).toContain(art);
    }
    expect((await ask("실업급여 조건")).data.map((x) => x.id)).not.toContain("fred_series");
    expect((await ask("미국 실업률")).data[0]!.id).toBe("fred_series");
  });
});

it("a product's price and how it moved is looked up in the price comparison, not a share's, a flat's or a flight's", () => {
  const told = (q: string): boolean => JSON.stringify(ownTools(q, () => true)).includes("price-history");
  for (const q of ["RTX 5070 Ti 지금 최저가 얼마야?", "DDR5 32GB 램 가격 요즘 얼마야? 많이 올랐어?", "삼성 공기청정기 추천해줘", "다나와에서 모니터 가격 추이"]) expect(told(q), q).toBe(true);
  for (const q of ["제주 항공권 최저가", "삼성전자 주가 얼마야", "호텔 최저가", "화곡동 아파트 최저가", "휘발유 최저가 주유소", "프로그램 매매 상위"]) expect(told(q), q).toBe(false);
});

it("the social-insurance rates are read from the law, and named only where the law connector works", () => {
  for (const q of ["월급 350만원이면 건강보험료 얼마 떼여?", "4대보험 요율"]) {
    expect(JSON.stringify(ownTools(q, () => true)), q).toContain("국민건강보험법 시행령");
    expect(JSON.stringify(ownTools(q, () => false)), q).not.toContain("국민건강보험법 시행령");
  }
});
