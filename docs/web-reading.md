# Reading web pages

`read_url` reads a web address into Markdown; `read_image` returns one image as an image block. Both run inside the
Sonbal daemon, on the machine that serves the session, with that machine's own network and IP: no outside service.
A page that needs a browser (JavaScript only, a bot check, a sign-in page) is read in your own everyday Chrome or Edge,
with the sign-ins you already have there, when the Sonbal extension is installed in it; otherwise, or when that browser
cannot take the read, in Sonbal's own dedicated browser on this computer (the installed Chrome or Edge with a profile
of its own). `browser_open` shows an address in the browser that reads it, for you to sign in or pass a check once.
`help("web")` gives the same information in short form.

This page describes what is built today (W1, W3 and the browser extension). What arrives later is listed at the end.

## What `read_url` reads

- **HTML.** `mode: "article"` (the default) keeps the main text (Mozilla Readability). When article extraction finds
  nothing, or keeps a fragment (under a quarter of the page's visible text and under 1,500 characters), the whole page
  is converted instead and `notes` says so. So is a pick that lies in the page's footer (a shop's or portal's home
  has no article, and Readability then takes the company details at the bottom). On a list page (a board, a shop's
  search results) each item's title often sits alone in a block of its link, which Readability removes for its link
  density: when at least 5 items kept the rest of their text and lost their title that way, the page is read again
  without that clean-up (as Readability itself does when it finds too little), with a note. A page with a table of
  contents (at least 3 in-page links to headings) whose extraction holds fewer than half of those headings shows the
  smallest element holding them all, with a note: on namu.wiki each paragraph sits six divs deep with few commas, and
  Readability otherwise picked the footnotes. Visible text is compared, not Markdown, so the links of menus and sidebars
  do not make a real article look small. The headline goes on top of the article (Readability takes it out), and when
  the page's `<main>`, `<article>` or `[role=main]` holds the extracted text and at most 1,000 characters (and 25%)
  more, such as a documentation page's heading and lead paragraph above its sections, that container is shown instead.
  `mode: "full"` converts the whole page. Headings, lists, links, images and tables become Markdown (GFM tables; a
  rowspan's text is repeated down its rows and a header cell's colspan across its columns, while a data cell's colspan
  and a cell spanning the whole table leave the cells beside them empty; a table nested in a cell becomes its text).
  Links and image addresses are made absolute. A map's tile images (4 or more addresses ending in a zoom and grid
  position, such as `.../18/224785/103937@2x.png`, or carrying `x`, `y` and `z`) are left out with a note, so the
  markers' text shows. A short page that is the site's "page not found" page sent with status 200 (by its address, such
  as `/Error/NotFound`, its title or its first words) gets a note on top saying the address may have moved, and is not
  read again in a browser.
- **PDF** (text layer; pages separated by `---`). A PDF without text (a scan) gives an empty text with a note.
  When over 30% of the extracted characters are replacement or private-use characters (fonts without a Unicode map),
  a note says the text looks garbled; when nearly all of it is, `next_steps` also says to keep the file with
  `save_original` and read it in a PDF viewer, or to find the document in another format.
- **HWPX, DOCX, XLSX.** XLSX: each sheet becomes a Markdown table of its first 200 rows, with a note giving the number of
  rows in total; columns past 500 are left out with a note. A sheet whose XML is over 8 MB is read only as far as its
  first 200 rows (at most 8 MB of it is expanded); the note then gives "about n rows in total" from the sheet's own
  dimension, or says the count is not known. A sheet that cannot be read is a note, and the other sheets still come.
- **JSON** (pretty-printed in a code block), **text**, and an **image** address (a Markdown image link; use
  `images: "attach"` or `read_image` to see it).
- **HWP 5** (the older binary `.hwp`): paragraphs and tables become Markdown, by
  [`@ohah/hwpjs`](https://www.npmjs.com/package/@ohah/hwpjs) (MIT), an optional module of about 4 MB downloaded on
  the first HWP read ("preparing the HWP converter module (4 MB to download)"), pinned to one version and checked
  against its sha512 like the browser module. Its reader runs as a separate Node process under Node's permission
  model: it may read only its own folder and the one file being converted (a temporary copy), and may not write files,
  start processes or threads, or, on Node 25 and later, use the network. A document it cannot read (encrypted, a
  distribution-only document, a damaged file) is `bad_request` with the reader's own words; one that takes longer than
  60 s is stopped. Images and drawings are left out; a document with no text says so in a note.
- Other binary files are refused with their type and size.

The format is decided from the answer itself: the file's first bytes (PDF, zip-based documents, OLE2 for HWP, images),
then `Content-Type`, the `Content-Disposition` file name and the address. So an attachment sent as
`application/octet-stream` with `Content-Disposition: attachment; filename*=UTF-8''보고서.pdf` is read as a PDF and keeps
its Korean file name. A site rule's `format` (`format: pdf`) decides only what the bytes leave open (an unknown binary or
plain text); an answer that is clearly something else, such as an HTML error page at a PDF address, is read as what it
is, with a note and a failed `rule` step.

Text encoding comes from a byte-order mark, else `Content-Type`, else (HTML) `<meta charset>` or an `http-equiv`
Content-Type in the first 8 KB. Without any of these the text is UTF-8, or EUC-KR when the bytes are not valid UTF-8
but decode cleanly as EUC-KR (older Korean pages that do not say).

## Arguments

| Argument | Values | Default |
|---|---|---|
| `url` | http(s) address, at most 4096 characters (also once percent-encoded). No `user:password@` part. The `#fragment` is dropped. | required |
| `render` | `auto`, `always`, `never` | `auto` |
| `via` | `auto`; `direct` (never a browser: a page that needs one comes back as its server HTML with a note); `browser` (the browsers at once, without a direct read: your own browser first, then the dedicated one, as `web.browser.use` allows) or `local` (the dedicated browser only; refused with `bad_request` under `web.browser.use: extension`), for diagnosis. On a hub also `pc` (an attached PC renders; for an attached session its own PC fetches too) and `server` (the hub's own browser only; refused elsewhere), see [Attached PCs](#attached-pcs). `plugin:<id>` renders in that installed [renderer plugin](plugins.md) only, without a direct read. | `auto` |
| `mode` | `article`, `full` | `article` |
| `images` | `links` (image links stay in the text), `none` (removed), `attach` (image blocks as well) | `links` |
| `max_images` | 1-5, with `images: "attach"` | 3 |
| `fresh` | `true` skips the 5-minute cache, and tries the browser even while it rests on that site after a bot check (below) | `false` |
| `save_original` | a base name (`report` becomes `report.pdf`, the extension follows the received format), or a folder ending in `/` to keep the received file name | - |
| `offset`, `max_chars`, `save` | view options, below | `max_chars` 45000 |

Numbers may be passed as strings (`"offset": "1000"`). `max_chars` is kept between 2000 and 140000.

## The answer

```json
{
  "ok": true, "source": "web", "final_url": "https://example.com/a", "title": "...", "format": "html", "via": "direct",
  "retrieved_at": {"utc": "...", "local": "..."}, "cached": false,
  "steps": [{"step": "fetch", "via": "direct", "ok": true, "detail": "200 text/html, 51234 bytes"}, {"step": "convert", "via": "html", "ok": true}],
  "notes": [],
  "page": {"offset": 0, "next_offset": 44210, "hint": "...", "total_chars": 120345},
  "data": "# ...Markdown..."
}
```

- `via` is the route that gave the answer: `direct`, `extension` for your own browser through the Sonbal extension, or
  `local` for the dedicated browser on this computer.
- `steps` lists every attempt in order: `rule` (a site rule applied, or its selectors or format fell back), `cache`,
  `fetch`, `frames` (the same-origin frames of a frameset or a page that were fetched directly, with how many), `convert`,
  `refresh` (a `<meta refresh>` that was followed, then its own `fetch` and `convert`), `render` (the browser read:
  `"200 text/html, 51234 bytes"`, or why it failed or was skipped; with the browser's stage timings, for example
  `stages: nav 0.1 s, load 0.3 s, bot 0 s, scroll 0 s, text 5.1 s (1014 chars), html 0 s`; in your own browser a read
  whose tab waited for another read's warning pass starts with `hold`), then the `convert` of what the browser gave. Each has `via`, `ok`, and `cause` or `detail`. A failed `fetch` step keeps the network error's original
  code in `code` (`ECONNRESET`, `CERT_HAS_EXPIRED`, `ERR_TLS_CERT_ALTNAME_INVALID`, `429`, ...) even when the read went on
  to a browser, so the cause is never lost behind a later failure. A `frames` step that got no frame carries the first
  frame failure's code (or `FRAMES_NONE`), a soft 404's `convert` step `SOFT_404`, and a failed `read_image` fetch its
  own code the same way.
- `notes` says what to keep in mind: a cut result, an article-extraction fallback, a site rule that matched nothing, a
  page whose browser read failed, a bot check that cleared while the browser waited. The notes that change how the text
  must be read (a browser read that failed, so this is the server HTML; requests the address filter refused; a site rule
  that fell back; every note of a PDF, HWPX, DOCX or XLSX such as rows not shown, a scan, dropped images or garbled
  text; and JSON that did not parse) are also the first lines of `data` as `> Note: ...`, so a saved `.md` keeps them;
  the cut note is the last line of a cut result.
- The notes the W6 fixes added, on top of the text (their wording is stable; tests and this guide share it):
  - `very little text (n chars); likely <cause>`: an HTML answer with under 200 characters of visible text. The cause is
    the most specific of: frameset, javascript only, sign-in, a bot check, a block page (a static refusal), time ran out.
  - `the page has images but no text`: no text, but content images (over 100 px, or with alt text): a comic, a scanned
    notice, a gallery. It is a success; the image addresses are in `data`.
  - `rendering failed (<via>: the browser showed an empty page); this is the server HTML only`: a browser read came back
    empty while the server HTML had content; the server HTML is what you get.
  - `the connection's certificate could not be verified (<kind>); the page was read anyway` and
    `the page was read over an unencrypted http connection (Chrome's HTTPS-First warning was passed)`: a warning that was
    passed (see [Chrome's warnings](#chromes-warnings-passed-and-never-passed)).
  - `the site answered with its "page not found" page (with status 200)`: only with `render: "never"`, which returns the
    misjudged page; otherwise a soft 404 fails.
  - `the page opened n window(s) (closed)`: windows the page opened during a browser read (see
    "Dialogs and pop-ups" under the dedicated browser).
  - `n frames did not answer in 3 s` and `the page's frames could not be listed in 3 s`: frames of a browser read that left
    out their text.
- `retry_in_s` can come with an `ok: true` answer too: the answer is the server HTML because the browser read failed for
  a reason that passes (the browser was still being prepared, the browser was resting after a bot check), and the browser read may
  work in that many seconds. Call again then.
- `retrieved_at` of a cached answer is the time of the read that filled the cache.
- Every call is in the audit log with `url`, `render`, `via`, `mode` and `images`.

## Paging

Results are paged by characters. A part is the longest piece from `offset` whose answer fits `max_chars`, ended at the
last paragraph break (`\n\n`) found after 60% of it; no header line is repeated. While `page.next_offset` is there, call
again with the same arguments and `offset=next_offset`; the parts join to the whole text.

- Later parts come from the cache, without fetching again. If the cache entry expired (5 minutes), the page is read
  again and `notes` says "re-read (content may have changed)".
- An offset past the end gives the last part with the note
  "offset is past the end (N characters); showing the last part".
- A result over 3,000,000 characters is cut there, with a note giving the whole length.
- `fresh`, `images: "attach"` and `save_original` act on the first part (offset 0) only. A `fresh` first part reads the
  page again and refills the cache, so the later parts (same arguments, `fresh` included) come from that read.

## Saving

- `save: "page.md"` writes the whole Markdown (not just one part) to the workspace and answers `{saved, chars}` instead
  of the text. Key values are masked in the file as in any answer.
- `save_original` writes the received file byte for byte and adds `saved_original: {saved, bytes, received_name, mime}`
  to the answer (or `save_original_error` with the cause; the Markdown is still returned). A call with `save_original`
  always fetches (the cache never holds file bytes). When the file cannot be converted to text, the file is still saved
  and `data` is a note saying why.
- Both follow the usual save rules: a plain name goes into the workspace (`<home>/workspace`), an absolute path is
  allowed unless `files.save: listed` limits saving to `files.dirs`, and nothing is overwritten (`doc-1.pdf`,
  `doc-2.pdf`, ...). A saved original ends in one of the known
  extensions (`.pdf`, `.hwp`, `.hwpx`, `.docx`, `.xlsx`, `.html`, `.json`, `.txt`, images, `.bin`, ...). A received file
  name is cleaned of path characters and reserved names before it is used.
- Files in the workspace that nobody touched for `files.workspace_keep_days` days (default 30) are removed, with folders
  left empty; 0 keeps everything. Save what you want to keep elsewhere, by an absolute path.
- A remote session (claude.ai through the hub) cannot save; a `save_original` there is refused before anything is read.
- A session of an attached PC saves on that PC: the hub reads, then sends the file to the PC (the original as base64),
  which writes it under its own rules. Originals sent to a PC are limited to 20 MB; a larger one gives
  `save_original_error` and the Markdown is still returned.

## `read_image`

`read_image(url)` returns one PNG, JPEG, WebP, AVIF or GIF of at most 1.2 MB as an image block, and
`data: "<mime>, <bytes> bytes"`. The type is judged from the image's own bytes. Anything else is refused with
`bad_request` and its format and size. The address gets the same checks as in `read_url`.

## How a read happens

1. **Address check.** http(s) only, 4096 characters, no user name or password.
2. **Site rule.** The first matching rule may rewrite the address (the rewritten address is checked like the given one).
3. **Cache.** A successful result is kept 5 minutes (64 MB in total, oldest first out), keyed by the normalized address,
   `render`, `via`, `mode` and `images`. `fresh: true` and `save_original` skip it. Bot-check and login pages, and a
   signed-in site's members-only notice (below), are not cached. Adding or removing a site rule, and `sonbal browser reset`, empty it. A server-HTML answer whose browser read
   failed is cached only when that failure lasts (no Chrome or Edge found); one after a bot check, a sign-in page or a
   failure that may pass is read again on the next call.
4. **Direct fetch** from this machine: a normal desktop browser `User-Agent`,
   `Accept-Language: ko-KR,ko;q=0.9,en;q=0.8`, up to 10 redirects across origins, 30 s timeout, and a body cap of
   `web.max_bytes` (50 MB by default; set it in `config.yaml`, at least 1 MB). Every redirect is checked before it is
   followed, like the first address. A redirect answer left without a usable `Location` is `upstream_error`, not
   content. Redirects that do not end within 10 (a site that sets a cookie on each hop and sends a client that keeps
   none around in a loop) go to the browser, which keeps the cookies; the host is then read in the browser first, as
   below. An HTML page with under 600 characters of visible text and a `<meta http-equiv="refresh">` of at most 5 s
   to another address is followed once per read, through the same checks, as a `refresh` step.

   **One request at a time per site.** The direct fetch uses your network carefully: each request (a page with its
   redirects, each of its frames, its `<meta refresh>` hop, and an attached PC's fetch on that PC) waits its turn on a
   line per host. One request per host is in flight at a time, and the next starts at least 1 s after the previous one
   to that host started (addresses on this machine or its own network, such as localhost, private IPs and `.local`
   names, are not paced: no site edge blocks them). Waiting reads go first come first served and are never
   `rate_limited`; a read leaves the line when it is cancelled or its time runs out. Different hosts go in parallel.
   `get` and connector tools do not join this line: each connector keeps its own declared limits. Use `read_url` rather
   than `curl` or a script for a site's pages, files and JSON endpoints, and read one page of a site at a time.

   **A site that blocked this network.** Some sites (often their edge servers) block an IP that sent too many requests.
   Sonbal stops requesting such a site from this network for a while, so the block does not grow:
   - It starts when an answer says this IP is blocked, banned or suspected of scraping ("This IP address is blocked due
     to suspected web scraping activity", "Your IP has been temporarily blocked", "Too many requests from this IP"):
     - a JSON answer with status 400 or more: only in its top-level `message`, `error`, `detail`, `title`, `reason`
       or `description`, or in `error.message`; never in the rest of the body (a search result or a log);
     - a JSON answer with status 200: only in `message`, `error`, `detail`, `reason` or `error.message` (a `title` or
       `description` there is content, such as an issue's title), and only when the whole answer is under 1500
       characters;
     - any other answer with status 400 or more: in the first 2500 characters of its text;
     - a page with status 200: only when its whole text is under 1500 characters, and only in its first 300 (a
       plain-text file served with 200 is the file itself);
     - wording that only echoes the address asked for (a search query), or that follows "if", "whether", "why", "how
       to" or "what to do" within 40 characters in its sentence (a help page), does not count; a page's headings,
       paragraphs and menus are sentences of their own, and so is text after ":" or ";".

     It also starts on an "Access Denied" page that the direct read and the browser both got, and on a second 429 that
     does not say how long to wait (no `Retry-After` and no rate-limit reset header) within 10 minutes, for a request
     sent after the first 429 came back (the 429s of one burst of parallel calls do not count).
   - It lasts the site's `Retry-After` when it gives one (from 60 s to 24 hours), else `web.block_rest_minutes` (30 by
     default), and is kept in the home (a restart keeps it). It is per network: this daemon's own, or an attached PC's
     when the request left from that PC. A PC that rests on a host answers the hub's jobs for it with the rest, and the
     hub then keeps the same rest for that PC (also when rests are off on the hub: the answer then says the PC holds
     it). On a hub, its own rest stops its direct fetch and its own browser only: an attached PC whose network does not
     rest can still render the page, and a cause of its own (a sign-in page, a missing page) stays the answer.
   - Meanwhile `read_url` and `read_image` of that host by any `via` (`fresh: true` too), and `get`, `send` and
     connector tools whose request goes there (orders and connector redirects included), fail at once as
     `rate_limited` with `retry_in_s`, before anything is sent: "`<host> blocked this network (<why>); not requested
     again until <time>, so the block does not grow`", with the step `skipped (this site blocked this network, n min
     left)`. `next_steps`: wait until then; read the same content from another source meanwhile and say so; do not
     retry with another HTTP client from this network; and that the user can clear it. A cached result is still
     served, and `browser_open` (you opening the page yourself) is not blocked.
   - The first block answer fails the same way; it never comes back as content.
   - You decide: `web.block_rest_minutes: 0` in `config.yaml` turns rests off (a block answer still fails with its
     advice, but the next request goes out); the `config` tool cannot change this key. `sonbal web rests` lists the
     hosts that rest (network, end, reason), and `sonbal web rests clear [<host>]` ends one host's rests, or all. On a
     hub this clears the hub's own rests and its copies of its PCs' rests; a rest a PC holds is cleared on that PC.

   **A server that sends its intermediate certificate too late** (it leaves it out) is read like Chrome does: the
   daemon takes the missing intermediate from the leaf's "CA Issuers" address (AIA; at most 2 levels, 5 s in all, kept
   for 1 hour), adds it as an intermediate only (never as a trust anchor) and tries once more. The address comes from
   the site and is held to the same private-address and admin-page rules as any hop. When it does not help, the read
   goes on as a certificate failure (below).
   **Frames.** A page whose content is in frames (a `<frameset>`, which has no text of its own, or a page with frames)
   gets the text of its same-origin frames at once: up to 8 frames, fetched directly through the same checks and the same
   30 s budget, in the order the page lists them (a zero-size frame last), and put where the frame stood. A frame that
   cannot be fetched is dropped without failing the read; frames of other sites are left to the browser routes. The
   `frames` step says how many were fetched.
5. **Conversion** in a separate worker thread, so a time limit really stops it and the daemon stays responsive:
   20 s for HTML, 60 s for documents, about 1 GB of memory each. Two conversions run at once; the others wait their
   turn, and one that waits more than 60 s fails as busy (`upstream_error`, try again). Zip-based documents are refused when one XML part that is
   parsed whole expands beyond 30 MB or all expanded parts together beyond 100 MB. XLSX sheets are scanned rather than
   parsed, so they are not held to the 30 MB part limit (see above).
6. **Page signals** (HTML). A page needs a browser when a site rule says `render: always`, its visible text is under
   600 characters, its text outside the header, menus and footer is under 400 characters (a shop's search page read
   directly can be all footer), it shows an "enable JavaScript" or "still loading" placeholder (`로딩 중`, `불러오는 중`, `Loading...`), it is a bot check ("Just a moment...", "verify you are
   human", ...) or a login page (a login address, a password field on a short page or in a small form, or a page with
   under 200 characters of its own text around a frame at a login address such as `login.jsp`; the words
   `type="password"` in a script or a template are not a field; or a page under 2,000 characters whose title says sign-in
   (`로그인`, `sign in`, `log in`) and whose address carries an address to go back to, such as
   `?redirect_uri=https://...`, `?continue=`, `?next=` or `?returnUrl=`: a sign-in step that asks for a domain or an
   e-mail address before any password field); for a
   signed-in site (below), also a page under 3000 characters of visible text with a members-only notice (`회원만`,
   `회원 전용`, `멤버만`, `로그인 후`, `로그인이 필요`, `members only`, `sign in to view`, `log in to view`,
   `subscribers only`). A direct answer of 401, 403, 406 or 418 whose body is HTML or empty, any error page that is a bot
   check or asks for JavaScript, and a 403 that is a bare short text (at most 1 KB, such as the `403` some bot protection
   gives non-browser clients) go to the browser too; an API's JSON or XML error, a 404 or 410, a plain 429 (no bot wording), and a 503 with
   `Retry-After` do not. Bot wording is judged before the wait request, so a 429 that carries a bot check is a bot
   refusal; a Cloudflare-style block page is recognised even when it has no content type, comes as `application/octet-stream`
   or has its title after the first 200 characters. `render: "never"` (or a rule's `render: never`) turns this off. A page is also judged a sign-in page when it holds a
   password field in a form of at most 6 fields with no text area (a guest comment form is not a sign-in form), and a
   password field inside a sidebar, header or menu never counts; a members-only page is one whose body, without header,
   menus and sidebars, has under 300 characters, or under 3000 characters of text with the notice phrase in the first
   500 characters of the body. A phrase is not a notice when an offer or an action word follows it in the same
   sentence, within 20 characters: `회원 전용 혜택` or `회원만 할인` (benefit, discount, coupon, event, sale, price,
   points, promotion), `로그인 후 채팅에 참여` or `로그인 후 댓글 작성` (chat, comment, write, join, like, subscribe, buy,
   order, cart, wish list, apply), and `members only deals` (deal, discount, offer, price, coupon); `sign in to view` and
   `log in to view` always are. In a page read by a browser, elements the browser did not draw (a hidden login modal,
   a mobile-only menu: no layout box, or `visibility: hidden`) are left out of the sign-in and members-only checks and
   of the body count, but stay in the Markdown (and the saved original has no marks). Blocks end a sentence, and so do
   Korean sentence endings such as `니다` and `세요`. A page whose title starts with "page not found" (or a Korean equivalent) and has under
   1500 characters, or whose address path says 404 together with an error word in the title or the first 200 characters, is a soft 404: it fails with
   the not-found advice instead of being returned as content. While an extension is paired
   and reads go to your own browser (not under `web.browser.use: dedicated`), the sign-in page and members-only checks
   apply to every host, not only to signed-in sites: your browser holds sign-ins Sonbal does not know of, and a check
   that guesses wrong costs one render more.
7. **Where a failed direct read goes.** Only a bot refusal sets the "browser first" mark for the host (7 days). A
   failure that a browser may still get past goes to the browser without marking anything: a DNS failure, a connection
   reset, a connect timeout, a certificate failure (including a missing intermediate), a refused connection to an address
   that is not on your own PC (a local server that is off fails at once), and a 4xx or 5xx HTML error page. These stay
   final: 404 and 410, a plain 429 (one that carries no bot check) and a 503 with `Retry-After` (`rate_limited`), an API's own error, a refusal by policy, the
   whole-response 30 s timeout. When the browser fails too, the read fails with both causes
   (`<direct cause>; rendering failed (<why>)`), and every failed `fetch` step keeps its original code. The direct
   causes are worded `<host>: the name did not resolve on this machine (a DNS filter here can cause this)`,
   `the connection was reset (by the server or a network filter)`, `could not connect within <n> s` (a connect
   timeout), `the connection timed out` (the system's TCP timeout) and `<host>: the connection was refused`.
   "Host not found (<host>)" is said only when the browser also reports that the name does not resolve.
8. **Rendering** in your own browser through the extension, then in the dedicated browser (the next two sections).
   What the browser gives, a page or a file it downloaded, goes through the same format check and conversion as a direct
   answer. When the browser read fails, the server HTML comes back with
   `> Note: rendering failed (local: <why>); this is the server HTML only.` on top (each browser tried is named), the
   failed `render` steps and `next_steps`; with no server HTML (a 403), the read fails with every cause.
9. **The time budget.** The renders of one read share 90 s, counted from the start of the read. A render with under
   10 s left is not started (`render` step "skipped (time budget)"), and one still running when the budget ends is
   stopped ("stopped (time budget)"). The budget is not a hard limit on the whole call: the direct fetch keeps its own
   30 s, and the conversion of what a browser gave runs after it, so a call can take somewhat longer than 90 s. When
   another renderer follows your own browser, the extension is given the budget minus that renderer's 10 s minimum and
   a 5 s margin, so the dedicated browser still gets its turn; a read that runs out of time names the stages done so far
   (`stages: ...`) in its message and step.
10. **Empty and short pages.** After all routes, an HTML answer with 0 visible characters and no content image fails
   (`upstream_error`, "the page shows no text (likely: ...)" with the causes above) and is not cached; a renderer that
   returns an empty page does not end the read while another can still be tried. A page with fewer than 200 characters
   carries the `very little text` note. Plain text, JSON and files are exempt.

### Addresses that are refused

- **Private addresses** under `network.private_addresses: deny`: loopback, LAN, link-local and other non-public
  addresses, whether written as an IP (also as one number, `http://2130706433/`, or in IPv6 form) or as a name that
  resolves to one. Refused with `blocked_by_policy` and `setting: "network.private_addresses"`, at every redirect too.
  The default is `allow`. For a direct read the check resolves the name before the request, so a DNS answer that
  changes in between (DNS rebinding) is not covered; use a network-level rule as well if that matters to you (the
  browser's address filter, below, does cover it). Unlike connector answers, a cached web result is not served under
  `deny` when one of its addresses (the one read, its redirects, the final one) is private: the hosts are checked again
  on every cache hit, so switching to `deny` or locking the setting takes effect at once.
- **The daemon's own admin page** is never read (`blocked_by_policy`, `setting: "admin_page"`), so a link that signs in
  cannot be used up by a read.
- **PC-side addresses the hub cannot hand to the PC.** Addresses that only a PC can reach (`localhost` and other
  loopback addresses, private and link-local IPs, names without a dot, and names ending in `.local`, `.lan`,
  `.internal`, `.localhost` or `.home.arpa`) asked for by an attached PC's session are fetched on that PC (see
  [Attached PCs](#attached-pcs)). When the PC cannot take the fetch (it is not connected, or its Sonbal predates
  `web.fetch`), or when a page the hub reads on its own network redirects there, the read is refused with `bad_request`.
  Read them with Sonbal on that PC directly.

## The context filter

You can say in your own words what the AI should not be given ("politics: parties, elections, politicians; office politics is not") and `read_url` and `browser_read` leave those sentences out. Write the rules on the admin page's **Filter** tab (`sonbal open`), or tell the AI in a chat. They hold from the next page on; with no rule nothing changes and no model is called.

How it works: the page's Markdown is cut into sentences, list items and table rows; a decision model at OpenRouter says for each how likely it is mainly about a rule; from 0.8 on it is removed. A sentence that only continues a removed one ("He then ...") goes with it, a heading goes with its emptied section, and a table keeps its header. Nothing is left in place of what went, and the answer does not mention it, so the AI may tell you that a page says nothing about such a topic. The filter, or one rule, can hold for some apps only: an attached PC (all its programs), an app connected to the hub, or on a PC without a hub one program. Only a page with nothing left at all says that your settings left nothing. What stays is exactly the page's text. The removed sentences are shown to you on the Filter tab and kept in the audit log, not given to the AI.

In the browser the same rules hold for what the AI sees of a page: snapshots, get text, what browser_run returns, and screenshots, where the words are blank while the picture is taken (the page itself is not changed, and places stay where they are). Words inside pictures and videos cannot be judged, and a script that writes the page to a file itself is not caught.

A rule can also be about buttons: a click, Enter or Space in the browser on a button that "spends money or cancels a subscription" is held back, and either refused or put on the approvals page. That is a guard against mistakes, not a lock: a script inside the page can still click.

```yaml
filters:
  enabled: true               # false: no rule is applied, the rules stay
  apps: ["!Muse"]             # not for this app; names alone: only for those; none: every app
  rules:
    - name: politics
      enabled: true           # false: this rule is paused
      text: "About parties, elections or politicians. Office politics is not."
      do: remove              # or mark: keep it, with a note
      sites: ["!mail.example.com"]   # none: every site
      apps: [Main]            # only for the programs of the PC attached as "Main"
    - name: payments
      action: "Pressing the button spends money or cancels a subscription."
      do: ask                 # deny, ask, allow (an exception)
  on_error: show              # hide: give no text when no model answers
  monthly_usd: 1              # limit for the paid model
  edit: chat                  # owner: the config tool may not change the filter
```

It needs an OpenRouter key. Four models are tried in order, three free ones and then a cheap paid one (about 0.13 USD per 1,000 pages of 400 sentences, measured 2026-12-22); a free one is used only while the price list says it is free. Choose others on the Filter tab, from OpenRouter's current list with prices, or under `filters.models`. The tab also shows this month's calls, failures, average time and cost per model.

Time (measured 2026-12-22 on seven real pages of 80 to 470 sentences, one rule, the first free model): 0.7 to 2.7 s more per page with parts of 200 sentences; since then a page is asked about in parts of 50 side by side, and 416 sentences take about 0.6 s instead of 3. What was judged is kept per sentence for a day, for reading and screenshots together: a page read again takes none, and one that changed a little asks only about what is new. OpenRouter allows 20 calls a minute to models ending in `:free` (one call per 50 sentences and rule pair); beyond that the next model takes over for a minute. With the filter off nothing is asked. The text of the pages a rule applies to goes to OpenRouter and the model's provider, signed-in pages too. Not filtered: browser snapshots and `get text`, screenshots, what `browser_run` returns, saved original files and connector answers.

## Reading with your own browser (the Sonbal extension)

The Sonbal extension (Manifest V3, the same one for Chrome and Edge on the desktop) lets reads use the browser you use
every day, with the sign-ins and passed bot checks you already have there: a members-only cafe post, a Google document
you can open when signed in, a broker's web page. No second sign-in is needed. The dedicated browser (next section)
stays for those who do not install the extension, and as the fallback when your browser cannot take a read.

### Installing

`sonbal browser extension install`:

1. copies the built extension into `<home>/extension` (`~/.sonbal/extension`), the folder the browser loads it from
   (leave it there), and writes the admin port it connects to and the handshake secret of this daemon run into
   `sonbal.json` in that folder (readable by you only; see Pairing);
2. lets a new extension pair without asking for the next 10 minutes;
3. opens `chrome://extensions` (`edge://extensions` for Edge; `--browser chrome|edge` chooses) in your browser and
   prints three steps: turn on "Developer mode", click "Load unpacked", choose that folder. Do it in a window of the
   profile you use every day: Sonbal reads with that profile's sign-ins. On macOS the folder picker hides folders whose
   name starts with a dot (`~/.sonbal`): press Cmd+Shift+. to show them, or Cmd+Shift+G and paste the printed path;
4. waits up to 10 minutes and prints `connected: Chrome 157` once the extension connects (Ctrl+C stops the waiting;
   the extension still pairs). It exits with code 1 when nothing connected in that time.

When an extension is already connected and there is nothing to load, it says so and ends; `--wait` waits for one more
anyway, to add it to another browser or profile. When Sonbal is updated, the daemon copies the new files into the folder
as it starts, and an extension that connects with the older build is told to reload itself (`install` waits for that
reload when it copied the files). If the extension was not connected then (its browser was closed) or still shows the
older build, click its reload button on `chrome://extensions` (`edge://extensions`). A permission that an update adds,
such as `clipboardWrite` and `debugger` from browser control, applies only after that reload; until then the features
that need it fail (a paste, for example). The admin page's **Browser extension** section shows the same steps. Both also say
that the browser turns "Allow access to file URLs" on for the extension, and what that means (see Local files under
[Remaining risks](#remaining-risks)).

At "Load unpacked" the browser lists what the extension may do (the exact words depend on the browser and its language):

- **"Read and change all your data on all websites"**: Sonbal opens the pages your assistant asks to read in its own
  tabs, with your sign-ins. The extension never reads cookie values (it has no `cookies` permission, and the daemon
  never receives or keeps a cookie), and never acts on a tab it did not open.
- **"Block content on any page"**: used only to keep Sonbal's own reading tabs away from its admin page and from the
  hosts in `web.browser.exclude` (rules that apply to those tabs only). Your own tabs are never blocked. One more rule
  of those tabs only adds a `Server-Timing` entry to the pages they load: this install's dialog token, 24 random hex
  digits, new at each daemon start and kept in `<home>/state/extension-token` (the daemon writes it into the
  extension's files when it copies them, and a connected extension reloads them). It tells the dialogs script below that a frame is a reading tab's before the page's own scripts run.
- **The dialogs script** (`dialogs.js`, a content script in every page's own world at document start) answers dialogs
  only in a frame whose own answer carried this install's token, so only Sonbal's reading tabs have their dialogs
  answered. A site cannot know the token, so a page that sends a `Server-Timing` entry of its own changes nothing in
  your tabs. The limit: a page or an iframe in a reading tab can read the token there (`performance` lists `Server-Timing`
  entries), and it stays valid until the daemon restarts. A site that captured it could send it back as a
  `Server-Timing` entry when you visit that site in your own tab, and until the restart its dialogs would be answered
  there as a read's are (confirm with OK, prompt with its default). It gains nothing else: the token opens no other
  door. Nothing in your own tabs carries it.

- **Browser control** ([docs/browser-control.md](browser-control.md#the-extension-and-its-permissions)) adds
  `debugger` (Chrome words it as access to the page debugger backend; used only on tabs a control session opened or took,
  which show Chrome's debugging bar), `contentSettings` (pop-ups allowed on control sessions' sites only), `offscreen`
  (a hidden document for the clipboard) and `clipboardWrite` (that document puts the text of a paste on the clipboard;
  without it Chrome refuses the copy; it never reads the clipboard).

Its permissions are `background`, `tabs`, `scripting`, `downloads`, `storage`, `alarms`, `webNavigation`,
`declarativeNetRequest`, `webRequest` and `webRequestAuthProvider`, and for browser control `debugger`,
`contentSettings`, `offscreen` and `clipboardWrite`, with host access to `<all_urls>`. `background` keeps the browser running with no window
after you close its last window (and starts it in the background when you sign in to Windows), so your assistant can
still read with your sign-ins; the browser then shows an icon in the notification area, where "Exit" closes it fully.
This follows the browser's own setting "Continue running background apps when Google Chrome is closed" (Edge:
"Continue running background extensions and apps when Microsoft Edge is closed"), on by default on Windows. With that
setting off, closing the last window ends the browser, and a browser Sonbal starts without a window ends at once, so
reads fall back to the dedicated browser. Its id is fixed by the public key in its manifest, so it is
the same in every folder it is loaded from.

### Pairing

The extension connects to the daemon's admin server on this computer (`ws://127.0.0.1:<admin port>/extension`; a hub
in server mode has no such path). A connection is taken only from loopback, with the extension's own
`chrome-extension://` origin (a web page cannot claim it), and only when its handshake is done within 5 s:

1. the extension says hello with a fresh random value (no token);
2. the daemon answers with its own random value and a proof that it holds this run's secret: an HMAC-SHA256, keyed with
   the secret, of both values;
3. the extension checks that proof with the secret it read from `sonbal.json` in its own folder, and only then sends its
   own proof and its token;
4. the daemon checks the extension's proof (a wrong one is closed with code 4402) and the token.

The daemon makes a new secret at every start and writes it with the port into `sonbal.json`, readable by you only (on
Windows the folder in your user profile already is). So a program that takes the admin port while Sonbal is not running
(another user of the computer, a listener in WSL) learns nothing: the extension sends it neither the token nor anything
else after the hello, and takes no request from it; the toolbar button then says the program on the port could not
prove it is Sonbal. A program running as you can read the folder, as it can read the rest of your files.

A new extension (no token) pairs without asking only within 10 minutes of `install`, the first one too, and gets a
token (the daemon keeps only its hash). Each browser profile is one pairing, named like `Chrome 157`. Any other new
extension waits until you accept it: on the admin page, or with `sonbal browser status --accept <n>` (`sonbal browser
status` lists the waiting ones; at most 8 wait at a time, the oldest is closed first). A token that is not a pairing's is
refused (code 4401), and that extension asks to pair again, through the same handshake. `sonbal browser extension reset`
removes every pairing and closes their connections (it asks first; `--yes` skips the question). Removing a pairing, one
on the admin page or all with `reset`, also ends the 10 minutes of `install`: the removed extension connects again at
once and then waits until you accept it, or until the next `install`. On the admin page you can also make one pairing
the default and set the browser profile it is started in (below).

The link is kept alive by a ping every 20 s, and when it is down the extension tries again every 30 s and when the
browser starts. The daemon writes its admin port and secret into the folder at every start, and the extension reads
them again before every attempt, so it finds the daemon also when the usual port was taken and the daemon used another.
The extension's toolbar button shows the link's state: connected; "Sonbal is not running" (it connects again within
30 s of the start); "Waiting for your approval"; "Connection refused" (you rejected this browser: restart the browser to
ask again); that Sonbal sent a message this extension does not understand (update Sonbal and the extension with
`sonbal browser extension install`; it tries again every 30 s); or that the program on Sonbal's port could not prove it
is Sonbal (nothing was sent to it; it tries again every 30 s). It also shows what is being read and a "Close work
window" button.

### How your browser reads

- **One browser reads.** When several are paired (Chrome and Edge, several profiles), the most recently connected one
  reads, or the one you made the default on the admin page. The others are not tried in turn. `browser_open` uses the
  same one.
- **The work window.** Reads run in a window of the extension's own, opened without focus and reused; it is never
  minimised (a minimised window stops drawing). Its first tab shows a page titled "Sonbal work window". It uses no
  tab group (Chrome saves every tab group to your account, so each window would leave one behind). Each read opens a tab and
  closes it afterwards: 4 at once (`web.browser.tabs`), one per site at a time. Further reads of the same site wait in line,
  first come first served, with no limit on the line. A waiter has no tab. It leaves the line when the read is cancelled,
  or when fewer than 10 s of the read's time would remain for the next renderer; its step then says "skipped (the same
  site was busy)" and the dedicated browser reads the page. The waiting counts against the read's 90 s. The window
  and tab you are using keep the focus. The work window closes after 2 minutes without a read; if you close it, the
  next read opens a new one. When the browser restarts the extension's service worker (it stops idle extension
  workers), the extension takes its work window back, so it still closes when idle; but the tabs of reads that the
  restart cut off stay open until then.
- **Waiting and bot checks** work as in the dedicated browser: 30 s for the page (a site rule's `wait` applies;
  `networkidle` is judged by a small script in the tab, 500 ms without a request), and a bot check is waited for 30 s,
  never clicked. One still there fails the read and your browser rests 15 minutes on that host (`fresh: true` tries
  anyway). After the load, a page taller than its window is scrolled down once, a window at a time (at most 10, 0.15 s
  apart), and back, so sections that load only when they come into view are read too. A page that shows under 200
  characters of text (a portal home or another page its scripts fill in later) is then read again every 0.5 s for up
  to 8 s, until its text arrives, its length stays the same for 2 s and no resource of the page finished for 0.5 s. A
  page with text whose requests were still finishing (no 1 s without one) is read again the same way until its length
  stays the same for 1 s with 0.5 s of quiet, or for 2.5 s when its network never goes quiet. The dedicated browser
  does the same.
- **Frames.** The HTML of the page and of each of its frames (other sites' frames included) is sent (a large page in
  1 MB pieces, like a file, so a page of any size up to `web.max_bytes` arrives); the daemon puts a
  frame's body in place of its iframe, so a page whose text is in an iframe is read without a site rule. Frames of the
  admin page and of excluded hosts are dropped. The page's main frame is read first, then each child frame on its own
  (in parallel), each held to 3 s; a frame that does not answer in time is left out and counted in a note ("n frames
  did not answer in 3 s"), while a main frame that does not answer fails the read at its deadline with the stage
  timings. An open shadow root's text is read too (closed ones cannot be).
- **Chrome's warnings.** The extension passes two kinds of warning in the work tab (see
  [Chrome's warnings](#chromes-warnings-passed-and-never-passed)), and a warning that cannot be passed ends the read with
  the reason.
- **HTTP authentication** (Basic, Digest, NTLM, a proxy's 407) is cancelled in the work tab and in its pop-ups, never
  answered: the read fails at once with the sign-in advice ("the page did not load
  (net::ERR_INVALID_AUTH_CREDENTIALS)"), and a frame's or a pop-up's challenge only loses that frame or pop-up. A tab of
  yours is never touched. This needs the `webRequest` and `webRequestAuthProvider` permissions; they add no install
  warning beyond the `<all_urls>` one that was already there (not checked on a real install screen).
- **Pop-ups.** A window the page opens (also one a pop-up opens, up to 20 open at once) is recorded, closed with the
  read and counted in the note "the page opened n windows (closed)". Only windows that belong to this read's tab are
  closed: never another read's tab or the marker tab. A tab you open yourself inside the work window during a read (a
  Ctrl+click) cannot be told from the page's pop-up and is closed with the read.
- **Files.** A PDF the tab shows, or a file the page leads to, is fetched again by the extension with your cookies and
  sent in 1 MB pieces (`web.max_bytes` limits it). A download the page starts is taken only when it clearly belongs to
  the read: its address is where the reading tab was going, or its referrer is exactly the page a reading tab shows.
  That download is cancelled, removed from the browser's download list and fetched again, so nothing is left in your
  Downloads folder. Every other download, also one you start from the same site at the same moment, is left alone. A
  read whose download was not recognised fails with "the page ended with nothing to read" (the file stays in your
  Downloads folder); one whose download cannot be fetched again (the answer to a form's POST, or a refetch that answers
  with a page instead of the file) fails with "the browser started a download that cannot be fetched again".
- **Never.** No cookie values, passwords or history leave the browser; CAPTCHAs are never clicked; a tab the extension
  did not open is never navigated, reloaded or closed; `chrome.debugger` is not used (no "being debugged" bar).
  Sonbal's admin page and the hosts in `web.browser.exclude` are blocked in the reading tabs, also through a server
  redirect, which is stopped before the request leaves (`blocked_by_policy`); the daemon also checks the address before
  the read and the final address after it.

### Settings

In `config.yaml`, set by you: the `config` tool reads `web.browser.use` and `web.browser.exclude` but refuses to change
them (also through `web` or `web.browser` as a whole), so a prompt cannot undo a limit you chose.

| Key | Values | Default |
|---|---|---|
| `web.browser.use` | `auto`: your own browser first, then the dedicated one; `extension`: your own browser only (a read it cannot take fails); `dedicated`: the dedicated browser only (the extension is not used) | `auto` |
| `web.browser.exclude` | host names never read in your own browser, each with its subdomains (for example `[mail.example.com, bank.example]`); they go to the dedicated browser | `[]` |
| `web.browser.launch` | `true`: when the paired browser's extension is not connected, Sonbal starts that browser without a window (`--no-startup-window`, in the profile recorded when it paired: the browser's last used profile then, which the admin page can change), and the read waits for the extension. A running browser gets the start handed to it and opens no window. The browser stays running only while its "continue running background apps" setting is on (see the permissions above). `false`: the browser is never started, and a read does not wait for it when it is not running | `true` |

`admin.block_requests` (default `false`, set by you on the admin page's Allowed tab or in `config.yaml`): `true` makes reads, `browser_open` and
connector requests refuse this daemon's admin page (approvals, trade settings, one-time links), and a page that goes there
stops the read. Off, an assistant may read or open the admin page like any page.

Under `network.private_addresses: deny` the extension is skipped: your own browser cannot be put behind Sonbal's address
filter, so the dedicated browser, which can, reads.

A hub (server mode) has no extension of its own: its reads have no extension step and give no install advice. It
renders on attached PCs instead, in each PC's own browser through its extension when one is paired there (see
[Attached PCs](#attached-pcs)).

### When your own browser does not read

The `render` step of your browser has `via: "extension"` (progress messages say "reading example.com in your Chrome" once your browser takes the read).
The dedicated browser reads only when your browser could not run:

| `render` step detail (`via: "extension"`) | When |
|---|---|
| `not installed` | No extension is paired. `next_steps` says ``install the Sonbal extension in your everyday browser: `sonbal browser extension install` `` once per MCP session. |
| `waiting for you to accept the extension (admin page or sonbal browser status)` | The extension waits to be accepted. `next_steps`: `accept the extension connection on the admin page or with sonbal browser status`. |
| `not connected after 35 s (browser started: yes)` (or `no`) | It is paired but did not connect within 35 s (one reconnect period), whether or not Sonbal started the browser. `sonbal browser status` then says "browser started but the extension did not connect (it may be installed in another profile, or the browser may be set not to keep running background apps when closed)" when it was started. |
| `not connected (no wait: a 35 s wait less than 2 min ago failed)` | A wait failed less than 2 minutes ago, so the read does not wait again. |
| `not connected (browser not running; web.browser.launch is false)` | The browser is not running and may not be started: no wait. |
| `skipped (host in web.browser.exclude)` | The host (or a redirect's host) is excluded. |
| `skipped (web.browser.use is dedicated)` | You turned the extension off. |
| `skipped (private addresses are denied; your own browser cannot be filtered)` | `network.private_addresses: deny`. |
| `skipped (time budget)`, `stopped (time budget)` | The read's 90 s render budget (above). |

When your browser did load the page and it is a sign-in page, a members-only notice, an error page (status 400 or more,
"the site answered 404 in the browser") or a bot check that did not clear ("bot check unresolved after 30 s"), the read
ends there and the dedicated browser is not tried: it has none of your sign-ins and would meet the same check.
`next_steps` then says ``sign in with `browser_open(<url>)` in your own browser, then read again`` (or ``pass the check
with `browser_open(<url>)` in your own browser, then read again``).

### Remaining risks

- **A covered work window.** Chrome draws less, and slows timers, in a window that other windows cover completely. The
  page's scripts still run, but a page that fills in slowly can be slower. This is to be measured; if it matters, the
  work window will be kept small in a corner of the screen.
- **Unpacked extensions.** Chrome may limit extensions loaded in developer mode further; a store listing would then be
  needed (not done yet).
- **The first 10 minutes.** While `install` lets a new extension pair without asking, another program running as you
  that reads `sonbal.json` and speaks the protocol could pair first. The admin page and `sonbal browser status` list
  every pairing with its browser and name: remove one you do not recognise.
- **Your other extensions** (an ad blocker, for example) change the pages read the way they change what you see; the
  `steps` cannot show it.
- **History.** The pages read stay in your browser's history (the extension has no `history` permission).
- **Local files.** Chrome and Edge turn "Allow access to file URLs" on for an unpacked extension (one loaded with
  "Load unpacked", as the install steps do); the browser's extensions page shows it under the extension's details.
  - **With it on** (the default), the extension can open and drive `file:` pages, so Sonbal's gate is the barrier
    between a browser control tab and the files on your computer. A tab that opens a file under the Sonbal home, a master
    key file or `/proc` is sent to `about:blank`, and its commands fail `local_file_blocked`. Such a file is never handed
    to a page either (see Uploads under [Your own scripts](browser-control.md#your-own-scripts-sonbal-browser-cdp)). These checks compare paths, real paths (links, junctions and short
    names resolved) and, for the master key files, file identities (hard links). A copy of a home file kept somewhere
    else is just another file to them. The daemon log and `sonbal browser status` note that the setting is on.
  - **With it off,** the browser keeps every `file:` page away from the extension, and the gate's checks become a
    second barrier. Uploads still work: the daemon reads the files and hands them to the page itself, up to 50 MB in all
    per upload. For larger files, turn the setting back on, or use the dedicated window for that work
    (`web.browser.use: dedicated`), which has no such limit.
- **The page hook on a work site.** While a browser control session works on a site, the extension runs a small script
  in that site's pages (all frames, from the start of each document) to report pop-ups Chrome blocked and dialogs shown
  before the debugger attached. It wraps `window.open`, `alert`, `confirm` and `prompt`, and masks what
  `Function.prototype.toString` returns for them, but a script on that site can still tell that the page is hooked: by
  the stack frames of an error thrown through a wrapper (a Proxy's frames show the extension), and by side effects of the
  wrapping. This cannot be removed while the wrappers are Proxies. The script runs only on the sites of control sessions
  (a site is a registrable domain, worked out from a short list of suffixes rather than the full Public Suffix List, so
  on a shared hosting domain it can cover the neighbouring sites too), only for this browser session; it is removed
  whenever the extension connects to the daemon again (the daemon then sets it for its current sessions) and when the
  daemon has been gone for a minute. How far a real site can see
  it is checked in the field run (B1, task 1).

### Chrome's warnings: passed and never passed

Two warnings of Chrome, which a person reading the page would click through, are passed in your own browser; everything
else is not. This changes nothing in your Chrome settings (HTTPS-First, security level, flags): Sonbal presses the
warning's own buttons, as you would.

| Warning | Passed? | How |
|---|---|---|
| HTTPS-First "this site doesn't support a secure connection" (an http address) | yes, with the note `the page was read over an unencrypted http connection (Chrome's HTTPS-First warning was passed)` | The daemon presses "Continue to site" (`사이트로 이동`) with Windows UI Automation. Chrome remembers the choice per host, so later reads of that host meet no warning (and no note). |
| Certificate warning: expired, another name, an untrusted authority (self-signed included), a missing intermediate that Chrome cannot complete | yes, with the `certNote` above | "Advanced" (`고급`), then the "Proceed to <host> (unsafe)" link whose host is the tab's. Also remembered per host. |
| Safe Browsing "dangerous site" | **never**, by any route | The read ends there, final: no other renderer is tried and no server HTML comes back. When the warning's title is recognised (or UI Automation sees the warning when asked to pass another one) the failure is "Chrome's Safe Browsing marked this site as dangerous; Sonbal does not pass this warning"; a block page with another title is "Chrome blocked this page (Safe Browsing, another extension or a policy); Sonbal does not pass it", also final. |
| A revoked or pinned certificate, a site that uses HSTS (Chrome offers no way on: "the warning offers no way on to this site"), an https address blocked with the address as its title ("the page went to an address this browser blocked (another extension or a browser policy)") | never | Not final: the read fails in your own browser with that error, and later routes (the dedicated browser, the server HTML) may still run. The dedicated browser does not pass them either. |

**When your own browser passes a warning, and when it leaves the page to the dedicated window.** A pass takes the focus
for a moment, so your own browser passes a warning only when it has to: for a signed-in site (a site rule with
`login: true`, or a host a `browser_open` sign-in recorded), or when no dedicated browser could read the page next (it is
not among this read's routes, for example with `web.browser.use: extension`, or no browser is installed for it).
Otherwise the read in your own browser fails, not final, with "... it was not passed (left to the dedicated window (the
site is not a signed-in one))", and the dedicated browser reads the address next. The daemon also refuses a pass for such
a read, so an older extension cannot take one. Safe Browsing stays final either way.

**Only while you are idle (Windows).** Before UI Automation selects a tab, opens "Advanced" or presses a button, it checks
that you gave no input (keys, mouse) for 3 seconds (`USER_IDLE_MS`), waiting up to 5 seconds (`IDLE_WAIT_MS`). If you keep
working, nothing is pressed: the pass ends with "the user was using the computer, so nothing was pressed", not final, and
the dedicated browser reads next when there is one. Proving the window only reads its controls and does not wait.

How it is kept safe: the extension decides the kind from Chrome's own signals (an http address blocked with a host title
is HTTPS-First; the listed `net::ERR_CERT_*` codes are certificates; a block with another title is final, any other
error is not passed), moves the read's tab into a small window of its own (unfocused, made for this pass: its first tab
carries a random mark set for this pass, and it holds only that tab and the read's) and asks the daemon, which presses
only visible controls in that window, once it has proved it by the mark, by its having exactly those two tabs, and (for
the press) by the process it belongs to. More than one "Continue" in the window is never pressed, and one ask presses
once. An HTTPS-First tab waits for its turn at `about:blank`, so no warning of another read stays in a window next to a
pass. A window that a page opens and the browser blocks is closed at once. It refuses when a Safe Browsing title or button ("Security
error", "Details", "Dangerous") is on screen, and passes at most once per read. A pass is allowed only for the request's
host or a host the server redirected the main navigation to. After the pass the page is judged again: a Safe Browsing page
that follows is final. The daemon saves the window that was in front and gives it back at once; Sonbal logs each pass.

If the warning cannot be passed the failure says why and what to do: open the address once in your own browser and pass
the warning there (Chrome then remembers it for the site), then read again. When it was your own browser that could not
pass, the dedicated browser reads the address next (it passes certificate warnings itself).

## Rendering in the dedicated browser

**Sonbal's windows try to stay out of your way.** The extension's work window and its pass windows are created without
taking the focus (`focused: false`), and no read focuses them; where Chrome then places them on screen is up to Chrome
and is checked in the field run. Only a warning pass brings its window to the front for a moment, and gives the front
window back at once. The dedicated browser reads headless; when a read asks for a headed window, it starts off-screen
(`--window-position=-32000,-32000`) without taking the foreground, and keeps rendering there like a shown one. A window
you use, `browser_open` for a sign-in, opens on screen and in front, as before (a window place saved off-screen is
forgotten first). A pass window closes only its own tabs; a tab you moved into it stays, and the window with it.

**The browser.** Sonbal starts the installed browser: on Windows Chrome (in `Program Files`, then `LocalAppData`),
else Edge; on macOS Chrome in `/Applications`, else Edge; on Linux `google-chrome`, `chromium` or `microsoft-edge`
(also as `-stable` or `chromium-browser`) on `PATH`. `web.browser.path` in `config.yaml` names another executable
(then no other is tried). You set it in `config.yaml` yourself: the `config` tool refuses `web.browser.path` (also a
change of it through `web` or `web.browser` as a whole), since an AI that could set it could start any program, such
as a file it saved. Without a browser, the `render` step says "no Chrome or Edge was found on this computer" and
`next_steps` says to install one or set `web.browser.path`. A hub (`server.enabled`) keeps its own browser only when one is found
at start (the `:browser` image, see [remote.md](remote.md), or `web.browser.path`); without one its pages are rendered
on attached PCs, and `via: "local"` or `via: "server"` fails with "this hub has no browser" and the advice to use the
`:browser` image, set `web.browser.path`, or leave `via` out.

**Its profile** is `<home>/browser/profile` (`~/.sonbal/browser/profile`), separate from your own browser profile, and
readable by you only (mode 0700; on Windows, a profile outside your user folder gets an ACL for you alone). Its cookies
and sign-ins stay there. `sonbal browser reset` deletes it.

**How it runs.** Sonbal starts the browser like a normal one, not as an automation browser: no
`--enable-automation`, its own `--user-data-dir`, and a DevTools port on 127.0.0.1 picked by the browser
(`--remote-debugging-port=0`, read from the profile's `DevToolsActivePort`). It then attaches with `playwright-core`.
Reads run in a headless browser with the browser's normal user agent (no "HeadlessChrome", client hints to match),
Korean-first languages (`ko-KR,ko;q=0.9,en;q=0.8`) and `navigator.webdriver` off. The visible window keeps your
browser's own languages and user agent. Both are started with `--disable-blink-features=AutomationControlled`:
with a debugging port Chrome otherwise reports `navigator.webdriver` as true, also in the visible window (seen with
Chrome 157), which sign-in pages may take as automation. Chrome may show a bar about an unsupported command-line flag
in the window; you can close it. One browser runs per profile: while the visible window (`browser_open`) is open,
reads open their own tabs in that window, in the background (the tab you are on keeps the focus), and close them after
use. When the window opens while reads run in the headless browser, it waits up to 15 s for them to finish (5 s, plus the scroll's 2 s and a thin page's 8 s) before the
headless browser is replaced. A headless browser closes after 5 minutes without a read; the visible window stays until
you close it. Both close when the daemon stops. A browser left running by a daemon that was killed is closed when the
next daemon starts.

**The DevTools port.** It listens on loopback only, so other computers cannot reach it. But any program running on this
computer can find it and drive the dedicated browser, with its sign-ins, while the browser runs, as with any browser
started with a debugging port. Treat the dedicated profile like a signed-in browser of yours. (Talking to the browser
over a pipe, `--remote-debugging-pipe`, instead of a port is later hardening.)

**Tabs.** 4 at once (`web.browser.tabs`, 1-16). One tab per site at a time: a second read of the same host waits for
the first, and further reads of that host wait in line, first come first served, with no limit on the line and no
`rate_limited` answer. A waiter holds no tab. It leaves the line when its caller cancels, or when fewer than 10 s of
the read's budget would remain for the next renderer: its step then says "skipped (the same site was busy)" and the next
renderer reads (the server HTML, with that note, when none can). Parallel reads of one host are what bot protection reacts
to; a single read is never cut short by another.

**Waiting.** The page gets 30 s to load (a site rule's `wait` sets `until`, `load`, `domcontentloaded` or
`networkidle`, and `extra_ms` on top), then a moment for a redirect or a download its scripts start. Every read has a
deadline made of its waits plus 10 s: a page whose scripts never return fails with "the page stopped responding within
n s", a browser that closes mid-read with "the browser closed during the read".

**Downloads.** A page that starts a download (a link a script follows, or an address that answers with an attachment)
gives the file, which is converted like a direct answer: an attachment behind a JavaScript redirect is read as the PDF
it is, not as an empty page. A download, or a rendered page, larger than `web.max_bytes` is `bad_request`; the download
is cancelled as soon as the browser reports passing the limit (a little more may have arrived by then).

**Dialogs and pop-ups.** In both browsers a page's `alert`, `confirm` and `prompt` are answered as a person who came
to read the page would: `confirm` with OK, `prompt` with its default value, `alert` at once. In your own browser this is
done in the work tab only (also in its frames), before the page's first script: the dialogs script acts on the token
the work tab's rule adds as a `Server-Timing` entry. Where the entry may be missing, the dialogs are answered from the
moment the document commits instead, which a script at the very top of the page can beat: a page a service worker
answers carries no entry; whether the rule applies to a page loaded from the browser's disk cache is not verified; and
`serverTiming` may be limited to secure contexts in some browsers (plain `http://` pages; in the tests Chrome showed
it there). The answered dialogs are kept where the page cannot change them (a copy is all it can get), so a page cannot
add dialogs to the note that it never showed. Chrome itself
would cancel a dialog in a window that is not in front, so a page asking "continue?" first used to send the read away. The note "the
page showed n dialogs, answered as a person reading it would ..." quotes up to 5 of them (200 characters each; "20 or
more" for a page that shows them in a loop). A `beforeunload` ("leave site?") dialog is dismissed. A page's
`window.open` without a click is stopped by the browser's pop-up blocker (seen in the end-to-end tests). A window a page
does open, also one a pop-up opens, is recorded, closed with the read (at most 20 kept open; more are closed at once and
still counted) and counted in the note "the page opened n windows (closed)"; a pop-up to the admin page or an excluded
host stops the read. A site behind HTTP authentication (the browser's own user name and password dialog, Basic, Digest,
NTLM, a proxy's 407) is cancelled, never answered, and fails at once with the sign-in advice: sign in once with
`browser_open(<url>)`, which your browser then remembers for its session. Only the read tab's main document fails the
read; a frame's or a pop-up's challenge is cancelled and costs only that frame or pop-up. Sonbal never types a password.

**Load, frames and shadow roots.** `load` is waited for only 10 s after the document is ready; a page whose `load` never
fires (an image request that never ends) is read from what is there. The page's frames are collected in parallel, each
bound to 3 s (50 frames at most); a frame that does not answer is left out and counted in a note. Open shadow roots are
read (nested ones too); closed ones cannot be. A static "Access Denied" page from an edge server (a short page naming
no check to pass) is judged a block page at once, without the 30 s wait, because waiting never clears it: the read goes
to the next renderer or fails with "the site refused access (a static block page; waiting does not clear it)". It is
not a bot check: the browser does not rest on the host (no cooldown), the advice is "the site refuses access to this
page: try again later, or read the same content from another source (say so)" (not `browser_open`), and an empty
result names "a block page" as its likely cause. A real challenge ("Just a moment...") keeps its wait.

**Certificate warnings.** The dedicated window turns certificate errors off for the read's own tab only, and only for
these Chrome errors: an expired or not yet valid certificate (`ERR_CERT_DATE_INVALID`), a certificate for another name
(`ERR_CERT_COMMON_NAME_INVALID`), and one from an authority Chrome does not trust, which includes a self-signed one and
a server that left out its intermediate (`ERR_CERT_AUTHORITY_INVALID`). The setting stays on for the whole read of that
tab (late images and frames of the page load too) and is turned off at the end. The result carries the note
"the connection's certificate could not be verified (<kind>); the page was read anyway". Every other error (revoked, a
pinned or HSTS error, a blocked page) is not passed. Chrome does not let a person pass a warning for an HSTS site, so the
daemon first asks the same address once (headers only, 5 s, no cookies) and, when the answer carries
`Strict-Transport-Security`, fails with "the site uses HSTS and its certificate is not valid; Chrome does not allow
passing this warning" (the preload list is not checked; a failed probe passes the warning). Safe Browsing's dangerous
site warning is never passed, in either browser: any main-frame block by Chrome in this window ends the read with
"Chrome blocked this page (Safe Browsing, another extension or a policy); Sonbal does not pass it", and no other renderer
or server HTML is tried after it.

**Bot checks.** The browser waits at most 30 s for a check to clear by itself ("a bot check cleared by itself while
the browser waited" in `notes`). It never clicks or solves anything. A check still there after 30 s fails the browser
read ("bot check unresolved after 30 s", or "still a bot-check page in the browser"), and the browser rests on that
host for 15 minutes: reads meanwhile skip it at once with the step "skipped (bot-check cooldown, n min left)" (`cause:
rate_limited`). The rest is kept in the home (a restart keeps it) and ends at the next successful browser read of that
host. `next_steps` says: open it with `browser_open(<url>)`, pass the check in the dedicated window, then read again;
while the browser rests, also that `fresh: true` tries it before the 15 minutes are up.

**Sign-in pages and signed-in sites.** A page that is a sign-in page goes to the browser, which holds the sign-ins you
made in the dedicated window. The sites you signed in to there (below) and hosts that a site rule marks `login: true`
are "signed-in sites": their pages are read directly first (they can be public), and a direct answer that is a sign-in
page, or a short page with a members-only notice (above), goes to the browser (a browser read that fails for another
reason, such as a crash, gives the server HTML with "the page needs a browser (members-only notice)" in `notes`). A
members-only page with more text than that, or a notice in other words, comes back as it is: if a signed-in site
answers a direct read with a members-only notice, read it again with `via: "browser"` and `fresh: true`. A browser
answer that is still a sign-in page, or still a short members-only notice ("still a members-only notice in the
browser" in the `render` step), fails with `upstream_error` "the page asks to sign in, also in the browser" and
`next_steps` "sign in with `browser_open(<url>)` (choose "keep me signed in" or similar), then read again": the
sign-in is missing or has ended, so sign in again in the dedicated window.

**The module download.** `playwright-core` (version 1.66.1) is not part of the Sonbal download. The first browser read
downloads it (about 3 MB, 14 MB unpacked) from the npm registry into `<home>/modules/playwright-core@1.66.1/`,
checks it against the integrity hash pinned in Sonbal, and unpacks it; nothing else is installed and no `npm` command
runs. Meanwhile a read that asked for progress reports "preparing the browser module (3 MB to download)". A first read
that takes longer than 90 s comes back as its server HTML with "the browser (or its module) is still being prepared;
try again in a minute" and `retry_in_s: 60` while the download goes on. A failed download skips the browser with its
cause and is tried again on the next browser read. `sonbal browser status` shows the module's state.

**`network.private_addresses: deny`.** The browser runs behind a small proxy inside the daemon
(`--proxy-server=127.0.0.1:<port>`, loopback included through it). The proxy resolves every name itself and connects
only when all its addresses are public, so redirects, frames, the page's own requests and DNS rebinding are covered;
WebRTC is limited to proxied connections. A refused top-level address is `blocked_by_policy`; refused requests of a
page are listed by host and port (never a path) in the `render` step and a note ("parts of the page may be missing").
A page rendered without the filter is not served from the cache under `deny`. If the dedicated window was opened
before the setting changed, reads fail with "the dedicated window is open without the address filter" until you close
it.

**Never read.** The daemon's own admin page is never loaded in the browser, also when a page navigates there
(`blocked_by_policy`, `setting: "admin_page"`).

**On a hub.** A page the hub rendered in its own browser is never served from the cache to an attached session, and
an attached session's page that went to a PC-side address in the hub's browser is refused. A page a PC rendered is
served from the cache to that PC's sessions (so the later parts of a long page come at once), and to sessions whose
reads go to that PC first (it recorded the site's sign-in); not to another PC's sessions. Rendering on attached PCs
is described next.

## Attached PCs

On a hub (home server, [remote.md](remote.md)), a page that needs a browser is rendered on a PC attached to it. The
hub sends that PC a `browser.read` job; the PC reads the page with its own browsers (your everyday browser through the
Sonbal extension when one is paired there, else its dedicated browser), on its own network, and sends the page or file
back. The hub converts, caches and audits it as usual. The `render` step says where: `via: "pc"`, detail "200
text/html, n bytes; on <PC name> with extension" (or "with dedicated window", with the PC's earlier attempts in
brackets), and the answer's `via` is `pc`.

**Which renderer, in order:**

1. The PC whose dedicated window recorded a sign-in to the site (a `browser_open` there), when it is online.
2. An attached session's own PC.
3. The hub's own browser, only when the hub has one (the `:browser` image or `web.browser.path`).
4. For any other session (claude.ai through the hub, the hub's own clients), the PC a person used last; a PC silent for
   over 45 s is skipped, and one whose extension is paired comes first (its browser has your sign-ins).

Each PC is tried once. A PC's own browser has the last word, as your own browser has on a PC: a sign-in page, a
members-only notice or a bot check it could not get past ends the read with `browser_open` advice, and the hub's own
browser is not tried after it. A PC that does not answer within the navigation limit plus 15 s fails its step with
"the PC did not answer (last signal n s ago)", and the next renderer is tried. A PC's own failure keeps its cause and
reads "the PC could not do it: ...": every renderer on the PC busy with the site is a busy skip (step "skipped (the same site was busy)"), never `rate_limited`; a connection it could not make is `unreachable`, a size cap keeps
`setting: "web.max_bytes"`.

**PC-side addresses.** An attached session's address on its PC's own network (`localhost`, a private IP, a name
without a dot, `.local`, `.lan`, `.internal`, `.localhost`, `.home.arpa`) is fetched by that PC with a `web.fetch` job:
the `fetch` step says `via: "pc"`. Its redirects are followed on the PC. If it needs a browser, only that PC renders it
(never another PC or the hub's browser, which would load the address on the wrong network). Such results are cached per
PC: another PC's session does not get them. `via: "pc"` from an attached session means "on my own PC": it fetches and
renders there for any address. A public page the hub reads that redirects to a PC-side address is still refused
(`bad_request`): only an address you give, or `via: "pc"`, goes to the PC.

**The hub's own addresses.** From any other session (claude.ai, the hub's own clients), `localhost`, a private IP or a
local name is the hub's own network. It is never sent to a PC, which would read its own network under the same name;
the `pc` render step fails with "this address is on the hub's own network ...", and only the hub's own browser renders
it.

**Limits.** A PC reads with a navigation limit of at most 60 s and sends at most 20 MB (a larger file is refused on the
PC, "larger than 20 MB"). The PC applies the stricter of the hub's `network.private_addresses` and its own. Cookie
values never leave the PC: only the registrable domains of the sign-ins in its dedicated window are sent to the hub
(each new one at once, and the whole list each time the PC connects, including ones recorded before it was attached),
which then sends reads of those sites to that PC first. The hub's admin page is never read, also not when a page on the
PC went there.

**What a PC can do.** Each PC tells the hub its capabilities when it connects and whenever they change (checked every
60 s): `web.fetch` always, `browser.read` and `browser.open` when it has Chrome or Edge or a paired extension, and
`browser.own` with a paired extension. `sonbal server nodes --json` lists them.

**When no PC can render:**

| `render` step (`via: "pc"`) | What to do |
|---|---|
| "no attached PC is online to render this page" | Start Sonbal on an attached PC (with Chrome or Edge, or the extension), then read again. The answer is the server HTML with a note, or `unreachable` when there is none. |
| "your PC has no browser to render with (install Chrome or Edge, or the extension)" | Install a browser or the extension on that PC. |
| "this address is on the hub's own network ..." | The address is the hub's; give the hub a browser (`:browser` image) or read it on the hub's machine. |
| "the PC did not answer (last signal n s ago)" | The PC went away during the read; read again when it is back. |

**`browser_open` from claude.ai or an attached session** opens the address on a PC: an attached session's own PC,
otherwise the one used last. The PC shows it in its own browser through the extension when reads of the address go
there, else in its dedicated window, within 13 s. The answer's data is `{opened_on: "<PC name>", where: "extension" |
"dedicated"}`; sign in there, then read again (a sign-in in its dedicated window is recorded for that PC, so reads of that
site go there first). With no PC
online it is `ok: false`, "no attached PC is online to open this page"; with that PC online but without a browser,
"your PC has no browser to open this page in (install Chrome or Edge, or the extension)". A failure on the PC comes
back with its cause and its own advice (start the browser, accept the extension).

## `browser_open`

`browser_open(url)` shows an address for you to sign in or pass a bot check that does not clear by itself, in the
browser `read_url` reads that address with. When reads of the address go to your own browser (an extension is paired,
and not `web.browser.use: dedicated`, `network.private_addresses: deny` or a host in `web.browser.exclude`), the
extension opens it in a new tab of your own window and the answer is `{opened, window: "your browser", browser:
"Chrome 157"}`: the sign-in simply stays in your browser, so read again afterwards. A paired extension that is not
connected is waited for as a read waits (its browser is started when `web.browser.launch` allows, at most 35 s); when it
does not connect, the answer is `ok: false` with the reason (the read's step text, such as "not connected after 35 s
(browser started: yes)") and what to do (start the browser, accept the extension), and the dedicated window is not
opened: `read_url` would not use a sign-in made there. Under `web.browser.use: extension` with nothing paired the answer
is `ok: false` with the install advice. Otherwise (under `auto` with nothing paired, and the cases above) it is the
dedicated browser as a visible window on this computer, as described below. That answer is `{opened, window:
"dedicated", downloads}`. It answers at once (after the wait for an away extension); the AI
never types passwords or solves checks. From claude.ai through a hub, or from an attached PC's session, it opens on an attached
PC instead ([Attached PCs](#attached-pcs)). A remote session on a daemon that is not a hub is refused ("the dedicated
window opens on the machine you use, and this computer is not a hub with attached PCs to open it on"); run `sonbal
browser open <url>` on the computer where Sonbal runs. It refuses what a
read refuses (not http(s), the admin page while `admin.block_requests` is on, a private address under `deny`). A headless browser is replaced by the
visible window; under `deny` the window runs behind the address filter.

- **When you are done,** close the tab (or the window). The sites you signed in to are recorded then: the registrable
  domains (such as `naver.com`) of cookies created in the window since you opened it, but only of sites your own tabs
  went to (every redirect of a sign-in included), so a page a read renders in the window or a tracker's cookie does not
  count. Only cookie names, domains and paths are compared; no cookie value is kept or recorded. A notice says which
  sites were recorded. They are kept in the home and cleared by `sonbal browser reset`. Then read again (`fresh: true`
  right after a bot check).
- **Choose "keep me signed in"** (or similar) when you sign in. Closing the window ends the browser, and a sign-in
  that lasts only while the browser runs (a session cookie) ends with it: the site is still recorded as signed-in,
  but its pages may ask to sign in again. `browser_open`'s answer says so too.
- **Downloads** you start in the window go to your Downloads folder (the system's known folder; on Windows the one
  Explorer shows, even when moved), or to `web.browser.downloads_dir` when set (an absolute path; a leading `~` is your
  home folder; set it in `config.yaml` yourself, as the `config` tool refuses it). When the system names no folder that
  exists (on Windows, when PowerShell gives none), `<home>/Downloads` is used and the folder is looked up again the
  next time (the next `browser_open` or download). An existing name gets " (1)", " (2)", ... and a notice gives the path. Files a read's tab downloads
  are the read's.
- While the window is open, the daemon does not stop for idleness.

## Renderer plugins

Renderers you add yourself: a folder with `plugin.yaml` and an ES module, installed with `sonbal plugin add <folder>`.
In `via: "auto"` they come after the built-in renderers (on a hub after the PCs and the hub's own browser), in the order
of `web.renderers`, then by install time; `via: "plugin:<id>"` uses one alone. Two come with the repository: a
Cloudflare Browser Run route (your Cloudflare token) and a patchright stealth example. See [plugins.md](plugins.md).

## Browser control

Driving tabs, not only reading them, has its own guide: [docs/browser-control.md](browser-control.md). It covers the
eight browser tools, `sonbal browser cdp` for your own Playwright or Puppeteer scripts, sessions, uploads and downloads,
saved logins, keyboard and mouse input, quiet mode, hubs and attached PCs, the admin page's Browser control panel, your
limits and troubleshooting.

## The command line

| Command | What it does |
|---|---|
| `sonbal browser open <url>` | The same as `browser_open`, from a terminal on this computer: in your own browser when reads of the address go to it (a paired extension that is away is waited for, at most 35 s; when it does not connect it fails with what to do), else in the dedicated window. The first run of the dedicated window may download the browser module. |
| `sonbal browser status [--accept <n>]` | The browser found (or why none), the profile and whether it exists, whether the browser runs (headless or visible), the browser module's state (installed, missing: downloaded on the first browser read, or damaged: installed again then), and the signed-in sites. Then the extension: its folder and installed build, the admin port it connects to, each pairing (name, browser and version, profile, connected or last seen, the default), the extensions waiting to be accepted (numbered), and how the last wait for an away extension ended. `--accept <n>` pairs waiting extension `n`. |
| `sonbal browser reset` | Closes the dedicated browser, deletes its profile with its cookies and sign-ins, forgets the signed-in sites and empties the web cache. It asks first; `--yes` skips the question. The browser module stays. The extension's pairings stay. |
| `sonbal browser extension install [--browser chrome\|edge] [--wait]` | Installs or updates the extension's folder, lets a new extension pair without asking for 10 minutes, opens the browser's extensions page, prints the three steps and waits for the connection (above). `--wait` waits for another browser or profile even when one is connected. |
| `sonbal browser extension reset [--yes]` | Removes every extension pairing and closes their connections (asks first), and ends the 10 minutes of `install`. An extension pairs again when you accept it (admin page or `sonbal browser status --accept <n>`) or after `sonbal browser extension install`: use it to start pairing over, and remove a single pairing on the admin page. |
| `sonbal browser cdp [--session <name>]` | Prints the CDP address of a browser session for Playwright's `connectOverCDP` or another CDP client ([Browser control](browser-control.md#your-own-scripts-sonbal-browser-cdp)). `sonbal browser events` shows the session's event log, and `sonbal browser status --cdp` the gate and its sessions. |

## Failures

A read that produced nothing is `ok: false` with `cause`, `error`, `steps` (the attempts) and `next_steps`. A partial
result is never filled in silently from somewhere else.

| cause | when |
|---|---|
| `bad_request` | a bad address or argument, a file over a size limit (`setting: "web.max_bytes"`, also for a download or a page in the browser), a format that cannot be read (an unknown binary, an HWP 5 document the converter cannot read), a PC-side address from an attached session whose PC cannot fetch it (or reached by a redirect of a read on the hub), `via: "local"` under `web.browser.use: extension`, `via: "pc"` or `via: "server"` on a daemon that is not a hub |
| `blocked_by_policy` | `network.private_addresses: deny`, or the admin page (`setting` says which); the dedicated window opened before `deny` was set; in your own browser, a reading tab sent to the admin page or an excluded host |
| `unreachable` | the name does not resolve, the connection failed or timed out; in the browser: no Chrome or Edge, the module download failed, the page stopped responding, the browser closed during the read; your own browser could not take the read and nothing else could (above); on a hub, no attached PC could render ("no attached PC is online to render this page", "your PC has no browser to render with", "the PC did not answer"), "this hub has no browser" for `via: "local"` or `"server"`, "no attached PC is online to open this page" and "your PC has no browser to open this page in" for `browser_open` |
| `upstream_error` | the site answered an error (`http_status`, and the first 200 characters of the error page's text in `error`), or a conversion failed or ran out of time; a page with no text and no content image after all routes ("the page shows no text (likely: ...)"); the site's "page not found" page sent with status 200, a soft 404 (`the site answered with its "page not found" page (with status 200)`); a bot check the browser could not wait out; a static refusal page with no check to pass (`the site refused access (a static block page; waiting does not clear it)`, no cooldown follows); a page that asks to sign in, also in the browser; in your own browser, the reading tab or the work window was closed during the read |
| `rate_limited` | the site answered 429, or 503 with `Retry-After`: `rate_limited: true` and `retry_in_s` (from `Retry-After`, else a rate-limit reset header, else 60); the browser rests on the site after a bot check; the site blocked this network and no request goes there until the rest ends (above). A read of a site that another read has open waits in line instead (see "Tabs"); it is never `rate_limited` |

`next_steps` says what to do next for each case: a file that cannot be read as text here (an unknown binary, a damaged
or password-protected PDF, an HWP 5 document the converter cannot read, a document over a size cap) can be kept as is
with `save_original: "name"`; a conversion that ran out of time or found the converter busy can be tried again
later; an answer over `web.max_bytes` names the setting (`setting: "web.max_bytes"`) and how to raise it with
`config`; a bot check or a sign-in page names `browser_open(<url>)`; a browser read that failed for a passing reason
(it crashed, it timed out) says to call again in a moment and, if it fails again, to read the same content from
another source and say so.

### Limits worth knowing

These are the places where reading does less than it may seem to, so a result is not taken for more than it is.

- **A slow read may come back later, and a busy site line is a skipped step.** A read has its own 90 s render budget, but a client's
  call budget can be shorter: on a client with a 50 s answer budget (the default for the Claude desktop app, claude.ai and
  unknown clients) a read still running at 50 s answers `still_running` with a `call_id`, keeps reading, and its result
  comes with the next call (`late_results`) or from `call_result(call_id)`; do not send it again. The browsers' same-site
  line is the daemon's (`core.queue`), a different line from the direct fetch's 1 s pacing per site. A read that leaves
  it busy gets the step "skipped (the same site was busy)": a skipped step, never `not_executed`, and the next renderer
  reads. See `help("calls")`.
- **Safe Browsing is never passed, and a direct read never sees it.** A page read directly (without any browser) cannot
  tell that Chrome would have warned. A fresh dedicated profile may not have Chrome's Safe Browsing list yet. A page
  title that is an IDN or unescaped display form fails closed (as final) rather than passing. Chrome's asynchronous
  real-time Safe Browsing lookup (a warning shown after the page has committed) was not measured: the test pages of
  the W6 measurement were on Safe Browsing's hash list, which warns before the page loads.
- **Passing warnings in your own browser works on Windows only, and only with Chrome in Korean or English.** The daemon
  presses the buttons with UI Automation by name. Other languages and other systems do not pass (macOS and Linux read
  with the dedicated browser instead). The work window comes to the front for a moment, once per host, because Chrome
  remembers the pass for that host. An old work page (an older build, which sets no mark), or a first tab that you moved
  or typed into, is not passed. An HSTS site cannot be passed.
- **HTTP authentication is cancelled, never answered; pop-ups are closed** (20 kept open at most); a tab you open
  yourself inside the work window during a read is closed with it. The dedicated browser cancels the challenges of
  documents (the page, its frames, its pop-ups) only: a sub-resource's challenge (an image, a script) is not cancelled,
  may show Chrome's dialog, and that resource is missing.
- **Frames:** 8 fetched directly (same-origin only, 30 s in all), each browser frame 3 s, 50 frames at most. A frame that
  is slower is missing from the text, with a note. Cross-origin frames are text only in the browser routes.
- **Empty and short pages:** an HTML page with no text and no content image fails; under 200 characters it carries a
  note. A static deny page is judged a block page at once. A page with only closed shadow roots, canvas text or images of
  text shows no text.
- **The install warning.** The extension asks for `webRequest` and `webRequestAuthProvider` (to cancel HTTP
  authentication). Chrome's permission list documents no extra install warning for them beyond the `<all_urls>` one
  that the extension already shows; this was not checked on a real install screen.
- **The install warning for browser control.** The extension also asks for `debugger` (Chrome words it as access to
  the page debugger backend), `contentSettings`, `offscreen` and `clipboardWrite` ([details](browser-control.md#the-extension-and-its-permissions)). `debugger` is used only on tabs that a browser control
  session takes; Chrome shows its debugging bar on them. This is the one exception to "reads never touch a tab the
  extension did not open". `contentSettings` allows pop-ups for control sessions' sites only. `offscreen` holds the
  hidden document of the clipboard feature (B4). The exact Chrome wording of these warnings was not checked on a real
  install screen. `minimum_chrome_version` is 125 (child-session commands need it).
- **Same-site reads wait in line.** A queue wait counts against the read's 90 s; a waiter that would leave less than the
  next renderer's minimum goes on without waiting.

## Site rules

A site rule tells the reader how to treat one site. Built-in rules cover Naver blogs (rewritten to the mobile post page
with its main container), Naver news articles (article addresses only: `/mnews/article/{oid}/{aid}`,
`/article/{oid}/{aid}`, `/main/read.naver` and their ranking forms; section and home pages are read without a rule), Naver finance and KRX data pages (`render: always`), Coupang, Naver Shopping
(with smartstore and brand stores), Gmarket and Auction, and SSG (`direct: false`), Kakao Map and Megabox's movie lists (`direct: false` and
`render: always`: their server HTML holds an empty "no results" or "0 movies" that their scripts fill in), and arXiv `/pdf/` addresses (read
as PDF). Users and the AI add rules with `web_rule_add`; they take effect at once.

```yaml
id: example_docs                     # lowercase letters, digits and underscores; the file name is <id>.yaml
match:
  hosts: [docs.example.com, m.docs.example.com]   # exact host names, no scheme, port or path
  paths: ["/{section}/{page}", "/print/**"]       # optional path templates (below); without paths, every path matches
rewrite: "https://m.docs.example.com/{section}/{page}"   # optional; {name} from a template capture or a query parameter
extract:
  main: "#content, .article-body"    # CSS selector of the main text
  title: "meta[property='og:title']@content"      # a selector, with @attribute to take an attribute
  image_attr: [data-lazy-src, src]   # where image addresses are (lazy-loading attributes first)
  drop: [".ad", ".related"]          # removed before converting
  last: [".link-card"]               # moved to the end
render: auto                         # never | auto | always
wait: { until: networkidle, extra_ms: 2500 }      # how the browser waits for the page (load, domcontentloaded, networkidle)
min_text: 80                         # fewer characters in main: the rule's selectors are dropped (with a note)
login: false                         # true: a signed-in site (a sign-in page there goes to the dedicated browser)
direct: false                        # false: never fetch it directly when a browser can read (below)
format: pdf                          # the format when the bytes leave it open: html, pdf, hwp, hwpx, docx, xlsx, image, json, text, binary
browser:                             # for the browser tools only; the reader ignores it
  recipes: "Search with the box at the top; results load as you scroll."   # tips, at most 4000 characters
  dialogs: { confirm: dismiss, prompt: { text: "0000" } }   # accept | dismiss | ask | {text}, per kind
```

**The `browser` field** is for the [browser control tools](browser-control.md), not for reading:

- `recipes`: plain-text tips for the AI working on the site. The tools give them once per session and host, as a hint,
  the first time a call finds its tab on that host; `help {topic: "browser", site: "<host>"}` shows them.
- `dialogs`: how JavaScript dialogs on the site are answered (`alert`, `confirm`, `prompt`, `beforeunload`, each
  `accept`, `dismiss`, `ask` or `{text}`). It wins over `browser.dialogs` in `config.yaml` (default and per site), and
  loses to the session's policy (`browser_dialog policy`) and the call's `on_dialog`.
- `login` (`submit`, `success_url`, `success_text`) is read by `browser_login`; `quiet: true` makes the site's tabs quiet ([quiet mode](browser-control.md#canvas-remote-desktops-and-quiet-mode)).
- A rule that holds only `match` and `browser` is the browser tools' alone: the reader does not apply it, so it changes
  nothing about how the site is read.

**Path templates, not regular expressions.** `paths` are matched against the address's path only (the query string is
not part of it; a `rewrite` can still use query parameters by name):

- a literal segment matches itself (Korean text may be written as is: `/블로그/{id}`);
- `{name}` matches one segment and captures it (one per segment, with literal text around it allowed:
  `/item-{id}.html`);
- `*` matches one segment without capturing;
- `**` matches the rest of the path and is allowed only as the last segment;
- a trailing `/` is ignored. A template is at most 200 characters; a path over 2000 characters matches no template.

There is no regular expression from a user anywhere, so a rule cannot make a read hang.

**`direct: false`** is for sites whose bot protection blocks your network for a while after one non-browser request
(Coupang's search answered "Access Denied" to the user's own Chrome for a while after a direct fetch): the direct fetch
is skipped (a `fetch` step "skipped") and the page goes straight to the browser, when one can read here (the extension
or the dedicated browser; `via: "direct"` still fetches). Sites learn this by themselves too: when a direct read is
refused by bot protection (a 401, 403, 406 or 418 page, or a bot-check page) and a browser then reads the page, the host is
read in the browser first for 7 days (kept across restarts).

**How rules apply.** User rules are tried first, then built-in ones; the first rule whose host and path match, and whose
`rewrite` can be filled, applies. If its `main` selector matches nothing, or finds fewer than `min_text` characters, the
page is converted without the rule's selectors, with a note and a failed `rule` step.

**Tools and files.**

- `web_rule_add(id, definition)`: `definition` is YAML text or an object. A rule with the id of a built-in rule replaces
  it (the answer says so). Errors come back with their YAML line. A rule file is at most 64 KB.
- `web_rule_remove(id)`: removes a user rule; a built-in rule with that id is active again. Built-in rules cannot be
  removed, only replaced.
- User rules are files in `<home>/web/<id>.yaml`. A hand-edited file is picked up by the next read (the folder is
  checked at most once a second). A file that does not load is skipped with a notice giving the cause (a built-in rule
  with that id stays active).
- On a hub, user rules are copied to attached PCs with the other settings.

## What arrives later

| Stage | What it adds |
|---|---|
| Later | The extension in the Chrome Web Store and Edge Add-ons (no developer mode needed) |

## Checking against real sites

`node scripts/field-recheck.mjs --list <file> --out <dir> [--home <dir>]` re-reads a list of addresses (JSON lines:
`{ "url", "group": "false_fail" | "false_success" | "warning" | "random", "baseline_ok"? }`) through the built shim and the
real home, so the everyday browser's extension takes part, at most 4 reads at once and one per host. It refuses a list
or an output folder inside the repository (exit 2), prints counts only, and writes `results.jsonl` and `summary.json`
(success rate and failure causes of the earlier false failures, the share of earlier false successes that now have
content or a named cause, warnings, random successes against `baseline_ok`, and reads over 90 s). The script holds no
site names; the list is yours.

`npm run live:web` (after `npm run build`) reads 24 public pages in a temporary home and prints a table: the 19
comparison sites of Markdown MCP, two Korea Power Exchange attachments (a PDF and an HWP 5 file), and three content
pages (a Naver blog post, a Korean and an English news article; the MDN Fetch API page counts as a fourth) whose
expected text comes from the article body and which fail when the article falls back to the whole page. Each row says
what this version is expected to do (`ok`; `render` for pages that need a browser, whose expected text must come back;
`w2` for HWP 5; `none` for a site that refuses every automated reader), the route that gave the answer (`direct`,
`local`) and whether it did; the last lines count the routes. The first browser read downloads the browser module into
the temporary home. News and blog posts can be taken down; replace one that is gone with another public post of the
same kind. It is not part of the automated tests: run it on your own PC, whose network is the point. `--only <regex>`
picks sites by id and `--json` prints the rows and totals as JSON.
