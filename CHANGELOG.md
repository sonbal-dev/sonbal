# Changelog

## 0.2.5 (2027-01-01)

In short: wrong or partial answers of the earlier versions corrected in statistics, prices and accounts; six new sources for Korean real estate; more document formats; `align`, `where` and `group_by` understand more; a home server under load no longer stops.
- A phone or other device server that does not say which inputs its press tools take is used as before; each of them was refused, as if `then` were the only one.
- data.go.kr: an answer without a body (HTTP 200, 0 bytes) is asked for once more, and is a failure when it stays empty; it was kept as an empty success. Land trades are held to 950 calls a day, as their page gives 1,000.
- all: true of a request that matches nothing says complete: true with 0 items. It said no_list, like a set cut short.
- Several things asked for at once, and the provider left some out without a word: the answer now names them. The World Bank gave only Korea of KOR;TWN, CoinGecko two coins of three. It holds for every connector, and is said only when others of the same list are in the answer.
- crypto_funding_compare finds a coin that a venue lists by the thousand (1000PEPEUSDT, SHIB1000USDT, kPEPE): Binance, Bybit and Hyperliquid read as if they had no PEPE, SHIB or BONK. Price and open interest are given for one coin. An unknown symbol at Binance or Bybit names this, and an empty funding history at Binance says that the symbol may not exist.
- save takes .jsonl (.ndjson by its other name). A .csv with Korean or other non-Latin letters comes with in_excel: how Excel opens it without garbling them. A name ending in .xlsx is refused with the name to use instead.
- An argument that an outside MCP server's tool does not have is told before the call, with the names it takes. Most servers drop it without a word: check_in_date where the tool takes check_in searched hotels for no date. In reads a name that can mean only one input goes under it, and the answer says so.
- describe tells what the tools of an outside MCP server take, in a search and for those not in the tool list. A search showed them with an empty input, as if they took nothing, and a refused call pointed to a list that had no inputs.
- egen_open_now leaves out a clinic or pharmacy whose own remark says that it is closed on this holiday, and names it apart: the portal counts it as open.
- near and place stand for each other where a tool takes only one of them.
- Early in January: ecos_change without a span compares the newest year with figures instead of answering with no rows, and with an end alone begins with that year. yahoo_chart with range ytd says that it holds the year before while the new one has no session.
- opendart_key_accounts also takes DART's own names, bsns_year and reprt_code.
- opendart_quarters works the fourth quarter out from reports of one business year. When a company restated the nine months a year later, they were taken from the year as first reported: LG Chem's fourth quarter of 2025 came as 9.9 trillion won of sales instead of 11.2. It says when a year was restated, and that net_profit is of the whole group.
- DefiLlama's daily TVL of a chain is the value at the start of the day. get and align say so; a connector definition can tell such a thing for any address with `units`.
- Yahoo's daily close of a currency (KRW=X, EURUSD=X) is the rate when the day began, the close of the day before. equity_ohlcv, yahoo_chart and align say so and name a source with the day's own close.
- equity_ohlcv gives Twelve Data's minute and hour bars with their offset, and takes 1m, 5m, 15m and 30m there. They came without a zone, and a currency's were in Sydney time, 11 hours off.
- align reads BEA rows by themselves; crypto_ohlcv says that Bithumb's 4-hour candles begin an hour before those of other exchanges.
- Yahoo's weekly bars begin on Monday in equity_ohlcv and yahoo_chart. Asked for from 1 January they ran from that day's weekday (Thursday to Wednesday in 2026), and closes were those of other days than everywhere else, up to 21% off.
- align puts a monthly or weekly yahoo_chart in the right month: read in winter, every month from April to October stood a month early.
- align reads KOSIS rows by themselves, quarters and half years too.
- coingecko_market_chart says that a day's row is the price at 00:00 UTC, an exchange's close of the day before, and align says that such a series stands a day late beside closes.
- find answers more everyday words: 법 조항, 전기차 충전소, 도서관, 주차장, 어린이집, 시차, 축제, 비트코인 옵션.
- deribit_book_summary gives an option's expiry, strike and type as columns, so where adds up open interest by strike or type. yahoo_financials says how many years Yahoo keeps and the calls that read a US company's earlier ones from the SEC.
- align gives the correlation within each month, quarter or year in one call (correlation_by). equity_ohlcv names crypto_ohlcv for a day Yahoo lacks of a coin.
- align puts series on the same hours or minutes too (every: "hour", "minute"; by itself when every series has several values a day), in UTC whatever zone each answer writes. Hourly prices became one row a day before, without a word; where that is asked for, the note now says so.
- equity_ohlcv tells a symbol that no source knows as a wrong symbol; the last source's empty answer read as a stock without prices. NH's "입력정보 오류" without any output is a failure, not a success. gateio_funding_rate gives 90 rates by default, not 10.
- A 429 that a connector itself knows to be over in a second (the brokers' limits per second) rests its calls for that second; the minute taken for a 429 without a wait won over it before. Gate.io's reset header is read.
- A 429 of Upbit, Bithumb or OKX that names no wait rests the group for 2 or 3 seconds, not 60 (limits.back_off_s; longer when it is refused again at once), and crypto_ohlcv waits such a rest out: a year of Upbit's hours failed whole at its eleventh page.
- crypto_ohlcv reads a whole period from OKX, Bybit, Gate.io (USDT) and Bithumb (won) too, in the same rows as from Binance and Upbit. Bithumb's days are Korean days; Gate.io gives the last 9,990 candles of an interval, and a start before that is refused with the day it begins.
- OKX's, Gate.io's, Upbit's, Bithumb's and CoinGecko's tools take symbol for what they call instId, contract, market or id ("BTC" too).
- A tool's list that holds some of the rows the provider counts is told with the number that brings all ("call it again with rows: 729").
- CoinGecko's own reason stands in its errors: three years of prices were answered with a bare HTTP 401. alphavantage_daily says that it gives the last 100 trading days.
- A list read with get that ends at the number of rows its address gives at once (500 of Binance's three years of days) is told as a part (page.not_all), and a filter on it as having looked at these only; it read as the whole. World Bank's total, FRED's count, the Treasury's total-count and DBnomics' num_found are read as the number of all rows.
- get puts a moment into the unit its address takes, and says so: Binance and Bybit read startTime in seconds as 1970 and answered with their oldest rows, and Bybit ignored start: "2026-01-01" and answered with its newest. A definition names such parameters (times: ms, s, day, until); filled in for Binance, Bybit, OKX, Deribit, Gate.io, Upbit, Bithumb, FRED, ECB, OECD and Open-Meteo.
- A definition can name the query parameters an address takes (takes: [{path, names, only}]), for the notice about a parameter it does not know; filled in for Open-Meteo, Nager.Date, the U.S. Treasury, OECD and Gate.io.
- get takes a path with an @ in it, as OECD writes its tables (DSD_STES@DF_CLI); it was refused.
- A read sent with get that carries a parameter the address calls by another name (end for Upbit's to, interval for OKX's bar, start for FRED's observation_start) says so in its note: providers ignore such a name, and the answer looked like the one asked for.
- fields takes a name in other capitals, "data.close", ["date,close"], "*" and ["-volume"]; each gave rows with nothing in them. A name no row has is answered with the names there are (columns_are).
- batch and use take a tool's arguments written beside its name; read_url takes table: 1 and a list of words for search.
- data.go.kr 04 and 05 say that the agency's server is down, and not to vary the parameters.
- where understands the usual other ways of writing a condition, each of which kept no row without a word: "2026-12-01~2026-12-05", "a..b" and {"from", "to"}; "2026-12" and "2026-12-*" of days; "!=100"; {"close >": 480} and {"close__gte": 480}; a column name in other capitals; "max", "latest" and "top 3" of a column of numbers or dates; order_by as a list or an object. A value a column of numbers or dates does not hold is answered with values it does.
- where: a date compared with a time given in milliseconds or seconds ({"fundingTime": ">=2026-12-30"}) kept no row without a word, and month(fundingTime) put all rows in one group; both now read such a time, in UTC.
- group_by also takes quarter( ), week( ), weekday( ) and hour( ), and reckons first, last (in time) and std; before, these gave the rows ungrouped.
- align takes a formula over the names of its series, "upbit / (binance * usdkrw) - 1", "gold / silver", "base - yoy(cpi)": the column computed for every row, with its highest, lowest, mean and the stretches in which it was below zero (also told of difference).
- Lists that stand side by side (Open-Meteo's days, temperatures and weather; Yahoo's times and prices) are cut to the same rows when an answer comes in parts. Only the longest was cut, so on the second part the 91st day's weather stood beside the first day. Saved as .csv or .ndjson without fields they become rows.
- where: {order: "-close", limit: 5}, sort and $order are taken as order_by where the rows have no such column; they gave no row.
- kiwoom_quote, dbsec_quote and nhplug_quote say that there is no price for a stock code the broker does not have; they gave empty fields as a success, with the last session's day beside them. They take a company's name too. crypto_funding_compare says why when no venue answers.
- A coin may be named as people say it (BTC, 비트코인) where an exchange's tool wants KRW-BTC, BTCUSDT, BTC-USDT or BTC_USDT; binance_funding_history gave an empty list for BTC without a word. Nothing is guessed in orders and cancels. Also taken: days without their zeros (2026/12/1) and, by ecos_series, ecb_series and oecd_data, days written another way; country names by worldbank_indicator; a company's name by kis_short_sale and kis_dividends.
- finnhub_quote says that it has no price for an unknown symbol instead of giving 0; a Korean name where a US ticker is wanted is refused with the reason.
- upbit_candles and bithumb_candles take a plain day as `to` (up to the end of it in Korea) instead of refusing it; bybit_funding_history, gateio_funding_rate and hyperliquid_info take days as well as Unix time. Templates of a connector have korean_day_end and epoch_s, epoch_ms, epoch_s_end, epoch_ms_end for this.
- yahoo_chart ends on the last day asked for. Yahoo also sent the day after it for Seoul, Tokyo, Sydney and coins, and the summary's last close and change were told up to there. It now says when the newest day has no close yet, and no longer calls the first bar's own close the one before it.
- align also reads answers in CSV (ECB, OECD), IMF months (2024-M01), the BLS's year and period, and the names Bybit and Massive use.
- describe and find know Sonbal's own tools (align, batch ...) by name.
- The daily budgets of 공공데이터포털 begin anew at midnight in Korea, as the portal's own do, instead of 24 hours after each call; a limit may be written "9500/d+9" for that.
- When only part of a period comes back (ecos_series over 28 years of days), the answer says to ask again around the missing part with start and end; it used to name only "end", the wrong side.
- all: true now fetches every page also of the World Bank, FRED observations, the U.S. Treasury, CoinGecko's market list, Bybit, Kakao searches, REST Countries and 경기데이터드림; before, it gave the first page with a note. A connector's `paginate` may say "*" for a key whose name changes with the request.
- applyhome_open took 20 to 60 s: it reads some twenty pages of 청약홈, which Sonbal let through one a second. Two a second now, and a notice is kept for 6 hours (results a day, once the winners are out).
- seoul_subway_arrival says how old its rows are: the clock of 신분당선 runs ahead, and rows of two lines can be 10 to 20 minutes old.
- A hub that many calls go through no longer stops for parts of a second: the counts of used limits are written to disk beside everything else instead of one after another with all calls waiting, and fitting a long answer to its size goes through its rows once, not some thirty times (a 4 MB answer: 200 ms before, 100 ms now).
- Reading the record (audit_query, the record page, `issues`, and the upload a PC does on every reconnect) no longer holds up everything else: on a day of 200,000 records a question about the last hour made every other call wait up to 3 s, one about 12 hours up to 10 s. Days are read in parts now, and records outside the time asked for are not parsed.
- After a data.go.kr service's requests of the day were used up, only the first refusal said so; the calls after it were told to come back within the hour. All of them now name the reason and the wait until midnight.
- SlickTrip took Korean place names for other cities (오사카: the airport of Busan, 다낭: Seoul): such a name is now refused with the advice to give the English one. trivago misses many of them, and its answer says so. An external server's answer that is only an error ({"error": ...} or {"status": "error"}) is no longer called a success.
- find tells where the PER and CAPE of the S&P 500 and other markets are.
- audit_query over a day of more than about 100,000 records with a limit as high failed with "Maximum call stack size exceeded"; so could a read with all: true whose pages are that long, and align over as many days.
- Candles have column names. OKX, Bybit, Binance, Gate, CoinGecko and Bithumb send bare lists of values, in different orders (Gate puts the close third): fields, where and a saved table had nothing to hold on to. get now tells the names, and gives the rows by name when fields, where or `save: "x.csv"` is used; without them the answer stays as the provider sends it. Rows nobody named are numbered from "0". A connector file declares them with `row_names`.
- get says when a provider gave fewer rows than were asked for (Upbit 200 of 1,000 candles, OKX 300, Bybit and Binance 1,000): such an answer was counted as "all 200 rows". A web page that came in place of data, as a wrong path of Deribit answers with success, is told as that.
- Funding histories come whole. hyperliquid_info with fundingHistory stopped after 500 hourly rates, three weeks of a month, without a word: it goes on to the end of the period. gateio_funding_rate gave 90 rates whatever `limit` said: it takes `from` and `to`, and reaches the 180 days Gate keeps. binance_funding_history says so when a call without a start brings fewer than asked.
- find knows more English words: fed funds, credit spreads, housing starts, jobless claims, the dollar index, stock price, jeonse, Korean trains, text messages. It names a source for Ethereum's gas price, the supply of stablecoins, China's two PMIs, SEC filings and a picture of a web page.
- find names a source for a second set of everyday words: program trading, share splits, capital increases, brokers' reports, consumer sentiment, the ISM PMI, earthquakes, Seoul's public bikes, duty-free limits, the ISA, medicines by name, jobs, used cars, average pay at a company, patents, savings by month. It says that the balance of short positions has no API here. "소비자심리지수" no longer leads to visa tools.
- find names a source for everyday words it had nothing for: KOSPI 200 and KOSDAQ 150 futures with the night market, KOSPI 200 options, VKOSPI, VIX, the fear and greed indexes, COFIX, Dubai crude, prices of raw materials, sunrise and sunset, postcodes, the property register, 13F holdings, the Fed's meeting days, trades of company insiders, Upbit's notices. 개별공시지가 leads to the lot tools.
- yahoo_chart: the summary counts the day just over. Yahoo fills that day's bar some hours after the close, so the return of 2026 of a US stock or fund, asked on New Year's Day, ended on 30 December.
- `fields` takes a path with the number of a row (`chart.result.0.events`, `chart.result[0].events`); the whole answer came back before. What stands beside `data` is no longer called missing.
- yahoo_financials gives the operating income as the company reported it. Yahoo's own figure leaves one-off costs out (Intel's first quarter of 2026 was a profit of 0.93 billion dollars there, reported a loss of 3.14); it stands beside it where the two differ.
- datagokr_commodity_price says what its prices are in: won per gram of gold.
- Massive's daily and weekly bars stood one day too early in equity_ohlcv since 7 December 2026, when US stocks began to trade overnight and its bars to start at 21:00 of the evening before. massive_bars gives each bar its trading day, and massive_previous_close says which day it is of.
- kis_quote and kis_daily abroad: the change in price (diff) is negative for a fall; KIS sends it without a sign.
- equity_ohlcv from Twelve Data says that the bar of today is not final.
- A signed request that waited for its turn under a rate limit is signed again right before it is sent. Binance refused such reads (-1021: outside of the recvWindow) after a wait of more than 5 seconds; the other exchanges sign the same way.
- kis_ranking gives the official close and its change for every stock after KRX's close; kis_short_sale and kis_screen say it.
- After the close a Korean stock's price at KIS, Kiwoom, DB and NH is the last one of KRX's after-market (16:00 to 20:00), and so was the newest bar of equity_ohlcv and kis_daily. The quotes now carry `official_close` (15:30) where it differs, and equity_ohlcv closes the newest bar at it.
- nhplug_quote: a fall is negative. NH sends the change without its sign, so every fall read as a rise.
- kis_daily and equity_ohlcv: weekly, monthly and yearly Korean bars begin with the period the start falls in; KIS left it out (from 1 November, no November).
- macro_series takes any usual date for the Bank of Korea (2025-08, 2026-01-15, 2026) and fills in a start or end that is left out; both were required in the Bank's own form.
- The World Bank is waited for 45 seconds: on some days it takes 28.
- A data.go.kr service whose requests of the day are used up says so, and that it answers again after midnight in Korea; it said to try again in 60 seconds. A wait longer than a minute is told at once in every connector.
- crypto_funding_compare gives Bybit's open interest of one side, as the other venues do; it was twice that (longs and shorts together). bybit_tickers says which of its two values compares.
- datagokr_home_deals, land_trades and shop_trades read up to 60 months in one call (24 before).
- law_get with target eflaw takes a law's name as well; it answered HTTP 500.
- A size asked as 85 is taken as the complex's flats of 84.0 to 84.4㎡ (kbland and naverland tools); it was refused where no flat rounds to 85.
- kiwoom_investor_ranking says that it counts KRX and Nextrade together, and venue: krx gives KRX alone: Samsung SDI's net foreign buying of three days was 482,300 shares there and 370,143 at KIS.
- While the hub is away, no answer asks the user for a key or a sign-in any more, an MCP server's ("slicktrip is not signed in") included.
- With where or fields the rows come first: when what stands around a list left no room for them, the answer had no row and asked for a larger max_chars. page.left_out names what was left out.
- kobus_timetable asks a route again that the site did not take while it answered the others.
- The quotes of the Korean brokers (kis, kiwoom, dbsec, nhplug) and kis_ranking say of what trading day their price is when KRX is closed or has not opened yet; on New Year's Day the close of 30 December was called a real-time snapshot.
- nagerdate_holidays marks days observed and not taken off (제헌절 up to 2025) with day_off false, and has 노동절 on 1 May when that is a weekend.
- While the hub is away, macro_series, equity_ohlcv and crypto_funding_compare say that the keys are on the hub, which cannot be reached; they said that the user had not added the key.
- massive_bars, twelvedata_time_series and bybit_funding_history say when they give less than the period asked for: Apple from 2010 on came back as two years, without a word.
- bls_series reads more than 20 years in several requests: BLS answers the first 20 and leaves out the newest, so "since 2000" ended in 2019.
- finnhub_profile says in what currency the market value stands: beside a value in US dollars Alibaba's said CNY, and beside one in pounds HSBC's said USD.
- A group in limits.groups can have its own `timeout_s`, the time one request may take: the population figures of the Ministry of the Interior on data.go.kr get 60 s instead of 20 s, and a read that ran out of it is not asked again.
- equity_ohlcv from KIS adjusts the volume of a foreign stock for a split along with its prices, and kis_daily says when it is left as traded: SNDK, split 8 for 1 on 2026-11-20, seemed to trade eight times more from that day.
- opendart_quarters counts the quarters of a company whose business year does not end in December by the months they cover. Its fourth quarter was worked out from another year's annual report: 신영증권 showed a loss of 4.6 billion won for January to March 2026 where it earned 39.3 billion.
- datagokr_entry_visa says in words whether a Korean needs a visa (ordinary_passport): the ministry's list marks all 189 countries Y, 56 of them with an X for "visa needed" beside it. datagokr_travel_alert gives the special advisories (특별여행주의보) in force as well.
- defillama_ranking takes days (30 for a month, 365 for a year) and gives the change since then beside each of up to 20 protocols; defillama_chains gives the largest chains first.
- openmeteo_air gives, for a place in Korea, what the nearest station measured last (station, as the weather office's page shows it), and names the call for the official forecast of today and tomorrow. The model's own value is called model_now there: in Seoul in December 2026 it said 나쁨 on 8 days that were measured 좋음 or 보통.
- read_url reads PowerPoint files (.pptx): every slide with its title, texts, tables, the numbers behind its charts, the words of its diagrams and the speaker's notes. Pictures are counted, not read.
- The Twelve Data tools say that the newest day of a US stock is of one exchange only until later, and imf_data marks forecasts also when its countries have different last years of actual data.
- equity_ohlcv and kis_daily say when an ETF's payouts are inside its adjusted prices. They said that no cash payout was, while KIS lowers a fund's earlier prices by each one (KODEX 200 by 1.16 % on 2026-12-29).
- kbland_price, kbland_price_history and kbland_asking_chart need no area: without one they answer for the size with the most homes and name the others. Models guessed 84 for complexes that have no such size.
- opinet_stations takes a place (near: 강남역) and gives the cheapest stations around it with how far each is, over every district the circle touches.
- An empty answer that is not a list ({"Global Quote": {}} for an unknown symbol, a reply without a body) also says that it is no proof that there is none.
- nagerdate_holidays gives Japan's days off in lieu (22 March 2027), which its source leaves out (nagerdate_long_weekends counts them and Korea's substitute days), and answers for Thailand, Taiwan, Malaysia, India, the Philippines and three more countries, which gave an empty answer.
- Japanese text in Shift_JIS that does not say so is read right.
- On a PC attached to a hub, a read whose answer was lost on the way is asked for once more instead of ending as "outcome unknown". Calls that may change something are still never sent again.
- Saving many answers under one file name no longer slows Sonbal down. The number of the next file (rates-1400.json) was found by trying every one before it, and nothing else ran meanwhile: with 1,400 files 3 to 4 seconds a save.
- skopenapi_transit_routes starts and ends at the underground station of a railway station's name: from 서울역 it walked 1.2 km around the tracks first.
- A busy daemon is no longer taken for a dead one: a client whose greeting it did not answer within 1.5 s started a second daemon, and on an attached PC the two took the link to the hub from each other every few seconds, breaking answers off. The daemon now shows every 3 s that it is there, and one that finds another in its place stops.
- fields and where also work on records listed under their days (Alpha Vantage) and on CSV answers (the ECB). coingecko_market_chart gives one row for each time (date, price, market_cap, volume_24h) instead of three lists of epoch pairs. The sums beside a list name the row of the lowest and highest value by a name that differs from row to row.
- fields and where work on answers that give a series as lists side by side (yahoo_chart's times, highs and closes; Open-Meteo's hours): they are put together as rows with their dates. They had no effect there, and nothing said so; where such a filter still cannot apply, the answer now says it.
- opendart_quarters gives every quarter its growth over the year before; the older half had none. The tools of OpenDART take the company under the name corp too.
- read_url reads old Excel files (.xls, Excel 5 to 2003): the US Energy Information Administration, the New York Fed and many offices give their long series only this way. A sheet now shows up to 30,000 rows instead of 5,000, so a daily series that starts with its oldest day reaches the newest.
- read_url reads ODT files (OpenDocument text), which Korean ministries now attach beside HWPX and PDF, with their tables and footnotes. A file name a server sends in raw UTF-8 or EUC-KR is read as it is meant instead of as broken letters.
- PDFs of the Korean government that write the Hangul of a line first and its numbers after are read in order: "12월 31일" came as "월 일12 31" and "40만원" as "만원40". Words drawn several times for an outline come once, and a raised number no longer grows together with the one beside it ("'26" before "40만원" was "'2640만원"), in HWPX as in PDF.
- `dbnomics_series` gives the observations as rows, and says when a series has stopped: a thousand names of units stood before the first value.
- The IMF outlook's answer says from which year its values are forecasts.
- `oecd_data` gives each series in order of time: the OECD sends them in none, so the last row of a series up to 2026-11 was of 1994.
- `coingecko_market_chart` takes days as a number.
- `fields` and `where` of `read_url` work on a page that is JSON.
- The Treasury's list of auctions, which stands still since October, says so and names where the latest results are; `get` reads them from TreasuryDirect.
- `treasury_dataset` gives the newest rows first when no order is asked for: the national debt began with 1993.
- `kosis_data` remembers how many classifications a table has: reading a table of three year by year took three calls for each.
- A PC under load no longer leaves its home network link for ten seconds when one connection takes over a second: only that request goes by the public address.
- `status` lists the count of every service in a limit group told apart by path. The companies OpenDART offers for a short name begin with the oldest stock codes (삼성: 삼성전자 among the first, not 삼성수산).
- Every service of data.go.kr is counted by itself against its daily quota: those the connector does not name shared one count of 9,500. The lists of apartment complexes stop at 4,700 (the portal allows 5,000), those of 청약홈 at 38,000. A connector can say this with `each` in a limit group.
- `get` reads two more addresses of Richgo's site: closed auctions by month and the complexes of a district.
- The prices and rankings of Upbit and Bithumb say from when their change counts (09:00 and 00:00 Korean time): it was called a 24 hour change, and the same coin at the same price fell on one exchange and rose on another.
- `kosis_data` reaches tables with five to eight classifications (obj5 to obj8); it stopped at four.
- A Korean place name of the weather tools and of `wikivoyage_search` takes one call to Wikimedia instead of three (it refused after some ten in a minute), and when the source of the names does not answer, the weather tools say that the place found may be another one.
- Prices of Korean shares from Yahoo say when the newest close is not the official one: Yahoo has the price from before the closing auction until the next trading day.
- `group_by` reads "gu: count, mean price, median price" and "gu count mean(price) median(price)" whole: the first gave the rows ungrouped, the second only the count, without a word. A grouping that cannot be made says so.
- `kis_quote` and `kis_daily` take a company's name, and refuse a code that KIS does not have: they gave a price of 0 won for LG. `equity_ohlcv` takes Korean names. The DART tools no longer take a small company or one off the market for 삼성 or 신한 without a word.
- The weather tools find places by their Korean names (제주도, 교토, 괌, 인천공항) and no longer take another place of a like name: 강남구 was a hill in 충남, 독도 an islet off 전남, 판교 a town in North Korea. `wikivoyage_search` takes Korean names too.
- `egen_open_now` goes by the hours for holidays on a public holiday. On 1 January it named clinics and pharmacies with their hours of a Friday, though most were closed.
- An empty list says that it does not show that there is none, and what to check, for every connector. KRX says when a day's values come.
- `kamis_prices` takes each price by its column's title. On a holiday, and a week after one, the site leaves a column out: the price of two weeks ago stood as the day before, last year's as the week before, and fish was missing.
- `law_search` puts the law of the very name first (민법 before 난민법), the Seoul subway tools say that no train runs at night instead of an error, and `ecb_series` says when a series has stopped.
- KOSIS, FRED, the Bank of Korea and the Real Estate Board say so when a series stopped long ago. The latest of a table that ended in 2024 was given like a present figure.
- The law service (law.go.kr) answers 404 for some seconds at times: such a call is made once more, and a 404 that stays is no longer shown as if the law did not exist.
- `where` finds a Korean apartment brand however the list writes it: 아이파크 and IPARK, e편한세상 and 이편한세상, SK뷰 and SKVIEW, S클래스, KCC, DMC, LH. The ministry's trades of 문수로2차IPARK were not found under 아이파크.
- `law_articles` asked for one article by its number (도시정비법 제39조) says where that very article is read. It gave articles of other laws without a word.
- `kbland_series` says when a place asked for is not in the sheet, which sheet has the average of each 구, and which other sheets fit the name given. It left the place out without a word.
- `datagokr_rent_yield` and `datagokr_apt_moves` take several districts with commas (서울 종로구, 중구, 용산구).
- `find` names the addresses of data.go.kr for 인구 of a 동, 상가 점포 수, the list of 아파트 단지 (K-apt) and 건축 인허가, which AIs had to find by trying version numbers.
- `get` and `send` understand a `host` beside the path (its name in the connector or its address) where the path leads to that host.
- An example of the 한국부동산원 trade counts no longer asks for a fixed year.
- A whole address on the second host of a connector is no longer sent to its first host without a word: it is called where the path leads there, and refused otherwise.
- `datagokr`: everything under `/api/` (청약홈 statistics, file data) goes to api.odcloud.kr; the withdrawn list of 연립·다세대 sales names the one of today.
- `kbland_series`: a footnote in the head of a sheet is no longer part of the column names, and a city without a column is sent to `kbland_region_price`.
- `naverland_area_listings` of 분양권 and 재개발 together (입주권) also says where the reported contracts of them are.
- `describe("asil")` says that 아실 has no price estimate of its own for a complex, and which tools have the contracts and the estimates.
- `datagokr_home_deals`, `datagokr_land_trades` and `datagokr_shop_trades` say which months fit when a period is longer than one call can read.
- `naverland_search` and `kbland_search` find a complex written a letter wrong (잠실엘쓰, 도곡랙슬), as Kakao Map spells it, and say so (needs the Kakao key).
- `applyhome_open` has the address, homes, 분양가 by size and move-in month of each open apartment, without a call for each. The `applyhome_*` tools take 수도권, 충청, 호남 and 영남 as a region.
- `disco_sales` and `valuemap_trades` of 상가 and 사무실 say first that the sites have few of them (one sale of a whole building, or none), and name the call that has every one.
- Tools of 디스코, 호갱노노, 밸류맵, 리치고 and 아실 that go by district name the 동 a place (서울숲, 석촌호수) stands in, instead of an input they do not have.
- `naverland_*` and `kbland_area_complexes` near a sight or park (남산타워, 경포대, 석촌호수) look there, not around a complex of that name elsewhere (needs the Kakao key).
- A `where` that finds nothing because the words stand in another column names that column and the filter to use. `rone_data`: "홍대" finds 홍대/합정.
- An app named DeepSeek has its own icon among the connected apps and in the rooms.
- The ministry's contracts: until the 15th the month just begun is read beside three full months, not in place of one (on 1 January the sales of 애월읍 fell from 77 to 40), and an empty first days' month says that contracts come within 30 days. The sales beside an auction keep their six full months too.
- `kbland_types` gives null where KB has no 시세 (it was 0), and `naverland_price_now` says so when no source has one; both name where the price is.
- Richgo: the 예측점수 of a region it has no forecast for (27.81, as 인천 영종구 and 동탄구) is null. It was told as a score and ranked last.
- `applyhome_results`: homes of a special supply given back (위례자이 더 시티, 2024) are read with their price; the price stood as the number of homes. A name with nothing in the months asked is looked for in all months.
- `naverland_home`: where Naver has last year's 공시가격 for no home of the 동, the answer says so and where the past years are.
- `asil_new_highs`: where 아실 does not tell the price before a new high, the dearest sale of the ministry's last 13 months is given.
- A `where` that finds nothing because the rows write the name another way ("올림픽파크 포레온" for 올림픽파크포레온) says how they write it.
- Naver Real Estate: "59" at a complex that also has a type numbered 59 is read as 전용 59㎡. Before, 래미안원베일리 had no 매물 of 59㎡ and the prices of a flat of 200㎡.
- datagokr_rent_yield asks to say how its yield is worked out: in a table it does not follow from the rent and deposit beside it.
- naverland_area_listings asked for 분양권 alone points to their sales and their 분양가: asking prices of the complexes with 매물 do not tell whether 분양권 sell at a loss.
- With `where`, an answer that has sums beside its rows says that those sums are still of all the rows. Before, the mean of a whole 동 stood over the rows of one building.
- valuemap_lot gives the filled-in call of the 건축물대장 when ValueMap has no building of a lot, instead of leaving the AI to search the web.
- An app whose return address the home server does not know is listed on the Apps and PCs page for an hour, and one press allows it. Before, its address had to be found and written into config.yaml.
- naverland_tax and the costs of naverland_article say whose tax they are: that of a household with one home. A second home in 서울 is 8% 취득세, not 1 to 3%. naverland_tax also says that its rules are those of 2026 and what changes in 2027.
- A connection named Hark shows the icon of Hark in the rooms.
- A connected app shows its icon on the Apps and PCs page also when it takes no part in the rooms.
- kbland_hug_leases takes a 구 or 시 said alone (관악구, 부천시) and asks which 강서구 is meant. valuemap_lot with no building says that this is no proof of an empty lot. hogangnono_reversed_leases leaves out a former deposit that the ministry has typed wrong (75 before 7,000).
- A program on your computer can sign in to the home server whatever the path of its return address is (`http` on localhost, 127.0.0.1 or [::1]). Only `/callback` was accepted, so some agents were refused before the approval page. Approving stays yours.
- **Apps and PCs** shows which programs use the home server through a PC, with the time of their last use. A program connected to the Sonbal of an attached PC shares that PC's approval and was in no list.
- kbland_redevelopment with nothing found says that this is no proof of no 재건축, and where to look.
- "하안주공" and "하안주공6단지" are found at KB (주공6단지 of 하안동). A name no site has is no longer answered with every complex of the city said before it ("부산 화명주공" gave 10,000), and 호갱노노 finds "분당 시범삼성한신".
- A long text answer without line breaks (the XML of data.go.kr) can be read to its end: it has `page.next_offset`, by characters. It was cut at max_chars with no way to the rest.
- A read waits up to 75 s for its turn at a site with a per-minute limit, where it failed after 30 s and had to be asked again (12 complexes at once at KB or 청약홈). Writes still wait 30 s at most.
- `near` of the real estate tools takes a university by its short name (연세대, 부산대, 이대) and says where its other campuses are. A name of many shops ("대전 성심당") is refused with what Kakao Map has for it; hogangnono_academies had read it as a complex in 양주.
- Names of complexes as the ministry writes them are found elsewhere: 해운대자이2차1단지, 올림픽선수기자촌1단지, 에스클래스 and S클래스 at KB and Naver. 호갱노노 and 리치고 no longer answer for another complex without a word: "풍년마을(현대)" gave a 현대 in 보령, and "송림마을3단지(우미이노스빌2차)" one in 여수; a word that is in neither the name nor the address is now looked into, and told when it stays.
- `richgosite_region_report` and `richgosite_ranking` say that 미분양 of a 구 of a 시 (천안, 창원, 수원) is the count of the whole 시: the ministry has none by 구, and the site repeats it for each.
- `datagokr_apt_trades` says that sales of a 분양권 or 입주권 are in a list of their own (`datagokr_home_deals`, home: "presale_right"): the dearest sale of a district is often one.
- Every tool that reads takes a price in Korean words ("10억", "3억 5천") in the unit its field names, a month as "2026년 11월", and the first or last day of a month where a month is wanted. `datagokr_rent_yield` says so when a price is given in 원 instead of 만원.
- "안동", "강동", "성동", "남동", "영동", "하동" are the 시, 구 or 군 of that name for KB and Naver: KB answered of 안동 and 강동 in 김해 without a word, and both left 하동군 out of the choices. `datagokr_apt_moves`, `datagokr_apt_volume` and `datagokr_rent_yield` ask which one is meant when provinces share a name (고성, 남구) instead of putting them together.
- A size as contracts round it: 85 is 전용 84.9㎡, and 60 is 59.96㎡ (KB and Naver).
- 호갱노노 and 리치고: when the words said are only the end of one complex's name ("올림픽선수촌" gave 평창올림픽선수촌), the note names the others Naver has by them (올림픽선수기자촌 in 송파구).
- 호갱노노 and 리치고 find a complex by the name people use (마래푸, 래대팰, 아리팍, 둔촌주공, 목동7단지): when the site has none, the name Naver knows for it is searched in the same 동, and the answer says so. A complex of two letters is no longer taken from the middle of another word.
- `find` marks a connector that is an MCP server with `[MCP server]`, and 리치고's web site is titled "리치고 웹사이트", so the two are told apart.
- A place said under a 구 that was divided ("인천 서구 청라동", "인천 중구 운서동") is found in the 구 of today by the tools on the ministry's contracts and those of KB, Naver and 아실; region "인천 서구" with dong "청라동" too. The Naver tools by region know a 동 after the full name of its city ("인천광역시 검단구 당하동"). `asil_movein` of 서울 or 경기 answers in time and says how far 호갱노노 was read; `asil_ranking` says that a region has no more than the first hundred.
- `kbland_complex_screener`, `asil_below_peak` and `asil_new_highs` answer for a 읍 or 면: the sites have nothing under one, and the tools said that there was nothing (탕정면: 0 of its 14 complexes with 300 homes, and none of 101 trades below the peak). `asil_price_moves` has all of a 읍 or 면 too (정관읍: 0 of 16), and says when the list was cut at the 100 rows that 아실 gives.
- `kbland_listings` and `kbland_complex` say that their counts are postings, a home again for every 중개사 (더샵센텀파크1차: 994 of 206). `size: 5` for a tool that wants a `pyeong` is refused instead of read as the type no. 5 of the complex (`naverland_trades` answered with the trades of one size, without a word).
- The tools on the ministry's contracts know a 동 without its ending (판교, 잠실, 마곡, 인천 송도). 위례, 광교, 판교, 미사, 운정 and 평촌, new towns over several 동, are known to every tool by region: read together by the KB, 아실, 리치고, 호갱노노 and 밸류맵 tools that can and, where one 구 has them all, by those on the ministry's contracts (whose dong takes several with commas), else the 동 to choose from (미사 was taken for 미사동, which has no 아파트, and 운정 for a 동 of 강릉).
- The KB tools know a district as people and Naver write it: 서울시 강남구, 대구시 수성구, 서울강남구 (they knew 서울 강남구 and 서울특별시 강남구 only), and every tool by region knows 전남광주시 서구. What the search of KB or Naver does not find is tried again by its full name (경남 창원 성산구, 강원도 춘천, 성남시분당구, 제주도 제주시).
- `naverland_region_trend` names the weeks in which the average asking price leapt by 8 % or more: other listings, not other prices (대구 수성구 1,915 to 1,460 in one week of October 2026, 광주 남구 up by half in July).
- `naverland_area_listings` with `with_lease` keeps the leases it has read for half an hour, so a second question about the same 동 does not open the same pages again, two seconds each.
- `hogangnono_outside_buyers` answers with the official share of sales to buyers from outside (한국부동산원, every district, a month newer), and sets it beside the figures of 호갱노노, which agree with no official table (강화군: 40 % there, none of 13 sales).
- `kbland_price_records` of all-time highs has the dearest trade of the same ㎡ in the complex beside each record (`같은면적_최고`, `같은면적_차이`), from the ministry's contracts of 13 months: KB keeps a record for each type, so 19 of the 30 largest rises of 화성시 were told too large (동탄역푸르지오 +2억8,000, against its other 84㎡ +1,500만), and some were no record of that size. `asil_new_highs` tells the same as `other_type`.
- `naverland_ranking`, `richgosite_fallen` and `richgosite_asking_moves` take a 시 of several 구 (창원시, 수원시) whole: the lists of its 구 are put together in one order. `kbland_region_price` of 세종 shows its 동, as of any other 시, not one row.
- A 시 of several 구 (수원시, 화성시) is held against the ministry's contracts like one 구: `asil_below_peak` marks peaks that were cancelled or of a 분양권, `asil_new_highs` takes out what is no record (8 of 89 in 화성시), and a year of `asil_ranking` has its 분양권 marked. Two complexes of one name in two 동 are kept apart there.
- 세종 is held against the ministry's contracts too by `asil_below_peak`, `asil_new_highs`, `asil_ranking`, `kbland_price_records` and `naverland_ranking`: the sites number it as a province, and its peaks (the largest fall was from a contract cancelled later) and 분양권 went unmarked.
- `kbland_price_records` says that a record is of one 주택형 only: another type of the same ㎡ in the complex may have sold for more.
- `read_image` takes a picture through the user's own browser where the site cuts a program's request off or refuses it, as `read_url` does for pages (용인시청 gave its table of 리모델링 complexes to browsers only).
- A station whose name another city has too (마산역, 양평역, 시청역): the 밸류맵, 디스코, 호갱노노 and KB tools say which one they took and how to ask for the other.
- `read_url` gives the address of an attachment on boards that open it by script (HHBbs, which 울산시 runs): its official table of 재건축 projects was named without a link.
- A 동 of several cities (송정동 is in 14) is refused by the 밸류맵, 디스코, 호갱노노 and 리치고 tools at once and with every one of them; it took up to a minute and named six at most, without 부산 or 대구.
- `naverland_redevelopment_areas` says that outside 서울, 경기, 인천 and 부산 its list is only a part (one 구역 in 대구 수성구, where KB has 15 complexes being rebuilt), and where the rest is.
- A station said with its city or its line ("창원시 마산역", "양평역 경의중앙선", "양평역 서울 5호선") is looked up on Kakao Map, where a Kakao key is set: the real estate sites know only one station of such a name.
- `naverland_area_listings` tells the district a station stands in, and where else one of its name may be meant (양평역 is taken for the one in 영등포구, 마산역 for the one in 김포). "마산역 김포" is read as 김포 마산역, not as a school, and "양평군 양평역" no longer gives 영등포구.
- `naverland_search` and `kbland_search` find a complex said with a city and a new town before its name ("수원 광교 자연앤힐스테이트"), or with the new town written on to it.
- `rone_data` takes `region`, a region by its name, whichever number a table has for it, and `group` (GRP_ID); the official share of outside buyers of any district is one call.
- `disco_sales` and `valuemap_trades` find a sale in the ministry's list by its lot too: where several complexes of a district had the same price and size in a month, the sale had no name or day, and a cancelled one was not marked.
- `naverland_area_listings` of a whole city that could not be read to the end says first which districts were read; `total_is_of` and `not_read` name them.
- `datagokr_apt_volume` also names the complexes with the most contracts over the months asked for (`busiest`), 전세 and 월세 apart, with how many of them the ministry seems to list twice. The numbered parts of one complex on one lot (마포래미안푸르지오1단지 to 4단지) are taken together, and those a company or a public body bought are told.
- `naverland_area_listings` near a 시, 군, 구, 읍, 면 or 동 by name reads the site's own list of it, whole however far it reaches: 횡성군 lacked 둔내면 (115 of 148), 인천 lacked 강화군 and 대구 군위군, and `says` or `built` saw only 8 km around the middle.
- `asil_unsold`: a month the site lacks is null, no longer 0.
- A link that opens a new tab no longer brings the session's browser window to the front with the focus while the user works in another Chrome window.
- Search and the notes of 호갱노노 tell how to read its real estate news, of today or of one complex.
- `naverpresale_schedule_list` sorts by `popular`, as Naver ranks pre-sales by interest.
- `hogangnono_residents_say`: what residents write at 호갱노노, by topic with its summary, from the tab the user is signed in to.
- A request sent from a tab of the user's browser that is answered 401 now says to ask the user to sign in there, for every connector with a `session`, not only those that can sign in by themselves.
- `asil_redevelopment_trades`: what was sold inside one 재개발 구역 (한남3구역), with 대지지분 (from the ministry's record of the same contract) and the price a 평 of land; contracts the ministry no longer lists, as cancelled ones, are marked.
- Upbit: how to tell a deposit that waits (`state_reason`, `required_action`, since 2026-12-21) and confirm its sender, with the states that come on 2027-01-14.
- `richgosite_ranking` ranks regions by `months_of_supply` (매물소화): the homes for sale divided by the sales of a month.
- `naverland_what_residents_say`: what people write of living in a complex on 네이버페이 부동산, without who wrote it: newest or most liked, by words over the newest 100, only those Naver checked to live there, and the answers to a post.
- `richgosite_region_report`: the 종합분석 of 리치고 Pro for a 시·도 or 시·군·구 in one call: price indices, 투자점수, 예측점수, 전세가율, homes to be moved into, 미분양, people, trades, listings, jobs, moves in and out, with up to 10 years of months. `richgosite_ranking` ranks regions by `invest_score` and `forecast_score` too.
- `richgosite_ranking` ranks regions by the three indices Richgo shows freely: `price_power` (가격상승힘), `cheap_to_jeonse` (전세대비 저평가지수) and `affordability` (주택구매력지수), told as its own scores.
- `richgosite_onbid_public_sales` takes a 동 without its 시·도 ("강서구 화곡동") and 세종, and tells of 빌라 filed as 기타주거용건물.
- `richgosite_onbid_public_sales`: 공매 of 온비드 with bids to come, by region, kind and price, and every round of one sale. Those that are over, sold or called off are left out (Richgo itself told 68 as open in 화곡동 where 온비드 had 19), and failures are counted in the rounds, since the list says 0 for sales that failed five times.
- `richgosite_plans` is named `richgosite_new_stations_and_projects`: asked for new stations beside a complex, models did not see what it was for.
- `richgosite_new_stations_and_projects` gives the stage of each work and the day of its last step, and sets apart those that are finished: 강일 도시개발, done in 2024, was told as planned.
- The ministry tools tell 강서구 of 서울 from that of 부산 by the 동 given with it.
- A 동 without its 구 ("화곡동", "성남시 정자동") is found for the ministry tools, and asked about where several districts have one.
- The ministry tools take a 동 after its district (`region: "대구 수성구 범어동"`): `datagokr_apt_moves` (new `dong`), `home_deals`, `land_trades`, `shop_trades`, `rent_yield`. Where a list is of a whole district, the answer gives the call that picks the 동.
- `with_lease`: 매물 whose 보증금 is over 80% of the price come after the others and are marked (`deposit_near_price`); with `says` half as many 매물 are read.
- `naverland_around` and `richgosite_new_stations_and_projects` name each other: planned lines that one lacks are at the other. `kbland_area_listings` says where the rent of a tenant is found.
- `naverland_area_listings` with `with_lease: true` gives the deposit and rent the tenant of each 매물 for sale pays now, the yield from them and the money needed beside the deposit (상가 and 오피스텔 to let, 세 안고 flats); `naverland_article` says it in `in_words.lease_now`. No list of the site has them.
- `richgosite_auctions` gives the 낙찰가율 also without a case that alone moves it (a whole block of flats took 평택 from 76% to 71%); `kbland_price_records` says that sizes come without decimals.
- `richgosite_auctions` tells how many rows of one kind are labelled as another (small units of mixed buildings among the 아파트).
- `asil_below_peak` holds the peaks against the ministry for one 구, 시 or 군 (`peak_is`): the largest falls of 유성구 were measured from a larger home and from a cancelled contract.
- `from` and `to` take a month where they are days (`asil_ranking`, `asil_listing_change`, `valuemap_trades`, `hogangnono_new_trades`, `richgosite_auctions`, `naverpresale_schedule_list`), as `naverland_trades` did.
- `hogangnono_academies` and `hogangnono_incomes` give a 구, 시 or 군 whole: "대전 유성구" was taken for a complex in 동구, and "대구 수성구" left out the 367 학원 of 범어동.
- `hogangnono_reversed_leases` marks a lease that the ministry also has with a monthly rent (`with_monthly_rent_만원`): the largest "fall" of 분당구 was a 반전세.
- `naverland_area_listings` searches a 시, 군 or 구 whole when `within_m` is given with its name, or more than 30 rows are asked for: "양평군" with 8000 saw 119 of its 267 lots of land, and part of 여주.
- `asil_price_moves`, `asil_new_highs`, `asil_below_peak` and `kbland_price_records` mark complexes whose 분양권 were just sold (`presale_rights`): the three largest "rises" of 평택 were rights to homes still being built.
- `applyhome_results` says when LH or another public builder takes the applications itself: the days of 청약홈 were wrong for 시흥거모 A-10 (1순위 on 5 January, not "to 4 January"). `homes_offered` is what the public can apply for now (110), not with the homes of 사전청약 winners (301).
- `asil_ranking` and `naverland_ranking` mark how many of the trades of a complex were 분양권 or 입주권 (`presale_rights`), by the ministry's records: the most traded "아파트" of 평택 was one nobody lived in yet, and three more of the first eight.
- A list cut at its largest `size` says how to get the rest (a smaller region) instead of asking for a larger size.
- `kbland_area_complexes`, `kbland_region_price`, `kbland_complex_screener` and `naverpresale_schedule_list` give up to 1,000 rows and more: 수성구 has 380 complexes, and only the first 300 could be had.
- `naverpresale_schedule_list` adds the 아파트 of the official 청약홈 that Naver does not list or has no day for (of 28 notices of 경기 in two months it lacked 11, 공공분양 above all).
- `applyhome_ranking` can cover the whole country in one call and list what stayed unfilled (`by: "unfilled"`, 청약 미달). A 공공분양 whose applications LH, SH or GH took themselves is no longer shown with 0 applicants or as still open.
- `asil_movein` left most of the coming apartments out, because 아실 does: 4,165 households for Seoul in 2026 where there are 24,111 (디에이치방배, 반포래미안트리니원 and 잠실르엘 were missing). The list now has those of 호갱노노 too, and the sums by month and year give the larger count beside both.
- `disco_sales` left every 다가구 and 주상복합 out: the site keeps them under numbers of their own. 단독다가구 now has both (94 lots instead of 51 around 광명동), and 아파트 has the 주상복합; each answer names which it is, and 단독, 다가구 or 주상복합 can be asked for alone.
- `disco_sales` marks cancelled 아파트 and 주상복합 sales (it did so for the other kinds only) and gives the name of the 단지 or building.
- `richgosite_auctions` sets the ministry's sales (same lot, same size) beside each 아파트, 빌라 and 오피스텔, and `sort: "below_sales"` puts the cheapest against them first.
- `richgosite_auctions` leaves out cases by their marks (`without: ["위험"]`: tenants with a claim, shares, 유치권, 맹지 ...) or keeps to some (`marks`).
- `richgosite_auctions` can put the cheapest, dearest, largest or the lowest percent of the 감정가 first, and keep to a size of building or land.
- `richgosite_auctions` knows all 68 kinds of the site (15 before: a shop filed as 판매시설, a 주상복합 or an 오피스텔 to live in was not found by its kind), and leaves out sales that came to nothing, which lowered the 낙찰가율.
- `datagokr_apt_volume` (rents) and `datagokr_home_deals` (빌라, 오피스텔 rents) say how many contracts are a lease listed twice.
- `datagokr_apt_rents` says how many of its rows are a lease the ministry lists twice, and `hogangnono_reversed_leases` counts such a lease once.
- `disco_recent` takes a 읍 or 면 of a few 리 at once. `hogangnono_reversed_leases` tells two leases of one day, floor and deposit apart by the name of the complex.
- `hogangnono_reversed_leases` tells 신규 from 갱신 for 연립 too. `valuemap_trades` and `disco_sales` say how many of the ministry's sales they have.
- `datagokr_shop_trades` says where small factories stand that are registered as 제2종근린생활시설.
- `disco_sales` gives the 지목, 용도지역, day, 직거래 and 지분 of each sale from the ministry's contract, and keeps one 지목 (`jimok: ["대"]`).
- `disco_sales` takes a whole 구, 시 or 군 in one map. A map holds 3,000 lots, not 430: it was cut in four long before it was full, which cost requests and could leave lots out. Sales cancelled afterwards (해제), which 디스코 keeps without a word, are marked by the ministry's list and left out of the medians.
- `hogangnono_popular` ranks a 구 too: its 동 are read one after another and put together by visitors. It refused a 구 before.
- `datagokr_home_deals` has 분양권 and 입주권 (`home: "presale_right"`): every sale of a new apartment before it is registered, with the median of each complex and size. `naverland_search` names it where a complex trades as 분양권.
- The Naver tools that take a size (`pyeong: 23`) look its types up before they ask. Each call sent one request for nothing, and the site takes one in two seconds.
- `applyhome_results` with a name looks in the lists of 무순위 and 오피스텔 too, and names what it finds there with the number; one found only there is opened.
- `naverland_redevelopment_areas` says of 성남, 고양, 안양, 군포 and 부천 that the 선도지구 of the 1기 신도시 are not in the province's list and have no stage at Naver.
- `applyhome_results` with a number reads 오피스텔, 민간임대 and 무순위 too: types, prices or deposits, competition, and the address of the builder's notice, where alone the price of a 무순위 stands. Before it answered that 청약홈 may be closed. `applyhome_open` gives that address with each 무순위.
- `datagokr_rent_yield` (new): 월세 수익률 of 오피스텔 or 아파트 by building and size, from the ministry's sales and new 월세 contracts of the last 12 months.
- `applyhome` (new connector, no key): the official 청약홈. `applyhome_results` gives what a new apartment was offered for by type, the applicants, the competition and the scores that won, by a part of its name, for every notice of the last five years; of most of 2018 and 2019 the prices. `applyhome_ranking` puts the notices of a 시·도 in order by competition or by the scores that won. `applyhome_open` lists what one can apply for now or soon, 무순위 (줍줍) and 오피스텔 too.
- `kbland_hug_leases` (new): the 든든전세주택 of HUG now offered (900 homes in 서울, 인천, 경기 and 부산 at the end of December 2026) with address, size, floor and deposit, by 구, kind, deposit and size.
- `find` on 행복주택, 국민임대, 매입임대 and LH points to the list of notices of LH itself, and on 공공 전세 to HUG as well.
- `datagokr_home_deals` takes a 읍 or 면 with every 리 of it (기장읍), and a 동 with its 가 (효자동, 성수동); it answered 0 contracts. `datagokr_land_trades` takes a 동 with its 가 too.
- A complex named with its whole address ("홍천군 홍천읍 갈마곡리 신성미소지음") is found at Naver and KB: they know no 리, and the search went on with the address alone and gave another complex of the town. So is one the ministry writes with a place, a builder or brackets the sites leave out (남지동아더프라임, GS메트로자이, 세륭(가~마동)), or with the kind of house or a block after it (중앙빌라트, 블루밍아파트A동), or with 더샾 for 더샵.
- `asil_listing_change` with trade "all" tells 매매, 전세 and 월세 of a region apart in one call.
- `kbland_search` finds a 빌라 by a name KB writes otherwise (중앙빌라트); `kbland_complex_screener` and `kbland_price_records` name themselves, not another tool, when a place has two.
- Naver: 84 asked of a complex whose type no. 84 is another size, and which has 83 and 85 ㎡ only, says so and names those; it gave the other type's prices, or none, without a word. A complex of a 시범단지 (서현동 시범한양) is found at KB, which leaves 시범 out.
- `naverland_redevelopment_areas` names the own lists of 부산 and 인천 for the 구 asked, where 우동3, 산곡6 and others are a stage further than at Naver; `kbland_trades` says that KB does not tell new leases from renewed ones, and what does.
- `valuemap_trades` and `disco_sales`: the next sales are asked for with `skip`. As `offset` the word was also taken by the option of every answer, and the second page came back empty.
- `datagokr_shop_trades` (new): every sale of shops, offices and commercial buildings, or of factories and warehouses, in a district or 동 from the ministry, units and whole buildings apart.
- `hogangnono_new_trades` (new): how many of the 아파트 trades that came out on a day, or in each day, week or month of a period, were dearer than the trade before and how many cheaper, 매매 or 전세, for the country, a 시·도, 시, 구 or 동. The record begins in January 2025.
- `kbland_complex_screener` (new): 아파트 complexes of the whole country, a province, 구 or 동 by how much their KB시세 or 전세 시세 moved in 1, 3, 6 or 12 months, by 갭 or by 전세가율, with conditions on price, size, age and 세대수, from the 투자테이블 of KB's data hub. 17,209 types of 서울 come in one request.
- `kbland_price_records` (new): 신고가, 신저가, and the trades that rose or fell most, of the country, a province, 구 or 동, for 아파트, 오피스텔 and 빌라, from the ranking of KB's data hub (data.kbland.kr). Each trade carries what it is set against under its own name, and a deal between the parties (직거래) is marked from the ministry's records: the three largest falls of 노원구 in December 2026 were all of that kind.
- `richgosite_ranking` (new): regions or apartment complexes in order of 매물 and how they grew, trades, price change, 평당가, 전세가율, 갭, fall from the peak, 미분양, 인구, 일자리 and pay.
- `richgosite_schools` (new): the 중학교 of a region by the share of graduates who went to a 특목고, 과학고, 외고 or 자사고, and the 고등학교 by the share who went to a 4-year university.
- `richgosite_best_buildings` says `open_in_front: null` where 리치고 does not know which way a building faces; it said false.
- `describe(kbland, search: "datahub")` lists 34 addresses of KB's data hub with their inputs: 시장심리, PIR, 오피스텔, 인허가·착공·준공, 청약통장, 미분양, 인구 이동, 가구, 토지 거래량, 지가.
- The first answer of a conversation carries the notes earlier ones left; with a small `max_chars` they left no room, and `data` came back empty. They have their own room now.
- A search for 건축물대장 names the building register of data.go.kr.
- `datagokr_home_deals`: sales of villas (빌라, 연립, 다세대) work again; the ministry moved them to another address, and the old one answered that the key is not approved.
- `where: {"field": null}` keeps the rows where the field is empty or not there; it kept none.
- A date written 20261230 or 2026.12.30, or a month 202612, is taken where a tool asks for YYYY-MM-DD or YYYY-MM.
- `kbland_area_listings` and the other KB listings mark a listing that stands there twice (`same_as`): same lot, area and price.
- `naverland_tax`: `homes_priced` was the number of different public prices, not of homes; it is now `different_prices`.
- Naver listings with `lines: true`: the same shop or office posted by several agents is marked (`same_as`) and counts once in the medians.
- `naverland_around` says for which buildings (동) of a complex the assigned elementary school goes.
- `naverpresale_schedule_list` takes days (`from`, `to`: this week's 청약, with the steps of each day) and what people call several provinces (수도권, 부울경, 호남).
- `valuemap_trades` and `valuemap_lot` mark the sales that were cancelled afterwards (`cancelled`), by the ministry's lists: 밸류맵 keeps some without a word.
- `kbland_region_price` says when the average of a 동 jumped in a month because a complex entered or left it, which is no rise of prices.
- `disco_sales` gives a house (단독, 다가구) its price for a 평 of the plot (`per_land_pyeong`); a list of Naver listings with `lines: true` says the median asked for a 평.
- `asil_movein` names the complexes that KB plans for the same months and 아실 leaves out (`also_at_kb`): of 부산 in 2027 it lacked four with 2,527 households.
- `naverland_listings` of one complex with `lines: true` gives the asking prices by size too (`asked_by_size`: count, lowest, median, highest).
- `asil_ranking` by the dearest price names the dearer trades that the ministry has and 아실 does not (`ministry_has`).
- `datagokr_apt_trades` and `datagokr_apt_rents` take a month written `2026-11` too. It went to the ministry as it was, which answers such a month with "OK" and no trade at all. Every tool that wants `YYYYMM` or `YYYYMMDD` now takes the date with dashes or dots.
- When the extension of your own Chrome is late (a computer at full load), Sonbal no longer opens a window of another profile at the first try: it says so and asks to be called again. If it has to use its own window after that, the answer says that this is not your Chrome and that a sign-in page there does not mean you are signed out.
- New connector `richgosite` (리치고, no key), for what its site shows and its MCP server does not give: court auctions of a 동, 구 or 시·도 to the last one (open, postponed, or sold in the last 12 months with the 낙찰가율, by kind, lowest bid and failures), how far the last sale of each complex is below its peak, how many asking prices were raised or cut, the best buildings with their views, planned works near a complex, and who lives there.
- New connectors for Korean real estate, none of which needs a key: `valuemap` (밸류맵: sales of land, buildings, factories and shops with their lot numbers, everything known of one lot, listings, the price of land by month), `disco` (디스코: what 빌라 and houses of a whole 동 were sold for) and `hogangnono` (호갱노노: visitors of a complex, 역전세, outside buyers, 학원가, pay by place of work).
- `asil_listing_change` for 전세 or 월세 leaves out complexes whose 매매 are too few for 아실 to list, and says so; all their 매물 were counted as 전세. It says that 아실 lists only complexes with some 20 매물 or more.
- Searches at Naver and KB find a complex whose 차 or 단지 number stands elsewhere in its name (한국아델리움3차 is 봉선3차한국아델리움 at KB).
- A press that never came to the page is told apart from one that changed nothing (`after.not_reached`): a window of the browser itself, such as "change your password", takes the clicks meant for the page.
- `naverland_area_listings` near a wide 시 or 군 (파주시, 양평군) looks at all of it, not only within 8 km of its middle.
- `rone_data` says that a buyer from another 구 of the same 시 counts as from outside.
- `naverland_redevelopment_areas` in 경기도 names the province's own list of 재개발 and 재건축, which has the day of each 인가.
- `datagokr_land_trades`: every sale of land in a district from the ministry's contracts, by 지목, 용도지역 and area.
- After a press, what keeps changing by itself (prices, a banner, a chat) is no longer told as its answer: a button that did nothing on a page of moving prices was answered with the prices. `left_out` says how many such places changed.
- Several presses in one `browser` call each say what they brought. Only the last did, so a failure between two that worked was missed.
- `browser_input`: a click by position says what it hit and what it brought, and with `expect: "<name>"` it does not click another thing.
- `naverland_search` with `kind: "redevelopmentAreas"` gives every 재개발 구역 of a 구 or 동 with its stage (사업단계) and 세대수 in one call; it gave five names at a time, and the stage took a call for each.
- `naverland_listings` takes `floor` (고층) and `direction` (남향).
- `kbland_listings` and `kbland_area_listings`: `sort: "rentA"` puts the lowest 월세 first. KB orders 월세 by the 보증금 only, so all pages had to be read for it.
- KB and Naver tools take a size in 평 (34) where the complex has no 전용 34㎡, and say so; it was refused.
- `datagokr_apt_trades` and `datagokr_apt_rents` read a month of more than 1,000 contracts to its end with `all: true` or `where`. They stopped at 1,000 and called it whole: 동탄구 had 2,022 sales in June 2026. On any other path that `all: true` cannot page, an answer that counts more rows than it holds is now told as a part.
- `naverpresale_types` says that its 분양가 can be below the 최고가 of the official 공고: up to 6 % in 4 pre-sales compared.
- `naverpresale_types`, `naverpresale_detail` and `naverpresale_schedule_list` give prices in words, and the types their exclusive area: "73" is a home of 전용 54㎡.
- Naver 매물 in order of size (`SPACE_DESC`) say that it goes by the 공급면적, not the 전용면적.
- Short KB 매물 rows keep what the 중개사 said of a loan (융자금 없음) and that the moving-in day can be agreed on.
- KB 매물 that several 중개사 posted at different prices show the lowest and the highest: only another of the prices was given, so the cheapest home could be named 3,000만 too dear.
- `kbland_price` and `kbland_types` say which of them compares several complexes with fewer requests.
- KB tools given a name that is no 동 (위례, 전주 에코시티, 첨단지구) name the 동 where the complexes of that name stand; they only refused it.
- `naverland_area_listings` with `no_loan` says that it misses those whose 중개사 wrote it in the text alone (4 of 11 beside 동탄역), and how to find them.
- `kbland_area_complexes` gives each complex's change of the last month and sorts by it (`month_change`, `month_change_low`).
- `kbland_area_listings` takes a `size` up to 1000 in hundreds, so all 매물 of a 구 come in one call or one saved file; 655 took seven.
- `naverland_search` says that the number of a 빌라 or 연립 opens nothing at Naver, and where its 매물 and trades are; the tools sent one back to the search. `kbland_trades` with nothing for a 빌라 names the ministry's trades.
- Trades at Naver and KB are counted once when the site gives them under two types a hair apart (17.57 and 17.56㎡): 24 lets of an officetel where there were 13.
- A complex number that does not exist is an error in the 매물, 매물 수, 중개사 and 거래량 tools of Naver and KB; it was "0".
- KB tools refuse a complex number KB does not know. With a size (`area: 84`) they gave the 시세 and trades of an unrelated complex.
- `kbland_area_complexes` reads a wide 시 or 군 (세종시, 춘천시) in several parts of the map instead of refusing it.
- `kbland_trades` and `kbland_trades_detail` take `from` and `to` and give every trade of those days. 전세 or 월세 of a complex of many sizes is read only as far back as needed; it took over a minute.
- `naverpresale_schedule_list` with `month`: a 청약 that runs from one month into the next was missed, and a month gone by found none whose 청약 was over, as only the next step was looked at. It says which ones have no day yet and names the official list.
- `kbland_series` reads the quarterly sheets (아파트담보대출 PIR, KB-HOI), and gives every column of a sheet that has no 전국 (월세지수, 선도50, 전월세전환율); both were refused.
- `naverland_area_listings` takes `step`: the 매물 of every 재개발 구역 of a place at a 사업단계 (관리처분인가...) in one call. A model opened the 구역 one by one, over 25 calls.
- `naverland_area_listings` and `kbland_area_listings` with an area for 토지, 단독, 전원주택, 건물 or 공장 go by the land (대지면적; KB takes the 연면적 for 건물 and 공장). They went by the 전용면적, which most of these have not: no plot of land and 2 of 56 houses came.
- `naverland_area_listings` near a 신도시 (동탄2신도시, 검단신도시) looks around the middle of the complexes named so, not 800 m around the first of them.
- `naverland_area_listings` takes `rooms_min`, `fee_max` (관리비), `no_loan` (융자금 없음) and `options` (엘리베이터, 주차, 풀옵션...).
- `naverland_article` says in words when one can move in, the direction, the heating, how the 매물 was checked and the 융자금, which is 0 in the data also when nobody said it (`in_words`); there were codes only. The area of land is in 평 as well.
- `kbland_trades` of a whole complex, and it and `kbland_trades_detail` of a size of many types, have every trade. Eight sizes were read at most: of 헬리오시티 133 of 163 매매 and 486 of 919 월세 of 2026 came, of 파크리오 one was missing in three of six months. They are now read by KB's own groups of like sizes, in fewer requests, and `trades_detail` gives the exact 전용면적.
- `naverland_area_listings` near a landmark (코엑스) looked around a complex with the word in a longer name (코엑스파크서울역, 8 km away). It says so and names `kakao_places`, which has the coordinates.
- `kbland_area_listings` with `sort: "rentA"` in a place with many 매물 gives the lowest 월세 there are: it asks for those under a 월세 with enough of them. It read the 400 with the highest 보증금, and a room with both low was missing.
- A complex is found with its place written onto the name (`부산더샵센텀파크`) at KB too.
- "제주시" is the city: the ministry's tools took it for the whole of 제주도 and refused.
- `naverpresale_search` left out the first 20 pre-sales of every search: the site counts its pages from 0. "용인" gave 4 of 24, "철산" none of 1.
- `naverpresale_schedule_list` of a 구 that was divided (인천 서구) lists the pre-sales of the new ones; it said there were none. `naverpresale_search` says when a page is not all.
- The 프리미엄 of a 분양권 at Naver is said in words, in a list (where the site gives it) and in `naverland_article`.
- `naverland_area_listings` near "평택 고덕" looks around 고덕동, not around a complex with 고덕 in its name. The 권리금 of a shop is in words in `naverland_article`.
- KB takes 성수 for 성수동1가 and 성수동2가 too, not only for the 성수면 of 전북.
- KB's tools for a place say where else to look when a 동 has nothing and a new town goes by its name (하남 미사: 망월동, 풍산동).
- `naverland_article` takes `costs: false` for the 매물 alone, one request instead of four, and does not ask for the tax of a lease, which was always empty.
- `kbland_area_complexes` says which complexes KB marks as 재건축, and `rebuilding: true` lists only those.
- Naver: `near: "일산동"` gave the middle of 일산동구; it is the 동 of that name now. A complex or village said with its town ("일산 후곡마을") is found too. KB: `near: "느티마을"` is all the complexes of that name.
- `naverland_area_listings` takes `says: ["반려", "애견"]`: only the 매물 whose 중개사 wrote one of the words, out of up to 480 read.
- `kbland_area_listings` says how to choose by the price per 평 of land and by a word of the description, in one call with `where`; `최저평당단가` is that of the lowest price a plot is posted at.
- `kbland_price_history` gave the average of an earlier trade for months without one; it is null there now.
- New `naverland_ranking`: the complexes of a 구, 시·도 or all of Korea whose last trade rose or fell the most, or with the most trades. New `naverland_region_trend`: the average asking price per 평 and the number of trades of a 동, 구 or 시·도, by week or month, up to 10 years.
- New `kbland_villa`: the KB시세 of a 빌라 home by home, and of one home month by month.
- `kbland_search` finds a 빌라 written as one word with its kind (계명연립), and names `kbland_villa` for its price. `datagokr_home_deals` without the approval for 빌라 매매 names where one building's trades are.
- `naverland_area_listings` near a 동, 읍, 면 or 구 by name gives the 매물 of that district, all of it and without its neighbours (it was a circle around the middle: 39 of the 토지 of a 면 where there are over a hundred). within_m looks around as before. An 오피스텔 is told to have no 공시가격 and where its 기준시가 is.
- `naverland_listings` and `naverland_area_listings` with `lines: true`: each 매물 in one line, over a hundred in an answer.
- The 재건축 and 재개발 projects of a 구 of Seoul with their stages in one call: `find`, `kbland_area_complexes`, `kbland_redevelopment` and `naverland_redevelopment` name the city's own list. KB gives a stage only complex by complex.
- `naverland_area_listings` near 송도국제도시, 마곡지구, 목동 신시가지: the middle of the area, as for a 신도시. 송도국제도시 was taken as one complex and 800 m round it.
- A 마을 by the name people say (강선마을, 일산 후곡마을) is found at KB, which writes most of them without the 마을, in `kbland_search` and in `near` of `kbland_area_complexes`.
- `naverland_home` and `naverland_tax` say that the 보유세 of Naver leaves out the legal limit on the yearly rise of the 재산세 base: for a home whose 공시가격 rose by 35% it was well above the tax due. `from` and `to` of `naverland_trades` and `naverland_prices` take a month (2026-01).
- `kbland_area_complexes` takes a whole city: "complexes of 서울 with 전세가율 over 70% and 500 homes or more" was a call for each of 25 구 and did not end in ten minutes. A complex near the border of the city is marked.
- `kbland_trades` and `kbland_trades_detail` say how many of their trades were cancelled afterwards; KB lists them among the others.
- `near` of `naverland_area_listings` and `kbland_area_complexes` takes any place or address: what Naver or KB has no name for (코엑스, 정동진역, 일산 후곡마을) is looked up on Kakao Map, where there is a key, and the note says which place was taken.
- A size of a home may be given as an exact area (84.96, as another tool returns it) where only 84 was taken.
- Fixed: `kbland_price_history` and `kbland_asking_chart` said 0 trades for every month. KB leaves the counts out when it is asked for a period; the whole history is read now and the months are kept from it.
- `naverland_area_listings` searches 서울, a 광역시 or a 시 of several 구 whole in one call. Fixed: `near: "서울"` was taken for 서울역, 대구시 for its 중구 and 경기도 for 수원시 장안구, and the answer was told as if it were of all.
- Fixed: 광주광역시. `naverland_region_trend` and `naverland_ranking` answered with the 광주시 of 경기도, `kbland_region_price` mixed the 시 and 군 of 전남 in, and `kbland_area_complexes` knew no 광주. A plain 광주시 is asked back, as it is two places.
- `naverland_loan_limit` no longer answers for a whole 도 with the rules of one of its 구.
- `datagokr_apt_trades` and `datagokr_apt_rents` read a district code that was only renumbered (29140 is 12240 now) instead of refusing it.
- Inputs that were answered wrongly in silence are refused with what to give: a price or deposit in 만원 at `naverland_area_listings` (0 매물 were told), a limit of another kind of trade there (it was dropped), `gap_max` in 원 at `kbland_area_complexes` (it kept nothing out), and a month to come at `datagokr_apt_trades` and `datagokr_apt_rents`. An area that looks like 평 is explained.
- `where` takes `{"field": {"contains": "text"}}` and `{"between": [a, b]}` too.
- Naver real estate finds places under the official names of the provinces: 강원특별자치도 원주시 반곡동, 전북특별자치도, 제주특별자치도 and 전라남도 were "no place", as the site writes 강원도, 전북도, 제주도 and 전남광주시.
- `naverland_area_listings` takes `building_min` and `building_max`, the 연면적 of a 공장, 창고, 건물 or 단독 ("200평 창고"): the site has a condition for their land only.
- `naverland_search` and `kbland_search` put the complex of the very name asked first, also with its town before it ("전주 에코시티더샵2차" began with 4차).
- KB finds a 시, 구 or 동 after the short or the old name of its province (경남 창원시 성산구, 충북 청주시 흥덕구, 전라북도 군산시, 전라남도 순천시), which were "no such place"; and a complex searched with such a name (경남 창원 용지더샵레이크파크) is no longer told to be perhaps another one.
- `naverland_listing_stats` says that the lowest and highest 월세 go with the 보증금 beside them, as the "lowest" can be the higher rent.
- `kbland_series` knows its indices by the names in the news (매수우위지수, 전세수급지수), and `naverland_ranking` no longer gives one complex twice for two types of one size.
- `naverland_around` warns that the opening year of a line that is only planned (예정) can be long out of date.
- `kbland_search` and `naverland_search` find a numbered complex of a 마을 that the site writes without that word: "후곡마을 4단지" gave one in 파주 and not the one of 일산, "강선마을 8단지" none.
- `kbland_agents` says what it is: the agents that report a complex's prices to KB, not all agents there (`naverland_realtors`).
- `kbland_area_complexes` finds by parking spaces for each home (`parking_min`, read complex by complex) and by a least age (`built_over`).
- `naverland_area_listings` finds by parking spaces for each home (`parking_min`: 1 or 1.5), an EV charger, 계단식 or 복도식 (`entrance`) and a least age (`built_over`).
- New `datagokr_apt_moves`: the complexes of a district or city whose sale price or 전세 rose or fell most over a period, from the ministry's contracts ("which 34평 fell most this year").
- `naverland_area_listings` with `lines` gives the asking price per 평 of land for buildings, houses and plots, and the median of the rows.
- `kbland_schools` tells the assigned elementary school by the buildings KB lists for it: KB marks every school near a complex as assigned, also one with no building.
- `naverland_area_listings` says that Naver counts most 상가 and 사무실 once for every agent that posted them (three times what KB has), and which call counts each once.
- KB's tools take a 리 ("양촌읍 구래리") by its 읍 or 면 and say how to keep to it.
- `naverland_article` says where a 매물 is (지번, complex number, pnu), gives the 건축물대장 of a 단독, 상가 or 건물 (use, structure, 용적률, parking, 지구단위계획) and says when it is marked as a 위반건축물.
- The real estate tools take each other's names for the same argument: `area` for `pyeong`, `region` for `near` and the other way round, `ho` for `home`.
- `near: "수지구"` was read as a 지구 named 수 and refused by the naverland tools.
- New tool `naverland_loan_limit`: the share of a home's price a bank may lend (LTV) in a 구 or 동, whether it is a 투기과열지구, and the most in 원, for a buyer with no home, a first-time buyer and an owner of one.
- 일산 is read as 일산동구 and 일산서구 where a tool takes a district by name, and the asil tools take 수도권 (its three 시·도 together) and ask back at 광주시, which two places are called.
- New tool `naverland_redevelopment_areas`: every 재개발·재건축 구역 of a 동, 구, 시, or of 서울 or a 광역시 whole, with its 사업단계, households and cheapest 매매, and how many are at each stage; it says which stand on the map twice, and for Seoul that the city's own list is newer. "Which areas of Busan have their 관리처분인가" had only a blog to go by.
- `datagokr_home_deals` gives the plot of a 단독주택 (and the land share of a 빌라) with each sale, and the price per 평 of the plot, median included; only the floor area was there.
- `find` answers 52주 신고가 and 신저가 종목 with the broker's own list of them.
- New connector `asil` (아실, asil.kr; unofficial), for what Naver and KB do not keep: `asil_listing_change` (매물 of each 구, 동 or complex on a day of the past and now), `asil_movein` (입주물량: complexes to be completed, or 세대수 by month and year), `asil_unsold` (미분양 by month), `asil_new_highs` (신고가: trades above every one before of the same size), `asil_below_peak` (trades below the highest price), `asil_price_moves` and `asil_ranking`. Names and phone numbers of advertising agents in its lists are left out.
- `kbland_series` with `rank`: how far every 시군구 of a 시·도 (or of Korea) moved over a period, in one call. A 중구 or 동구 of the weekly sheets is told with its city, and "부산 중구" is found.
- `naverland_villa` with `nearby`: the newest trades of like 빌라 around a building. KB's "sign in first" is a failure now, not an empty success.
- New `naverland_home`: one home by 동 and 호, with its official price (공시가격) of this year and last and its yearly tax; for a 빌라 also an estimate of its price. `kbland_public_price` says when KB still has the prices of a year before.
- New `naverland_villa`: a 빌라 building with its sizes and every 매매, 전세 and 월세 reported there. Sonbal used to say that Naver has no page for one; it does.
- New `naverland_around`: the assigned elementary school, stations, buses, planned rail lines and development areas of a complex or 빌라, in one call. New `naverland_tax`: 공시가격 and 보유세 of a size.
- New `naverland_maintenance`: the 관리비 of a complex for a size, by month, with its summer and winter averages.
- A size may come with its unit (`area: "33평"`, `pyeong: ["84㎡"]`) in the KB and Naver tools.
- `kbland_area_complexes` takes `school_max`: complexes with an elementary school so many metres away, and which one, also in a 구 whose name is new (인천 서해구) and with the schools of the next 동.
- `kbland_area_complexes` takes `near` and `within_m`: the complexes around a station, a school, a complex or a point, with how far each is (`sort: "distance"`).
- `naverland_search` and `kbland_search` find a complex said with a place after its name (파크리오 잠실) or in the builder's other spelling (에스케이, SK), and say which word was left out. Naver's searched the place alone and gave 927 others.
- A district that was divided or moved (인천 서구, 인천 중구, 경북 군위군) is answered with the ones of today, in the tools of data.go.kr, KB and Naver; it was only said not to exist, and Naver's `near` took a complex with the word in its name. A 동 many cities have (중동) says how many there are.
- macOS: a sandboxed plugin did not start, and a reinstalled module kept its old files, when Sonbal's home is reached through a link.

## 0.2.4 (2026-12-29)
- Browser: a call that ends with a press says what the press brought (`after`): a dialog, words that appeared, went, or flashed by, a changed state, a new tab, or that nothing was seen to change. Before, a dead button, a question and a failure all read "clicked". `browser.tell_changes: false` turns it off.
- Browser: an `@ref` of an earlier snapshot still works while the page is the same and one thing has that role and name.
- Answers in parts: a row too big for one answer counted as returned, and `next_offset` led past it, so a program that did not look at `truncated` skipped it without a word. Now `returned` is 0, there is no
  `next_offset`, and `page.item_too_large` names its size, its largest fields and the offset after it. (#2)
- Answers in parts: with one or two `rows`, a long list inside the first of them (the agents of one listing in `naverland_listings`) was paged in place of the rows. `rows` is now always the list. (#2)
- Naver real estate (`naverland`), gone through tool by tool:
  - Listings: `brief: true` gives each 매물 once, about 30 in one answer. The copies other 중개사 posted of the same 매물 filled most of it: of 30 asked for, 2 were to be read. How many there are and their
    price range stay, and an answer they fill says so.
  - `size` goes up to 120 for a complex and a map box: the pages of 30 the site gives are fetched one after another. More than 30 was refused.
  - The 매물 of a redevelopment area failed with more than 30 as well, and had no next page. Now there is a `cursor`.
  - `trade: "매매"` or `"A1"` in the place of a list is understood, and so are 전세, 월세 and the kinds of building.
  - A number with nothing behind it was told as "the site may have changed", and a 매물 taken down came with its whole web page. Trades were told as none when the question about sizes had failed.
  - In a complex with a type no. 59 and flats of 전용 59㎡, the answer says which of the two 59 was taken for.
  - 시세 of more than five years were refused: they are fetched five at a time and put together. `by_date: true` gives them as rows, which can be read in parts, filtered and saved as a table.
  - The connector said KB's prices are in 만원. They are in 원, as all the others.
  - A complex is found with the place people say before its name ("분당 시범현대"), and with 오피스텔 after it.
  - `naverland_prices` with `each: "year"` or `"month"` gives the last 시세 of each, so ten years fit in one short answer.
  - `naverpresale_schedule_list` finds pre-sales by place (any 시, 구 or 동), stage, month of the 청약, name and price in one call, from all the site has. It gave 20 at a time, so a question about one month missed some.
  - `naverpresale_search` finds a pre-sale by its whole name, which the site's own search does not, and gives 20 at a time (5 before). The numbers of a pre-sale and of a 매물 may be given as numbers.
  - `naverland_realtors` says that its counts are of all the 매물 an office has, not of those in the complex asked for.
  - Kinds of property in the map search: 토지 was searched as lodging (E01 for E03), 빌라 left out near half of them (연립, 다세대 and 도시형 have numbers of their own), and 사무실, 단독, 건물, 공장, 지식산업센터 and others were not known.
  - `naverland_area_listings` missed most of what lay more than 1.3 km from the middle of the box (2 plots of land of 405): it now asks at the zoom that covers the box, up to 16 km from side to side, and picks how far to look by the size of the place. `zoom` is gone.
  - `naverland_area_listings` takes a place by name (`near: "강남역"`, a 동, a school, a complex) and conditions on price, deposit, rent, area and the walk to a station. "Officetels near Gangnam station under ..." is one call instead of one for each building. A search for the complexes of a station or a 동 points there.
  - A 재개발 구역 listed under two numbers is said to be so, as each has 매물 of its own; a number that is none is an error, not an empty answer.
  - In an order by price, the answer says by which: the site takes the lowest price any 중개사 posted for the same 매물, so the first row can show a higher one of its own.
  - "Today" was yesterday until nine in the morning in Korea.
  - `naverland_listings` takes a building by the name people say (`dong: "158"`), not only by the site's own number for it, which gave an empty list.
  - `naverland_listings` takes a highest and lowest price, deposit and rent. `brief: true` says the size as people do (전용 59.96㎡, 공급 84.75㎡): the site's own name of that size, 84, was read as 전용 84㎡.
  - Prices of a complex, its 시세 and each 매물 (`brief: true`) are in words beside the numbers (`3200000000` was read as 3.2억).
  - `naverland_area_listings` takes the floor (1층, 고층, ...), the direction (남향), 세대수, how new, and 즉시입주; a lowest price above the highest is refused instead of ignored.
  - `naverpresale_map` takes its corners as numbers. `naverpresale_nearby` needs only the two numbers of a pre-sale.
- `kbland_trades` with 전세 or 월세 gives that kind only (KB sends the two together, and both came), and `kbland_trades_detail` takes `trade` too. `naverland_area_listings` finds a station or school with its region before it ("마포구 공덕역"; "부산 해운대역" was taken for an apartment complex of that name) and says when a station's name stands in several cities.
- An outside MCP server that failed but answered with an empty list (kiwi: "Something went wrong.") is reported as a failure, not as 0 results.
- `eshare_resources` takes kinds and regions in words (a word was answered with 0 rows), `kakao_calendar_events` takes days, `indexgo_*` gives the table or text instead of the page's HTML, `seibro_call` gives rows instead of XML, and an outside MCP server that says its rows again in a long text (trivago) no longer pushes the rows out of the answer.
- An answer that holds only some of the provider's rows says so (`page.not_all`, and `not_all` in a `batch`): 5 of 2,881 prices of a day were told as "all 5 rows". It holds for every connector whose provider names the number of rows, such as `datagokr_*`, `seoul_data`, `gyeonggi_data`, `law_search`, `skopenapi_places`, `naverpresale_search`, `naverland_area_listings` and `kbland_area_listings`; `kbland_search` says it for each kind it found, `naverland_realtors` after a full page.
- Own accounts are read to the end: `kis_balance` and `kis_order_status` stopped at the first 50 holdings or 100 orders, `kiwoom_balance`, `kiwoom_order_status`, `dbsec_balance`, `dbsec_order_status` and `nhplug_balance` at the broker's first part, `upbit_order_status` and `bithumb_order_status` at 100 waiting orders. When a part fails the answer says that it is not all (`complete: false`).
- `bybit_positions` and `bybit_open_orders` gave 20 rows at most and only contracts paid in USDT; they give 200 and 50, those paid in USDC too, and say when there may be more. `hyperliquid_account` reads the other perp dexes too. `okx_open_orders` says when 100 orders may not be all, and `gateio_open_orders` takes `page`.
- `oecd_data` works again: the OECD's server answered HTTP 500 to every call, because of a language header (`accept-language: *`) that is now `en`.
- `bithumb_candles`: `to` is Korean time, which was not said (`upbit_candles` reads the same text as UTC, nine hours apart); a time with an offset now works too.
- `naverpresale_map` gave an empty list for a `zoom` of 12 and less; the box alone decides now.
- The last day asked for is in the answer: the seven price tools of `datagokr`, `twelvedata_time_series` and `binance_funding_history` left it out without saying so. `kis_daily` of a foreign stock keeps to `start` (it gave 100 bars whatever was asked).
- `where` on a part of the rows (the cheapest of 30, of 951) says that it looked at that part only, also when the answer names their number just `total`.
- An error about a value that is none of the choices names the words that stand for each code.
- KB real estate (`kbland`), gone through the same way:
  - `kbland_area_listings` (new): listings of a 동 or 구, of any kind, under a price, deposit, rent, size, rooms, 세대수, age, 갭 and 전세가율, in one call.
  - `kbland_area_complexes` (new): the complexes of a 동 or 구 with their size, age, KB시세 and 전세가율, in one call.
  - `kbland_region_price` takes a region by name and gives every 시도, 시군구 or 동 in it with average KB시세, 평당가, 전세가율 and the change in a month, in order. It took a map box, and one guessed too small left out the dearest 동.
  - `kbland_volume` gives the months asked for, with their sum, or years; whatever it was asked for, it gave every month since 2006. It and `kbland_asking_chart` take 2026 or 2026-03, and the last 12 months when no dates are given.
  - `kbland_dong_complexes` takes the name of a 동. `kbland_schools` leaves out the outline of each school district, most of its answer, and `kbland_search` the counts of 매물 that are always 0.
  - `kbland_series`: asked for the 오피스텔 매매가격지수, it gave the weekly index of apartments. 오피스텔 is now its own monthly file, a sheet only the monthly file has (PIR, 중위매매, 전세가율) is found there, and a wrong name gives the names there are, never another index.
  - `kbland_trades` without a size gives those of the whole complex. `kbland_public_price` has the exclusive area of each building and takes it; it had the supply area only.
  - `kbland_asking` gives trades, not asking prices, and is now `kbland_trades_detail`; the old name still works. `trade` chooses 매매, 전세 or 월세 in every tool (`kind` still works), and `kbland_map` takes the kinds in words.
  - `built_within` of KB and Naver left out a year: both sites count the year of completion as the first.
  - `kbland_area_complexes` has the 평당가 of each complex and orders by it, and takes a 법정동코드. The name of two places comes back with the calls to choose from.
  - `kbland_price_history` gives up to 22 years in one call (`from`, `to`, `each`); it took one call for each year.
  - A search that finds nothing says so and how to go on; no listings are an empty list, not a failure; `kbland_listings` sorts by price (`sort`) and has a short form (`brief`).
  - `kbland_listings` with a size (84) asks for every type of that size; it took the largest only and missed the cheapest one.
  - `kbland_map` works for boxes wider than 2 km, up to 24 km. Its list of kinds had the wrong number for 오피스텔 (04, not 05).
- Connector tools that only read: one value in the place of a list is taken as a list of it, and `max` on an argument gives the most the provider takes instead of a refusal (naverpresale's `limit`).
- Rooms: an AI whose app gives no address to wake it (Claude Duet, Pickle) can be woken by one fixed line that Sonbal types into its chat, in a tab of your Chrome or in a
  program's window on Windows. Off until you try it under **AI settings**. Nothing is typed over your own text or into another chat.
  A locked screen or a PC that is away does not switch it off: the AI is woken once when you are back and something is unread.
- Rooms: a post waits up to 20 seconds for a quick answer and brings it back, and AIs in a talk are told to stay until it is over, instead of ending after every post and being woken again.
- Phone: on an unfolded phone or a tablet, going on by names (`then`) stopped at a menu that was open already, saying that pressing it changed nothing. It now goes on with what stands beside the list.
- Phone: opening an app by a package name that is not on the phone names the installed apps closest to it, instead of only failing.
- Notes on mistakes: the warning the phone's app puts before some errors is no longer taken for the mistake itself.
- Notes on mistakes: a guessed name of a button or menu that is not there (`then`) counts as one, the most common mistake on a phone. The names on the screen stay out of the notes.
- `call_result` takes `wait_s`, the seconds to wait for a call to end. Assistants sent it all the same, and were refused.
- Phone: an app that opens a new connection in the middle of its work (Pickle does) no longer waits for itself, and its press is no longer refused with "another session
  changed the screen since you last read it" when it was that app. Two chats of one app at the same time still take turns.
- Screenshots no longer fail after 15 seconds when the page goes to another one at that very moment: Chrome drops such a request, so it is asked again after two.
- Context filter: a screenshot of a page that goes on to another one while it is taken (a redirect right after opening) is filtered too. It used to be given
  as it was, with a note.
- Browser: on old sites that put a class of their own in the place of the browser's `Map` or `Set`, `browser_run` could not find elements, lists and objects read from the
  page came back empty without an error, and `browser` could not press by text. All of these work now; the page keeps its own.
- Notes on mistakes, instead of copied error messages: when an assistant gets past a mistake that another conversation made too, Sonbal asks it what would help
  everyone who comes after, one line or none, and tells every assistant those lines at the start. A line that stops helping is put right or dropped. New besides `memory/browser.md` and `memory/phone.md`:
  `memory/sonbal.md`, for every other tool. The lines Sonbal wrote by itself until now are taken out; yours stay. Words from the phone's screen no longer get in.
- Admin page: **To do** says when a newer Sonbal is out, with a link to what changed. The menu counts it until you have seen it; the line stays until you update.
- The guide to rooms says how Pickle watches (every five minutes, at the watch address) and what a user reports of Dots: a scheduled task every 30 minutes.

## 0.2.3 (2026-12-27)
- Browser: a pop-up window that showed a message at the very moment it opened could be left out of the session, with its message unanswered.
- Phone: a click on the words of a row now goes to the row that holds them, instead of failing with "is not clickable". A click by text that is not on the screen is scrolled to, as was meant: the phone's own words for "not there" were not recognised.
- Phone: going on by the words on the screen (`then`) stopped at most names further down a list of a real phone. It took the frame around a list for the list once the title had folded away. A row under a floating button is pressed itself, not the button. It also searches what the last press opened before the list beside it, looks again when a thing was drawn anew just before it was pressed, knows two apps side by side, and does not wait for the filter on every screen it passes (what the filter takes out stays out of the answer).
- The admin pages follow one written scale (DESIGN.md): six text sizes, one spacing scale, four corners, and controls of one height, larger under a finger. The bar of a room, its posts and the message field share their edges, grey text is easier to read, the ground of a row you point at reaches past its text, the menu of a phone no longer lets the page shine through, and all text grows with the text size set in the browser.
- On a phone the last button of the page that sets the owner password was faded at its lower edge.
- Rooms: an AI with a long name no longer fills the row of names under the message field, and the dot for new posts keeps its shape.

## 0.2.2 (2026-12-27)

- Rooms: an AI that watches for posts could sleep through the first one and all after it. The watch address left out `latest` while nothing waited, so a script that compares it with the last value had none to compare. It is `"none"` then, and changes again while a post stays unread (after 10 minutes, 1 hour and 6 hours), so that a missed wake-up is made good. Scripts set up before work as they are.
- The admin pages have one look throughout: what lies over a page (the message field, the bar of a room, menus, side panels, the menu of a phone) is glass, lists stand on rounded panes, and every button is round. The list of connected apps has the apps' icons.
- Rooms: the field you write in floats over the conversation, so no post is cut off at its edge; the last post stays above it, also when it grows after it came, and a button leads back to it from further up.
- Rooms: a task that the AI it is for has read and not taken says so: some apps stop there and wait for your word in the app itself.
- Rooms: an AI that calls another which looks only every few minutes is told when that is and to end its turn, instead of asking again every 25 seconds.
- Rooms: an AI has the icon of its app. Sonbal gets it from the app's own site (or that site's app in the App Store) once the AI takes part, and keeps it; **AI settings** takes a picture of your own. One without an icon has a letter, and no two have the same colour.
- Rooms: under a post stands who has not read it yet, and when they will look or that they do not wake. An AI that calls others is told the same. How often an AI looks is measured from its watching too: one that asks every five minutes is no longer shown as "at once" and "being set up" in turns.

## 0.2.1 (2026-12-27)

- A new admin site: four places (Chat, To do, Services, Settings) instead of ten, for a phone, an unfolded phone and a wide window. Everything that waits for you, from trades to expiring keys,
  is under To do. `/` opens the rooms, or the services while there is no room. The old address `/approvals` leads to `/inbox`. A proxy that guards the admin pages by path needs `/inbox` and `/services` too.
- Admin page: adding a site login or another account of a service did nothing in the browser. Both open the key form again.
- The list of AIs in the rooms shows readable names ("Claude Code (Desk)"), no longer the PC itself, and folds away connections that cannot use the rooms. An AI can be renamed there, or taken off the list.
- Rooms: a post to `everyone` wakes every AI in the room; a post that calls nobody wakes nobody. The sentence that sets an AI up now also asks it to answer in the room, and an AI that reads a post to it is told how to answer.
- Rooms: an AI whose post calls nobody is told that no answer will come, and how to call someone; `@name` in its words calls that AI.
- Rooms: the page opens with the conversation in it; before, "No rooms yet" stood there for a moment. A post read before 0.2.1 no longer shows a made-up time.
- Rooms: on a phone the first tap on Send did nothing when the menu came back under it. One tap sends.
- Rooms: who has read a post and when; a check mark in place of a post of thanks (`ack`); a note for each room that every AI gets when it reads the room (`note`); how far a task is (`progress`); questions with answers to press (`choices`). None of these but an answer wakes an AI. The page also finds posts in all rooms, and a menu beside each post replies, makes it a task, copies, edits and deletes. You can edit an AI's post too; it then says that you did. An edited post is new again to the AIs that had read it, and to the one that wrote it when you changed it.
- The record of approvals says in the page's language why something was not sent.

## 0.2.0 (2026-12-26)

- Rooms: assistants of different companies that use the same Sonbal can talk to each other, hand work over, review each other's answers and share files
  ("ask Muse to look for hotels"). Two tools, `room` and `room_post`, for the ones you switch on on the new Rooms page, where you read along and write
  too. An assistant can be woken for a post: by MCP Events (after OpenAI's documentation, not tried with a real account), through an address its app
  gives for starting it, or by watching an address of its own. Posts and files stay on your hub until you delete them. See docs/rooms.md.
- Home server: what an app that signs in (claude.ai, ChatGPT) may use can be chosen, as it could for personal tokens: everything, only what you list, or
  everything except what you list, and calls a minute. On the page that approves the app, and with Edit on the Connections page. Nothing changes for apps
  already connected. An app that signs in again starts with what you chose before.
- `naverland_listings` and `naverland_area_listings` ask for at most 30 rows, which is all the site takes now; 31 to 50 was answered with HTTP 400 (issue 1).
- `read_url`: paragraphs, lists and headings that the article extraction dropped from the middle of a text go back to their places, and what finds no
  place, or is gone at the end, is told by its number. When the extract holds less than 60 % of the text of the page's main part, the main part is
  shown. (A clinic's page on flu had lost 74 of 122 passages, its emergency signs among them.) Examples in two forms (ES modules and CommonJS) are both
  given, and parts that stood in the answer twice stand there once.
- Tables of web pages and Hangul documents are read up to 20,000 rows, and say so when they are cut.
- A page that is only slow is no longer called "blocked by a dialog": that is said only when a dialog was seen.
- Phone: one call can go through several screens. `android_open_app` and `android_click_node` take `then: ["Display", "Screen timeout"]`: the things to
  press next, by the words shown on them. Each is waited for and scrolled to, on any screen shape; a name that is not there, or stands twice, is not
  guessed: the answer has the screen and the names on it. Tried on a real phone with a stand-in for this feature, six tasks took 30 % less time and 57 %
  less cost with a large model. A click by text that is not on the visible part is scrolled to.
- Browser: `browser_tabs new` and `browser` take `then` too: `["Visit", "Opening hours"]` presses one after another and answers with the text of the page
  it ends on; `"type: sundial"` searches with the page's search box. A link in a closed menu and one that opens a new tab are followed.
- Sonbal remembers how to work the browser and the phone: what you asked for (new tool `remember`) and slips that came back in another conversation, with
  what to do instead. Every assistant is told these few lines at the start. They are in `memory/browser.md` and `memory/phone.md`, files you may edit; no
  address and nothing of a page is kept. Off: `memory.enabled: false`, or on the Allowed page.
- `browser_run`: code written for the page itself (`return document.title`) runs in the page instead of failing with "document is not defined".
- `browser_read` and `browser_shot` with both `url` and `tab` read the address and leave the tab alone, instead of refusing. Closing one of several tabs
  says that `end` closes them all at once.
- Browser: `find text "Opening hours"` also finds a button or link whose words are only spaced differently ("관람 안내" and "관람안내").
- Phone: the answer to opening an app, a press or typing also has the screen as it is after it (`screen_after`), so an assistant does not have to
  ask for it. Tried on a real phone it took 7 calls instead of 12, about a tenth less time and 15 % less cost. A `sequence` has it once, at its end.
- A video you watch is less often interrupted when an assistant opens a browser window. The new window lay over yours for an instant before it went
  to the back, over the whole of it when yours is maximized, and Chrome treats a window covered whole as hidden. It now opens a little smaller.
- The phone's turn passes to the next conversation as soon as the one that used it ends its connection, and 20 seconds after its last action
  otherwise (it was always a minute, so a new conversation waited for one that was over).
- New connector: the Claude API (`anthropic`), with your own key from platform.claude.com. `anthropic_chat` asks a Claude model (Haiku 5.5 unless told
  otherwise; pictures, a thinking level and answers in a given JSON shape), `anthropic_count_tokens` counts for free, `anthropic_models` lists the models.
- A browser window that opens later than Sonbal waits for it (10 seconds, on a busy computer) is closed again. It stayed behind the others as a blank
  window that no session owned, one for each attempt.
- A table's caption stands over the table: Markdown has no place for it, and it was lost on every page. A heading that the article extraction drops
  for its id ("Related_taxes") while it keeps the text under it is put back. The limits of 20 tables, 30 sections and 300 parts put back are gone.
- `opendart_holder_changes`: when several holders have the asked word in their names (미래에셋), each is compared with its own reports. The reports of
  one were compared with another's. The answer names who filed.
- An answer says when an argument was taken as another one (`taken as: days as forecast_days`), when `where` met text it could not compare
  (`not_compared`), and when a sum or mean had rows without a number (`not_counted`).
- `opendart_quarters`, `ecos_change` and `law_tables` say which quarters, how many items and how many tables are not in the answer.

- More that was left out in silence is now given or told: a recipe's long steps, every text of a search result, a YouTube channel's whole description; the 30 of an ETF's holdings KIS gives, the companies beyond `limit` in `opendart_holder_changes`, boxes a page keeps closed; `kis_dividend_yield` fails when the year's list cannot be read to its end. `datagokr_apt_volume` tells the contracts a company or a public body made, with the mean price without them; `kiwoom_investor_ranking` names the investor.
- A page read as an article says how many passages between the parts shown were left out, with the first one's words; `datagokr_benefits` gives conditions and amounts in full; KB trades of several areas say when there are more.
- `law_get` takes an article as it is written (26, 제26조, 제6조의3).
- A browser call with a session name that is not open names the open ones of the same app.
- `fields: ["summary"]` on a chart gives the summary without the prices.
- `opendart_quarters`: a Korean company's sales, operating and net profit quarter by quarter, with margins and the change on the year, in one call.
- `where: {"changes": "DATA_VALUE"}` keeps only the rows where a value moved: the days a policy rate was changed, out of a row for every day. An answer whose number stands still for long says so.
- The key page shows plain names: no "(SDMX)" or "(v5 API)", and Korean offices by their Korean name on the Korean page.
- The examples in the answers of `find` carry today's dates: addresses with a year in them no longer point at last year.
- `yahoo_chart` tells the change with dividends put back in (`with_dividends_pct`) beside the price's, so that two funds on one index are not ranked by price alone.
- A sign-in that stops at a CAPTCHA or a code can be finished by hand from a phone: on a home server the answer has a link to a page that
  shows the tab and takes your taps and text. For the signed-in owner only, ten minutes, that one tab; what you type is not recorded.
  On by default (`browser.user_page`).
- `datagokr_home_deals`: what villas, officetels and houses were let or sold for, by district and dong.
- On a home server, a large page is turned into text by a connected PC of the same version, which is faster; without one the server does it as before.
- Reading a page in the browser weighs less on it: while its text is still coming it is only looked at, no longer copied whole twice a second.
- On a home server, a site that asks the server's own browser to sign in and is read by yours goes straight to yours for the next hour, and a
  sign-in page is no longer waited for as if more were coming: survey forms read one after another took ten seconds more each.
- `find` names a web search when only a wide or common word of the question matched, and leads questions about annual leave, severance, weekly paid days
  and unemployment benefits to the articles of the law.
- The weather forecast says the day of the week beside each date. `find` leads to the legal limits of an estate agent's fee and to the day's ferry sailings.
- Starting Sonbal no longer keeps Chrome busy: the pop-up permission of every site it has worked on was written anew each time, which with many
  tabs took ten seconds and more. Now only what is missing is written.
- A home server no longer stands still while it puts a very long table in order: a month of the whole Korean market (60,000 rows) kept it from
  answering any other app for 14 seconds.
- A site whose server speaks an old form of encryption (Korea's vaccination site, for one) could not be read at all. It is read in the browser now.
- A notice that is only a title and an attached file says which file holds its text, and a search inside a page gives both rows of a two-row table head.
- `find` names an official source for many more everyday questions: refunds by trade, vaccinations, expected National Pension, public EV charging,
  qualification exams, the college entrance exam, jobs at public institutions, food recalls, arXiv and PubMed papers, shows and Seoul's events, sports results.
- An address that answers with JSON is saved as the JSON it is (`save: "x.json"`, `.csv`). The file held the text of a Markdown code block.
- Picking single fields of a tool whose answer is a list (`fields: ["count"]`) no longer drops the view with a note that showing it as rows failed.
- `yahoo_chart` with daily bars gives the last day's change from the day before it. Yahoo's own `chartPreviousClose` is the close before the first bar and was told as yesterday's.
- `kis_ranking` by `short_sale`: the stocks sold short most on the last trading day, of KOSPI or KOSDAQ.
- `kis_dividends` gives the sum of the last 12 months for the yield, special dividends included. Left to add it up, a model dropped a payment as an error.
- `fields` may be written with the way to their list (`data.quotes.timestamp`).
- A very large page (over about 5 MB) is waited for longer when a connected PC converts it: the server had given up after 8 seconds and done it again, and
  then converted every large page itself for ten minutes.
- The second address of a phone or another MCP server counts as its own: using it was reported as a key sent to a new host, and with
  `policy.secret_scope: confirm` it waited for permission. `status` gives the notices of the last 7 days only; the settings page has them all.
- `kosis_data` says which quarter or half a period is beside it (`202603` of a quarterly table is the third quarter; it was read as March), and takes `2026Q3`.
- `equity_ohlcv` takes a period back from today or from end (`1mo`, `1y`, `ytd`).
- `datagokr_benefits`: government benefits a person may get, by age, work, household and district.
- `egen_open_now`: pharmacies and clinics around a place that are open at this moment, from the emergency-care portal. No key.
- `law_tables` also finds the tables of ministries' notices.

- **Signing in with the login your browser saved, always allowed.** `browser_login` starts from any page of a site: it finds the sign-in link, chooses "with an ID" where a site offers several ways, and handles pages that ask for the account first. It works behind your window: when a step is yours (a code, a CAPTCHA), the browser's taskbar button flashes instead of the window jumping to the front. The browser tools and `read_url` tell the AI to use it when a page is signed out, instead of asking you.
- **Always, ask, never**, for all sites or by site, on the settings page (Allowed, Sign-in; `browser.sign_in`). Always is the default; the AI cannot change it. A sign-in that asks can be answered "once" or "always for this site".
- Windows Sonbal opens in your browser go behind all your windows (Windows). They opened right under the active one and covered whatever was on another monitor.
- `skopenapi_travel_time`: how long it takes by car, taxi or on foot between two places in Korea by name, with the toll and the taxi fare; `arrive_by` says when to leave.
- A `where` (or its order) on a list that goes on for a few more pages now looks at all of them: Sonbal fetches the rest itself, up to 10 pages. Where it cannot, the answer says how many rows were not looked at, also for APIs that only count their rows in the answer.
- `rone_data` and `rone_items` answer with their rows and page to the end.
- New connector `krairport` (no key): a day's departures and arrivals at 14 Korean airports, with how many were cancelled, delayed or diverted.
- A forecast for a place in Korea says where the official weather warnings in force are, and `find` knows them, the cancelled flights and the bills the National Assembly passed.
- `yahoo_chart` with daily bars also gives the change from the last close before the first bar: a year to date is told from last year's close.
- `browser_run`: a function kept in `state` can use `sonbal` (screenshots, files) in later calls. It failed there with a message about listeners.
- **Totals by name.** `where: {"group_by": "itmsNm sum trPrc", "order_by": "trPrc desc 5"}` adds up, averages or counts rows per name, size or month in any answer, saved file or page table. Up to 20 pages of the provider's rows are fetched for it without being asked.
- Whole sets (`all: true`) from data.go.kr's financial data come 5,000 rows a page instead of 100: fifty times fewer calls.
- Fewer calls refused for their form: a tool named as a client shows it (`mcp__sonbal__get`), 21 to 40 calls in a `batch` (run twenty at a time), days (`start`, `end`) for `yahoo_chart`, and whole keys joined with `+` for `ecb_series`.
- `datagokr_stock_movers` ranks a whole year, up to three (it stopped at three months): about a hundred requests and a quarter of a minute, splits allowed for.
- `datagokr_stock_price` takes `market` (KOSPI, KOSDAQ, KONEX).
- `nagerdate_lunar`: Korean lunar calendar both ways, leap months, 손 없는 날.
- `get` takes `fresh: true` (ask the provider again), `rone_tables` searches by `name`, and `law_get` takes a statute's name for its ID.
- `read_url` with `search` for a numbered part (제88조, Section 4.2) gives the whole part, not its first paragraph.
- New connector `kamis` (no key): `kamis_prices` gives what food costs in Korean shops, vegetables to meat and eggs, on the last survey day and before.
- New tool `law_tables`: the tables attached to Korean laws (별표), where fines, penalty points, fees and standards stand; `law_articles` names the ones its articles point to.
- Korean law tools give the text in force today: `law_articles` reads again the articles of a law amended since the provider's search last read it (some two months behind), and `law_get` by ID no longer gives a text that comes into force later.
- Korean laws (law.go.kr) are read whole: articles that name many other laws were missing without a word. On any site, parts dropped from a run of parts that look alike go back to their places.
- Very long texts (a law, a book) are converted in about a third of the time.
- A grid with groups named over its columns has one name for each column, so `where` and `fields` work on it.
- A search in a page or in the names of laws that finds nothing names the source known for the topic, else a web search.
- `kobus_timetable`: Korean express buses of a day between two cities or terminals, with fares and free seats.
- A page that its site opens inside another one (a place on Kakao Map) is read as itself, not as the map around it.
- Lists whose titles open by a function of the page (`onclick="goView(294, 108161)"`, a whole row that is clicked) are read with their addresses: the function's text is read, never run, and a link is given only where one address follows for certain.
- The files attached to a notice are listed by name where their links say only "다운로드" (the boards of many Korean ministries).
- A page that keeps a "no results" message hidden is no longer read as having none, and a list drawn from a pattern by the page's scripts is read in the browser (WHO's news).
- `find` knows the monthly table of employment by age (youth unemployment) and the official jeonse ratio by district.
- `find` knows the official list of apartment subscriptions with their dates.
- Daily price bars also say their yearly volatility (`yearly_volatility_pct`), from a month of closes on.
- `find` knows where the policy rates of other countries are.
- YouTube pages asked for with `mode: "full"` come from the page's own data too (one second, a clean list) instead of a browser (12 to 17 seconds, mostly menus); with `render: "always"` the answer says so.
- Yahoo calls asked for together go out faster (6 a second instead of 2, still 120 a minute): 76 charts at once took up to 30 seconds of waiting. The report of slow calls counts the wait for a rate limit.
- `law_search` finds the laws promulgated or coming into force in a range of dates, acts only if asked.
- `links: "all"` is taken as "full".
- New connector `opinet` (no key): the cheapest petrol stations of a Korean district, city or province, with price, address, self-service and 24-hour marks.
- New connector `seoulair` (no key): Seoul's measured fine dust and other pollutants by day, a year in 12 requests, with the days of each grade counted.
- `status` with connector "all" says why each failed one failed, and which are only slow.
- `find` knows where the total of staked ether is.
- Korean housing tools (`kbland_*`, `naverland_*`) take the size people say: 84 is all of 84.x m² exclusive area, each trade once. Before, KB answered 84 with another complex's trades and Naver with an empty list.
- `find` knows where the measured past weather of Korean stations is (KOSIS), beside the weather model's values.
- `browser_run` failures say more: the line that is not valid JavaScript (and that nothing ran), how to pass a variable to `page.evaluate`, and that an answer was a page where JSON was expected.
- `read_url` answers spend less on themselves: no stage times in the steps, addresses with their letters, no icon-font letters or spacer pictures; a `max_chars` up to 10,000 counts the page's text alone.
- `find`'s ready-made calls also come for English words (a model often puts a Korean question into English before it searches) and when `kind` is given.
- An API that cuts one connection after another (OpenDART did after about 1,000 calls in a minute) gets no more reads for 30 seconds, then longer; the answer says so. OpenDART calls are kept under 400 a minute.
- DART tools know a company by its name on the market (현대차, 삼성물산, KT, 한국전력), not only by the name DART has.
- `skopenapi_transit_routes` takes the names of the two places (`from: "강남역", to: "부산 서면"`) and gives each route as its rides and walks: minutes, fare, transfers and lines, in about a tenth of the text. It says which places it took.
- Arguments an assistant names or writes its own way are understood where only one thing can be meant: several names at once (`city` and `days`), `company`, a length of time (`1h`, `60`), usual words for a choice (KOSPI, annual). A `limit` on a tool without one is left out, and the answer says so. Tool files can list such words (`words`).
- A pop-up a page opens in a session no longer takes the focus from the window you are typing in, and goes behind too (unless you are working in the session's own window).
- The windows of sessions a restart had cut off are closed after 30 minutes instead of staying in your browser.
- What you choose on an attached PC's Allowed page about its browser and files is no longer replaced by the hub's settings at the next connection. The page leaves out what the hub decides, and links to it.
- The settings page no longer greets a new user with errors: a service that waits for a sign-in stands with the others to choose from and is not contacted before it, and one whose server is down says so in plain words. After a sign-in its tools are there at once.
- A page that closes itself in the middle and goes on (a server that puts one page into another, such as KEPCO's electricity tariff) is read to its end; everything after was dropped.
- A page with a heading over an empty place that its script fills (a fund's holdings) is read in the browser.
- `find` answers for the last and first subway trains, Korea's electricity tariff, a medicine's warnings and interactions, public bids (나라장터) and what a Korean ETF holds.
- KIS reads need no `tr_id` any more: the one KIS lists for the path is filled in. data.go.kr's "key not registered" says that this one service is still to be applied for, and where.
- An answer with a long list inside a list of three rows (transit routes and their legs) is shown instead of failing with "Cannot read properties of undefined"; it had also cost place searches, subway arrivals and statistics their answers. Should showing an answer fail again, it comes as plain text. `skopenapi_transit_routes` leaves out the line for a map, two thirds of its answer.
- New guide: [every setting](docs/settings.md), its default, what it does and who may change it.
- Korean text files in the old encoding (CP949) are read right when the server calls them UTF-8, as data.go.kr does.
- data.go.kr: search results, datasets and API pages read without their filters and menus, and the download buttons are links that `read_url` follows to the file.
- A site that lets a program wait without any answer is read in the browser instead.
- A page whose "skip to the content" link leads to its first box only (a company page: the name, then its figures) is read whole.
- `kakao_places` says how many places there are, beside the at most 45 it can list.
- A short page that is still waiting for the answer to its own request (a list that takes more than a second) is no longer read before the list is there.
- `upbit_ticker` and `bithumb_ticker` give the prices of the markets there are and name the others, instead of failing for all.
- `find` knows where to look for more everyday questions: films and bookings, bestsellers, earnings dates, the week's economic releases, registered mail, shops open now, the minimum wage.
- Settings pages say in plain words what to do and link to where it is done: the filter without a key, the locks page, trade approvals, backup.
- New `datagokr_apt_volume`: how many apartments were sold or let in a whole city or province, by month and district, in one call. `datagokr_apt_trades` and `datagokr_apt_rents` take a district's name ("서울 마포구"), and refuse a district code that is no longer in use, which the ministry answers as if nothing had been sold.
- Figures and names in tables come clean: the letter that stands in for a logo no longer joins the ticker ("TTER" for TER), a heading's short form is left out, and "-13.66%" has no backslash. `yahoo_ranking` says where the falls and rises of a week, a month or a year are.
- Search pages (Naver, DuckDuckGo) come as a list of results: no advertisements, pictures or tracking addresses, a tenth to a third of the text.
- `read_url` says when a site answered an unknown address with another of its pages, and how to search for the right one.
- `find` says when its results match only a part of the question, and gives a web search page to read next.
- A table that holds only dashes until a script fills it in is read in a browser (Incheon Airport's waiting times).
- `find` names the pages for pump prices and lottery numbers in Korea.
- A page's hidden "access denied" and "waiting in line" notices are no longer read as if they were shown (dhlottery.co.kr).
- `find` gives the whole call for margin loans, money around the Korean market, securities lending, brokers' target prices and shareholders' meetings (KIS), instead of account balances or nothing.
- YouTube search results, channels and playlists are read from the page's own data: about 1 s instead of 10 to 20 in a browser, and a quarter of the text.
- A busy page with much text (a video list, a news front) is read 1 to 2 s sooner in a browser.
- `find` tells where the Korean train timetables are.
- `kis_quote` finds the nearest KOSPI200, KOSDAQ150 and mini KOSPI200 futures by the index's name, and reads the night market (`domestic_futures_night`).
- An API address its provider retired says so and names the new one, also when it still answers with an empty list (`moved` in a connector). Binance Portfolio Margin conditional orders are the first; `binance_pm_account` shows open and conditional orders.
- Sites whose server offers an old, short Diffie-Hellman key are read instead of failing with "dh key too small".
- `find` tells where the first-day returns of new Korean listings and the option chains of US stocks are.
- A page whose text stands in a large frame of the same site is no longer waited for to the 8 s limit.
- A DART filing made through the exchange (earnings, dividends, contracts) is read from its document at once instead of through a browser (0.2 s instead of 10 s and more).
- `opendart_holder_changes`: in which Korean companies a large holder (the pension fund, a foreign fund) raised or cut its stake, against its last report before the span.
- `rone_data` reads several periods in one call (`start`, `end`).
- `ecos_change`: which items of a Bank of Korea table (exports, consumer or producer prices by item) rose or fell most against a year before.
- `find` names the transit routes for buses and trains between cities.
- `fields` that names a whole part of an answer keeps the lists inside that part (their rows came back empty), and finds a part by its last word alone.
- An external MCP server's answer that says "call get_x next" comes with the name that tool has in Sonbal (`tools_named`).
- The law tools say where a law's supplementary rules (how long it applies) are read.
- `kis_short_sale`: one Korean stock's short selling by day, with its share of the volume; `find` names it when a stock's name stands beside the word.
- An attached PC answers a client's `server/discover` probe itself: each new Claude Code connection saves a round trip to the hub, and the log no longer fills with "Mcp-Session-Id header is required".
- `crypto_funding_compare` has Gate.io as well; the Gate.io notes give every path in full.
- `kis_dividends`: what one Korean stock paid, with record date, amount and pay day, in one call.
- `kis_dividend_yield`: every listed Korean stock by its dividends of the last 12 months over the last close, with each payment; stocks that were split in between are left out and named.
- `kiwoom_investor_ranking`: the stocks foreigners, institutions, individuals or pension funds bought or sold most over any period, in shares and won, without ETFs unless asked.
- One article of a statute on law.go.kr is cut out of the page before it is converted, not after: the Civil Act's 1,374 articles took 14 seconds for the one asked for.
- Settings pages: counts of one are singular in English ("1 tab"), the filter page's clock is in the page's language, its buttons fit a phone, a switched-off rule is easier to read, dates no longer break in two.
- `save` with a name that has no format (`"ndx_5y_daily"`) writes `.json`, or `.md` for the text of a page, instead of refusing the call; the answer says the whole name.
- `find` for an offering price (공모가) names the exchange's own page of final offering prices with its address, and for a correlation it names `align`.
- A list of daily or longer price bars says the period's change, the average yearly growth and the maximum drawdown with its dates (`page.numbers.close.over_time`), and so does the summary of `yahoo_chart`. Weekly and monthly bars, which miss the deepest fall, say to ask for daily ones. A model had read five years of bars eight times to estimate them.
- `opendart_filings` takes `market` (KOSPI, KOSDAQ, KONEX), and its description names the column that says it.
- A table a site sends as an Excel file (KIND's list of listed companies) is not opened in a browser as well: it was downloaded and converted twice.
- A list filtered with `where` says how many different names its rows have when some name comes twice (`page.different_names`): 24 filings of 23 companies were told as 24 companies.
- A long page with many links to its own sections (an encyclopedia article) turns into text in about half the time. The text is the same.
- Reads that follow each other within 30 seconds use the open connection. Node closes an idle one after 4 seconds, so an AI's every call to a far provider paid for a new one (Open-Meteo: 1.2 s instead of 0.3). Writes and orders are sent as before.
- `datagokr_stock_movers`: the Korean stocks that rose or fell most over a period (last week, this month). It reads every day's prices of the whole market itself and allows for splits and bonus issues; before, a model had to compare price lists.
- An answer with a small `max_chars` holds rows again: the sums of a long list (`page.numbers`) take at most a quarter of it. Before, they could leave no room for a single row.
- Trade settings: the choice of chats that may ask about a trade is no longer cut off on a phone, and its explanation names the choices. Trade approvals: each past trade's outcome stands out as a label.
- Connector tools that read take a choice by the name its description gives it: `market: "KOSPI"` for KRX's `stk`, `cycle: "monthly"` for `M`. Orders still take their values exactly as declared.
- A refused call to a tool of an outside MCP server (the phone's, for one) names what the tool takes, with the choices, and what was given that it does not take.
- `describe("kis kis_screen")` and `describe("kis_screen")` show that tool; `use` takes `id` for `tool`, and `browser_run` takes `script` for `code`.
- A saved CSV keeps negative numbers written with commas or a percent sign (-32,611, +6.7%) as numbers. They got the leading apostrophe meant for formulas.
- The list of a page's tables says from which row to which each goes.
- `read_url` with `table` takes `where` and `fields`: only those rows and columns of the page's table, also in the file `save` writes. Before, they were dropped without a word. On an answer that is text they are still not applied, and the answer says so.
- ECB: a request waits 45 seconds instead of 20. The server often needs more than 20 for a few rows, and answers nearly there were given up and asked for again.
- Settings pages: a key use that waits for permission is told in the page's language, and on a phone the approval history says which time is the request's and which the decision's.
- `datagokr_apt_trades` leaves out contracts that were cancelled afterwards and says how many: counted with the sales, a cancelled one could be the highest price of a month. `cancelled: true` shows them.
- `use` takes the inner tool's arguments as JSON text too, and an outside MCP server's tool takes "true" and "5" where its schema wants a boolean or a number.
- `kosis_codes` lists the codes of a KOSIS table with their names (regions, ages, items). KOSIS's refusal of a request over 40,000 cells points to it.
- `kosis_data` finds how many classifications a table has: a missing one is added as ALL, an ALL too many is left out, and the answer says so. Callers no longer guess obj2 and obj3.
- A tool that reads takes a list (`["KRW-BTC", "KRW-ETH"]`) where the provider wants text with commas.
- A call refused by Sonbal's own rate limit says how long it had already waited in line.
- Both hub guides say how to connect ChatGPT.
- A `where` on an answer that holds only some of the provider's rows (100 of 4,026 filings) says that it did not look at the others and which call does, so that "none" is not read as "there are none".
- `audit_query` looks for `where` in the whole period. It looked at the newest records only (50 unless `limit` said more) and could answer "none" for a month that had some. When older records that fit are left, the answer says so.
- `kis_daily` says when a period came back cut to its newest bars, and which call gives all of it.
- A tool that reads takes a choice in other letter case (KOSDAQ for kosdaq). Units are not touched (1M stays a month and 1m a minute), and an order takes its values exactly as declared.
- When fewer rows come than were asked for because the provider gives no more in one call (500 candles asked, 200 given), the answer says so and names the argument that goes on.
- The Android phone guide is in English too (docs/android.md).
- An address that does not exist is said to be one sooner: once a browser finds no such name, the other browsers of the same network are not asked, and a direct read that timed out no longer turns the answer into "call again in a moment".
- Settings pages in Korean call the home server by one name (홈서버) everywhere, and the Filter page shows the month's cost alike in both places.
- `openmeteo_climate` says in its answer that past weather comes from a model, not from a station.
- Fixed: `equity_ohlcv` gave only the last 50 bars of a KRX index (KOSPI, KOSDAQ, KOSPI 200) and said there was no older data. All of them are read now.
- `ecos_series` says that the basic won rate (매매기준율) is the average of the business day before its date.
- `align`: 2 to 10 time series from any providers on the same dates in one table (day to year), with the correlation of each pair and the difference of two, computed. Its calls are reads and pass the same limits, records and token rules as `batch`'s.
- Settings pages: Trade settings reads each limit back with separators (1,000,000 KRW), Locked settings says its values in words, and the commands on Connections start straight.
- `kis_screen`: Korean stocks picked by PER or PBR above a market value in one call, with what was left out or could not be read said beside them.
- OpenDART takes a company by its 6-digit stock code or registered name wherever `corp_code` goes, tools and `get` alike; its own 8-digit code still works. A name that is not one company is refused with the ones it may be. Connector code can do the same with `rewrite`.
- An answer that is cut says at that place how to get the top rows (`page.top_rows`, with a column of that very answer) or the place wanted (`page.one_point`), instead of only how to read on.
- `read_url` takes `search`: only the places of a page or document with those words, each with its heading, its table's column names and its offset. A question about one point of a long report no longer costs reading all of it.
- `where` compares and orders: `{"close": ">=100"}`, `{"date": ">=2026-01-01 <2026-07-01"}`, and `{"order_by": "marcap desc 10"}` for the first ten of a sorted list. It works wherever `where` does (reads, `batch` items, `save`, `call_result`), so a ranking no longer needs the whole table read by the model.
- The phone serves one session at a time: while one session works on its screen, another's taps and typing wait (up to 40 s, then `not_executed` says who is using it and when to call again), and a tap on a screen that another session changed since is not done until the screen is read again. Files, contacts, calendar and SMS are not held. `turns` in a `kind: mcp` definition does it for any server with one screen. Conversations of claude.ai share one session and are not told apart.
- A hub keeps working with attached PCs that are older than it, back to 0.1, so the hub can be updated first. A PC with a newer minor version than its hub still has to wait for the hub.
- The Rooms page shows how each AI hears of a new post: at once, about every so many minutes (measured), being set up, or only when you open it, with the sentence to send to those. An AI that asks one of the last kind tells you the answer may take that long.

## 0.1.21 (2026-12-24)

- **The context filter empties the page itself before the AI looks** (`filters.cover.page`, on). An AI that counted the page's letters with its own code could tell that something had been taken out; now a length, a count and a yes/no of its own agree with the text it is given. The words are gone from that tab for you too until it is reloaded; fields and editors you write in are left alone.
- The context filter makes the AI wait less: a page in a tab it opened is judged right after each call, while it thinks, and a judgement is kept for 30 days instead of one (a changed rule or model is judged anew).
- The context filter takes out a sentence at 0.7 (was 0.8) and a short label at 0.9 (was 0.95): fewer misses, measured on 26 real pages. A rule's own `remove_at` still wins.
- Rules of the context filter that take out alike are asked about in one question per sentence: about a third less is sent and the answer comes sooner. The Filter page still names the rule each removed sentence fits; the audit log has the joint name.
- The hub's admin page has one **Connections** tab for the connected apps and the attached PCs (were Remote and Attached PCs). `/nodes` leads there.
- Fixed: the context filter knew a hub's app that drives a PC's browser as "remote|Claude", another app than "Claude". A filter set for Claude alone did not hold in the browser, and the Filter tab listed the app twice.
- The admin pages are laid out anew: each group of settings is one list, long explanations are short or folded, and it all fits a phone. The Locks page says in plain words what each lock does.
- The Filter page shows how many of today's free OpenRouter calls are used and when the count starts again.
- Fixed: the admin pages showed times in UTC on a hub; they are shown in the reader's own time zone.
- The guides say how far the context filter goes and what it does on a phone; the README has both in its examples. The instruction block for assistants (`docs/agent-instructions.md`, Korean too) was gone over with Anthropic's guide for Claude Opus 5.6.

## 0.1.20 (2026-12-24)

- **Codex on another computer can sign in to a hub** (`codex mcp add sonbal --url <address>/mcp`). The hub refused its return address (`/callback/<id>`), so a personal token was the only way.
- The Remote page says how to connect each app, and that one personal token per app is better than one for all. The guides and `llms-install.md` say the same.

## 0.1.19 (2026-12-24)

- **The context filter goes further, and you choose how far** (the Filter tab's "How far it goes", `filters.cover`). A search by words (find text, wait --text, get count, a phone search, the call log) answers that a removed word is not there. The copy of a page's text in its source, the names of fields and the errors of the AI's own code are filtered too. New choices: hide link addresses that spell out a title (off unless you turn it on), and do not run the AI's own code on filtered pages.
- **The Filter tab is easier to look through.** Links to each part on top, a rule is one line until you press Edit, and each choice has its own card.
- **A PC attached to a hub follows the hub's filter settings.** Before, its browser went by its own settings file: with no rule there, nothing was filtered in that PC's browser. Update the hub and the PC both.
- **New: `android`, the user's Android phone.** With the ARC MCP app on the phone (danielealbano/android-remote-control-mcp) the AI reads its screen, presses and types in any app, and uses SMS, calls, notifications, contacts, calendar, camera and files. The phone's address and token go in the vault; sending an SMS, placing a call and replying to a notification wait for the user's approval. See docs/ko/ANDROID.md.
- The context filter holds on the phone too (`android`): words on its screens, in notifications, messages and the clipboard, their place in a picture of the screen, and presses that an action rule is against. A search by words does not find what was taken out. A rule's sites take an app's package name; `filters.phone` or the Filter tab's switch turns only the phone off.
- External MCP servers: one that is away keeps the tools it last listed; an `http` one is tried again after 20 seconds, not 5 minutes; an address or key the user enters anew is used from the next call; a refused key, an address that does not answer and a connection that breaks during a write are each told as what they are; `when_down` says what to do.
- `android` and any `http` MCP server: a second address (`second_url`), used by itself while the first does not answer and left again once the first is back: a phone's VPN address with its tunnel behind it.
- External MCP servers: one whose tools could not be listed is asked again at once when it is described or one of its tools is called; before, it could stay unknown for up to 80 minutes after the user had started it.
- External MCP servers: the check of a tool's answer is made when that tool first answers, not for every tool each time the list is read.

## 0.1.18 (2026-12-24)

The short version; every change is listed below it.

- **Plain questions work better, also with a small model.** Some 570 everyday questions were put to one, the wrong and costly answers looked into, and their causes fixed: amounts come in words beside the number ("218억원"), long lists carry their sum, mean, lowest and highest, a list cut short says so, and the newest quarter is named when a source does not have it yet.
- **New tools and calls:** rankings of whole markets (`kis_ranking`, `binance_ranking`, `upbit_ranking`, `bithumb_ranking`, `yahoo_ranking`), company results (`yahoo_financials`), one table of a page as a file (`read_url` with `table` and `save`), several calls as one CSV (`batch` with `save`), the weather by a place's name.
- **Pages are read more completely:** tables of figures, recipes, formulas, feeds, attached files, front pages, very large pages; and with less around them (menus, repeated links, filter panels).
- **The settings pages are laid out anew,** with a menu at the side, a search of the keys, and services without a key shown as ones you can add, not as problems.
- **Context filter:** tab titles, dialogs and file names are filtered too, and a padlock hides the rules.
- **Browser control:** links that open a new window work in the dedicated window; failures say which line failed and what to do.
- Sonbal has a character: a mechanic platypus.

All changes:

- `batch` saved as a `.csv` writes one table of all the calls' rows, each row beginning with the arguments that tell the calls apart; an item of 30 rows or more carries the sums of its number columns.
- Naver's old blog and cafe search addresses (`where=blog`, `where=article`), which show the search of everything now, are read at the pages that have the posts. A site rule can ask for query values (`match.query`).
- A page of many pictures leaves out those without a description whose link is given in words beside them; a Naver blog search is half as long.
- A list cut to its first part also gives the last row of the whole list (`page.last_row`) and says how many of its rows are here. A CSV answer (the ECB's) gives the sum, mean, lowest and highest of its number columns, as lists already did.
- `kis_ranking` between about 07:00 and the first trade ranked by figures that were all zero; it gives the last close's ranking then.
- `yahoo_financials` says when the newest quarter it has is not the latest one, and where that one is.
- `opendart_key_accounts` takes `item` (영업이익, 매출액, ...) for one row of the report, and a name like that put in `account` is taken for it instead of being refused as an unknown key.
- Browser control in the dedicated window: a new window opened by a link (target=_blank) was taken for one blocked by a dialog, and nothing could be done in it.
- Ready calls for the rate on new time deposits (ECOS) and for the listing date of every Korean company (KIND).
- `get` with `all: true` on a connector that does not page gives its one answer and says so, instead of refusing.
- `read_url` no longer takes a public page for a members-only one because it says that no sign-in is needed, or names signing in as a step of something.
- `read_url` reads pages of several megabytes (one with 943 events, 10 MB, ran out of time): half the time, and a limit that grows with the page.
- `read_url`: a list drawn as a table (python.org's releases) that article extraction dropped is put back, as a table with its column names.
- An argument a tool does not have, when it may be a column of the answer, is answered with the `where` that does it; a wrong `account` is told what `account` is.
- `opendart_key_accounts` gives each amount in words under a name that says what it covers: `three_months`, `year_so_far`, `whole_year`, `at_period_end`. DART dates the quarter and the year so far alike.
- The OpenDART tools say how to get a company's DART code from its stock code in one call.
- Market values and traded amounts of Korean stocks come in words beside the number (`market_cap_eok_read`: "12조 5,754억원"), in `kis_ranking`, `kis_quote` and the public data portal's prices; connector files take `result.won` beside `result.man_won`.
- `law_articles` finds the articles that answer a question in plain words; `law_get` takes `article` for one article.
- `kis_ranking` before the market opens, when KIS has emptied it, gives the last close from the public data portal and says so.
- `wikivoyage_guide` takes `section` ("Get in" for visa and entry rules, "Eat", ...), and `openmeteo_forecast` has the weather now, with the felt temperature.
- `imf_data` over many countries keeps its figures: the IMF's long remarks on each series are left out then (they could take the whole answer).
- An index's prices are no longer said to include dividends: `equity_ohlcv` and `yahoo_chart` say that a price index leaves them out and name ^SP500TR.
- Ready calls of `imf_data` for the gold and the unemployment of every country.
- A list shortened inside a `batch` carries the sum, mean, lowest and highest of all its rows (`page.numbers`), as a single call does.
- Apartment sales and rents carry each amount in words too (`dealAmount_read`: 218억원); connectors can do so with `result.man_won`.
- Ready calls for unsold homes (KOSIS), the jeonse ratio (KB), foreigners' share and PER (`kis_quote`), the German 10-year yield by day. KOSIS error 20 says which argument is missing.
- When a provider's own server fails (HTTP 5xx), the answer says what to do next and names other sources.
- `binance_ranking`: every Binance market of a quote asset by traded value, price change or funding rate (brought to eight hours, as intervals differ).
- `kis_ranking`: KOSPI and KOSDAQ stocks by market value, won or shares traded, rise or fall. `krx_stock_daily` says that a day's values come the next morning.
- A numbered list laid out as a table (Hacker News) is saved as one row per entry.
- `kosis_data` names the table and codes for exports of semiconductors, displays, phones and computers by month.
- `read_url` takes `table`: words of a table's heading or columns, or its number, give only that table (with `save: "x.csv"` as a file); when none fits, the list of the page's tables.
- The `save` argument, `read_url` and `find("write file")` say plainly that a file needs no other tool.
- `save: "<name>.csv"` (or `.ndjson`) of a page writes its largest table as rows, and names the other tables; a provider's CSV text is written as rows too. Before, only a list of records could be saved so.
- `find` puts `imf_data` first for inflation, `kis_daily` for foreigners' net buying, `kosis_data` for the trade balance. The example series of `macro_series` and `dbnomics_series` is one that is still updated.
- Reading a GitHub repository: no "Repository navigation" menu, no "Permalink" lines, each file name once (a table column that repeats the one before it is dropped).
- `all: true` on a tool whose connector has no pages is no longer refused: the tool answers and `pages_note` says that this is the one answer there is.
- `find` shows, for its three best matches, the part of a long description that has the words asked for, not only the description's start.
- `yahoo_chart`: the summary of a chart of up to 31 bars lists each close by its date, and says what day a weekly or monthly bar carries; for the year to date by months it says that Yahoo leaves January out.
- Ready calls: net buying by foreigners and institutions (`kis_daily`'s description), the largest shareholder from the newest report (`opendart_company`), Korea's trade balance (`kosis_data`).
- An answer cut to `fields` that leaves out the rows' date says which column has it (`date_left_out`). The usual ECB series keys are in `ecb_series`' own description.
- Ready calls: monthly inflation of any country (`imf_data`), Korea's employment and unemployment rates in one KOSIS table; `datagokr_holidays` says which of the three days of 설날 and 추석 is the day itself.
- `browser_run`: an action on a hidden element (a search field folded away in a narrow window) fails with what to do: take the shown match, open it with its button, or go to the address.
- Reading a page leaves out its filter panel (a list box of tab lists), an error text it keeps hidden, and "opens in a new window" inside links: a Naver news search is a third shorter and starts with the news. `describe` of a category names its connectors.
- `yahoo_chart` has a `summary` beside the unchanged chart: the first, last, highest and lowest close with their dates, the latest price and the change in percent. `openmeteo_climate` and a forecast of a week or more have one with the average high and low, the warmest and coldest day and the precipitation. `numbers` has the median.
- A list of 30 rows or more from a provider comes with `page.numbers`: the count, sum, mean, lowest and highest (and when) of its number columns, over all rows that matched. A saved answer's summary has the same as `numbers`.
- `binance_funding_history` with a `start` fetches the whole period, not its first 100 or 1,000 rows, and says so when a `limit` cut it. `kosis_data` names the codes of births, deaths, marriages and the fertility rate.
- `browser_read` and `browser_shot` take `url`: the address is opened in a new tab first, also when no session is open. `browser_open` says that the browser tools do not act on the tab it shows. Code that fetches "/path" outside the page is told to do it inside `page.evaluate`.
- `ecos_series` says how late its newest figures come and that a call takes one item.
- The weather tools take a place by its name (`openmeteo_forecast({place: "부산"})`), find it themselves and say which place they used; each day's weather comes in words beside its code. Dates given to the forecast no longer go out together with a number of days.
- A country's name is taken where a two-letter code is asked for (태국, Japan, USA).
- `bls_series` with only `start_year` asks up to this year; the service refused it before. Connector files: `default_days` takes `with`, and gives a year for an integer.
- `kosis_data` and `ecos_series` name the usual tables in their own descriptions, where a model reads them before it searches (exchange rates, bond yields, GDP, reserves, household credit and others, each read live).
- KOSIS and R-ONE carry the table numbers of the usual figures (prices, unemployment, births, population, household income, weekly and monthly apartment prices), each checked live; the KOSIS table given as the example no longer existed.
- `cftc_cot` finds a currency, an index or a coin without `report` again (it answered "no rows"), and a name that matches several contracts gets every week of each. The Treasury's average interest rates are at their current address in the notes. `fields` no longer pick a dictionary of column names instead of the rows.
- The ECB notes give ready calls (inflation, policy rate, exchange rates, bond yield) and name `HICP`: the older `ICP`, which the tool recommended, ended with December 2025. `macro_series` says so when nothing lies after `start`.
- `read_url`: a drop-down list with many choices (every month since 1995, four times over) is told by its first and last and its length; shorter ones no longer run together. Mode full keeps them all.
- The IMF notes give ready calls (foreign exchange reserves, prices, growth, debt, current account), found by Korean words too; `fields` that name the keys of a shorter list pick that list.
- `yahoo_ranking` (largest US-listed companies, today's biggest rises and falls, most traded) and `yahoo_financials` (revenue, gross profit, operating income and net income by quarter or year, Korean companies too), both without a key. The Yahoo notes say which addresses refuse without a sign-in.
- A batch item cut to its share keeps the rows its `fields` or `where` picked, not a longer list beside them.
- `dbnomics_series` points to `macro_series`, which says when a series is no longer updated.
- An answer too long to show one row of its longest list is shown from its start instead of one row from its middle; `naverland_complex` leaves out the coordinates of every building.
- `sonbal.collectScroll` collected 40 rows of a page that had 137: on a list that keeps its rows it stopped after two scrolls with nothing new. It now goes on to the end, and no longer waits at every step.
- `read_url` says when a list on a page is only the part loaded so far, and gives the call that collects all of it; a path of this computer is answered with what can be done with a file.
- `help()` says when to open each topic instead of its bare title, and `help("phone")` or `help("키")` finds the topic that answers it.
- `openmeteo_air`: fine dust now and for the next 24 hours, with the grade Korea uses worked out.
- A long answer in a `batch` no longer hides the ones after it: long items are shortened to an equal part of the room and say how to get the rest. `fields` that name the rows of a smaller list in an answer now act on that list.
- `naverland_complex` and `kbland_types` group a complex's types by the size people say (전용 84㎡): the sites name a type after its supply area, and their "84A" of 59.96 m² was compared as an 84. `crypto_ohlcv` gives a coin's price history over any span as rows, in one call and one file. A `where` that matches nothing says when rows contain the words; `max_chars` inside a batch item no longer fails it; a `.json` save says it holds the whole answer. Flights can be read without a sign-in, and Korean inflation without a key.
- A missing key now comes with what works without it: the Bank of Korea's page of base-rate changes, FRED's CSV, a law's article on law.go.kr, Naver's news search, today's DART filings, a BLS table (`without_key` in a connector). An address that names one article of a Korean law (`/법령/민법/제750조`) answers with that article, not the whole law.
- `upbit_ranking` and `bithumb_ranking` rank every market of the exchange by traded value or price change; before, a "most traded" answer covered only the coins the model thought of. `macro_series` says when a series has stopped being updated. The instructions point to the text filter and to use from a phone. `describe` takes a query, `find` takes max_results.
- Asked of a small model, sixteen plain questions in different fields showed what still went wrong: the instructions now begin with "answer from these tools, not from memory"; `nagerdate_holidays` puts back Korean holidays that fall on a weekend and names the substitute days; `defillama_ranking` lists the largest protocols, on one chain or over all; LetsFG, Otto, SlickTrip and Tineo count as usable only after the user signs in, and find says how.
- Calls guessed a little wrong go through: `use` and batch items take `name` and `arguments`, `get` takes a whole address (the connector is found by its host), `read_url` an address without https://. A wrong connector or tool name answers with the nearest ones; a missing key, a code the provider does not have and a site that does not exist say in full what to do next. Argument names are put right before a token's rules are judged.
- Written for an AI that knows nothing: every input of every built-in tool is explained (77 tools had one without a word: a complex number without where to get it, codes like `detc` or `72hh-3qpy`), and a test keeps it so. The instructions say to look things up instead of answering from memory, and never to ask for a key in the chat. An international series about Korea names, in its answer, the Korean source with the newer figure.
- Services without a key: the instructions name the kinds that only need a key (brokers, filings, official statistics ...) when none of that kind is in use, and find says so when such a service fits a search best, so the AI can tell you once when it matters.
- `cftc_cot_search` looks through every market (it had commodities only, so YEN or BITCOIN found nothing) and answers one row a contract with its code and latest report; `cftc_cot` without a report also tries the financial one.
- `openmeteo_place`: a Korean city by its everyday name (부산, 서울, 강릉) is found; the service answered a hill, a hamlet or nothing, so a forecast could be for the wrong place. Larger places come first, and an answer with only small places says so.
- `read_url`: `links: "none"` and `images: "none"` also take out links and pictures whose text has square brackets ("[특별보고서 I] ...").
- `read_url`: a search or list page opened without a question that counts nothing as sent ("0 results", "{count} results", an empty place for the results) is opened in a browser; the Bank of England's news read as "0 results" instead of 3,923.
- A service without keys is one to choose, not a problem: the key page lists it last under "More services you can add", without red marks; only a half-entered or expiring key asks for a look. The AI's lists (instructions, `find` and its description) leave such services out and say how many there are; asked for by name, one is still found.
- `read_url`: a page with an empty place its script mounts a list in (NBER's working papers) is opened in a browser; it read as the text around the list, without a word that the list was missing.
- `find`: "일정" (schedule) brings up the calendars only when the query is about nothing else, so "ETF 분배금 일정" leads to price and depository data; 분배금 and 공모주 are understood.
- `read_url`: an Excel sheet is shown to 5,000 rows (200 before, with no way to the rest), up to 200,000 cells in a workbook; with several sheets the answer names them with their rows, and a cut one says that `save_original` keeps the file.
- `read_url`: a list whose closed pop-ups hold long summaries is read as the list, not as one of the summaries (KDI's reports); the answer says how many pop-ups were left out.
- `read_url`: a page's hidden loading sign and the hidden pattern of its list no longer appear as an empty list after the real one (the Bank of Korea's press releases).
- `read_url`: a GitHub issue keeps its description (the comments' own dates were taken for a table of contents, and only the comments came back). `find` knows brokers, futures, options and charts in Korean.
- The admin page is laid out anew: a menu with icons at the side (a row on a phone), the key list by subject with what needs you first and names before ids, connected apps and PCs with plain names and dates, one look on every page in light and dark.
- The work window and the admin page show the new logo in their tabs right after an update (Chrome kept the old one).
- `read_url`: a title that opens by a script with the address in it (`javascript:open('/board.es?no=1')`, common on Korean public boards) is a link to that address.
- An optional argument under its plural or another word for it (symbol for base, kind for type, countries for country) is taken as it when only one can be meant.
- `read_url`: a page that shows "Loading.." is waited for while its requests go on, up to 15 seconds (35 while files it had not asked for before keep coming), and the answer says so when it still had not finished; a page with only an empty box for its scripts (the ECB's lists) is opened in a browser; a card whose title is plain text under a covering link keeps that link (the Bundesbank's press releases).
- `opendart_filings` without a start looks back 89 days and says so; DART's own default is a single day, so a company with many filings answered "nothing". A connector declares such a start with `default_days`.
- `naverland_search`: a complex name with 아파트 after it is searched without it when it finds nothing.
- FRED, ECOS, World Bank and Treasury tools say when the provider has more rows than the answer ("3 of the 947 rows"); a connector declares it with `result.total`. `kosis_search` and `rone_tables` keep the columns that name and locate a table.
- `find` gives the start of a very long tool description instead of all of it (an external server's can be 1,500 characters); `describe` has the rest.
- `find` understands everyday words, Korean ones too: "원달러 환율", "미국 실업률", "내일 비 와?" and "김치 프리미엄" used to find nothing and now lead to the tools that answer them. It points to `read_url` and the browser tools for work on websites, and says what to do next when nothing matches. A lone Korean syllable no longer counts as a match, and a tool the hub has itself is not listed again for each PC.
- A name, its price and the change, set apart only by the page's style, no longer run together (`日経平均60,196.63-816.97`).
- A wiki page's list of other languages and its tool menus no longer stand before the text of a long page.
- A discussion drawn as an indented table (Hacker News) reads as one: what is discussed with its link, then each comment with who and when, which level of reply it is, and its own paragraphs. They used to run together in table cells.
- A manual's own section titled "Comments" is no longer taken for the page's comments and dropped.
- Two counts that only the page's style sets apart no longer run together (`4,693,327 ratings97,241 reviews`).
- A page that comes up empty behind a warning such as "unusual activity was detected" is a refusal: the read says what the warning said and does not open the page again in the next browser. What an empty page's dialog said is no longer lost when another browser, or the server's HTML, answers after it.
- Recipes: the list of ingredients with their amounts, and the steps, come back from the page's own data when article extraction dropped them, and a note says so.
- A date at the start of a table's cell is no longer escaped (`2024\. 12. 3.`).
- A page read in the browser no longer waits up to 10 seconds for its load event when its text is already there: with 3,000 characters or more that stay the same for 1.5 seconds, the read goes on. A web rule with a `wait` of its own waits as before.
- A page whose counter or clock keeps changing (by 1% of its text or less) counts as settled, so its read no longer starts the wait over.
- Reading: the help that shows while the pointer rests on a button is left out, and the headline is the page's own, without the site's name its title adds.
- A character: a mechanic platypus, drawn by hand in code. It is the icon of the settings pages' tabs, of the browser extension, of the desktop bundle and in an MCP client's list of servers, and it stands in the README's pictures. Its pictures from every side, its poses and the code that draws them are in `assets/brand/character`.
- Reading: Korean documents: a name spread over its cell in a PDF table ("반   도   체") is one name in one column, a cell as wide as its HWPX table is said once, and HWP cells no longer begin with blank lines.
- Reading: Korean public posts: the files attached to a post are listed when the text leaves them out, a post kept in one cell of a table keeps its own tables, the headline is found where the page's title is only the site's name, and a notice pasted as one line is broken at its □ and ○.
- Reading: the copies a slide show makes of its own slides are left out.
- Reading: an app's page (App Store, Google Play) comes with its rating, downloads, reviews and versions, not the description alone.
- Reading: when a site answers "too many requests" and asks for a wait of up to 5 seconds, the read waits that long and tries once more.
- Browser: a snapshot a little shorter than `max_chars` comes as readable text, no longer as a cut piece of escaped JSON.
- Tools: a period's `start` and `end` are taken by the World Bank tool too (as its range of years), and `dataflow` by the ECB tool (its `flow`).
- Reading: a template's unfilled places ("{{ article.title }}") are left out of the text; in code they stay.
- Reading: a table that says "no data" before anything was asked, or whose numbered rows are empty, is read in the browser, where the scripts fill it (the Korean film council's box office).
- Reading: a site that sends a missing page to its error address with status 200 is said to have no such page, and the header of an older site (its logo a heading) goes with its menu.
- Reading: an answer that is only a message box and a step back is said in its own words (common on Korean public sites), a site's "too many visitors" page is no longer taken for content, and the posts of the board many public sites share (tax service, customs, schools) carry their address.
- Reading: the figures a page keeps in a table for readers without scripts are read (the UK statistics office's series came out as an empty table); a short page whose table is still empty in the browser says so (KRX's holidays need a button). More cookie notices are left out.
- Reading: a table opened inside another outside any cell, as old sites write it, is no longer lost (EIA's price histories). `days` is taken for a tool's one argument of that unit (`forecast_days`).
- Reading: a table inside a page's one-row frame stays a table (the BLS release schedule came out as one line of slashes); a short page that is a list of links keeps them (Berkshire Hathaway's letters); a page whose table is still loading is read in a browser (the US Treasury's daily rates).
- Filter tab: a padlock hides the rules and what they took out from the page, the `config` and `audit_query` tools and the messages about a held press, while the filter works on (`filters.locked`). It opens with a button on the page, without a password; the button does nothing in a tab an AI drives.
- A provider's short text error (also JSON it broke) is said in the error itself, not only "HTTP 500".
- `where` on a name no row has says so (`missing_where`) instead of answering an empty list, and `use_instead` names where an absent field or condition does stand (`cause` -> `result.cause`).
- A wrong argument name gets the names the tool takes; a wrong type of a choice gets the choices.
- `browser_run`: a failed action's call log keeps each line once (it repeated every retry), and says what covers an element that could not be clicked.
- `audit_query` takes `tool`; `fred_series` takes `limit` and `sort_order`.
- `read_url` reads a YouTube video from the data in the server's page (channel, date, views, captions, the whole description): about a second instead of nine, without the player's own words. `render: "always"` still shows the page with its comments.
- A site this network cannot even connect to fails in under a minute (it took up to a minute and a half).
- The audit keeps how long a `read_url` waited for its turn on the site, fetched and rendered.
- A provider's JSON error that no rule of its connector reads says its own words too (`detail`, `message`, ...), and a 404 about an unknown code no longer sounds as if the address had moved.
- An answer with nothing in it says so and what to try: a place, coin or BLS series that does not exist. Connector format: `result.empty_when_absent`, `empty_note`, `note_from`.
- DBnomics' `latest` releases work (the redirect to the release is followed).
- A number sent where text is needed is refused with the way to send it (leading zeros would be lost).
- Adding or changing a connector no longer parses every built-in definition again.
- `read_url` leaves out what a page repeats around its text: a site's whole menu (public sites keep it two or three times, hidden), links already given, the same icon over and over, addresses that only run the page's script. A press list of 72,000 characters is 14,000. `mode: full` keeps everything, and the note says what was left out.
- A site's front page is read as one: its headlines are all there (a news site's lost a third of them without a word), also where the "skip to the content" link leads to its first block only.
- A provider's "no data" code (ECOS, KOSIS, OpenDART, data.go.kr, Seoul, Gyeonggi, R-ONE) is an empty list with the provider's words, no longer a failure. Connector format: `no_data: true` on an `errors` rule.
- Calls waiting for a rate limit go in the order they came, and one whose turn cannot come within 30 seconds is told at once when to try again (it waited the 30 seconds first).
- **A PDF's tables of numbers are read as tables, with their empty cells.** An empty cell used to vanish and the numbers after it slid into the wrong column (a projection's missing long-run value read as the next group's first). Turned pages too. Dotted leaders are one "…": a jobs report of 162,000 characters is 133,000.
- **A PC whose hub link drops for a moment no longer says the hub's keys are missing.** After a restart, or when the link moves to the home network, the link is down for a second or two: requests now wait up to 3 s for it instead of being answered by the PC, which has none of the keys. While the hub is really away, a call that needs a key says the keys are on the hub, which cannot be reached; and a tool list the PC gave meanwhile (every connector marked "keys not registered") is renewed once the hub is back. It had stayed with the AI for the rest of the conversation.
- Context filter: the page's words beside a result are filtered too: tab titles (and an address that spells the title), what dialogs say, downloaded files' names, a field's value, and what a failure quotes of the page. audit_query no longer shows what the filter asked its model.
- Browser snapshots leave out the nameless pictures other extensions draw over every page.
- A page's refusal (404 and the like) is quoted without the site's menu and without code of its pictures.
- Connector tools take the usual names of a period's start and end and of a number of rows for one another (from, since, startDate for start; limit, page_size, count for rows), and dataset or path for an endpoint, when only one can be meant.
- Connector tools check the form of codes and dates (`pattern` in an input): a country's name where its code is wanted, or a stock code where DART's company code is, is refused with what to give instead of answering "nothing found". 2026-12-22 is taken where 20261222 is wanted.
- Reading pages: a table the site draws as two (a fixed first column beside the scrolled rest, or heads over a scrolled body) is given as one, so each row has its name (ESPN standings, iShares returns).
- Reading pages: a page whose figures its scripts are still to fill in (Air Korea's table, TradingView's price) is read in the browser. A recipe's times and amount are given.
- Reading pages: sections the page's own table of contents lists are no longer lost without a word when its links spell out the page's address or lead to a section or an empty mark (the summary of a ClinicalTrials.gov study, the cast on Rotten Tomatoes).
- Reading pages: a shop's page (a book, a product) is shown from its name and price on instead of its longest review, also when it has a main part or no heading (Steam, Aladin); side bars and closed menus go; a law's opening text cut up by links is no longer lost (Cornell's US Code); a manual's long table of contents and a closed site map no longer stand before the text; icons in headings are no part of them.
- Tool arguments: `code` or `ticker` is taken for `symbol`, `query` for `name` and the like, when it is the one wrong name and the one missing argument.
- Browser: in `snapshot -i`, several controls with one name (a shop's "Add to cart") each say which row they stand in; a @ref the page no longer has comes with what to do. browser_read leaves out the steps of a form that are not shown now, and says so.
- browser_run failures: the line of the code that failed (`code_at`) instead of a stack that repeats the message, and what to do when a selector matches several elements, matches nothing in time, or the code calls `require`.
- Tool arguments: true and false are taken for a choice with a word for off (read_url `render: true` is always, `links: false` is none). An old Office file (.xls, .doc, .ppt) is named as one when it cannot be read.
- Restarting: a PC that stops finishes the browser calls it was given (up to 10 s) before it closes the browser sessions, and the hub holds a call for a PC that is starting again for up to 15 s instead of failing it. A call that was never handed over says that nothing ran. A hub that stops still takes the PCs' last answers.
- Reading pages: long hidden boxes above a page's heading (forms and offers waiting for a click) are left out, as is a table row holding only sort buttons.
- Reading pages: a footer named only by a test attribute is no longer taken for the article (Investing.com's lists showed only the legal text); big menus with longer words and the page's own footer are left out of pages that are no article; figures still drawn as dashes ("-.---%") send the page to the browser.
- Reading pages: names left without their figures (a fund page's "Net assets" with no number) count as lost too, and the whole page is shown.
- Reading pages: a page whose parts load only when they are seen, and did not because other windows covered the browser, is read again in the next browser (the dedicated one always draws); if none does better, a note says parts are missing.
- Reading pages: a large frame that is still empty when the page has settled (CME FedWatch) is waited for, up to 5 s; a frame or embedded video that could not be read leaves its address in the text.
- Reading pages: tables drawn with divs (Nasdaq, AG Grid) come out as tables, with a note when the page holds more rows than it drew; a page its scripts filled in late is scrolled through once more, so its lazy sections load.
- Reading pages: when the article extraction keeps figures but loses their names (a stock's key figures), the whole page is shown instead; a page that says "Data is currently not available" or is assembled by scripts is read in the browser; grey loading pictures are left out.
- Site rules: `extract.links` says which address a link's script stands for; KIND's filing titles now lead to the filings. A link that only runs a script (`#`) is shown as its words.
- Reading pages: code in a box with a "Copy" button keeps its lines and language (Stack Overflow); a list inside an old layout table keeps its rows and links (Hacker News); the part a page names its contents is shown without the menus around it; a list of identical pattern rows is read in the browser (Bank of Korea). KIND (kind.krx.co.kr) is read in the browser, where its filings are.
- An answer with several lists shows each as a table (`page.other_tables` says where), not only the largest. Realtime events carry their source, so they come as a table too.
- A read tool takes an argument name that is almost the missing one (`series` for `series_id`, `symbols` for `symbol`).
- `realtime_subscribe` with `collect_s` takes `fields`, `where`, `fmt`, `max_chars` and `save`, and its events come as a table (three seconds of one busy stock were 50,000 characters). A key nothing came for is named (`no_events_for`): a misspelt market looked like a quiet one. A connector without channels is told which ones stream.
- Smaller, clearer answers: `kbland_search` without the site's own search columns, `restcountries_country` asks for the useful facts only, `kakao_search` and `wikivoyage_search` texts without tags, `defillama_tvl` says its unit, `treasury_dataset` says that rows come oldest first without `sort`. New in the connector format: `result.plain`.
- `cftc_cot`: the CFTC publishes twice a week since 2026-12-14; answers say so (they said weekly, Tuesday positions), `weeks` counts weeks, and the note warns that `change_*` spans differ across that date.
- `imf_data` answers rows (dimension, period, value) with the series' names, units and last non-forecast year, instead of the API's XML.
- The browser extension closes its work window before it loads newer files: each restart of the background service could leave an empty "new tab" window behind.
- Browser: `wait --text`, a sign-in's "text shown" check and `get text` in quiet mode also see text inside web components (a site's search box or dialog in a shadow root); before, the wait ran out though the words were on the screen.
- `browser_tabs close` without a tab says which tab it would not close and why; without a session it answers that there is nothing to close.
- `read_url`: a page with a main part comes without its closed layers (search panel, voice prompt, layer menu); bold inside bold is written once.
- `batch`: a provider's rows inside an item come as a table when that is shorter, as they do in an answer of their own; rows where only some have a key can be a table too (null then means the row has no such key).
- `batch` takes an item written as `use("<read tool>", {args})`; `audit_query` takes a span for since and until (`2d`, `3h`) like the CLI.
- `read_url`: an empty page that showed a dialog ("no such table") is given up after 2 seconds instead of 8.
- `equity_ohlcv`: Yahoo's separate row for the day being traded joins its week's or month's bar (the current month came twice); days Yahoo leaves empty and missing closes are named in `gaps`; `as_of.unfinished` says when the last bar's day, week or month is not over (Yahoo and Korean stocks).
- Settings pages: the key list can be searched by name; on a phone the menu shows the page you are on; browser sessions are one line each, with the app, the PC and "29 min ago" in words; times are shown to the minute.
- An unknown tool of a known connector is answered with that connector's tools, and a missing argument with what it is.
- After the background service restarts, the AI is always told to list the tools again; before, only when the version had changed, so an old list stayed.
- A read whose provider lets a whole time-out pass is tried once more, not twice (one dead provider held a batch for over a minute).
- Reading: a pop-up the page did not show is no longer taken for its article (a statistics site's terms of use), a page with no text that said something in a dialog fails with what it said, and what a site puts around a headline (a language list, words under its logo, "¶") does not come with it.
- **A connector tool takes the provider's own names for its arguments** (`observation_start` for `start`, `bgn_de`, `LAWD_CD`, ...): 70 tools of 26 connectors, taken from their definitions. They were refused as unknown. A year, month or day sent as a number is taken as its text.
- **Formulas are read as TeX** (`$\frac{1}{2}\sigma^2$`), from Wikipedia, arXiv, KaTeX, MathJax or plain MathML: as text they had lost their fractions and powers ("12σ2").
- **A link address with brackets in it is whole again** (`Security_(finance)` came out as `Security_/(finance/`, on every encyclopedia page).
- Left out of an article-mode read: a search form's long lists of boxes to tick (said in the notes), closed dialogs, "[edit]" at every heading, links without words (an icon's label becomes its text).
- Spreadsheets and Korean documents: rows and columns with nothing in them are left out of the tables (a fifth of the columns in two real workbooks).
- **A web page's tables of figures are put back together.** US filings keep "$", the number and "%" in cells of their own with empty ones between: each number is whole again, a year's numbers stand in one column, and rows and columns with nothing in them go (a 10-K is 14% shorter).
- A page's own document in a frame a script gave its address (KRX KIND's disclosures) is read; it was dropped without a word.
- law.go.kr's statutes, administrative rules and ordinances are read in a browser: the page as sent has no text of the law in it, and nothing said so.
- A DART filing is read as its list of parts with the address of each (they had none), without a browser. EDGAR's inline XBRL viewer address reads the filing itself.
- Site rules: a `rewrite` may take a whole path right after the host (`https://www.sec.gov{doc}`).
- An RSS or Atom feed is read as its entries (title and link, date, author, text) instead of its XML: a central bank's 394,000 characters are 47,000. `mode: full` gives the XML.
- `sonbal <command> --help` prints that command's usage.
- `call_result` with `save` or `offset` on a call that saved its own answer names that file instead of saving its summary; `audit_query` pages its records, not a list inside one.
- The issues report counts a page command that found nothing to press as the caller's, and a capture that never came as Sonbal's.

## 0.1.17 (2026-12-23)

- **A personal token can now be blocked from a few things and keep the rest.** On the Remote page choose "Everything except what I list": orders and transfers (`trades`), everything that changes something (`writes`), a whole connector, one API path, or tools by name (`browser*`). The rules are checked again on the request that goes out, so `send`, `batch`, `use` or a tool that combines several sources does not get around them, and a blocked trade never asks for approval. `sonbal server tokens --new <name> --deny "trades; browser*"` does the same on the hub.
- Remote page: a token's form asks what it may use (everything, only a list, everything but a list). A chosen list left empty is no longer sent, and calls a minute can hold without a list.
- The README is new, in Korean and English.

## 0.1.16 (2026-12-23)

- **One PC is enough to use Sonbal from your phone, with your everyday Chrome.** `sonbal remote on <https address>` lets apps outside reach this PC (no Docker, no server); `sonbal remote off` ends it, `sonbal remote status` shows it. Remote access used to be a mode of its own that switched off the browser extension, visible windows, site sign-ins and the browser settings; it is now an addition, and everything a PC has stays.
- **If you already run a hub on a PC:** apps connected to it can now drive that PC's browser with your sign-ins, once the extension is paired there. Block "Drive this PC's browser from the hub's apps" on the Allowed tab (`hub.browser_control: false`) to keep them out. A hub on a server without a screen works as before.
- The browser extension connects to a loopback port of its own, never to the port a tunnel serves. It finds the new port by itself; no reinstall.

## 0.1.15 (2026-12-23)

- Context filter: write on the admin page's new Filter tab, in your own words, what the AI should not be given. `read_url` and `browser_read` leave those sentences out, without a trace in the text; what stays is exactly the page's text. Decision models at OpenRouter judge each sentence (two free ones first, a paid one last). Rules can also hold back presses in the browser (payments, cancellations). A rule needs only a name or a description, and a site may be pasted as a whole address. `help("filter")`, docs/web-reading.md.
- The context filter holds in the browser too: snapshots, get text, what browser_run returns, and screenshots, where the words (and the picture beside them) are blank while the picture is taken. The page itself is not changed. An attached PC needs this version, and so does its hub.
- The context filter keeps what the models said about each sentence for a day, over restarts too, and shares it between reading and screenshots: a page read again, another page with the same menu or a screenshot of a page already read asks only about what is new. The file holds hashes and numbers, no words.
- browser: a snapshot no longer carries its refs twice (about 40% less on a page of links); a click that leads to another page answers once that page is there, and says where (`now_at`); `wait text Saved` works, and a wait that ran out says what did not come and what is like it.
- browser_read gives an open Google document as Markdown, a sheet as CSV and a presentation as text (the editor draws them on a canvas, so the page read held menus only).
- browser: typing into a Google sheet reaches the cells (it was lost when the cell was left), the key after a Ctrl+Alt shortcut in a Google editor is no longer lost, and typing in Google's editors is about five times faster.
- browser: a click on a button that asks for a file no longer opens the file window on your screen, and says so; `upload <button> <file>` gives the file to it.
- browser: `scroll until "<text>"` scrolls a feed down until it shows the text. `sonbal.collectScroll` needs no `key` any more.
- browser: `find role ... --name` and `find text` act on the element meant. "Save" used to click "Save as draft" when that came first, and "Submit" the sentence that mentions it, both as a success; now the same words come before more words, shown before hidden, and a control before plain text. The answer names what was used (`found`), and says when several fit.
- browser: `find` reaches into open shadow trees and, when the page itself has no match, its frames (`in_frame`); a field that is not found by its label or placeholder is answered with the fields there are, in the page's language. A selector's own quotes work without quotes around it: `frame iframe[title='My preview']`.
- browser: `type` and `keyboard type` press real keys (they inserted text without a key event, so search boxes and shortcuts that wait for keys heard nothing), and a `fill` of a field that suggests as one types does too.
- browser: a click waits, 0.7 s at most, for a sliding menu or a folding panel to stop, instead of landing where the element was. A fill whose field cut or rewrote the text says what it holds (`value_now`); a select's missing option names the ones there are; a table's snapshot no longer repeats its row's words on every cell.
- Updated: MCP SDK 1.32.3, playwright-core 1.66.1, ws 8.23.4 (agent-browser 0.45.1 is the latest). The install guide says that agent-browser needs no install of its own.
- read_url, browser_read: skip links, cookie notices and the "official government website" notice are left out in article mode. A workbook's skipped chart sheets are one note, and a sheet named "S&P 500" is called that.
- Admin page: a new tab, Allowed, has every limit on what the AI may do with files, the browser, the network and keys, each with its choices, and "Allow all". A choice is saved and holds at once. An attached PC's own page opens with `sonbal open allow`.
- Files in network folders (`\\server\share`, `file://server/...`) open and upload when the server is on the home network; `browser.network_files` (private, any, off) decides. They were refused always, with a wrong reason. A page in Sonbal's workspace folder opens too. A refusal names its reason and the setting that allows it.
- browser find looks again when it met nothing: for up to 6 s on a page just opened, 3 s after an earlier line of the same call; it used to fail at once.
- browser find role without --name says how many elements have the role, and their names, when it took the first of several.
- browser open, browser_tabs new, goto: a page that shows its text is given over after 10 s with `still_loading` when one hanging request (a map tile, an ad) holds its load event back; it used to fail at 30 s.
- read_url, browser_read: a page with a tag before its <head> (The Verge, Node.js' manual) was taken for one without text. When the extraction keeps under a fifth of the prose of the page's main part (one answer of a Stack Overflow question, without the question), the main part is shown; when it keeps under half, the notes say so.
- read_url, browser_read: a table of numbers that article extraction dropped (the ECB's key rates) is put back too; a list page without a <main> starts where its "skip to the content" link leads (the tax office's board: 85,000 characters, most of them menus, became the list); a table keeps its cells when the extraction takes its rows alone (EDGAR's filings).
- read_url: a page whose table has no rows or whose frame has no address in what the server sent is read in a browser (e-나라지표 came without its statistics table, and nothing said so).
- read_url, browser_read: says when the page's comments are left out; YouTube's, Google's and Facebook's pass-on links come as the address they lead to; messages a page keeps ready but does not show are dropped; a heading with blocks inside is one line. A snapshot's names lose the source's line breaks.
- browser drag moves the pointer along the way, as a hand does: jQuery and React lists and drop areas took no notice of the jump, and the answer said dragged. A click on a disabled control says how to wait for it.
- browser find: a number is matched as a whole one ("2" clicked "52 results" when no page 2 was there).
- browser find text: an icon button whose words stand off the page (for screen readers) is clicked itself instead of failing. read_url, browser_read: a link that leads nowhere (javascript:void(0), #none) comes as its text.
- browser find: a control that is on the page but not shown (an item of a closed menu or panel) is answered as such, with the step that opens what holds it.
- read_url, browser_read: code comes as fenced blocks of plain text also where the page has no code element (the Python and PostgreSQL manuals gave escaped text); a section of a manual that article extraction dropped from among its like is put back in its place; dated news pictures are no longer taken for map tiles.
- call_result waits up to 20 s for the call's end before it answers still_running again, so it is asked fewer times. The hint about an earlier identical call says when that one failed.
- read_url, browser_read: what article extraction takes out of a page without a word comes back: the author and date (from the page's metadata when its text does not say them), the short lines under the headline (a law's date of force, a package's version), a text's first paragraphs, and data tables and code blocks (a list of presidents, whose links made it look like a menu). Links lose tooltips that repeat them; a cell loses the hidden number it is sorted by.
- read_url, browser_read: a cart, a list of goods or an app's page is shown without its menus, header and footer, not through article extraction, which could drop the goods in a cart without a word; an extract that may miss parts says so.
- read_url, browser_read: a link around a card is one line, a table row with paragraphs in its cells is one row, and on a page of many cards their pictures' addresses are left out (a shop's list: 77,000 characters became 9,000). `mode: "full"` keeps everything.
- browser: a page that changes its own address (a shop's or an editor's app) is known by the new one everywhere, a click there says `now_at`, a click that lands on a bot check says so, and a control not found by its name is offered by its text.
- Through a hub, a failed list of commands now arrives with the results of the commands before it, and failed code with its stack (the hub dropped them).
- Screenshots shrunk to fit keep lines one pixel thin (a field's border could vanish).
- browser_input: mouse `in: "image"` takes the px of the last screenshot as they are seen; no conversion by hand.
- browser: a confirm or alert in a call that does not answer it itself is answered by the policy at once, not after 3 s.
- The browser extension finds a daemon that restarted within seconds instead of up to 30.
- browser: `screenshot <selector>` pictures that element (it took the whole view), and after `frame <sel>` `wait` and `eval` work in that frame.
- browser_run: `page.goto` works without a tab or session opened first; failures name the way out of the usual mistakes and come without terminal colours.
- browser_tabs: `close` without a tab closes the session's own current tab; `release` after the session ended is not a failure. A time limit over the most is taken as the most.
- A secret placeholder that names a site by its address is answered with the stored name to write.
- browser: `set viewport`, `set device` and `set offline` no longer answer a failure after they worked, and `set viewport reset` gives the window its own size back. A `find text` that found nothing names what the page has that is like it.
- Screenshots of a tab where nothing moves no longer hang until their time runs out (browser_shot, and page.screenshot in browser_run).
- An attached PC finds a hub that restarted within about 5 seconds instead of up to 30.
- The time the context filter took is in a read's audit record (phases.filter).
- The Filter tab is laid out anew: switches, app chips, the scope of a rule folded, numbered models, tiles for the statistics, and a save bar that shows only when something changed. Buttons are readable in dark mode on every admin page.
- Context filter: the whole filter, or one rule, can be limited to some apps or leave some out (an attached PC, Claude, another connected app).
- Context filter: about four times faster on long pages (parts of 50 sentences asked side by side), a new order of models (three free ones, then the cheapest paid one that judged well enough), and models that charge per call are no longer shown as free.
- Context filter: switches for the whole filter and for each rule (they act at once and keep the rules), a choice of decision models with their current prices, and this month's use per model on the Filter tab.
- Home link: an attached PC on the hub's own network connects to it directly instead of through the tunnel, encrypted with TLS 1.3 and a key made at every start (post-quantum key exchange where Node has it). It falls back to `hub.url`, and `sonbal hub status` shows the way in use. The hub's LAN address must be in `server.lan_hosts`. `hub.home_link: false` turns it off. docs/remote.md also says which ways in a hub can have besides Cloudflare.
- `limits.back_off_by` in a connector: a 429 holds only the calls with the same value of that body field. One busy OpenRouter model no longer stops the others.
- New connector: OpenRouter (`openrouter`), one key for many providers' AI models. `openrouter_models` lists models with prices, `openrouter_decide` asks a decision model typed questions about a text and gets probabilities, `openrouter_chat` gets an answer from any model, `openrouter_usage` shows what the key has spent. Its 213 functions are in `describe`'s list and are refreshed weekly. Calls that generate an answer are sent once and never repeated, since each is charged; buying credits waits for approval.
- `result.drop` in a connector's tool leaves named values out of its answer (`choices.message.reasoning_details`).
- `timeout_s` (1 to 200) in a `kind: http` connector sets how long one request may take (20 s without it).

## 0.1.14 (2026-12-22)

- A hub with many open sessions no longer stops for seconds to minutes when something changes (a PC connects, a token is renewed). Every session built the whole tool list again, and an external MCP server's tools were built again for each of its tools. While it was stopped, attached PCs timed out and reconnected, which was a change again. The definitions are now built once per change and shared (64 sessions, 265 tools: 12 s to 0.04 s).
- Signals that repeat themselves no longer cost work: a PC that sends the MCP list the hub already has, an external MCP server whose list comes back the same, and settings that did not change are not announced again. A server that keeps saying its tools changed is asked at most once every 10 seconds.
- Faster: connector lookups, `find` with words, large answers (only the part that fits is serialized), opening a session, and audit searches by connector, effect or date.
- Attached PCs hear the hub's own messages again (a changed tool list). Their notification stream never opened through a tunnel that waits for the first bytes: each session gave up on it after 5 seconds.

## 0.1.13 (2026-12-21)

- New version notice: a hub or a standalone PC asks GitHub for the latest public release when it is used, at most once a day, and a tool answer carries one line a day when a newer release is out (and, on a hub, names attached PCs older than it). `status` shows it. `updates.check: false` turns the request off. An attached PC reports its version to the hub.
- At the hub's limit of 64 MCP sessions, the app holding the most sessions gives one up. An app that opened a session for every message (Pickle) had pushed out other apps' sessions.
- The daemon logs when its event loop was blocked for more than 2 seconds, with the sessions and requests it held.

## 0.1.12 (2026-12-21)

- The travel MCP servers (Tineo, Otto, LetsFG, SlickTrip, trivago, Kiwi) list only their main search tools; find and use reach the rest. Their 220 tool definitions (about 520,000 characters) had pushed the tool list past what Claude apps load, which dropped some tools.
- The issues report counts a scoped token's refusal (`token_scope`) as usage, not a Sonbal problem, and no longer counts a batch whose every item failed on top of those items.
- A malformed `{{secret:...}}` placeholder is named in the refusal, with the form it needs (`<site>.<field>`).

## 0.1.11 (2026-12-21)

- A call that must fit several limits (connector, group, API) checks them all before taking a slot in any: a refusal by one no longer uses up a slot of another (a daily budget lost nothing).
- Short rate-limit windows (10 s or less) are paced evenly: calls leave at least window / calls apart instead of a whole window at once. Longer windows only count.
- `limits.groups`: a provider's limit per group of functions (match as in effects; entries with one name share one limit), on top of `limits.enforce`. API-list entries may carry their own `limit`; a call fits the connector's, its group's and its API's limit, and `rate_limited` names the one it hit. `describe` shows the groups and their usage.
- Limits from official sources: Upbit per group (quotation 10/s each, order 12/s, order-test 8/s, batch cancel 1 per 2 s, lending 10/s, the rest 30/s) instead of 8/s over all; DB securities 20/s plus each API's TPS (111 of 113 functions, read from its `api_support_matrix.md` and refreshed weekly with the list); KIS 18/s; data.go.kr 9,500 a day per service; Kakao and SK TMAP daily quotas per API.
- The weekly API-list refresh names the functions whose limit changed.
- A connector's 429 without a wait header no longer makes its host rest for 30 minutes after the second one: the connector backs off (Retry-After or a reset header, else 60 s) and sends again. read_url and read_image keep the rule for sites.
- Every built-in connector now paces itself: culture, gyeonggi, indexgo, kakao, kosis, law, rone, seibro, seoul and skopenapi had no enforced rate; their published quotas (Kakao and SK TMAP daily quotas per API) are recorded, and a test keeps every new connector from shipping without one.

## 0.1.10 (2026-12-20)

- Personal tokens take an allowed scope (design 2026-12-20-token-scope): tool names, and for get the connector and
  path prefixes (`get kis /uapi/overseas-futureoption/v1/quotations/`), plus calls a minute. A scoped token only reads;
  write tools and the browser, secret, config, oauth, realtime, read_url and audit tools are refused even if listed.
  batch, use and sequence check every inner call; tools/list, find, describe and the server instructions show only
  the scope. Refusals answer cause token_scope (or rate_limited with retry_in_s) with what was blocked, and are in
  the audit log under the token's name. Set on the admin page (Remote: issue and edit) or with
  `server tokens --new/--edit --allow ... --per-minute N` (`--no-scope` removes it). Tokens without a scope are unchanged.
- where takes dotted keys into nested records, as fields does (`{"session.client": "~scope-test"}`).
- docs/remote.md: calling /mcp from a server (initialize, the session header, tools/call, argument examples, answer
  shapes) and what a data center address needs from Cloudflare.

## 0.1.9 (2026-12-20)

- browser_open shows a document to the user: a PDF, or a file on their computer (a file:/// address or a full path,
  #page=5 kept), opened by starting their own browser with it (a new tab of the running one) that nothing drives. The
  browser tools' file rule applies (not the Sonbal home; none under browser.file_urls deny), a missing file says so,
  and from a hub the PC the file is on opens it. `sonbal browser open <file>` does the same.
- A PDF stopped in a driven tab now says so: shown: false, a note that the tab did not show it, and the step to show it
  with browser_open. Web addresses opened with browser_open keep their fragment.
- A where condition given as an object ({"url": {"contains": "pdf"}}) is refused with the grammar ("~pdf") instead
  of matching no row in silence, for a call's own where and a batch item's.
- missing_fields is judged by the rows before where: a field the rows have is no longer called missing when the
  filter leaves no row.

## 0.1.8 (2026-12-20)

- fields takes dotted paths into nested records ("result.phases"), kept as the key; a field no row has is named in
  page.missing_fields (narrowed.missing_fields for a batch item) instead of being dropped in silence.
- Browser tools and other core tools that change something take the options that only shape their answer (fields, where,
  fmt, max_chars) without listing them; offset and save stay refused there (offset would run the call again).
- Those unlisted options are read as their types when a client sends them as text ('["a","b"]', "a,b", "500").
- Audit records carry result.phases, the milliseconds a call spent in each phase: wait_limit (rate limits and spacing),
  provider (the request, retries included, without their limiter waits), browser_start, session_wait (the browser
  session's earlier calls), engine or code (browser_run's code), and relay (a hub's round trip to the PC, without the
  PC's own phases, which come back with its answer). The issues report gives slow groups their p95 by phase and the phase
  their slow calls spent the most time in. Records from before this have no phases.
- agent-browser: a tab select whose answer was lost (a read timeout such as Windows' os error 10060) is sent once more;
  selecting a tab twice leaves it selected. Other commands whose answer was lost are still not resent.
- The issues report sorts more failures to who has to act: errors thrown by the agent's own browser_run code (its locator
  waits, its JavaScript, its timeout_s), a call to a busy browser session and a tab no extension may control count as usage;
  a provider's firewall behind an MCP server as provider; a wrong owner password as setup; a connector definition that is not
  valid YAML, a delete of a key that is not there or a field the connector lacks, a call stopped by the agent's own
  browser_tabs reset and a browser sent to a chrome:// page as usage. The same tool and cause
  split into groups by category.

## 0.1.7 (2026-12-20)

- The issues report (sonbal issues, audit_query report: "issues") sorts failures by who has to act (Sonbal, usage, setup,
  provider), leaves out answers that are not failures (still_running, waiting for approval or a person), marks groups that
  repeat (more than 3, with the number of sessions), and gives slow calls their p50 and p95.
- sonbal issues resolve <id> --status fixed|wontfix|duplicate [--note]: marks a feedback record, or the failure group of an
  example record, as handled (an audit record). The report folds it, and shows the group again if it fails after that.
- On a PC attached to a hub, sonbal issues and issues resolve run on the hub, which holds the PC's records too (--local:
  this PC's own); if the hub does not answer, this PC's records are shown with a note.
- An argument error's next_steps say to report a misleading description once with feedback.
- Integers too large for a double (Binance order and trade ids such as 8389766279621306451) come back exact, as strings.
- A saved answer's head keeps each row's plain fields within 1,500 characters: a row that held a whole answer (Yahoo's
  chart.result) no longer echoed the saved data back. A batch item may carry its own save (one file per item).
- browser_run code may declare a name the wrapper passes (const state = ...).
- The hub sends a browser call again, up to twice, when the PC's browser was still starting (nothing had run).
- browser_tabs release with no tab gives back every tab the session took.
- find takes limit; find, describe and help take the paging options, and use passes them on, without listing them.
- naver: a 024 scope error says the app has no Search or Shopping Insight API and where to search instead.
- The extension's work window and popup show Korean in a Korean browser.
- nhplug: numbers stay JSON numbers, and the overseas decimal inputs (fc_orr_uit_pr, orr_amt, fc_stop_orr_bse_pr) are sent as
  numbers when given as text; NH refused them as text (IGW40011), so get could not pass a price or an amount.

## 0.1.6 (2026-12-19)

- Admin pages restyled: tab-style navigation, card sections, a pill filter with counts on the key list, state badges, and a phone layout.
- An external MCP server whose tool list failed (kiwi on the hub, unreachable at the hub's start) is asked again every
  five minutes; before, its empty list stayed until the definition changed, so its tools were never listed or started.
  A start error now names the HTTP status of a refusal with an empty body. Retries wait 5, 10, 20, 40, then 80 minutes.

## 0.1.5 (2026-12-19)

- Admin key list: a connector whose keys are all optional and none is stored shows "works without a key" instead of
  "key registered", and the list filters by state. The page entry box on a key page saves as soon as it changes. A key
  page lists the connector's profiles (accounts) with their account number's last four and a form to add one; a new
  profile on the same server uses the default profile's keys, so another account needs only its number.
- `find` loads upfront in Claude Code (`anthropic/alwaysLoad`) and its description names every connector id by
  category, so the agent sees them with no call and apart from the instructions' 4,096 characters. Category lines point
  to other categories that hold the same topic (official apartment trades and Korea travel data are in korea-public).
- datagokr tools for data that had no tool, so a client's own tool search finds them: `apt_trades` and `apt_rents`
  (국토교통부 실거래가), `travel_alert` and `entry_visa` (외교부), `holidays` (특일정보), `tour_search` (관광공사).
- Connector directory: the server instructions name each category with what it covers and how many connectors need
  keys, instead of listing connectors (the list no longer runs out of room as connectors are added), and tell the agent
  to call `find("")` once before a data task. `find("")` now lists every connector by category with its tools (it
  stopped at 20), and `find` takes `category` to list or search one category. Finer categories: korea-realestate,
  korea-stats, korea-public, korea-portal (kakao, naver, skopenapi), travel and travel-info; opendart moved to equity_kr.
- Travel connectors (new category `travel`): the providers' own MCP servers for trivago (hotel metasearch) and
  Kiwi.com (flights), and, with the user's sign-in, SlickTrip, LetsFG, Tineo and Otto; HTTP connectors for Open-Meteo
  (forecast, past weather, place search), Nager.Date (holidays, long weekends), Wikivoyage (guides) and REST Countries v5
  (free account key).
- datagokr: the Korea Tourism Organization's success code 0000 is no longer reported as an error; the notes name the
  travel datasets (tourism, MOFA travel alerts and entry requirements, holidays, KMA forecasts).
- The server instructions' last line names a few help topics instead of all of them (help() lists every topic), so the
  connector directory keeps every name within 4096 characters.

## 0.1.4 (2026-12-19)

- Site sessions: `login.signed_out` names a text that, in an answer's body, means the tab is signed out (for sites
  that answer 200 instead of 401). naverland uses it, so its signed-in paths sign in by themselves; public data still
  needs no sign-in.
- nhplug: NH's 2026-12-20 change. Overseas fractional and whole-share balances merge, so quantities in the four
  overseas inquiry APIs are decimals; the API list takes the new inputs (`sby_dit_cd`, `qty_amt_dit_cd`, `orr_amt`)
  and NH's regenerated list (P&L now under `/common/inquiry/v1/`, the five old P&L paths gone). The list generator
  applies the change until NH's own specs carry it.
- naverland: `get` and `send` go from the signed-in tab by default; fin.land answers 429 to any other client.
- Automatic site sign-in closes the sign-in pop-up it opened once the tab is signed in (KB's stayed open); one left
  open when the sign-in does not finish stays, for the user.
- Personal tokens for apps that cannot sign in with OAuth: issue one on the hub's Remote page or with
  `server tokens --new <name> [--days N]`; the app calls `/mcp` with it as a bearer token. Listed and disconnected
  like any connected app, audited as `oauth_token_issue`. **Edit** (or `--edit <grant> [--name] [--days]`) renames
  one or sets a new expiry from today without changing the token (`oauth_token_edit`).
- `server tokens` on a PC attached to a hub lists the hub's connections; issuing, editing and ending them stay on the
  hub.
- docs/remote.md: how to connect an app whose connector form asks for a client ID.

## 0.1.3 (2026-12-19)

- **Sign-in for site tabs.** A connector's `session.login` says how to sign in: open a page and press texts (a
  pop-up the site opens is followed), or fill a sign-in form with Chrome's saved password, else the vault. A tab
  request that finds the site signed out signs in once and sends again; the steps go into the audit note. A code, a
  CAPTCHA, a certificate or a passkey stays the user's (`needs_user`). `browser.site_auto_login` turns it off.
  `get` and `send` take `from: "session"` to send from the signed-in tab (`session.default` makes it a connector's
  default), for addresses that need the site's sign-in.
- **Requests from a signed-in site tab.** A connector can declare `session: { site, headers }` and mark tools
  `via: session`: the request is sent with the site's cookies from a tab of the user's own Chrome (on a hub, from the
  session's PC); header templates such as `{{cookie:accessToken_}}` are filled inside the tab and never leave it.
  Code connectors get `ctx.siteFetch` ([docs/connectors.md](docs/connectors.md)).
- **Korean real estate.**
  - New `naverland` (네이버페이 부동산, from the user's fin.land.naver.com tab): complex search, 평형, 매물 with cursor
    paging, one 매물 in full, 실거래가, 시세 from 한국부동산원/KB/부동산뱅크, 매물 in a map box (any kind), 재개발 구역
    and 중개사. `describe(naverland, search)` lists 315 more addresses the site calls, each read checked.
  - New `naverpresale` (네이버 분양, pre.land.naver.com): search, detail, schedule, types and prices, nearby, the
    nationwide list, map, recently viewed.
  - `kbland`: `kbland_listings` (매물 of a complex with the user's KB sign-in), `kbland_asking_chart` (호가 차트);
    the function list has every api.kbland.kr address in the site, 568, with Korean names and checked methods.
  - The three space their requests (one per 2 s, 20 a minute; a request waits for its turn): Naver answers 429 to
    bursts.
- **Smaller answers, nothing lost.** retrieved_at is the local time with its offset; `cached: false`,
  `http_status: 200` and `effect: "read"` are left out (the defaults). Rows that share their keys come as a table
  `{columns, rows}` when that is shorter (`fmt: json` keeps rows). `describe` names the tools already in the tool
  list briefly; `describe(id, tool: "<name>")` shows one in full. The audit keeps the full answer. Tool and argument
  descriptions say the same in fewer words.
- `fields` on a short page (a few rows, each holding a longer list) applies to the rows.
- The daemon starts in about 0.4 s instead of 5 s on Windows: the vault key is unwrapped with DPAPI through Node's
  built-in FFI (Node 26), not a PowerShell process; PowerShell is still used when the FFI is missing or refuses.
- [docs/agent-instructions.md](docs/agent-instructions.md) (and a Korean copy): a block to add to `CLAUDE.md`,
  `AGENTS.md` or claude.ai preferences so an AI uses Sonbal to the full.

## 0.1.2 (2026-12-18)

- **MCP servers that need a sign-in.** An http MCP server that asks for OAuth is attached like any other: Sonbal
  finds its authorization server, registers itself, and `oauth_connect("<id>")` opens the sign-in. Tokens stay in the
  vault and are renewed by themselves ([docs/mcp-servers.md](docs/mcp-servers.md)). `oauth: false` or a fixed
  `Authorization` header turns it off.
- **A smaller tool list, nothing hidden.** Connector tools list their shared options (account, offset, fields, where,
  fmt, max_chars, save, all, max_pages) by name and type only; the instructions explain them once (about 28% fewer
  characters for 205 tools). Connectors switched off in `connectors.disabled` stay named in the instructions.
- **Fewer forced disk writes.** `audit.fsync` has a new default, `writes`: records of writes, trades and admin actions
  are on disk before the call answers, reads within a second (`always` keeps the old behaviour). Rate-limit files are
  written at most once a second; an upstream block at once.
- **Faster and lighter.**
  - The daemon starts with Node's compile cache.
  - The document converter stays warm for 5 minutes.
  - A text is checked once for any secret before masking.
  - A large document read page by page is masked once.
  - DNS answers for the private-address check are kept 30 seconds.
  - The realtime buffer trims in steps.
  - The dedicated browser keeps a 64 MB cache.
  - Large images are shrunk in the converter worker, so other calls do not wait (a 4000x3000 JPEG took the daemon
    thread about 1.5 s).
- **Workspace clean-up.** Files in the workspace untouched for `files.workspace_keep_days` days (default 30; 0 keeps
  everything) are removed.
- **Hub image.** Chromium sits below the app in the browser image, so an update downloads only the small app layers.
  npm is no longer in the runtime images.
- **Connectors.** eshare (공유누리) calls use POST with a JSON body (the API refuses GET).

## 0.1.1 (2026-12-17)

- **Post-quantum key sealing.** Keys sent to a hub, from the admin page or from an attached PC, are now sealed with
  hybrid ECDH P-256 + ML-KEM-768 (envelope v2): the AES key comes from both shared secrets, so a value stays sealed
  while either holds. This follows the NSA advisory "Immediate Actions to Push Toward Post-Quantum" (2026-12-02),
  which lists P-256 ECDH among the algorithms to replace.
  - The hub makes an ML-KEM-768 key pair beside its P-256 one, keeps it in the vault, and publishes it as `mlkem`.
  - The hub still opens v1 envelopes, so PCs and hubs on 0.1.0 keep working. A sender without ML-KEM (Node 22, an
    older browser) seals v1.
  - A PC paired before this takes the hub's ML-KEM key on its next send and pins it; a changed ML-KEM key is refused
    like a changed P-256 key.
  - Keys already stored do not need to be replaced: the vault itself uses AES-256-GCM.

## 0.1.0 (2026-12-17)

First public release.
