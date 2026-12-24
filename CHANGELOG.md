# Changelog

## Unreleased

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
