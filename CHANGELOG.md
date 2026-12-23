# Changelog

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
