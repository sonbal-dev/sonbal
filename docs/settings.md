# Settings

Everything that can be set, with its default. Most people need none of this: the settings page (`sonbal open`) has the common ones, and an AI can change most of the rest when you ask it to ("keep the call log for 90 days").

The settings live in `config.yaml` in the Sonbal home (`~/.sonbal`). Leave out what you do not change. A change takes effect when the file is saved, except those of `server` and `admin.port`, which need a restart (`sonbal stop`; the next call starts it again). When something in the file does not fit, the settings before it stay in force and `sonbal status` names the line.

```yaml
audit:
  retention_days: 90
web:
  browser:
    exclude: [mybank.com]
```

**Who may change a setting**

- **AI**: you, or an AI with the `config` tool. A setting locked on the **Locks** page cannot be changed by an AI.
- **you**: only you, on the settings page or in the file. The `config` tool refuses it.
- **file**: only in the file, on the machine it is about.

## Reading web pages

| Setting | Default | What it does | Who |
|---|---|---|---|
| `web.max_bytes` | 52428800 | The largest answer read, in bytes (at least 1 MiB). | AI |
| `web.browser.use` | `auto` | The browser that reads pages: `auto` (yours through the extension, else the dedicated window), `extension` (yours only), `dedicated` (the dedicated window only, without your sign-ins). | you |
| `web.browser.exclude` | none | Sites never read in your own browser, with everything under them. | you |
| `web.browser.launch` | `true` | Your browser may be started when it is closed. | AI |
| `web.browser.path` | found by itself | The Chrome or Edge program of the dedicated window. | you |
| `web.browser.tabs` | 4 | Pages the dedicated window reads at once (1 to 16). | AI |
| `web.browser.downloads_dir` | the system's | Where your own downloads in the dedicated window go. | you |
| `web.block_rest_minutes` | 30 | How long a site that blocked this network is left alone when it did not say for how long. 0: not at all. | you |
| `web.renderers` | by install time | [Page reading plugins](plugins.md) to try first, in this order. | AI |

## Driving the browser

| Setting | Default | What it does | Who |
|---|---|---|---|
| `browser.dialogs.alert`, `.confirm`, `.prompt`, `.beforeunload` | `accept` | What happens to a page's dialog that nothing answered: `accept`, `dismiss`, or `ask` (the AI is asked). | AI |
| `browser.dialogs.sites` | none | The same four for one site: `{ example.com: { confirm: dismiss } }`. | AI |
| `browser.dialogs.timeout_ms` | 3000 | How long a dialog waits before that. | AI |
| `browser.dialogs.ask_timeout_ms` | 60000 | How long `ask` waits for the AI. | AI |
| `browser.dialogs.pre_attach` | `report` | A dialog that was open before Sonbal came to the tab cannot be answered: `report` says so, `reload` loads the tab again. | AI |
| `browser.dialogs.loop` | `blank` | A tab that opens dialogs without end: `blank` empties it when Sonbal opened it, `report` only says so. | AI |
| `browser.popups` | `work_sites` | Pop-ups a page opens without a click: on the sites being worked on, on `all`, or as Chrome is set (`chrome_default`). | AI |
| `browser.page_hook` | `work_sites` | The script that notices dialogs and pop-ups early runs on the sites being worked on; `off`: nowhere. | AI |
| `browser.interstitial` | `blank` | A page Chrome warns about: `blank` leaves it, `report` stays and says so. The warning is passed for you in neither case. | AI |
| `browser.cert_pass` | `normal` | A certificate warning on a site that may insist on a valid certificate, when that could not be checked: `normal` opens it and says so, `strict` does not. | you |
| `browser.site_auto_login` | `true` | A site that signed you out is signed in to again with the saved sign-in. | AI |
| `browser.user_page` | `true` | On a home server: a sign-in that stops at a CAPTCHA or a code gets a link where you finish it by hand, from a phone too. | you |
| `browser.secrets.check_origin` | `false` | `true`: a saved password is typed only on the addresses listed for it. | you |
| `browser.sign_in.default` | `allow` | A saved login (the browser's saved password, or one kept in Sonbal) is used to sign in for you: without asking (`allow`), after your yes each time (`ask`), or not (`never`). | you |
| `browser.sign_in.allow`, `.ask`, `.never` | none | The sites where that is different, such as `example.com` (its subdomains too). A site in two lists follows the stricter one. | you |
| `browser.quiet_sites` | none | Sites driven without a debugger ([quiet mode](browser-control.md#canvas-remote-desktops-and-quiet-mode)): `example.com` or `*.example.com`. | AI |
| `browser.file_urls` | `allow` | This computer's files may be opened in the browser. | you |
| `browser.network_files` | `private` | Files in network folders: of the home network (`private`), of `any` server, or `off`. | you |
| `browser.upload_dirs` | any folder | The only folders files may be uploaded from. | you |
| `browser.block_admin` | `false` | `true`: the AI may not work these settings pages in the browser. | you |
| `browser.run.permissions` | `full` | What the AI's own browser code may do: anything, or (`sandbox`) read and write the workspace and start no programs. | you |
| `browser.tell_changes` | `true` | After a press, the AI is told what changed on the page, without what keeps changing by itself (prices, banners, chats). `false`: only that it was pressed, up to a second sooner. | AI |
| `browser.engines.agent_browser` | `pinned` | The browser engine: the tested version, or the `latest`. | you |
| `browser.trace` | `false` | Keeps every browser command in `logs/browser-trace/`, to look into a problem. | AI |

## Memory

| Setting | Default | What it does | Who |
|---|---|---|---|
| `memory.enabled` | `true` | Mistakes that came back in another conversation, and what to do instead, are kept one line each in `memory/browser.md`, `memory/phone.md` and `memory/sonbal.md` (every other tool) and told to every AI at the start; so is how you asked browser and phone work to be done. Change or delete any line there. | AI |

## Rooms

What each does is in [rooms.md](rooms.md).

| Setting | Default | What it does | Who |
|---|---|---|---|
| `rooms.enabled` | `true` | The rooms the user's AIs share. Nobody takes part until you switch them on under **Chat**, **AI settings**. | AI |
| `rooms.wake_limit` | `20` | How often the AIs may wake each other in a room without a word from you; then it pauses and asks. | AI |
| `rooms.file_mb` | `50` | The largest file in a room, in MB. | AI |
| `rooms.room_mb` | `1024` | All files of one room together, in MB. | AI |

## The filter

What it does and how to write a rule: [The context filter](web-reading.md#the-context-filter).

| Setting | Default | What it does | Who |
|---|---|---|---|
| `filters.enabled` | `true` | The rules are applied. `false` keeps them and applies none. | AI |
| `filters.rules` | none | Your rules, at most 20. | AI |
| `filters.apps` | every app | The apps it works for; `!name` leaves one out. | AI |
| `filters.models` | four | The models that judge, in order, at most 5. `free_only: true`: used only while it costs nothing. | AI |
| `filters.monthly_usd` | 1 | The most the filter may spend in a month, in dollars. | AI |
| `filters.on_error` | `show` | When no model answers: `show` the text, or `hide` it. | AI |
| `filters.phone` | `true` | The rules hold on your Android phone too. | AI |
| `filters.cover.page` | `true` | The page itself is emptied of what a rule takes out before the AI looks. | AI |
| `filters.cover.screenshots` | `true` | It is painted over in pictures. | AI |
| `filters.cover.search` | `true` | A search by words does not find it. | AI |
| `filters.cover.scripts` | `filter` | What the AI's own browser code brings back is filtered; `block`: such code does not run on pages a rule holds for. | AI |
| `filters.cover.links` | `false` | Addresses that spell out a title are hidden as well. | AI |
| `filters.edit` | `chat` | `owner`: an AI may change nothing of the filter. | AI |
| `filters.locked` | `false` | `true`: the rules are shown nowhere and changed by nobody until you open the lock on the Filter page. | AI, to close it only |

## What may be sent, saved and reached

Approvals of trades are set on the admin page under **Settings**, **Trade approvals**, not here.

| Setting | Default | What it does | Who |
|---|---|---|---|
| `policy.writes` | `allow` | `deny`: only reads work. | AI |
| `policy.rules` | none | Allow or deny by connector, method, path or effect (`read`, `write`, `trade`): `- { connector: github, method: DELETE, action: deny }`. | AI |
| `policy.extensions` | `allow` | Connectors and plugins an AI adds work at once, or (`confirm`) after you confirm them. | AI |
| `policy.secret_scope` | `open` | `confirm`: a key waits for your permission before another connector or a new address first uses it. | AI |
| `policy.secret_set_tool` | `on` | An AI may store a key you pasted into the chat. | AI |
| `policy.plugin_sandbox` | `off` | `on`: plugins run without access to other files and programs. | AI |
| `policy.key_expiry_warn_days` | 14 | How many days before a key expires you are told. | AI |
| `files.save` | `anywhere` | Where answers may be saved: any folder, or (`listed`) the workspace and `files.dirs`. | AI |
| `files.dirs` | none | The folders of `listed`. | AI |
| `files.workspace_keep_days` | 30 | Workspace files not touched for this long are removed. 0: kept. | AI |
| `network.private_addresses` | `allow` | `deny`: no addresses of the home network (a router, a NAS, a test server). | AI |
| `admin.block_requests` | `false` | `true`: connectors and `read_url` cannot reach these settings pages. | you |

## Services

| Setting | Default | What it does | Who |
|---|---|---|---|
| `connectors.disabled` | none | Connectors to switch off, by id. | AI |
| `limits` | each connector's own | How fast a connector may be asked: `{ kis: "10/s" }`, or several at once: `"10/s, 1000/d"`. | AI |
| `sources` | built in | Which service is asked first for a kind of data: `{ equity: [yahoo, tiingo] }`. | AI |
| `tools.exposure` | `auto` | The connector tools an app sees: those that can be used now, `all`, or only the `core` tools. The others work through `use` either way. | AI |

## The program

| Setting | Default | What it does | Who |
|---|---|---|---|
| `timezone` | the system's | The time zone of times in answers and of daily limits, such as `Asia/Seoul`. | AI |
| `calls.budget` | 90 and 170 s for Claude Code and Codex, 20 and 50 s for others | How long a call may keep an app waiting: after `wait_s` a call that is not done is answered with "still running" and its result comes later, and no answer is held longer than `answer_s`. `{ codex: { wait_s: 90, answer_s: 170 } }`. | AI |
| `daemon.idle_exit_minutes` | 30 | The program ends after this long without use and starts again with the next call. | AI |
| `daemon.always_on` | `false` | `true`: it never ends by itself. A hub and a PC attached to one never do. | AI |
| `updates.check` | `true` | Looks for a newer version, at most once a day. The AI tells you once a day, and **To do** on the admin page shows it until you update. | AI |
| `admin.port` | 7662 | The port of the settings page on this computer. | AI |
| `audit.reads` | `summary` | What the log keeps of a read: a summary, or `full`. | file |
| `audit.writes` | `full` | The same for what changed something. | file |
| `audit.retention_days` | 365 | How long the log is kept. | file |
| `audit.fsync` | `writes` | When the log is forced to disk: changes at once (`writes`), every record (`always`), or at most once a second (`batch`). | file |

## A hub, and PCs attached to it

What a hub is and how to set one up: [Remote access and security](remote.md).

| Setting | Default | What it does | Who |
|---|---|---|---|
| `server.enabled` | `false` | This machine is a hub. | file |
| `server.listen` | `0.0.0.0:7662` | The address and port it listens on. | file |
| `server.public_url` | none | Its address on the internet: `https://sonbal.example.com`. | file |
| `server.lan_hosts` | none | The names and addresses it goes by at home. | file |
| `server.secret_entry` | `any` | `lan_only`: keys can be entered only from the home network. | file |
| `server.oauth.access_ttl_s` | 3600 | How long an app's access lasts before it is renewed by itself. | file |
| `server.oauth.refresh_ttl_days` | 30 | How long an app stays connected without being used. | file |
| `server.oauth.extra_redirects` | none | More addresses an app may be sent back to after you allow it. | file |
| `hub.url` | none | The hub this PC is attached to. `sonbal attach` and `sonbal detach` set it. | file |
| `hub.fallback` | `local` | While the hub cannot be reached this PC answers by itself; `fail`: calls fail. | file |
| `hub.browser_control` | `true` | Apps connected to the hub may drive this PC's browser. | file or the What an AI may do page |
| `hub.home_link` | `true` | At home the PC talks to the hub directly, encrypted, instead of over the internet. | file |
