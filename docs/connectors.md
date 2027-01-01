# Built-in connectors

Built-in connectors ship in `connectors/` and load at start. A user connector with the same id (in `~/.sonbal/connectors/`) replaces the built-in one. `describe(<id>)` shows each connector's paths, limits, tools and whether its keys are registered; anything a tool does not cover is reachable with `get(<id>, path, params)`.

Key: **yes** = needs the user's key (`secret_request(<id>)` or `secret import`), **optional** = works without one, **no** = public API.

Travel MCP servers (trivago, kiwi, slicktrip, letsfg, tineo, otto) are the providers' own MCP servers attached with `kind: mcp`. Booking.com, Expedia, eDreams, Wyndham and Tripadvisor also publish MCP servers, but they refused requests from a home network on 2026-12-19 (403, Access Denied, AWS WAF Bot Control): use them as claude.ai connectors.

| id | Source | Category | Key | Tools |
|---|---|---|---|---|
| bea | U.S. Bureau of Economic Analysis | macro | yes | bea_nipa, bea_parameter_values |
| bls | U.S. Bureau of Labor Statistics | macro | yes | bls_series |
| cftc | CFTC Commitments of Traders (Socrata) | macro | no | cftc_cot (default report disaggregated, computed nets), cftc_cot_search |
| dbnomics | DBnomics | macro | no (an imported key is kept but never sent) | dbnomics_series |
| ecb | ECB Data Portal (SDMX) | macro | no | ecb_series |
| ecos | Bank of Korea ECOS | macro | yes | ecos_series, ecos_change, ecos_items |
| fred | FRED (St. Louis Fed) | macro | yes | fred_series |
| imf | IMF Data (SDMX 2.1) | macro | no | imf_data |
| nasdaq | Nasdaq Data Link | macro | yes | nasdaq_datatable |
| oecd | OECD Data Explorer (SDMX) | macro | no | oecd_data |
| treasury | U.S. Treasury Fiscal Data | macro | no | treasury_dataset |
| worldbank | World Bank Indicators | macro | no | worldbank_indicator |
| alphavantage | Alpha Vantage | equity | yes | alphavantage_daily, alphavantage_quote |
| finnhub | Finnhub | equity | yes | finnhub_quote, finnhub_profile |
| massive | Massive (formerly Polygon.io) | equity | yes | massive_bars, massive_previous_close |
| tiingo | Tiingo | equity | yes | tiingo_daily, tiingo_meta |
| twelvedata | Twelve Data | equity | yes | twelvedata_time_series, twelvedata_quote |
| yahoo | Yahoo Finance (unofficial endpoints) | equity | no | yahoo_chart, yahoo_ranking (largest US companies, biggest rises and falls), yahoo_financials (quarterly or annual results) |
| kis | Korea Investment & Securities Open API (한국투자증권) | equity_kr | yes | kis_quote, kis_ranking, kis_screen, kis_dividend_yield, kis_dividends, kis_short_sale, kis_daily, kis_balance, kis_order_status, kis_order, kis_cancel |
| dbsec | DB Securities Open API (DB증권) | equity_kr | yes | dbsec_quote, dbsec_balance, dbsec_order_status, dbsec_order, dbsec_cancel (orders are trades on every profile: real and paper share one address) |
| kiwoom | Kiwoom Securities REST API (키움증권) | equity_kr | yes | kiwoom_quote, kiwoom_investor_ranking, kiwoom_balance, kiwoom_order_status, kiwoom_order, kiwoom_cancel (effect by api-id; paper on the mock host) |
| nhplug | NH Investment & Securities PLUG (NH투자증권, Namuh, N2) | equity_kr | yes | nhplug_quote, nhplug_balance, nhplug_accounts, nhplug_order (act_no from the profile; paper on the mock host) |
| krx | KRX Data Marketplace OPEN API | equity_kr | yes | krx_stock_daily, krx_index_daily |
| datagokr | Public Data Portal (data.go.kr) | korea-public | yes | datagokr_stock_price, datagokr_stock_movers (most risen or fallen over a period), datagokr_rent_yield (월세 수익률 of 오피스텔 and 아파트), datagokr_apt_volume (apartments sold or let, by complex, by month and district), datagokr_land_trades (every sale of land in a district), datagokr_shop_trades (every sale of shops, offices, buildings or factories in a district), datagokr_apt_moves (complexes whose price rose or fell most over a period), datagokr_benefits (government benefits by age, work and household), datagokr_home_deals (villas, officetels and houses: what they were let or sold for, by dong), datagokr_index_price, datagokr_listed_items, datagokr_product_price (ETF, ETN, ELW), datagokr_bond_price, datagokr_derivative_price, datagokr_commodity_price (gold, oil, emissions), datagokr_apt_trades, datagokr_apt_rents, datagokr_travel_alert, datagokr_entry_visa, datagokr_holidays, datagokr_tour_search |
| opendart | OpenDART (FSS electronic disclosure) | equity_kr | yes | opendart_filings, opendart_company, opendart_key_accounts, opendart_quarters, opendart_holder_changes |
| binance | Binance | crypto | optional (public market data without) | binance_ticker, binance_ranking, binance_depth, binance_funding_history, binance_premium_index, binance_open_interest, binance_index_constituents, binance_account_commission, binance_leverage_bracket, binance_pm_account, binance_order_status, binance_order, binance_cancel |
| bithumb | Bithumb (public API; private API 2.0 with keys) | crypto | optional | bithumb_ticker, bithumb_candles, bithumb_ranking; with keys bithumb_balance, bithumb_order_status, bithumb_order, bithumb_cancel (orders and cancels are trades; withdrawals refused) |
| bybit | Bybit (v5 API) | crypto | optional (account tools) | bybit_tickers, bybit_funding_history, bybit_balance, bybit_positions, bybit_open_orders |
| cmc | CoinMarketCap | crypto | yes | cmc_quotes, cmc_listings |
| coingecko | CoinGecko | crypto | optional (Demo or Pro key, set by the profile field plan) | coingecko_price, coingecko_market_chart |
| defillama | DefiLlama (free API) | crypto | no | defillama_chains, defillama_ranking, defillama_tvl, defillama_prices |
| deribit | Deribit (public API v2) | crypto | no | deribit_book_summary, deribit_index_price |
| hyperliquid | Hyperliquid (info API) | crypto | no (a wallet address for the account tool) | hyperliquid_info (metaAndAssetCtxs is merged into one row per perp), hyperliquid_account |
| okx | OKX (v5 API) | crypto | optional (account tools) | okx_funding_rate, okx_ticker, okx_balance, okx_positions, okx_open_orders |
| upbit | Upbit (quotation API; exchange API with keys) | crypto | optional | upbit_ticker, upbit_candles, upbit_orderbook, upbit_ranking; with keys upbit_balance, upbit_order_status, upbit_order, upbit_cancel, upbit_pockets, upbit_pocket_transfer, upbit_lendings, upbit_lending (orders, cancels, pocket transfers and lending are trades; withdrawals refused) |
| culture | 문화공공데이터광장 (한국문화정보원 Open API) | korea-public | yes | culture_data |
| eshare | 공유누리 (행정안전부 공공개방자원 Open API) | korea-public | yes | eshare_resources |
| gateio | Gate (v4 API) | crypto | optional (account tools) | gateio_ticker, gateio_funding_rate, gateio_balance, gateio_spot_accounts, gateio_positions, gateio_open_orders |
| gyeonggi | Gyeonggi Data Dream (경기데이터드림) | korea-public | yes | gyeonggi_data |
| indexgo | Indicator Nuri (지표누리, e-나라지표, 국가데이터처) | korea-stats | yes | indexgo_table, indexgo_meaning |
| kakao | Kakao (Daum 검색·카카오맵 로컬·카카오 로그인 API) | korea-portal | yes (sign-in for account tools) | kakao_search, kakao_address, kakao_places, kakao_profile, kakao_calendars, kakao_calendar_events, kakao_calendar_add, kakao_memo_send |
| kamis | KAMIS 농수축산물 소매가격 (unofficial) | korea-public | no | kamis_prices |
| kbland | KB부동산 (단지 KB시세·실거래가·매물, 통계 자료실; unofficial) | korea-realestate | no (kbland_listings and the signed-in pages are sent from the user's kbland.kr tab; when it is signed out, Sonbal presses KB's Naver sign-in once and goes on) | kbland_series, kbland_files, kbland_search, kbland_complex, kbland_types, kbland_price, kbland_price_history, kbland_trades, kbland_volume, kbland_trades_detail, kbland_area_listings (매물 of a 동 or 구 under a price, sent the same way), kbland_area_complexes (단지 of a 동 or 구 by size, age, price), kbland_listings (매물, sent from the signed-in kbland.kr tab), kbland_asking_chart (호가 차트), kbland_dongs, kbland_public_price, kbland_redevelopment, kbland_schools, kbland_agents, kbland_regions, kbland_dong_complexes, kbland_map, kbland_region_price, kbland_complex_screener (KB시세 상승·하락률, 갭, 전세가율 by 단지 of a whole region), kbland_price_records (신고가, 신저가, 상승·하락 거래), kbland_hug_leases (HUG 든든전세주택), kbland_villa (KB시세 of each home of a 빌라) |
| naverland | 네이버페이 부동산 (단지·매물·실거래가·시세; unofficial, signed-in Chrome) | korea-realestate | no (every tool, and get/send by default, is sent from the user's fin.land.naver.com tab; a signed-in path answering `"isLogin":false` makes Sonbal fill the Naver sign-in form once; public data needs no sign-in) | naverland_search, naverland_complex, naverland_listing_stats, naverland_listings, naverland_article, naverland_trades, naverland_prices, naverland_price_now, naverland_loan_limit (LTV, 규제지역 and the most a bank may lend in a 구 or 동), naverland_area_listings, naverland_redevelopment_areas (every 재개발·재건축 구역 of a 구, 시 or 광역시 by stage), naverland_redevelopment, naverland_realtors, naverland_home (공시가격 and tax of one home), naverland_villa, naverland_around, naverland_tax, naverland_maintenance, naverland_what_residents_say, naverland_ranking, naverland_region_trend; describe(naverland, search) lists 315 site addresses |
| valuemap | 밸류맵 (valueupmap.com; unofficial): 토지·건물·상가·공장 실거래와 매물 | korea-realestate | no | valuemap_trades, valuemap_lot, valuemap_listings, valuemap_land_price |
| disco | 디스코 (disco.re; unofficial): 빌라·단독·오피스텔·토지·건물 실거래, 지번까지 | korea-realestate | no | disco_sales, disco_recent |
| applyhome | 청약홈 (한국부동산원, official): 분양가, 청약 경쟁률, 당첨 가점 | korea-realestate | no | applyhome_open (청약 open now or soon, 무순위 too), applyhome_results, applyhome_ranking |
| hogangnono | 호갱노노 (hogangnono.com; unofficial): 상승·하락 거래 비율, 방문자 수, 역전세, 외지인 매수, 학원가, 직장인 연봉 | korea-realestate | no | hogangnono_new_trades (상승·하락 거래 비율, 오늘 신고된 실거래), hogangnono_residents_say (what residents write; needs the user signed in there), hogangnono_visitors, hogangnono_popular, hogangnono_reversed_leases, hogangnono_outside_buyers, hogangnono_academies, hogangnono_incomes |
| asil | 아실 (asil.kr; unofficial): 매물 증감, 입주물량, 미분양, 실거래 순위 | korea-realestate | no | asil_listing_change, asil_new_highs, asil_below_peak, asil_price_moves, asil_movein, asil_unsold, asil_ranking, asil_redevelopment_trades (trades inside a 재개발 구역) |
| naverpresale | 네이버페이 부동산 분양 (pre.land.naver.com; unofficial) | korea-realestate | no (recent is sent from the user's pre.land.naver.com tab) | naverpresale_search, naverpresale_detail, naverpresale_schedule, naverpresale_types, naverpresale_nearby, naverpresale_schedule_list, naverpresale_map, naverpresale_recent; describe(naverpresale, search) lists 30 site addresses |
| kobus | 고속버스 통합예매 KOBUS 시간표 (unofficial) | travel-info | no | kobus_timetable |
| kosis | KOSIS (국가통계포털, 국가데이터처) | korea-stats | yes | kosis_search, kosis_codes, kosis_data |
| law | 국가법령정보 공동활용 (법제처 Open API) | korea-public | yes | law_search, law_articles, law_get, law_tables |
| naver | Naver Open API (네이버, 데이터랩 검색어트렌드·로그인 API) | korea-portal | yes (sign-in for account tools) | naver_search_trend, naver_profile, naver_cafe_join, naver_cafe_post, naver_calendar_add |
| richgosite | 리치고 웹사이트 (m.richgo.ai; unofficial; not its MCP server): 법원 경매, 온비드 공매, 고점 대비 하락, 호가 올린/내린 비율, 로열동, 주변 호재, 거주민, 지역 종합분석, 지역·단지 순위 | korea-realestate | no | richgosite_auctions, richgosite_onbid_public_sales (공매), richgosite_region_report (지역 종합분석), richgosite_fallen, richgosite_asking_moves, richgosite_best_buildings, richgosite_ranking, richgosite_schools (중학교 특목고 진학률, 고등학교 대학 진학률), richgosite_new_stations_and_projects, richgosite_residents |
| rone | R-ONE (한국부동산원 부동산통계정보) | korea-realestate | optional (without one, a limited sample) | rone_tables, rone_items, rone_data |
| seibro | SEIBro 오픈플랫폼 (한국예탁결제원 증권정보) | equity_kr | yes | seibro_call |
| seoul | Seoul Open Data Plaza (서울 열린데이터광장) | korea-public | yes | seoul_data, seoul_subway_arrival, seoul_subway_position |
| skopenapi | SK open API (TMAP, TMAP 대중교통) | korea-portal | yes | skopenapi_places, skopenapi_coord_convert, skopenapi_transit_routes, skopenapi_travel_time |
| anthropic | Claude API (Claude models with your own key) | ai | yes | anthropic_models, anthropic_chat (a write: it spends credits and is sent once), anthropic_count_tokens |
| openrouter | OpenRouter (AI models of many providers; decision models) | ai | yes | openrouter_models, openrouter_decide, openrouter_chat (a write: it spends credits and is sent once), openrouter_usage |
| openmeteo | Open-Meteo (weather forecast, history, place search; worldwide) | travel-info | no | openmeteo_place, openmeteo_forecast (16 days), openmeteo_climate (past years), openmeteo_air (fine dust); each takes a place by its name |
| opinet | Korean petrol stations and pump prices (오피넷) | travel-info | no | opinet_stations |
| egen | Pharmacies and clinics open now in Korea (응급의료포털 E-GEN; unofficial address) | korea-public | no | egen_open_now |
| krairport | Flights at 14 Korean airports with cancellations and delays (한국공항공사; not Incheon) | travel-info | no | krairport_flights |
| seoulair | Seoul air quality by day (서울특별시 대기환경정보) | travel-info | no | seoulair_days |
| nagerdate | Nager.Date (public holidays, long weekends; 100+ countries) | travel-info | no | nagerdate_holidays, nagerdate_long_weekends, nagerdate_lunar |
| restcountries | REST Countries v5 (currency, languages, time zones, calling code) | travel-info | yes (free account key) | restcountries_country |
| wikivoyage | Wikivoyage, English edition (travel guides) | travel-info | no | wikivoyage_search, wikivoyage_guide |
| trivago | trivago MCP server (hotel metasearch, price trends) | travel | no | MCP tools: accommodation radius search, search, destination price trends |
| kiwi | Kiwi.com MCP server (flight search) | travel | no | MCP tool: search-flight |
| slicktrip | SlickTrip MCP server (flights, hotels, price alerts) | travel | sign-in (`oauth_connect`) | MCP tools: search_flights, search_hotels, price_calendar, track_flight, ... |
| letsfg | LetsFG MCP server (flights and hotels, booking) | travel | sign-in (`oauth_connect`) | MCP tools: flight and hotel search, booking (spends money: only on the user's request) |
| tineo | Tineo MCP server (itineraries, Airbnb, hotel and flight prices) | travel | sign-in (`oauth_connect`) | MCP tools: trips, segments, search_hotels, search_flight_prices, Airbnb search, ... |
| android | The user's Android phone through the [ARC MCP app](https://github.com/danielealbano/android-remote-control-mcp) on it (Android 13 or later; [set-up](android.md)) | phone | yes (the phone's address and token) | MCP tools: android_get_screen_state, android_click_node, android_tap, android_type_append_text, android_open_app, SMS, calls, notifications, contacts, calendar, camera, files, shell, ...; sending an SMS, placing a call and replying to a notification wait for approval |
| otto | Otto Travel MCP server (business travel) | travel | sign-in (`oauth_connect`) | MCP tools: flight and hotel search, booking (spends money: only on the user's request) |

Categories: crypto, equity, equity_kr, macro, korea-realestate, korea-stats, korea-public, korea-portal (maps and Kakao/Naver accounts), ai (AI models by API), phone (the user's Android phone), travel (flights and hotels) and travel-info (weather, holidays, guides, country facts). The server instructions name each category with a line on what it covers, not every connector, since Claude Code cuts instructions at 4,096 characters; `find` loads upfront in Claude Code (`_meta` "anthropic/alwaysLoad") and its description names every connector id by category; the instructions tell the agent to call `find("")` once, which lists every connector with its tools and key status, and `find({query: "", category})` lists one category. A connector with a category of its own is described there by its title. Connectors of the same category are each other's `alternatives` when a call fails. Exchange connectors (binance, kis, upbit, bithumb, bybit, okx, deribit, hyperliquid) are money connectors: a request that changes state there counts as a trade.

## Getting part of an answer

An assistant can ask for less than everything, so a long table does not have to pass through the chat. These work with
`get`, with every read tool and inside a `batch` item (there `fields`, `where` and `save`):

- `fields: ["date", "close"]` keeps those keys of each row.
- `where: {"market": "KOSPI", "per": "<10"}` keeps the rows that fit. Values can be `">=100"`, `">=2026-01-01 <2026-07-01"`,
  a list, or `"~part of a text"`.
- `where: {"order_by": "marcap desc 10"}` sorts, and keeps the first ten.
- `where: {"group_by": "itmsNm sum trPrc"}` gives one row per name with its total (also `mean`, `median`, `min`, `max`, `first`, `last`, `std`; `month(date)` groups by month, as `year`, `quarter`, `week`, `weekday`, `day` and `hour` do).
- `where: {"changes": "DATA_VALUE"}` keeps only the rows where the value moved, such as the days a policy rate was changed; `"rate by country"` looks at each name by itself.
- `save: "rates.csv"` writes the whole answer to the workspace and answers with a summary.

A list of 30 rows or more also says the count, sum, mean, median, lowest and highest of its number columns in
`page.numbers`. Daily prices add the change over the period, the yearly growth and the maximum drawdown with its dates.

`align` puts 2 or more series from different providers on the same dates, in one table, with their correlation and, for
two of the same unit, their difference. `formula` adds a column worked out from them for every row:
`"upbit / (binance * usdkrw) - 1"`, `"gold / silver"`, `"base - yoy(cpi)"`, with its highest, lowest, mean and the stretches
in which it was below zero. `every: "hour"` or `"minute"` puts intraday series together in UTC, and `correlation_by: "month"`
adds the correlation within each month (or quarter, or year).

## APIs with no connector yet (the API map)

`map/apis-guru.json` lists about 2,500 public APIs that publish an OpenAPI description (from the [APIs.guru OpenAPI Directory](https://github.com/APIs-guru/openapi-directory), CC0; `scripts/build-map.py`, refreshed weekly with the API lists). `find("<words>")` shows the ones whose provider has no connector here, as `type: "map"` entries with the call that adds one:

```
connector_add({id: "<id>", from_openapi: "<address of the OpenAPI file>"})
```

`from_openapi` takes any OpenAPI 3 or Swagger 2 description (JSON or YAML) by its address. It reads the file like `read_url` and writes `~/.sonbal/connectors/<id>.yaml` (host, how the key is sent: an apiKey in a header or the query, a bearer token, or a token the user pastes for OAuth 2) with `<id>.apis.json` beside it (every operation with its required fields, which `describe(<id>, search: ...)` and `find` search). Edit the YAML afterwards for anything the description does not say (limits, errors, paging); `connector_remove(<id>)` deletes both files.

## Switching connectors off

`connectors.disabled: [id, ...]` in `config.yaml` takes connectors out of use: their tools leave the tool list and calls
to them answer `not_configured` with the setting to change. They stay named in the instructions an assistant gets
("Off ..."), so it can tell you a connector exists rather than miss it. Each connector tool lists the shared options
(`account`, `offset`, `fields`, `where`, `fmt`, `max_chars`, `save`, `all`, `max_pages`) by name only; the
instructions and `help("overview")` explain them once.

## Profiles

A connector can hold several sets of keys, called profiles, chosen with the `account` argument (`help("accounts")`). A connector may declare a profile with its own host in `profiles.<name>.host`, such as KIS `paper` (paper trading) and Binance `testnet`.

- A profile named `<base>_<suffix>` or `<base>-<suffix>`, where `<base>` is a declared profile with a host, uses that profile's host: `paper_fo` or `paper-2` uses the paper host like `paper`, and `testnet_2` the testnet hosts like `testnet`. Connector code treats it the same way (KIS paper tr_ids, Binance testnet host mapping), so its orders are writes without approval, like those of the declared profile. Use this for a second paper or testnet account (KIS app keys are per account).
- Each such profile needs its own keys: a profile with a host of its own (declared or inherited) never borrows the default profile's keys.
- An exact declaration always wins, and the longest declared base wins (`paper_sim_2` uses a declared `paper_sim` before `paper`). Only `_` and `-` separate the suffix: `paperx` is an ordinary profile on the default host.
- Rate limits are counted per key: a profile that uses the default profile's keys shares the default's limiter, and a profile with its own keys has its own (upstreams such as KIS count calls per app key). `limits.hosts` in a connector gives a host its own limit for the profiles whose declared (or inherited) profile host it is; a host no profile declares is a load error (KIS paper: 1 call per 0.5 s, the minimum interval in the official examples; real accounts 18/s, evenly paced). `limits.<id>` in `config.yaml` overrides both.
- A limit window of 10 seconds or less is paced evenly: calls leave at least its length divided by its calls apart (`8/s`: 0.125 s), so a whole window never goes out in one burst. Longer windows (minutes, hours, days) only count.
- `timeout_s` (whole seconds, 1 to 200; `kind: http`) is how long one request may take; without it 20 s. For APIs that work before they answer, such as AI models. A write that ran out of time is not sent again; a read is, up to twice.
- `limits.groups` gives a group of a provider's functions its own limit: a list of `{ name, match, enforce }`, where `match` is the effects grammar (`host`, `method`, `path` with `*`, `header`, `param`). The first entry a request matches applies, on top of `limits.enforce`; entries that share a name share one limit (Upbit's order group has two paths). `each: 2` counts apart what differs in the first two parts of the path, for a portal whose services each have a quota of their own (data.go.kr). `timeout_s` gives the group its own time for one request, for one slow service of a portal; a read that ran out of it is not asked again. A connector may have groups and no `enforce` (Upbit: each quotation group 10/s per IP, each exchange group per pocket).
- `limits.back_off_by` names a field of the JSON body (e.g. `model`): a 429 then holds only the calls with the same value of it, so one busy AI model does not stop the others. `limits.back_off_s` is the rest in seconds after a 429 that names none (60 without it), for a provider that counts by the second.
- An API-list entry (`apis.json`) may carry `limit` (e.g. `"2/s"`): a call that is exactly one entry by method and path also fits that entry's limit. Several entries on one method and path (Kiwoom's `api-id`) take none. The lists' generators fill it from a provider's machine-readable source (DB securities: the TPS column of `docs/api_support_matrix.md`), and the weekly refresh names the limits that changed.
- KIS `kis_balance` on a paper profile reads the four kinds that exist in paper trading (`domestic_stock`, `overseas_stock`, `overseas_stock_present`, `domestic_futures`) with their `V...` tr_ids and refuses the others before sending.

## Key expiry

Many providers issue keys that stop working after a set time (often a year). Every connector with a secret credential takes an optional `key_expires` value per profile: the last day the keys work, written `YYYY-MM-DD`. Enter it with the keys on the key entry page (a date field), with `secret_set(connector, "key_expires", "2027-12-31")`, with `sonbal secret set <connector> key_expires`, or as `<CONNECTOR>_KEY_EXPIRES` in a file for `sonbal secret import`. On a PC attached to a hub it goes to the hub's vault like the keys.

- `status(connector)` and `describe(connector)` show `key_expiry` per profile with `days_left`.
- From `policy.key_expiry_warn_days` days before the date (default 14), and after it, every answer of that connector carries `key_expiry` with a message saying when the keys expire and how to renew them. Requests are still sent: a provider may extend the same keys.
- **Services** on the admin page lists connectors whose keys expire soon or have expired first, in red, and **To do** names them too.
- Entering new keys without a date clears the old date (it belonged to the old keys). Entering a date alone keeps the keys.
- A `kind: mcp` connector with `transport: http` may declare `second_url`: the same server at another address (same headers). It is used while `url` takes no connection; `url` is looked for again once a minute and used from the call after it is back. A key in it may be optional: without the key there is no second address.
- A `kind: mcp` connector for a server with one screen (a phone) declares `turns: { idle_s?, look: [...], start: [...], press: [...] }`: tool names (`*` matches any characters) that show the screen, that open something on it, and that act on what is there. One session at a time changes the screen; its turn ends with its connection, or `idle_s` (20) after its last call. With `screen_after: { look, args?, wait?, wait_args? }` the answer of each `start` and `press` tool also has the screen after it, read with the tool `look` once `wait` says it is still.
- `hangul: { refuse: ["tool.input"], note: ["tool.input"] }` names inputs the server reads wrongly in Korean letters: a `refuse` input is turned down before anything is sent, with the advice to give the English name; a `note` input is sent, and the answer says so.
- With `press_next: { on: [...], press, tap?, scroll? }` beside `screen_after`, the tools of `on` also take `then: ["Display", "Screen timeout"]`: names to press next, by the words shown, in the same call. `press` is the server's tool that presses a `node_id`, `tap` one that presses at `x` and `y`, `scroll` one that scrolls a `node_id` `down` or `up`. A name that is not there, or stands twice, presses nothing more: the answer says how far it came (`pressed`) and has the screen.
- A `kind: mcp` connector may declare `when_down: <text>`: what to do when its server does not answer, first in the failure's next steps.
- A connector may declare `without_key: <text>`: what works while the user has no key, written as a call to make. `find` and the answer about the missing key say it.
- A connector may declare `key_expiry: { renew: <URL>, note: ... }`; the message then names where to renew.

## Sign-in (OAuth 2)

Some APIs act for the user's own account and need the user to allow it on the provider's page (Naver profile, cafe and calendar; later Kakao, Google). A connector declares this with `oauth2`:

```yaml
oauth2:
  authorize_url: https://nid.naver.com/oauth2.0/authorize
  token_url: https://nid.naver.com/oauth2.0/token
  client_id: "{{secret.client_id}}"
  client_secret: "{{secret.client_secret}}"
  scopes: []                       # sent as scope, space separated
  pkce: false                      # true: S256 code challenge
  client_auth: body                # body (default) | basic | query
  token_method: POST               # POST (form, default) | GET (query)
  authorize_params: {}             # extra sign-in parameters (e.g. access_type: offline)
  token_params: { state: "{{state}}" }   # extra token parameters; one naming a missing variable is left out
  revoke: { url: ..., method: GET, params: { access_token: "{{access_token}}" } }
  paths: ["/v1/nid/*"]             # paths that carry the user's token (every path when left out)
```

- `oauth_connect(connector)` (or the sign-in link on the key page) opens the provider's sign-in. The provider sends the browser back to `<admin page>/connect/callback` (on a hub, its public address); register that address as the app's redirect (callback) URL. `describe(connector).oauth.callback_url` shows it.
- The refresh token is kept as the vault field `oauth_refresh_token`, the access token with its expiry; neither reaches the agent, and both are redacted from answers. On a PC attached to a hub they are kept on the hub.
- Requests on `paths` carry `Authorization: Bearer <token>` (`header`, `prefix`) instead of `auth`. The token is renewed before it ends; a `401` (`expired_status`) renews it and sends the request once more (the provider did not act on it).
- A refused renewal deletes the sign-in; calls then fail as `not_configured` with `oauth_connect` in `next_steps`. `oauth_disconnect` revokes (when `revoke` is declared) and deletes the tokens.
- Declared tools can send form bodies (`request.form`, with `content-type` in `headers_allowed`); the template filter `urlencode` percent-encodes a value, and `json` escapes one for the inside of a JSON string (a form field holding JSON, as Kakao takes).

## Signed-in site requests (session)

Some sites answer only their signed-in users and offer no API key (KB부동산's 매물 list, for one). A connector can send such requests from a tab of the user's own Chrome on the site, where the user is already signed in:

```yaml
session:
  site: https://kbland.kr              # the origin whose tab sends the requests
  login_check: /my                     # optional: a page opened first (and again when logged_in fails)
  logged_in: { text: "Log out" }       # optional: a text on that page, or { cookie: <name> }
  login: { url: /menu, click: ["Sign in", "With Naver"] }   # optional: how Sonbal signs in when the tab is signed out
  default: false                       # optional: true sends every get / send of this connector from the tab
  headers:                             # filled inside the tab; the values never leave it
    authorization: "bearer {{cookie:accessToken_}}"
    webservice: "1"
tools:
  - name: listings
    via: session                       # sent from the site's tab
    request: { method: POST, path: /land-property/propList/main, json: { ... } }
```

- Header templates: `{{cookie:<name>}}` (document.cookie), `{{local:<key>[.path]}}` (localStorage), `{{session:<key>[.path]}}` (sessionStorage); a `.path` reads into a JSON value. They are filled inside the tab: the filled values never reach the daemon, the answer or the logs, and the audit record keeps the site and the header names only.
- The request runs as `fetch(..., {credentials: "include"})` in a tab of the site, in a browser session of the connector's own (`conn-<id>`) in the user's Chrome, so the site's cookies and origin apply. The session closes after 10 minutes without a request. On a hub the request goes to the PC the session's browser calls go to (`browser.site_fetch`), unless that PC turned `hub.browser_control` off.
- Not signed in (an empty template, `logged_in` not met, a 401 when `login` is set, or an answer whose body contains `login.signed_out`, for a site that answers 200 with a "not signed in" body): with `login`, Sonbal signs in once and sends the request again. It opens `login.url` (a path of the site or a full address) and presses each `click` text in turn (an exact, visible text); a pop-up the site opens is followed until it closes. A sign-in form on the way (the page itself when there is no `click`, or the pop-up) is filled with Chrome's saved password, else the vault (`browser_login`). A code, a CAPTCHA, a certificate or a passkey, or a tab still signed out afterwards, answers `needs_user` with the steps tried; the user finishes in Chrome and calls again. The audit note lists the steps. `config set browser.site_auto_login false` turns it off. Without `login` a signed-out tab answers `needs_user` at once.
- `get` and `send` take `from: "session"` to send from the connector's tab (addresses that need the site's sign-in, such as a favourites list); `session.default: true` makes that the connector's default, and `from: "direct"` sends from Sonbal anyway. The read / write check and approvals are the same.
- First version: reads only. A `via: session` tool must be a read (a POST needs an `effects` rule that calls it one), or the definition is refused; a request from code is checked in read mode.
- The answer goes through the usual steps: `errors`, `result`, cache, audit, masking and paging. Code connectors use `ctx.siteFetch(request)` (like `ctx.fetch`) or `ctx.get(id, path, {site: true})` (through the definition's defaults) with the same session.

## Order tools and approval

| Tool | What it does | Live host | Testnet / paper profile |
|---|---|---|---|
| binance_order | MARKET or LIMIT order on spot, USDS-M (um), COIN-M (cm) or Portfolio Margin (pm_um, pm_cm); `test: true` only validates (spot, um) | trade: waits for the user's approval, sent once, with `newClientOrderId` `ap<approval id>` unless one is given | `account: "testnet"`: write, no approval (spot testnet, USDS-M demo, COIN-M demo; Portfolio Margin has no testnet) |
| binance_cancel | Cancel one open order by `order_id` or `client_order_id` | trade | write |
| binance_order_status | Look up one order | read | read |
| kis_order | Domestic cash order, limit or market (KRX) | trade: waits for approval, sent once | `account: "paper"` (or a `paper_<x>` profile): write, no approval (paper trading host, `VTTC...` tr_ids) |
| kis_cancel | Cancel an order by `order_no` and `order_org_no` from the order answer; `all_remaining` (default) or `quantity` | trade | write |
| kis_order_status | Orders and fills of an account profile, last 3 months | read | read |

- Orders, cancels, transfers and withdrawals on a live host are trades. A trade is prepared, then held for the user: nothing is sent until the user approves it in the chat (clients that can ask) or on the admin page (**To do**). The approver sees a summary line and, under it, every other field the request sends (account numbers masked, keys and signatures never). An approval covers exactly the request shown and is used once; it expires (5 minutes by default). Only the user can approve: no tool does. The tool call waits up to 45 seconds (with a progress notice about every 5 seconds when the client asked for progress), then answers `needs_approval`; `approval_result(id)` reads how an approval ended. See `help("approvals")`.
- `approval_result(id)` reads how an approval ended. Two more core tools deal with calls that take long: `call_result(call_id)` reads the result of a call that answered `still_running` (it only reads; nothing is run again), and `sequence(calls)` runs up to 20 calls one after another, passing a value from an earlier answer with `{"$ref": "<i>.<path>"}` and stopping at the first failure or at a `needs_approval`. See `help("calls")`.
- In auto mode only order cancels are approved without a limit. On Binance that is a DELETE of an order-cancel path (`.../order`, `openOrders`, `allOpenOrders`, `batchOrders`, `orderList`, algo orders); any other DELETE asks the user. A MARKET order's amount comes from the current price, never from a `price` sent with it.
- A trade is never retried. If the connection breaks or the answer is unclear the result is `outcome_unknown`, and `next_steps` names the lookup (`binance_order_status` with the client order id, `kis_order_status`) to run before anything is sent again. KIS has no client order id.
- Testnet and paper-trading hosts are writes, so practice and measurement orders are not held. The profiles are `testnet` (Binance) and `paper` (KIS) with their own keys; they never borrow the live keys. A second testnet or paper account is a profile of the same family, e.g. `paper_fo` (see Profiles).
- `scripts/order-check.mjs` places, looks up and cancels one far-from-market order on a testnet or paper host (run by the user only; it refuses any other host). See HANDOFF.md.

### Limits

Approval guards against the AI acting on its own, not against other programs running with the same user rights. Screen or browser automation (including a browser-automation agent) can click Approve in the page the daemon opens, a local process can answer the in-chat question through the daemon's pipe, and `sonbal open --no-open` prints a full sign-in link. For real money, keep the approval mode on confirm and watch the approval page yourself.

## Bundles

A bundle (`kind: bundle`) combines connectors that serve the same kind of data. It sends nothing itself; how its tools use the members depends on the bundle (the table below, and `source_order` in `describe(<bundle id>)`). `provider` set to one member uses only that member. A bundle is usable when one member is; keys belong to the members (`secret_request(<member>)`). `get` and `send` take a member id, not the bundle id.

- `equity` tries the members in order, answers from the first one that succeeds, and names the source (`source`) and every member passed over (`tried: [{connector, cause, error}]`). The order comes from `sources.equity` in `config.yaml` (only the bundle's members count; other ids are named in `sources_ignored`).
- `macro` reads from one member, chosen by `provider` or by the shape of `series_id`, and does not fall back to another. `crypto` asks all four venues in parallel. `sources.macro` and `sources.crypto` have no effect; `describe` warns when one is set.

| id | Tool | Members (auto order) | What it returns |
|---|---|---|---|
| macro | macro_series | fred, ecos, bls, dbnomics, chosen by the shape of `series_id`; no fallback to another source, except that a BLS-shaped id is read from fred when bls has no keys and fred has (`provider_note` says so) | `data: [{date, value}]`, `series`, `as_of.latest_observation`. BEA stays a `get` |
| equity | equity_ohlcv | A 6-digit Korean code (005930, 005930.KS): kis, then yahoo (`.KS` or `.KQ`). Anything else: yahoo, tiingo, twelvedata, massive | `data: [{date, open, high, low, close, volume}]`, `adjusted`, `frequency`, `timezone`, `as_of.latest_bar`, `coverage` (listing date, history depth) |
| crypto | crypto_funding_compare | binance, bybit, okx, gateio, hyperliquid, asked in parallel (not first-wins) | One row per venue (`funding_rate` per interval, `interval_hours`, `next_funding_time`, `mark_price`), `computed.rate_8h_equiv` and `computed.annualized_pct`; a failing venue is a row with `ok: false` and `cause` |
| crypto | crypto_ohlcv | binance, okx, bybit, gateio (USDT pairs), upbit or bithumb (won), chosen by `exchange` | `data: [{time, open, high, low, close, volume, quote_volume}]` over any span, oldest first |

`describe(<bundle id>)` lists the members and the tool. Yahoo is an unofficial endpoint: answers that came from it carry `unofficial: true`.

## Realtime (WebSocket)

Some connectors stream over the provider's WebSocket. `describe(connector)` lists their realtime channels.

| Connector | Channels | Notes |
|---|---|---|
| upbit, bithumb | ticker, trade, orderbook; myOrder, myAsset (account) | Keys are market codes such as `KRW-BTC`. Account streams sign a JWT on every connect. |
| binance | spot_trade, spot_ticker, spot_book, spot_depth, futures_trade, futures_mark, futures_ticker, futures_book | Keys are symbols such as `BTCUSDT`. USD-M futures use the `/market` and `/public` routes. |
| kis | trade (H0STCNT0), quote (H0STASP0) | The official address is unencrypted `ws://`; the approval key is issued on every connect. |
| kiwoom | trade (0B), quote (0D); orders (00), balance (04) (account) | Field names are Kiwoom's own Korean names. |
| nhplug | trade (mc), quote (mb), trade_krx (oc), trade_nxt (nc); fills (d2), orders (d3) (account) | 2 connections per app key, 30 registrations per connection. |
| dbsec | trade (S00), quote (S01); orders (IS0), fills (IS1) (account) | At most 50 codes per connection. |

- `realtime_subscribe {connector, channel, keys, account?, idle_s?, collect_s?}` starts a subscription; with `collect_s` (up to 25) it gathers that long, answers and ends.
- `realtime_read {subscription, cursor?, wait_s?, max?}` returns what came after the cursor. A `gap` event marks a time the connection was down; `dropped` counts events pushed out of the 5,000-event buffer before they were read.
- `realtime_list` and `realtime_stop` (a subscription or `"all"`). An unread subscription ends after `idle_s` (default 1,800). After a daemon restart, reading an old subscription says `ended: daemon_restarted`.
- Realtime only reads. On an attached PC the calls run on the hub, where the keys are.
- Not wired yet: KIS fill notices (AES-encrypted, keyed by HTS id), overseas quotes of the brokers, the Binance Portfolio Margin user stream.
