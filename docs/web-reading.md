# Reading web pages

`read_url` reads a web address into Markdown. `read_image` returns one image as an image block. Both run in the Sonbal
daemon, on your machine and network; no outside reading service is used.

A plain page is fetched directly. A page that needs a browser (JavaScript, a bot check, a sign-in) is read in your own
Chrome or Edge, with the sign-ins you have there, when the Sonbal extension is installed. Otherwise Sonbal's dedicated
browser reads it: the installed Chrome or Edge with a separate profile.

`help("web")` gives a short form of this guide to the assistant. Driving a page rather than reading it is
[Browser control](browser-control.md).

## What it reads

| Format | Result |
|---|---|
| HTML | The main text (`mode: "article"`, default) or the whole page (`mode: "full"`): headings, lists, links, images, tables, code. When article extraction would lose too much, more of the page is given and `notes` says so. |
| YouTube | A video: its facts (channel, date, length, views) and description. A search, a channel or a playlist: the first entries with length, views and age, without a browser; `render: "always"` scrolls for more. |
| Search page (Naver, DuckDuckGo) | Each result once: title with address, site, date, text. Advertisements and pictures are left out. |
| PDF | The text layer, pages separated by `---`. A scan has no text; a note says so. |
| DOCX, ODT, HWPX | Text and tables. |
| PPTX | Each slide under its number and title: texts, tables, the numbers behind charts, the words of diagrams, speaker notes. Pictures are counted, not read. |
| HWP 5 | Text and tables, no pictures. The first read downloads a converter module of about 4 MB. Encrypted and distribution-only documents cannot be read. |
| XLSX, XLS | Each sheet as a table, up to 30,000 rows and 500 columns a sheet and 200,000 cells a workbook; a note says how many rows were left out. XLS files of Excel 5 and later are read; one locked with a password is not. |
| JSON, text | As they are. |
| Image address | A link; see it with `images: "attach"` or `read_image`. |

For one point of a long page or document, `search: "words"` gives only the places that have them, each with its heading and
its offset; `offset` without `search` reads on from there.

When the address is not known, a search page is the first read: `https://search.naver.com/search.naver?query=<Korean words>` or
`https://html.duckduckgo.com/html/?q=<words>`, then the address of a result. A guessed address is often answered with the
site's front page; `notes` says so.

Other binary files are refused with their type and size; `save_original` keeps them. The format is judged from the file
itself, so an attachment with a wrong content type still reads.

## Arguments

| Argument | Values | Default |
|---|---|---|
| `url` | http or https, at most 4096 characters, no user name or password in it | required |
| `mode` | `article`, `full` | `article` |
| `render` | `auto`; `always` (use a browser); `never` (server HTML only) | `auto` |
| `via` | `auto`; `direct` (never a browser); `browser` (browsers at once); `local` (the dedicated browser only); on a hub also `pc` and `server`; `plugin:<id>` for a [renderer plugin](plugins.md) | `auto` |
| `search` | Words, in the page's language: only the places that have them, each with its heading and offset | |
| `table` | Words of a table's heading or columns, or its number: only that table. `where` and `fields` keep some of its rows and columns | |
| `links` | `short` (addresses without tracking parameters), `none` (link text only), `full` (as on the page) | `short` |
| `images` | `links`, `none`, `attach` (image blocks as well) | `links` |
| `max_images` | 1 to 5, with `images: "attach"` | 3 |
| `fresh` | `true` skips the 5-minute cache, and tries a browser that rests on the site after a bot check | `false` |
| `save_original` | A name (`report` becomes `report.pdf`), or a folder ending in `/` to keep the received name | |
| `save` | Writes the whole Markdown to this file instead of answering it; with `table` and a `.csv` name, that table. A name without a format gets `.md` | |
| `max_chars`, `offset` | The size and start of the part returned | 45000, 0 |

If a page reads badly, try `render: "always"`, `mode: "full"` and `fresh: true` together before giving up on it.

An address of law.go.kr that names an article (`/법령/민법/제750조`) gives that article only.

## The answer

- `data` is the Markdown; `title`, `final_url`, `format` and `retrieved_at` describe it.
- `via` is the route that worked: `direct`, `extension` (your own browser), `local` (the dedicated one) or `pc`.
- `steps` lists every attempt with its cause, so a fallback is never silent.
- `notes` says what to keep in mind: a cut result, passages or table rows that were left out and how many, very little text, a browser read that failed (then `data` is the server
  HTML only), a certificate that could not be verified.
- `page.next_offset` means there is more. Call again with the same arguments and `offset` set to it.
- `retry_in_s` can come with a successful answer: the browser read failed for a passing reason and may work after that time.

A result over 3,000,000 characters is cut, with a note.

## Saving

`save` writes Markdown and `save_original` writes the received file byte for byte. A plain name goes to the workspace
(`~/.sonbal/workspace`); an absolute path works unless `files.save: listed` limits saving to `files.dirs`. Nothing is
overwritten. Workspace files untouched for `files.workspace_keep_days` days (30; 0 keeps them) are removed.

A session of an attached PC saves on that PC (originals up to 20 MB). A remote session such as claude.ai cannot save.

## `read_image`

`read_image(url)` returns one PNG, JPEG, WebP, AVIF or GIF of at most 1.2 MB. Where the site cuts the request off or
refuses it, the picture is taken through your own browser, as `read_url` does for pages.

## How a read goes

1. A matching [site rule](#site-rules) may change the address or the way the page is read.
2. A result from the last 5 minutes is used again. Sign-in pages and bot checks are not kept.
3. The page is fetched directly: 30 s at most, up to `web.max_bytes` (50 MB). Frames of the same site are included.
4. When the page has too little text, asks for JavaScript or a sign-in, or was refused by bot protection, it is read in a
   browser. A 404, an API's own error and a plain 429 are not.
5. The browser waits up to 30 s for the page, and as long for a bot check to clear by itself. It never clicks or solves one.
   All browser attempts of one read share 90 s.

A client may stop waiting earlier: then the answer is `still_running` with a `call_id`, and `call_result` gives the rest.
Do not send the read again.

### One request at a time per site

Direct requests to one site start at least 1 s apart, one at a time; different sites run in parallel. Addresses on your own
network are not paced. Read a site's pages with `read_url` rather than `curl` or a script, which this does not cover.

### A site that blocked this network

When a site says that your IP is blocked, or refuses again and again, Sonbal stops requesting it, so that the block does
not grow. Calls to it fail at once as `rate_limited` with `retry_in_s`, also from `get` and connector tools. It lasts as
long as the site asks (up to 24 hours), else `web.block_rest_minutes` (30; 0 turns it off). `sonbal web rests` lists such
sites and `sonbal web rests clear [<host>]` ends it. Read the content from another source meanwhile.

### Addresses that are refused

Private addresses are readable by default; `network.private_addresses: deny` refuses them, redirects included.
`admin.block_requests: true` (under **What an AI may do** in the admin page's settings or in `config.yaml`) keeps reads, `browser_open` and
connector requests away from Sonbal's own admin page.

## The context filter

Say in your own words what the assistant should not be given, such as "politics: parties, elections, politicians; office
politics is not". Write the rules on the admin page under **Settings**, **Filter** (`sonbal open`) or tell the assistant. Without a rule
nothing changes and no model is called.

- A decision model at OpenRouter judges each sentence, list item and table row. What matches is left out **without a
  trace**, so the assistant may say that a page does not mention the topic. What stays is the page's own text, unchanged.
- It holds for `read_url`, `browser_read`, and in the browser for snapshots, `get text`, tab titles, dialogs, what
  `browser_run` returns and screenshots (the words are blank while the picture is taken).
- It holds on an Android phone too (the [`android`](connectors.md) connector): its screens, notifications, messages and
  clipboard. A rule's `sites` take an app's package name (`!com.example.app`).
- In the browser the words are taken out of the page itself before the assistant looks, so a length or a count its own
  code makes agrees with the text it is given. They are gone from that tab for you too until it is reloaded. Fields and
  editors you write in are left alone.
- **Not filtered:** words inside pictures and videos, saved original files, connector answers, and what a script writes to
  a file itself.
- What was removed is shown to you on the Filter page and kept in the audit log.
- A rule can also hold back a button ("spends money or cancels a subscription"). That guards against mistakes; a script in
  the page can still click.
- **The text of pages a rule applies to goes to OpenRouter and the model's provider,** signed-in pages too. Leave sites
  out with `sites`.

```yaml
filters:
  enabled: true               # false: no rule is applied, the rules stay
  apps: ["!Muse"]             # not for this app; names alone: only for those; none: every app
  rules:
    - name: politics
      text: "About parties, elections or politicians. Office politics is not."
      do: remove              # or mark: keep it, with a note
      sites: ["!mail.example.com"]   # none: every site
      apps: [Main]            # only for the programs of the PC attached as "Main"
    - name: payments
      action: "Pressing the button spends money or cancels a subscription."
      do: ask                 # deny, ask, allow (an exception)
  phone: true                 # false: not on the phone
  cover:                      # how far it goes beside the words of a page
    page: true                # take the words out of the browser's page itself
    screenshots: true         # blank them in pictures
    search: true              # "is this word there?" answers that it is not
    scripts: filter           # block: do not run the assistant's own code on filtered pages
    links: false              # true: cut link addresses that spell out a title
  on_error: show              # hide: give no text when no model answers
  monthly_usd: 1              # limit for the paid model
  edit: chat                  # owner: the config tool may not change the filter
```

It needs an OpenRouter key. Free models are tried first and a cheap paid one last; the Filter page lets you choose others
and shows their use and cost, with how many of today's free calls are left (one OpenRouter account has a fixed number a
day for all free models together). A judgment is kept for 30 days, so a page read again takes no extra time.

A sentence is left out when the model is at least 70% sure that it fits, a short label at 90%; `remove_at` on a rule sets
its own number. The lock on the Filter page (`filters.locked`) hides the rules and what was removed from the page and
from the assistant, and nobody can change them until you open it there.

## Reading with your own browser (the Sonbal extension)

The extension works in Chrome and Edge on the desktop. Reads then use your sign-ins, with no second sign-in.

### Installing

1. Run `sonbal browser extension install`. It prepares the folder `~/.sonbal/extension` and opens the browser's extensions page.
2. In the browser profile you use every day, turn on **Developer mode**, click **Load unpacked** and choose that folder. On
   macOS, press Cmd+Shift+. in the picker to show it.
3. The command prints `connected: Chrome 157` when it works.

A new extension pairs without asking for 10 minutes after `install`. Later ones wait until you accept them on the admin
page or with `sonbal browser status --accept <n>`. Remove a pairing you do not recognise.

Sonbal updates the extension's files itself. If the browser still shows an older build, or a new feature fails, click the
extension's reload button on `chrome://extensions`.

### What it may do

- **"Read and change all your data on all websites":** it reads pages in tabs it opened, with your sign-ins. It never reads
  cookie values or passwords.
- **"Block content on any page":** keeps its own reading tabs away from the admin page and `web.browser.exclude`.
- **`debugger`, pop-ups, clipboard:** used by browser control only
  ([details](browser-control.md#the-extension-and-its-permissions)).
- **Running in the background:** the browser keeps running after its last window closes, unless you turn off "Continue
  running background apps" in its settings.
- **Local files:** browsers turn "Allow access to file URLs" on for an extension loaded this way. Sonbal then decides which
  files may open ([Your limits](browser-control.md#your-limits)).

### How it reads

Reads run in a small work window that does not take the focus: up to 4 tabs (`web.browser.tabs`), one per site at a time.
It closes after 2 minutes without a read. If several browsers are paired, the last one connected reads, or the one you made
the default on the admin page.

Dialogs are answered as a reader would (OK, or the default), pop-ups are closed, and a file the page starts is read instead
of landing in your Downloads folder. A user name and password dialog (HTTP authentication) is cancelled, never answered.
The pages stay in your browser's history.

### Settings

Under **What an AI may do** in the admin page's settings (`sonbal open allow`) or in `config.yaml`. The `config` tool cannot change the first two.

| Key | Values | Default |
|---|---|---|
| `web.browser.use` | `auto`: your own browser, then the dedicated one; `extension`: your own only; `dedicated`: the dedicated one only | `auto` |
| `web.browser.exclude` | Sites never read in your own browser, with their subdomains | `[]` |
| `web.browser.launch` | Start your browser, without a window, when it is not running | `true` |

Under `network.private_addresses: deny` the dedicated browser reads, because your own cannot be filtered.

### When your own browser does not read

The `render` step says why, and the dedicated browser reads next:

| Step | What to do |
|---|---|
| `not installed` | Install the extension (above). |
| `waiting for you to accept the extension` | Accept it on the admin page. |
| `not connected after 35 s` | Start the browser. It may be installed in another profile, or background apps may be off. |
| `skipped (host in web.browser.exclude)`, `skipped (web.browser.use is dedicated)` | Your setting. |
| `skipped (time budget)`, `skipped (the same site was busy)` | Read again later, one page of a site at a time. |

When your browser did open the page and it is a sign-in page or a bot check that stays, the read ends there: sign in or
pass it with `browser_open`, then read again.

### Chrome's warnings

| Warning | Passed? |
|---|---|
| "This site doesn't support a secure connection" (http) | Yes, with a note |
| Certificate expired, for another name, or from an unknown authority | Yes, with a note |
| Safe Browsing "dangerous site" | Never |
| Revoked certificate, or a site that requires a secure connection (HSTS) | Never |

Your own browser passes a warning only when the dedicated one cannot take the page: on Windows, with Chrome in Korean or
English, and only after 3 seconds without input from you. Otherwise the dedicated browser does it.

## The dedicated browser

It is the installed Chrome or Edge (Chromium on Linux) with its own profile in `~/.sonbal/browser/profile`. It normally runs without
a window. The first use downloads a module of about 3 MB. `web.browser.path` in `config.yaml` names another browser.

- Its sign-ins stay in that profile; `sonbal browser reset` deletes them.
- While it runs, other programs on this computer can reach its debugging port and so its sign-ins.
- After a bot check that did not clear, it leaves the site alone for 15 minutes. Pass the check with `browser_open`.

## `browser_open`

`browser_open(url)` shows an address so that **you** can sign in or pass a check. The assistant never types the password
here. It opens in the browser that reads the address: a tab in your own, or a window of the dedicated one.

In the dedicated window, choose "keep me signed in" and close the tab when done; Sonbal then remembers which sites you
signed in to. Downloads go to your Downloads folder, or `web.browser.downloads_dir`.

From claude.ai or an attached PC's session it opens on an attached PC. Without one, it fails and says so.

## Attached PCs

On a [hub](remote.md), a page that needs a browser is rendered on an attached PC, with that PC's browser and network. PCs
are tried in this order: the one that recorded a sign-in to the site, the session's own PC, the hub's own browser if it has
one, and for other sessions the PC used last.

- **Local addresses belong to the session.** From an attached PC, `localhost`, private IPs and names such as `nas.local` are
  read on that PC. From claude.ai they mean the hub's own network.
- `via: "pc"` reads a page wholly on the PC. `via: "server"` uses the hub machine's own browser (on a PC, yours while its
  extension is paired there).
- A PC sends at most 20 MB per read. Cookie values never leave it; the hub learns only the names of the sites signed in to.
- The stricter of the hub's and the PC's `network.private_addresses` holds.

| `render` step | What to do |
|---|---|
| `no attached PC is online to render this page` | Start Sonbal on an attached PC. |
| `your PC has no browser to render with` | Install Chrome, Edge or the extension there. |
| `this address is on the hub's own network` | Read it from that PC's own session, or give the hub a browser ([remote.md](remote.md)). |
| `the PC did not answer` | Read again when it is back. |

## Site rules

A site rule says how one site is read. Built-in rules cover sites such as Naver blogs and news, Coupang, KRX data pages and
arXiv. Add your own with `web_rule_add(id, definition)` and remove it with `web_rule_remove(id)`; it holds at once. Your
rules are files in `~/.sonbal/web/<id>.yaml`, come before the built-in ones, and one with a built-in id replaces it. A hub
copies them to its PCs.

```yaml
id: example_docs                     # lowercase letters, digits and underscores
match:
  hosts: [docs.example.com, m.docs.example.com]   # exact host names
  paths: ["/{section}/{page}", "/print/**"]       # optional; none: every path
  query: { view: old }                            # optional: parameters with these exact values; the others go on to the rewritten address
rewrite: "https://m.docs.example.com/{section}/{page}"   # optional; {name} from the path or a query parameter
extract:
  main: "#content, .article-body"    # CSS selector of the main text
  title: "meta[property='og:title']@content"      # @attribute takes an attribute
  image_attr: [data-lazy-src, src]   # where image addresses are
  drop: [".ad", ".related"]          # removed before converting
  last: [".link-card"]               # moved to the end
  links:                             # links that open their page by script
    - { onclick: "openDoc('{id}'", href: "https://docs.example.com/view?id={id}" }
render: auto                         # never | auto | always
wait: { until: networkidle, extra_ms: 2500 }      # load, domcontentloaded or networkidle
min_text: 80                         # fewer characters in main: the selectors are dropped, with a note
login: false                         # true: a site you sign in to
direct: false                        # never fetch it directly when a browser can read
format: pdf                          # only when the file itself does not tell
browser:                             # for browser control only
  recipes: "Search with the box at the top; results load as you scroll."   # tips for the assistant
  dialogs: { confirm: dismiss, prompt: { text: "0000" } }   # accept | dismiss | ask | {text}
```

- **Paths** are templates, not regular expressions: `{name}` takes one segment, `*` any one segment, `**` the rest (last only).
- **`direct: false`** is for sites that block your network after one request that is not from a browser. Sonbal also learns
  this by itself, for 7 days.
- **`browser`** can also hold `quiet: true` ([quiet mode](browser-control.md#canvas-remote-desktops-and-quiet-mode)) and
  `login`, for `browser_login`. A rule with only `match` and `browser` does not change reading.

## The command line

| Command | What it does |
|---|---|
| `sonbal browser open <url>` | The same as `browser_open`. |
| `sonbal browser status [--accept <n>]` | The browsers, the extension and its pairings, the signed-in sites; accepts waiting extension `n`. |
| `sonbal browser extension install [--browser chrome\|edge] [--wait]` | Installs or updates the extension; `--wait` adds another browser or profile. |
| `sonbal browser extension reset` | Removes every pairing. |
| `sonbal browser reset` | Deletes the dedicated browser's profile and sign-ins, and empties the web cache. |
| `sonbal web rests [clear [<host>]]` | Sites that blocked this network. |

## Failures

A read that gave nothing is `ok: false` with `cause`, `error`, `steps` and `next_steps`. Nothing is filled in from
elsewhere without saying so.

| Cause | Usual reason | What to do |
|---|---|---|
| `bad_request` | A bad address or argument, an unreadable format, a file over the limit | Keep the file with `save_original`; raise `web.max_bytes` |
| `blocked_by_policy` | A setting of yours; `setting` names it | Change the setting |
| `unreachable` | The name or the connection failed, or no browser could run | Check the address; see the `render` step |
| `upstream_error` | The site answered an error, asks to sign in, shows no text, or refuses access | `browser_open` for a sign-in; otherwise another source |
| `rate_limited` | Too many requests, a bot check just failed, or the site blocked this network | Wait `retry_in_s` |

**Worth knowing**

- Text drawn on a canvas or inside images is not read; look at it with `read_image` or a screenshot.
- A frame that does not answer in 3 s is left out, with a note.
- A direct read cannot see Chrome's Safe Browsing warning.
- Your other extensions, such as an ad blocker, change what your own browser reads.
