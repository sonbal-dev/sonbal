// What people ask for in everyday words, and the tools that answer it. find looks for words in names and descriptions,
// which are mostly English and say "RTMS" or "FX": without this, "환율" or "will it rain" finds nothing.

export interface Topic {
  /** Lower case. A Korean word of two letters or more is found inside a longer one ("환율은"); any other must be a whole word. */
  words: readonly string[];
  /** Tool names or connector ids, the best first. Those this installation does not have are skipped. */
  tools: readonly string[];
  /** A wide word: it counts only when the query is about nothing else ("배당 일정" is about dividends, not a calendar). */
  wide?: true;
  /** With one of these words in the query it is about something else ("공모주 청약" is no housing presale). */
  not?: readonly string[];
}

export const TOPICS: readonly Topic[] = [
  { words: ["문자", "문자메시지", "sms"], not: ["발신번호"], tools: ["android_list_sms", "android_send_sms", "android"] },
  { words: ["휴대폰 화면", "폰 화면", "핸드폰", "휴대폰", "스마트폰", "안드로이드", "android", "phone screen", "my phone"], not: ["수출", "exports"], tools: ["android_get_screen_state", "android_open_app", "android"] },
  { words: ["폰 알림", "휴대폰 알림", "앱 알림", "phone notifications"], tools: ["android_notification_list", "android"] },
  { words: ["반도체 수출", "디스플레이 수출", "휴대폰 수출", "컴퓨터 수출", "semiconductor exports"], tools: ["kosis_data", "ecos_series"] },
  { words: ["무역수지", "무역", "trade balance"], tools: ["kosis_data", "ecos_series"] },
  { words: ["시총", "시가총액 순위", "시가총액 상위", "거래대금 상위", "거래량 상위", "급등주", "급락주", "상승률 상위", "하락률 상위", "상한가"], not: ["코인", "미국", "나스닥", "비트코인"], tools: ["kis_ranking", "krx_stock_daily"] },
  { words: ["순매수", "순매도", "외국인", "기관 매수", "net buying"], not: ["지분율", "보유", "비중", "소진율"], tools: ["kis_daily", "kis"] },
  { words: ["외국인 지분율", "외국인 보유", "외국인 비중", "외국인 소진율"], tools: ["kis_quote", "kiwoom_quote"] },
  { words: ["독일 국채", "독일 10년물", "분트", "bund", "german government bond", "german 10 year"], tools: ["ecb_series"] },
  { words: ["금 보유량", "외환보유액", "외환보유고", "gold reserves", "gold holdings", "foreign exchange reserves"], tools: ["imf_data", "ecos_series"] },
  { words: ["나라별 실업률", "국가별 실업률", "oecd 실업률", "세계 실업률", "oecd unemployment", "unemployment by country"], tools: ["imf_data", "worldbank_indicator", "oecd_data"] },
  { words: ["전세가율"], tools: ["kbland_series"] },
  { words: ["미분양"], tools: ["kosis_data"] },
  { words: ["최대주주", "지분율", "shareholder"], not: ["외국인"], tools: ["opendart_company", "opendart"] },
  { words: ["김치프리미엄", "김치 프리미엄", "김프", "kimchi"], tools: ["upbit_ticker", "binance_ticker", "yahoo_chart", "bithumb_ticker"] },
  { words: ["펀딩비 높은", "펀딩비 낮은", "펀딩비 제일", "펀딩비 순위", "펀딩비 상위", "highest funding"], tools: ["binance_ranking", "crypto_funding_compare"] },
  { words: ["바이낸스 상위", "바이낸스 거래대금", "바이낸스 순위", "많이 오른 코인", "코인 거래대금", "코인 순위", "most traded coins"], tools: ["binance_ranking", "upbit_ranking", "bithumb_ranking"] },
  { words: ["펀딩비", "펀딩", "funding"], not: ["펀딩비 높은", "펀딩비 낮은", "펀딩비 제일", "펀딩비 순위", "펀딩비 상위", "highest funding"], tools: ["crypto_funding_compare", "binance_funding_history", "bybit_funding_history"] },
  { words: ["미결제약정", "미결제", "open interest"], tools: ["binance_open_interest", "bybit_tickers", "cftc_cot"] },
  { words: ["비트코인", "이더리움", "리플", "코인", "가상자산", "암호화폐", "bitcoin", "ethereum"], tools: ["upbit_ticker", "bithumb_ticker", "binance_ticker", "coingecko_price"] },
  { words: ["미국주식", "미국 주식", "나스닥", "다우", "애플", "엔비디아", "테슬라", "nasdaq", "dow", "s p", "sp500", "에스앤피"], tools: ["yahoo_chart", "equity_ohlcv", "finnhub_quote", "twelvedata_quote"] },
  { words: ["주가", "주식", "종가", "시가총액", "삼성전자", "코스피", "코스닥", "kospi", "kosdaq"], tools: ["kis_quote", "kis_daily", "krx_stock_daily", "krx_index_daily", "datagokr_stock_price", "yahoo_chart"] },
  { words: ["선물", "옵션", "야간선물", "futures"], tools: ["kis", "kiwoom", "dbsec", "datagokr_derivative_price", "yahoo_chart", "binance_premium_index"] },
  { words: ["환율", "달러", "엔화", "유로", "위안", "원화", "exchange rate", "exchange rates", "forex", "fx", "usdkrw"], tools: ["yahoo_chart", "ecos_series", "fred_series", "ecb_series"] },
  { words: ["실업", "고용", "취업자", "unemployment", "jobs", "payrolls"], tools: ["fred_series", "kosis_data", "bls_series", "ecos_series"] },
  { words: ["물가", "인플레", "소비자물가", "cpi", "inflation"], tools: ["imf_data", "kosis_data", "ecos_series", "bls_series", "fred_series", "ecb_series"] },
  { words: ["금리", "국채", "기준금리", "treasury", "yield", "yields", "interest rate", "interest rates"], tools: ["ecos_series", "fred_series", "treasury_dataset", "ecb_series"] },
  { words: ["성장률", "국내총생산", "경제지표", "gdp"], tools: ["ecos_series", "fred_series", "worldbank_indicator", "imf_data", "oecd_data"] },
  { words: ["인구", "출산", "출생", "혼인", "고령", "가구", "소득", "통계", "population", "birth"], tools: ["kosis_search", "kosis_data", "worldbank_indicator", "indexgo_table"] },
  { words: ["수출", "수입액", "경상수지", "exports", "imports"], not: ["반도체", "디스플레이", "휴대폰", "컴퓨터", "semiconductor"], tools: ["ecos_series", "kosis_data", "fred_series", "worldbank_indicator"] },
  { words: ["통화량", "본원통화", "m2", "유동성", "liquidity"], tools: ["ecos_series", "fred_series"] },
  { words: ["대출", "예금", "이자", "가계부채", "mortgage", "loan"], tools: ["ecos_series", "fred_series"] },
  { words: ["유가", "금값", "금시세", "금 시세", "은값", "원자재", "휘발유", "oil", "gold"], tools: ["yahoo_chart", "fred_series", "datagokr_commodity_price"] },
  { words: ["분배금", "distribution"], tools: ["yahoo_chart", "seibro_call", "opendart_filings"] },
  { words: ["신규 상장", "신규상장", "새로 상장", "상장일"], not: ["공모주"], tools: ["datagokr_listed_items", "opendart_filings"] },
  { words: ["공모주", "상장 예정", "ipo"], tools: ["opendart_filings", "opendart", "finnhub"] },
  { words: ["배당", "dividend", "dividends"], tools: ["seibro_call", "opendart_filings", "yahoo_chart", "finnhub_profile"] },
  { words: ["재무제표", "실적", "매출", "영업이익", "순이익", "earnings", "revenue"], tools: ["opendart_key_accounts", "yahoo_financials", "opendart_filings", "finnhub_profile"] },
  { words: ["공시", "사업보고서", "filing", "filings"], tools: ["opendart_filings", "opendart_company"] },
  { words: ["잔고", "보유종목", "보유 종목", "내 계좌", "예수금", "balance", "holdings"], tools: ["kis_balance", "kiwoom_balance", "dbsec_balance", "nhplug_balance", "upbit_balance", "bithumb_balance", "binance_pm_account"] },
  { words: ["날씨", "기온", "우산", "강수", "일기예보", "미세먼지", "태풍", "비", "눈", "비가", "눈이", "weather", "rain", "forecast"], tools: ["openmeteo_forecast", "openmeteo_place", "datagokr"] },
  { words: ["항공권", "비행기", "항공편", "flight", "flights", "airfare"], tools: ["slicktrip_search_flights", "slicktrip_price_calendar", "tineo_search_flight_prices", "kiwi_search-flight", "letsfg_search_flights", "otto_search_flights"] },
  { words: ["호텔", "숙소", "숙박", "리조트", "hotel", "hotels"], tools: ["tineo_search_hotels", "slicktrip_search_hotels", "trivago_trivago-accommodation-search", "letsfg_search_hotels"] },
  { words: ["여행경보"], tools: ["datagokr_travel_alert", "datagokr_entry_visa"] },
  { words: ["비자", "무비자", "입국 조건", "입국 규정", "visa"], tools: ["datagokr_entry_visa", "wikivoyage_guide"] },
  { words: ["해외여행"], tools: ["wikivoyage_guide", "wikivoyage_search", "datagokr_travel_alert"] },
  { words: ["여행지", "관광", "가볼만한", "가볼 만한"], tools: ["datagokr_tour_search", "wikivoyage_guide", "kakao_places"] },
  { words: ["지하철", "전철", "subway"], tools: ["seoul_subway_arrival", "seoul_subway_position", "skopenapi_transit_routes"] },
  { words: ["길찾기", "가는 길", "가는길", "대중교통", "버스", "환승", "transit"], tools: ["skopenapi_transit_routes", "kakao_places"] },
  { words: ["맛집", "근처", "주변", "음식점", "카페", "병원", "약국", "restaurant", "restaurants", "nearby"], tools: ["kakao_places", "skopenapi_places"] },
  { words: ["실거래", "집값", "전세", "월세", "부동산", "아파트"], tools: ["datagokr_apt_trades", "datagokr_apt_rents", "kbland_search", "naverland_search", "rone_data"] },
  { words: ["매물", "호가"], tools: ["naverland_search", "naverland_listings", "kbland_listings"] },
  { words: ["청약", "분양"], not: ["미분양", "공모주"], tools: ["naverpresale_schedule", "naverpresale_search", "naverpresale_recent"] },
  { words: ["공휴일", "연휴", "휴일", "빨간날", "holiday", "holidays"], tools: ["datagokr_holidays", "nagerdate_holidays", "nagerdate_long_weekends"] },
  { words: ["판례", "조례", "시행령"], tools: ["law_search", "law_get", "law_articles"] },
  { words: ["법령", "법률", "조문", "법적", "법 위반", "근로기준법", "임대차보호법", "과태료"], not: ["판례", "조례", "시행령"], tools: ["law_articles", "law_search", "law_get"] },
  { words: ["일정", "캘린더", "calendar"], tools: ["kakao_calendar_events", "kakao_calendar_add", "naver_calendar_add"], wide: true },
  { words: ["카톡", "카카오톡"], tools: ["kakao_memo_send"] },
  { words: ["검색량", "검색어", "트렌드"], tools: ["naver_search_trend"] },
  { words: ["증권", "증권사", "차트", "일봉", "분봉", "chart", "candles", "ohlcv"], tools: ["kis_daily", "kis_quote", "equity_ohlcv", "yahoo_chart", "kiwoom_quote", "upbit_candles"] },
  { words: ["뉴스", "블로그", "기사", "news"], tools: ["naver", "kakao_search"] },
];

const HANGUL = /^[가-힣 ]{2,}$/;
/** In a question about Korea its own offices come first, in one about America the American ones. */
const KOREA = /한국|국내|우리나라|korea/, AMERICA = /미국|\bus\b|\busa\b|america/;
const KOREAN = /^(?:ecos|kosis|kis|krx|datagokr|opendart|seibro|kiwoom)(?:_|$)/, AMERICAN = /^(?:fred|bls|treasury|yahoo|finnhub)(?:_|$)/;

/** The tools (or connectors) for what a query is about, each with its place in the order and the word that led to it. */
export function topicTools(query: string): Map<string, { rank: number; word: string }> {
  const q = ` ${query.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
  const out = new Map<string, { rank: number; word: string }>();
  const first = KOREA.test(q) ? KOREAN : AMERICA.test(q) ? AMERICAN : undefined;
  const has = (w: string): boolean => (HANGUL.test(w) ? q.includes(w) : q.includes(` ${w} `));
  const matched = TOPICS.flatMap((t) => { const word = t.words.find(has); return word === undefined || t.not?.some(has) ? [] : [{ t, word }]; });
  const narrow = matched.filter(({ t }) => !t.wide);
  for (const { t, word } of narrow.length > 0 ? narrow : matched) {
    const order = first === undefined ? t.tools : [...t.tools.filter((n) => first.test(n)), ...t.tools.filter((n) => !first.test(n))];
    order.forEach((name, rank) => { if ((out.get(name)?.rank ?? Infinity) > rank) out.set(name, { rank, word }); });
  }
  return out;
}

/** What no connector does and Sonbal's own tools do. */
const OWN: readonly { words: RegExp; hint: string }[] = [
  { words: /로그인|클릭|다운로드|내려받|입력|브라우저|크롬|\b(?:browser|click|download|sign in|log ?in)\b/i, hint: "For work on a website (signing in, clicking, downloading) use the browser tools: browser_tabs new <url>, then browser or browser_run; help(\"browser\")." },
  { words: /웹 ?페이지|웹 ?사이트|홈페이지|사이트|크롤링|스크래핑|기사 읽|\bpdf\b|\b(?:web ?page|website|scrap|crawl)/i, hint: "read_url(url) reads a web page or a document (PDF, HWPX, DOCX, XLSX) as text." },
  { words: /파일(?:로|을)? ?(?:저장|쓰기|만들)|저장|엑셀|\bcsv\b|\b(?:write|save|export|create)\b.*\bfiles?\b|\bto disk\b/i, hint: "A file needs no tool of its own: call the read again with save: \"<name>.csv\" (.json, .ndjson, .md, .txt); it writes the whole answer to the workspace and gives the path. read_url with save: \"<name>.csv\" writes the page's largest table." },
];
export const ownTools = (query: string): string[] => OWN.filter((o) => o.words.test(query)).map((o) => o.hint);
