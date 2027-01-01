import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { dated } from "../../src/connectors/dated.js";
import { ownTools, topicTools } from "../../src/connectors/topics.js";

const on = (day: string) => new Date(`${day}T03:00:00Z`);   // noon in Seoul

it("the dates of a hint's example are counted from today, in Korean time", () => {
  expect(dated("{{Y}} {{Y-M-D}} {{YMD}} {{YM}} {{M}}", on("2026-12-26"))).toBe("2026 2026-12-26 20261226 202612 12");
  expect(dated("{{Y-M-D-31d}} {{YM+1m}} {{Y+1m}} {{YMD-1y}}", on("2026-12-26"))).toBe("2026-11-25 202701 2027 20251226");
  expect(dated("{{Y-M-D}}", new Date("2026-12-31T16:00:00Z"))).toBe("2027-01-01");
  expect(dated("{{Y-M-D-1m}} {{Y-M-D+2m}}", on("2026-12-31"))).toBe("2026-11-30 2027-02-28");
  // The last weekday before today, and the next Friday from tomorrow on: prices of a day, options of a week.
  expect(["2026-12-26", "2026-12-28", "2026-12-29"].map((d) => dated("{{YMD<}} {{Y-M-D>F}}", on(d)))).toEqual(["20261225 2027-01-01", "20261225 2027-01-01", "20261228 2027-01-01"]);
  expect(dated("{{Y-M-D>F}}", on("2027-01-01"))).toBe("2027-01-08");
});

it("a hint names this year's address in a new year too, and no example is left with a fixed day", () => {
  const all = () => true, hint = (q: string, day: string) => ownTools(q, all, on(day)).join("\n");
  expect(hint("요즘 독감 유행", "2026-12-26")).toContain("startYear=2026&endYear=2027");
  expect(hint("요즘 독감 유행", "2027-08-20")).toContain("startYear=2026&endYear=2027");
  expect(hint("요즘 독감 유행", "2027-09-10")).toContain("startYear=2027&endYear=2028");
  expect(hint("ECB December decision", "2027-01-05")).toContain("mopo/2026/html");   // no decision of 2027 yet
  expect(hint("ECB December decision", "2027-03-05")).toContain("mopo/2027/html");
  expect(hint("은행별 주택담보대출 금리", "2027-01-10")).toContain("year=2026&month=11&");
  const text = readFileSync("src/connectors/topics.ts", "utf8");
  expect([...text.matchAll(/(?:Date|DATE|date|_DT|_D[12]|Pd|From|To|Dt|start|end|year|month|Year)[A-Z_0-9]*(?:=|\\?": \\?"|: \\?")(20\d{2}[-\d]*)/g)].map((m) => m[0])).toEqual([]);
});

it("the lists of data.go.kr that were found by trying numbers are named with the address of today", () => {
  const of = (q: string) => ownTools(q, () => true).join(" ");
  for (const q of ["잠실동 인구", "행정동별 연령별 인구", "송파구 동별 인구"]) expect(of(q), q).toContain("selectStdgPpltnHhStus");
  for (const q of ["송파구 카페 몇 개야", "송파구 상가업소 점포 수", "음식점 많은 동"]) expect(of(q), q).toContain("storeListInDong");
  for (const q of ["송파구 아파트 단지 목록", "K-apt 단지 코드"]) expect(of(q), q).toContain("getAphusBassInfoV6");
  for (const q of ["아파트 인허가 물량", "잠실 건축허가 현황"]) expect(of(q), q).toContain("ArchPmsHubService");
  for (const q of ["서울 인구 추이", "약국 수수료", "잠실엘스 세대수", "강남 학원가 근처 아파트", "인구 순위"]) expect(of(q), q).not.toMatch(/PpltnHhStus|storeListInDong|AptListService4|ArchPmsHub/);
  expect(ownTools("잠실동 인구", () => false).join(" ")).not.toContain("datagokr");
});

it("everyday words that found nothing name the source that answers them, and words that only look alike do not", () => {
  const of = (q: string) => ownTools(q, () => true).join(" ");
  const named: [string, string][] = [
    ["코스피200 선물 현재가", "domestic_futures"], ["야간선물", "domestic_futures_night"], ["코스피200 옵션 시세", "display-board-callput"],
    ["VKOSPI 변동성지수", "코스피 200 변동성지수"], ["VIX 지금", "^VIX"], ["공포탐욕지수", "fearandgreed"], ["코픽스 금리", "cofix.php"],
    ["두바이유", "gloptotSelect"], ["구리 가격", "HG=F"], ["은 시세", "SI=F"], ["일출 시간", "sunrise"], ["우편번호", "zone_no"],
    ["등기부등본", "iros.go.kr"], ["13F 버핏", "dataroma"], ["FOMC 일정", "fomccalendars"], ["연준 점도표", "fomccalendars"],
    ["삼성전자 임원 주식 매도", "elestock"], ["업비트 상장 공지", "announcements"],
  ];
  for (const [q, has] of named) expect(of(q), q).toContain(has);
  for (const q of ["작은 가격 아파트", "좋은 시세", "잠실엘스 시세", "짧은 가격 비교"]) expect(of(q), q).not.toContain("SI=F");
  expect(of("VKOSPI")).not.toContain("VIXCLS");
  expect(of("유가증권시장 공시")).not.toContain("gloptotSelect");
  expect(of("유가족 지원")).not.toContain("gloptotSelect");
});

it("a second set of everyday words leads to a source, and 소비자 is not about a visa", () => {
  const of = (q: string) => ownTools(q, () => true).join(" ");
  const named: [string, string][] = [
    ["공매도 잔고", "순보유잔고"], ["프로그램 매매", "comp-program-trade-daily"], ["액면분할", "rev-split"], ["유상증자 일정", "paidin-capin"],
    ["애널리스트 리포트", "consensus.hankyung"], ["소비자심리지수", "511Y002"], ["ISM 제조업", "ismworld"], ["PMI 지수", "ismworld"], ["지진", "eqk-vol"],
    ["따릉이", "bikeList"], ["해외 직구 관세", "제45조"], ["면세 한도", "제48조"], ["ISA 한도", "제91조의18"], ["약 정보", "nedrug"],
    ["채용 공고", "saramin"], ["중고차 시세", "encar"], ["평균 연봉", "empSttus"], ["적금 금리", "fdrmEnty"], ["특허 검색", "patents.google"],
  ];
  for (const [q, has] of named) expect(of(q), q).toContain(has);
  for (const q of ["청약 정보", "계약 정보", "예약 검색"]) expect(of(q), q).not.toContain("nedrug");
  expect([...topicTools("소비자심리지수").keys()]).not.toContain("datagokr_entry_visa");
  expect([...topicTools("비자 필요한 나라").keys()]).toContain("datagokr_entry_visa");
});

it("English words lead to the same sources as Korean ones", () => {
  const of = (q: string) => ownTools(q, () => true).join(" ");
  const named: [string, string][] = [
    ["fear and greed index", "fearandgreed"], ["dollar index", "DX-Y.NYB"], ["fed funds rate", "DFEDTARU"], ["S&P500 PER", "worldperatio.com"], ["shiller cape ratio", "historyofmarket.com"], ["credit spread high yield", "BAMLH0A0HYM2"],
    ["housing starts", "HOUST"], ["ethereum gas fee", "blockscout"], ["stablecoin supply", "/stablecoins"], ["China PMI", "tradingeconomics"],
    ["SEC filing 10-K", "browse-edgar"], ["take a screenshot of a website", "browser_shot"], ["earthquake today", "usgs"], ["13F Berkshire", "dataroma"],
    ["FOMC meeting dates", "fomccalendars"], ["Apple insider selling", "type=4"], ["natural gas futures", "NG=F"], ["silver price", "SI=F"],
  ];
  for (const [q, has] of named) expect(of(q), q).toContain(has);
  const first = (q: string) => [...topicTools(q).entries()].sort((a, b) => a[1].rank - b[1].rank).map(([n]) => n);
  expect(first("read my text messages")).toContain("android_list_sms");
  expect(first("fed funds rate")).toContain("fred_series");
  expect(first("jeonse price")).toContain("kbland_region_price");
  expect(first("dividend yield top Korea")).not.toContain("treasury_dataset");
});

it("everyday words for places, time zones, laws and coin options lead to the tool that answers", () => {
  const first = (q: string) => [...topicTools(q).keys()][0];
  for (const q of ["전기차 충전소", "강남역 주차장", "동네 도서관", "어린이집 찾기", "parking lot near gangnam"]) expect(first(q), q).toBe("kakao_places");
  for (const q of ["주차장 넉넉한 아파트", "전기차 충전 요금", "어린이집 통계"]) expect(first(q), q).not.toBe("kakao_places");
  expect([first("법 조항"), first("파리랑 시차"), first("벚꽃 축제")]).toEqual(["law_articles", "restcountries_country", "datagokr_tour_search"]);
  expect([...topicTools("비트코인 옵션 콜풋 비율").keys()]).toContain("deribit_book_summary");
  expect(first("코스피200 옵션 행사가")).not.toBe("deribit_book_summary");
});
