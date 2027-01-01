# Browser control

Sonbal's browser control tools let your assistant drive tabs the way you would: open pages, click, fill forms, read
what is on the screen, sign in with your saved logins, type into a canvas or a remote desktop, download and upload
files. They work in the Chrome or Edge you use every day, through the Sonbal extension and with your sign-ins, or in
Sonbal's dedicated browser window when the extension is not there. On a hub they reach the browser of an attached PC,
or the hub's own.

Reading a page without driving it is `read_url` ([Reading web pages](web-reading.md)). `help("browser")` is the
reference an assistant reads; this guide is the one for you.

**Getting started.** Install the extension (`sonbal browser extension install`, [Installing](web-reading.md#installing)),
then ask your assistant for a task in a site ("add this to my cart", "fill in this form", "check the free seats"). The
tools are listed only while this computer can drive a browser (the extension is connected, or a dedicated browser can
start).

**What you agree to.** Calls are allowed by default: there is no confirmation question, no site allow list and no
action limit. So your assistant can confirm a payment, send a mail, delete something, or
press Approve on Sonbal's own admin page, on its own. A page can show text meant to steer it (a hidden instruction, a
fake dialog), and the same trick can ask it to type a saved password into another site or to run code on your PC
through `browser_run`. What stands against that is the audit log and the limits you choose
([Your limits](#your-limits)). Watch what it does on sites where a mistake costs money.

## The tools

| Tool | What it does |
|---|---|
| `browser` | [agent-browser](https://github.com/vercel-labs/agent-browser)'s commands, one (`cmd`) or up to 50 in order (`cmds`): `snapshot -i`, `click @e3`, `fill`, `get text`, `wait`, `upload`, `download @ref`. The pinned engine is downloaded on first use and its hash checked before every use. |
| `browser_run` | Playwright code in one call, with helpers (`setEditorText`, `keys`, `paste`, `holdClick`, `collectScroll`, `goto`, `fetchFile`, `events`, `dialog`, `screenshot`). It runs in a Node child process of its own per session. |
| `browser_read` | The tab's page as Markdown, through the same converter as `read_url`, without navigating. |
| `browser_shot` | A screenshot of the tab as an image (2000 px on the long side at most). |
| `browser_tabs` | The session's tabs: `new`, `use`, `take` (one of your tabs), `release`, `close`, `reload`, `show`, `list`, `events`, `status`, `end`, `reset`. |
| `browser_dialog` | JavaScript dialogs: answer one a call stopped at (`on_dialog: "ask"`), set the session's policy, list the open ones. |
| `browser_login` | Signs in to a site with your saved login: Chrome's saved password or the `site.<name>` entry of the vault, a TOTP code when the entry has one, and a hand-over to you for a code, a CAPTCHA or a passkey (`wait: true` then waits for you). |
| `browser_input` | Real mouse and keyboard input, or a paste, for what a page's elements do not offer: a canvas, a remote desktop in a tab, an editor that takes only keys ([below](#canvas-remote-desktops-and-quiet-mode)). |

Notes per tool:

- **`browser`** takes agent-browser's own commands. Refs such as `@e3` come from the last `snapshot -i`. Sonbal takes
  over a few commands so their results stay in the session: `screenshot` (an image in the answer), `download` (a file
  in your downloads), `dialog`, `open`/`goto` (the page-opening rules: a file address becomes a download, a PDF is not
  opened), `eval` (masked like every answer) and `tab`. A failing command stops the list; the answer says which one,
  and what the earlier ones gave.
- **`browser_run`** gets `page` (the session's current tab, Playwright), `context` and `sonbal` (the helpers). `files`
  hands it files by name (`{"script": "<path>"}` then `files.script`), `save` writes its result to a file, and
  `on_dialog: "code"` lets the code answer dialogs itself.
- **The engines** (agent-browser 0.45.1 and playwright-core 1.66.1) are pinned: they are downloaded on first use into
  the Sonbal home, and their hash is checked before every use. `browser.engines.agent_browser: latest` runs the newest
  agent-browser instead (back to the pinned one when it does not start).
- **`browser_shot`** says how its image pixels map to the page's CSS pixels (`css_px`), which is what `browser_input`
  takes. Keys and passwords on a screenshot are not masked: it shows the
  screen as it is, except for the words your [context filter](web-reading.md#the-context-filter) leaves out.
- **`browser_tabs`** also has `quiet on|off` (quiet mode for the session) and, on a hub, `use_node <name>`.
- **Site rules** can carry a `browser` field ([Site rules](web-reading.md#site-rules)): `recipes` (tips the assistant
  gets once per session and host), `dialogs` (a policy for that site), `login` (how `browser_login` submits and judges
  success) and `quiet`.

Calls are allowed by default: there is no confirmation question, no site allow list and no action limit. Two risks
follow from that: `browser_run` code runs as an ordinary Node process with your full rights on
files, processes and the network, and saved secrets can be typed into any site: `{{secret:<site>.<field>}}` in a
`browser` command, or `browser_login`, types an entry by name, and without an origin check a hidden instruction on a
page can ask the AI to type a password into another site. A page can also try to steer the AI with text it shows, so
every call, the command as given and the tab's address are in the audit log, with the entry's name and the origin it
went into (never the value).

## Sessions

Every tool takes `session`, a name of letters, digits, `_` and `-` (at most 32; `default` when none is given). Each name
has its own tabs, its current tab and its call line. Two windows of one app are two sessions, and sub-agents that share
one connection pass different names.

- **Its own tabs only.** A session sees the tabs it opened, the pop-ups they opened, and tabs you hand it with
  `browser_tabs take` (they stay open when the session ends). Your other tabs, other sessions' tabs and reading tabs are
  invisible to it. Its new tabs open in a window of its own that does not take the focus, muted.
- **One call at a time per session.** A call that would outlast the app's answer budget (50 s for the Claude desktop
  app and claude.ai) answers `still_running` and keeps working; its result comes with the next call (`late_results`) or
  from `call_result`. A call that never started answers `not_executed`. After a time-out, `still_running` or
  `not_executed`, `browser_tabs status` says whether the earlier call ran: a click or a payment must not be sent twice.
- **The end.** `browser_tabs end`, or 30 minutes without a call, ends a session: the tabs it opened close, and tabs it
  took from you are left open. `browser_tabs reset` restarts only the session's engines (the tabs stay). The tabs a
  session owns are kept in the Sonbal home, so after a daemon restart the same session name gets them back (in your own
  browser; the dedicated window closes with the daemon).
- **Going on by the words on the page.** `browser_tabs new` and `browser` take `then: ["Visit", "Opening hours"]`: the things to press next, by the
  words shown on them; `"type: sundial"` searches with the page's search box, `"type into <field>: <words>"` fills another field. Late links are waited
  for, a link in a closed menu is opened by its address, a new tab is followed. The answer has the text of the page it ends on; a name that is not there
  presses nothing, and the answer has the page and the names on it.
- **Notes on mistakes.** Sonbal keeps short lessons in `memory/` in its home, the hub's when there is one: `browser.md`, `phone.md`, and `sonbal.md` for
  every other tool. When a call goes wrong in a way another conversation has seen before and the assistant gets past it, Sonbal asks that assistant what
  would help everyone who comes after it, and leaves the judgement to it: one line in its own words, or none (`remember`, `lesson`). Every assistant is told the lines, ten at most, on its first answer (`remembered.lessons`). When a mistake comes
  back although its line was told, the assistant is asked to put the line right; one that never helps is dropped. How you want browser or phone work
  done ("open tabs in the back") is kept there too when you say so. No address and no words of a page are kept. Change or delete any line; one you deleted is
  not asked for again. `memory.enabled: false` switches it off. The context filter does not apply to it.
- **Dialogs** never leave a call hanging: what nobody answers within 3 s is answered by policy (accept by default; per
  kind, per site, per site rule, per session with `browser_dialog policy`, per call with `on_dialog`). `on_dialog: "ask"`
  answers `needs_decision` at once with the dialog, for `browser_dialog answer`. A tab that opens dialogs in a loop
  (5 within 5 s) stops being answered, and a dialog that opened before Sonbal attached cannot be answered
  (`browser.dialogs.pre_attach` reports or reloads the tab).
- **Pop-ups** join the session as tabs. Chrome blocks a pop-up a page opens without a click; with `browser.popups:
  work_sites` (default) Sonbal allows pop-ups on every registrable domain a session went to (`all`: every site;
  `chrome_default`: leave Chrome's setting). That permission is per browser profile, so you see those pop-ups too when
  you visit the site yourself. The admin page lists what Sonbal allowed, and gives it back
  (`sonbal browser popups reset` does the same).
- **Downloads** go to `<Downloads>/Sonbal/<session>/` and are answered as files in the workspace; a navigation that
  turns out to be a file does the same. **Uploads** take any file on the PC except the Sonbal home (its workspace is
  allowed); see [Your own scripts](#your-own-scripts-sonbal-browser-cdp) for the rules and `browser.upload_dirs`.
- **Events.** `browser_tabs events` and `sonbal browser events --session <name>` show what happened in a session: new
  windows, dialogs, warnings passed or not, blocked pop-ups, downloads, quiet mode entered. Ordinary navigations are
  not listed.

## Your own scripts (`sonbal browser cdp`)

Besides reading, a browser session lets a CDP client drive tabs: Playwright, Puppeteer, or any client that speaks the
Chrome DevTools Protocol. `sonbal browser cdp` opens this command line's own session (or `--session <name>` for
another one) and prints its address, a `ws://127.0.0.1:<port>/cdp/<secret>/devtools/browser` URL. The address holds a secret: keep
it on this computer, and do not paste it into chats or logs. A note about the dedicated window opening in front goes to
standard error, so a script can read the address alone from standard output.

```js
// npm install playwright-core
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";

const endpoint = execFileSync("sonbal", ["browser", "cdp", "--session", "demo"], { encoding: "utf8" }).trim();
const browser = await chromium.connectOverCDP(endpoint);
const context = browser.contexts()[0];
const page = await context.newPage();   // a new tab in a window of its own that does not take the focus, muted
await page.goto("https://example.com/");
console.log(await page.title());
await browser.close();                   // closes the connection only: your browser keeps running
```

What a session sees and does:

- **Its own tabs only.** A new page opens in a window that does not take the focus. Your own tabs, other sessions'
  tabs and the tabs of reads ([Reading web pages](web-reading.md)) are not listed and cannot be attached. The session runs in your own browser through the
  extension when it is connected (Chrome shows its "being debugged" bar on the session's tabs), otherwise in the
  dedicated window.
- **Commands that reach past its tabs are refused** with `blocked_by_policy`: on a page, `Target.getTargets`,
  `Target.attachToTarget` and the other target and browser-wide methods, and cookie or storage wipes of sites none of
  its tabs is on. `Network.clearBrowserCookies` and `Storage.clearCookies` delete only the cookies of the sites the
  session's tabs are on: your other sign-ins stay. `Browser.close` does nothing. `sonbal browser status --cdp` counts
  what was refused.
- **Dialogs** a script does not answer are answered by `browser.dialogs` after 3 s; Chrome's HTTPS-First warning and a
  passable certificate warning are passed as for reads, and every other warning blocks the tab with why.
- **Permissions** a script grants (`context.grantPermissions`) are given back when it resets them or the session ends:
  your own site settings apply again as before.
- **Uploads** (a file input's `DOM.setFileInputFiles`, the files of a drag) take any file on the PC except the Sonbal
  home. The home's `workspace` folder is the exception: it holds only what you and your assistant saved (answers,
  downloads, fetched files), so a file downloaded there can be uploaded again. The rest of the home (the vault, state,
  audit, logs, engines, modules) is always refused, also through a link or junction from the workspace. So are the
  master key file and `/proc`. The gate also refuses a path the browser would resolve somewhere else (a relative one, or
  one starting with `~`), a Windows share, device or stream form, and a file that does not exist. A refused upload
  fails `blocked_by_policy` with `<path>: <reason>`, and nothing is sent to the browser. Sonbal's own tools also say
  what to do instead, for example to copy the file into the workspace.
- **`browser.upload_dirs`** (in `config.yaml`, set by you; the `config` tool refuses it, also through `browser` as a
  whole): a list of folders, such as `[D:\uploads, ~/to-send]`. When it is not empty, uploads come only from those
  folders, checked by real path, so a link inside a listed folder that leads out is refused. The workspace is then
  allowed only if it is listed, and the Sonbal home stays refused even if it is listed. It is empty by default (no limit
  beyond the home). On an attached PC it is the PC's own setting: the hub's copy does not replace it.
- A session with no work for 30 minutes ends: the tabs it opened close, and tabs it took from you are left open.
  `sonbal browser events --session <name>` shows what happened in it (new windows, dialogs, warnings, blocked pop-ups).

## The extension and the dedicated window

A session runs in your own browser through the extension when it is connected, otherwise in the dedicated window.

- **Your own browser (the extension).** It has your sign-ins and your passed bot checks. Chrome shows its "is being
  debugged" bar on the tabs a session holds, and only on them: the extension never attaches to a tab no session opened
  or took.
- **The dedicated window** is a browser profile of Sonbal's own (sign-ins you make there stay there). It is used when no
  extension is connected (where one is paired, only after two waits in vain: the first answers `no_browser` and opens
  nothing, and the session says that it is not your own Chrome), and for the steps that need a browser process Sonbal started itself (picking one of several
  saved accounts and answering Chrome's save-password bubble, through Windows UI Automation). When Sonbal has to start
  it visibly it may come up in front for a moment; it is then sent behind your windows without taking the focus.
- **Covered and background windows.** Calls turn focus emulation on in the session's tabs, so a covered window still
  paints and clicks land. A minimized window can still report `visibilityState: hidden`, and a screenshot or a wait may
  then stall; the answer says so, and `browser_tabs show` brings the window forward. A client that connects on its own
  (`sonbal browser cdp`) does not get focus emulation outside a tool call: there, a mouse command into a covered window
  took about 5 s.
- **Chrome's warnings.** The HTTPS-First warning and a certificate warning are passed as for reads (never for an HSTS
  host; `browser.cert_pass: strict` refuses when the HSTS check could not tell). Safe Browsing and every other warning
  block the tab, with why. After a certificate pass Chrome may reuse the connection, so other tabs of that host and port
  can use it too.
- **The page hook.** To report pop-ups Chrome blocked and dialogs that opened before Sonbal attached, the extension adds
  a small script to the pages of the sites a session works on (only those, only while the session lives, never on a
  quiet site). A page can notice it (its wrapped functions show in error stacks). `browser.page_hook: off` turns it off,
  at the cost of those reports.

### The extension and its permissions

Installing is described in [Reading web pages](web-reading.md#installing). Browser control adds four permissions to
those reading uses: `debugger` (Chrome words it as access to the page debugger backend), `contentSettings` (pop-ups for
control sessions' sites), `offscreen` (a hidden document for the clipboard) and `clipboardWrite` (that document puts the
text of a paste on the clipboard; Chrome refuses the copy without it; it never reads the clipboard). The extension
needs Chrome 125 or later.

Chrome lists these warnings for the extension (Chrome 158, English; the same list shows under **Permissions** on the
extension's details page in `chrome://extensions`):

- Access the page debugger backend (`debugger`)
- Read and change all your data on all websites (`<all_urls>`, `scripting`, `tabs`, `webRequest`)
- Modify data you copy and paste (`clipboardWrite`)
- Manage your downloads (`downloads`)
- Change and grant access to features such as geolocation, microphone, camera, cookies, etc., for all your websites and
  extensions, including this extension. (`contentSettings`)

`offscreen`, `storage`, `alarms`, `background`, `webNavigation`, `declarativeNetRequest` and `webRequestAuthProvider`
add no warning. When an update from a store adds a permission with a new warning, Chrome turns the extension off until
you accept the new warning from its toolbar menu or `chrome://extensions`.

**After an update,** the daemon copies the new files and tells a connected extension to reload itself. If it was not
connected then, click its reload button on `chrome://extensions` (`edge://extensions`). A permission an update adds
applies only after that reload; until then the features that need it fail (a paste, for example). The admin page's
**Browser control** panel and `sonbal browser restart --extension` can also reload it.

## Secrets and sign-in

- **Saved logins.** `secret_request("site:<name>", { url })` opens the entry page for a login kept on this PC: `username`,
  `password`, `totp` (a base32 seed or an `otpauth://` address) and `origins`. Entries are typed by name, in the daemon:
  the value never goes to the AI or to the automation engine.
- **`browser_login`** signs in for you, with no question asked unless you want one. It starts from any page of the site
  (or, without `url`, from the page the tab shows): it follows the sign-in link, picks "with an ID" or "with e-mail" where
  a site offers several ways, fills the form with the login your browser saved, submits it and says whether it worked.
  Pages that ask for the account first and the password on the next page work too. It answers `already: true` when the
  site is signed in, and `page` is where the site went (some ask to change an old password first).
  - **Which login.** `method: auto` uses Chrome's saved password, else the vault's entry; `chrome` and `vault` force one.
    `chrome` also looks in Chrome's own list when a form stays empty, and `account` chooses another of several saved
    accounts there (Windows; Chrome opens that list only in the front window, so it comes to the front for a moment).
    Everything else happens behind the window you work in.
  - **What is left to you.** A code the entry has no `totp` for, a CAPTCHA, a passkey: `data.state` is `needs_user`, with a
    screenshot; the tab is open in its window and the taskbar button flashes, and `browser_login {wait: true}` judges the tab every 2 seconds (120 s by
    default, 600 s at most) until you have finished. That screenshot shows the screen as it is: it may show the user name
    and a code you typed.
  - **By hand from a phone.** On a home server the answer also has `data.user_page`: a link where you finish the sign-in yourself, from any
    browser. It shows the tab; you tap the field, type, and press Sign in, which presses the page's own button. It stays open until ten minutes after your last input and only where you are signed
    in to the home server, reaches only that one tab, and takes no input while it is open in a tab an assistant drives. What you type is not
    sent to the assistant and not recorded. A passkey still needs the PC. Switch: `browser.user_page` (under What an AI may do).
- **Always, ask, never.** Under **What an AI may do**, **Sign-in** (`browser.sign_in`): sign in without asking (the
  default), ask you each time, or never, and the sites where that is different (`example.com` covers its subdomains; a
  site in two lists follows the stricter one). "Ask" puts the question on the To do page of the computer whose
  browser is used: allow it once (one sign-in, within 10 minutes) or always for that site. It holds for every app and for scheduled
  work. The AI cannot change it. No kind of site is left out by Sonbal itself; that choice is yours.
- **What is masked.** The values Sonbal types, the saved password Chrome filled and the account given are masked in
  answers, events and the audit log. TOTP codes are not masked: a code lasts 30 seconds, and masking six digits would
  hide any other number that happens to match. **Screenshots show the screen as it is**, passwords and personal text
  included: take one only where that is fine to send to the AI.
- **Origins.** `browser.secrets.check_origin: true` (config file only) types an entry only into the origins it lists. It
  bounds where a value goes; it has one known limit: a key already sent can land in a frame that focus just moved to.
  The origin judged is the browser's own (its frame tree), found by probes that run apart from the page's scripts, so
  a page cannot claim another origin. A site's origins are changed on the admin page you open (`sonbal open`), not
  through the link an assistant is given for entering keys.
- **On the PC that holds them.** A site sign-in is typed by the PC whose browser runs the session. A hub session types the
  entries of the PC it is bound to, never the hub's ([Hubs and attached PCs](#hubs-and-attached-pcs)).

## Canvas, remote desktops and quiet mode

- **`browser_input`.** Give exactly one of `mouse`, `keys` and `paste`; the tool acts on the session's tab, in CSS pixels of
  the page (`browser_shot` says how to turn image pixels into them).
  - `mouse {x, y, action}`: `click` (held 120 ms by default, `hold_ms` changes it; a remote desktop often ignores a press
    that is shorter), `down`, `up`, `move`, `wheel` (`dx`, `dy`) and `drag` (`to`, 10 moves 16 ms apart by default).
    A click says what stood at the point (`hit`) and what it brought (`after`). With `expect: "<name>"` nothing is clicked
    when another thing is there, and the answer says where the named one is.
    A button left down by `down` is let go of when the session ends, a dialog opens, the tab closes or a later call fails.
  - `keys {text | combo, mode}`: `mode: "text"` types characters as the page's own text input would receive them;
    `mode: "physical"` presses the US-layout keys one by one with real key codes, which is what a remote desktop client
    forwards. `korean: "2beolsik"` types Hangul as two-set keys (the `Lang1` key is pressed only where Latin letters and
    Hangul meet; `assume: "korean"` says the remote PC starts in Hangul input). `text` is at most 5,000 characters (longer
    goes through `paste`); a line end (`\n`, `\r\n` or `\r`) is Enter, `\t` is Tab, `\b` is Backspace, `\x1b` is Escape, and any other control character is refused.
    Physical keys are 10 ms apart (`delay_ms` changes it). `combo` is e.g. `Ctrl+A`.
  - `paste {text}`: puts the text on this PC's clipboard and pastes it with Ctrl+V (Cmd+V on a Mac browser). The tab is
    made the active one of its window first, without taking the window's focus. A plain paste leaves the pasted text on the
    clipboard. A secret paste (below) gives the earlier clipboard text back afterwards, or, when it was an image, files or
    could not be read, clears the clipboard and says so in the answer (`clipboard: "restored"` or `"cleared"`). While a
    secret is on the clipboard, a paste key (Ctrl+V, Cmd+V, Shift+Insert, a `paste` command) from any other call, client
    or engine is refused, and the focus is checked again right before Ctrl+V. A remote desktop client copies the clipboard
    to the remote PC, whose clipboard history may keep a pasted secret: on a remote desktop, type a secret with `keys` in
    `physical` mode instead. Chrome Remote Desktop (`remotedesktop.google.com`) copies this PC's clipboard to the remote PC
    only when its page sees the focus come in, which a session tab never gets from the window; so on that page the paste
    sends the page a `focusin` after writing the clipboard and waits 600 ms before Ctrl+V, and does the same after a
    secret's restore so the remote PC gets the earlier text back. If that fails the answer says so, and the remote PC may
    have pasted its own older clipboard text.
  - On a remote desktop the input arrives as real input on that PC, so the answer says so. Take a `browser_shot` after the
    first characters to check the remote input state.
- **Secrets by keys.** `{{secret:<site>.<field>}}` in `keys` text is typed by the daemon, key by key (physical mode turns
  the value into key order) or pasted (`paste`). The page that has the focus gets the value: a canvas or a remote desktop
  has no field to check, so the answer says `verified: false`, and `browser.secrets.check_origin` and the on-this-PC rule
  still apply. The answer never counts the keys of a secret (a count would show its length), and the gate trace does not
  record Sonbal's own key events.
- **Quiet mode.** A page can tell that a debugger is attached when `Runtime.enable` is on. On a quiet tab no engine runs
  (`browser` and `browser_run` answer `quiet_mode`) and no `Runtime.enable` reaches the page. A site is quiet when its
  host matches `browser.quiet_sites` in `config.yaml` (`"example.com"`, `"*.example.com"`), when a site rule says
  `browser: {quiet: true}`, or when the session turned it on (`browser_tabs quiet on`, `off` to end it). Entering a tab
  stops the session's engines and sends `Runtime.disable` on it; a tab that an engine or the page itself takes onto a
  quiet site gets `Runtime.disable` as soon as the page commits, and its engines stop at the next call. Still working on a quiet tab: `browser_shot`,
  `browser_input`, `browser_read`, and `browser` with Sonbal's own commands (`open`, `snapshot -i`, `click @ref`,
  `fill @ref`, `press`, `scroll`, `get text`); refs come from the last quiet snapshot and reach into cross-origin
  iframes. An address on a quiet site that turns out to be a bot check or a block page is also opened in a tab the
  debugger is never attached to (extension backend only), and the answer's `compare.without_debugger` says `ok`,
  `blocked` or `unavailable`; give a longer `timeout_ms` than the default 30 s to have that comparison after a bot-check wait.
  Quiet mode makes a page's debugger check quieter, not invisible: sites use other signals too.

## Hubs and attached PCs

A session on a hub (claude.ai, a remote app, or a PC's client served by the hub) gets the same eight tools. The hub picks
one browser for each session and keeps it until `browser_tabs end`, `browser_tabs use_node`, or 30 minutes without a call
(the choice is saved, so a restarted hub still sends the session to the browser that holds its tabs):

1. an attached PC with your browser's extension (with several, the one you used last);
2. an attached PC that has a browser only (its dedicated window);
3. the hub machine's own browser: on a PC your everyday browser once its extension is paired there, else the dedicated
   window; on a server the `:browser` image's, or `web.browser.path`.

A client on the hub machine itself uses that machine's browser first.

The answer's `browser` field names it, for example `Chrome 157 on <pc name>` or `the hub's own browser`. A PC that goes
away mid-call gives `node_unavailable` with its last signal; the call may have run there, so check `browser_tabs status`,
and the session keeps its binding (it is never moved to another browser silently). `browser_tabs use_node <name>` chooses
an attached PC by name, or `server` for the hub's own browser; the old browser's session ends.

- **An attached PC's browser carries your sign-ins; the hub's own has none.** A site sign-in (`site.<name>` entry) stays on
  the PC whose browser types it: store it with `secret_request("site:<name>", { url })` from the hub session, which opens
  the entry page on that PC. A name that exists only in the hub's vault is not found on a PC, and the answer says where it
  is stored. The hub's own browser can use sign-ins stored on the hub.
- **A hub session on a PC has what a session on that PC has.** It may upload PC files and open `file:` pages, limited by
  that PC's `browser.upload_dirs` and `browser.file_urls`; set them on the PC to narrow it. The PC's own settings and
  policy always win.
- **On a server the hub's own browser has no screen and no user.** `browser_login` answers `needs_user` with "the hub's browser has no
  screen", and `browser_tabs show` is refused. It runs headless, behind the CDP gate on the container's loopback, as another
  operating system user in the `:browser` image: it cannot read the vault, the master key or the config.
- A remote app can drive the hub's browser on your home network, so its pages are as reachable as the hub is: turn on
  `network.private_addresses: deny` if the hub should not reach your LAN, or keep the hub on a network of its own.
- A download of a hub session stays on the PC where it was made: `download.done` names the PC and the path there.
- **A PC can refuse.** `hub.browser_control: false` in a PC's `config.yaml` (default `true`) keeps the hub's sessions off
  that PC's browser: the PC stops offering browser control to the hub (within a minute, or at its next connect) and
  refuses a call that reaches it anyway with `blocked_by_policy`. The hub's reads through the PC (`read_url`) are not
  affected. Like the rest of the `hub` section it stays as the PC has it, and the `config` tool cannot change it.
- A call from the hub must start on the PC within 10 s of reaching it: opening the session there (starting the browser,
  installing an engine) and waiting for the session's line both count. A call that could not start by then answers
  `not_executed` (nothing was done; the browser keeps starting, so send it again), never `node_unavailable`.

## The admin page's Browser page

`sonbal open`, then **Settings** and **Browser**.

- **On a PC**, under your paired browsers: the open sessions (name, app, browser, tabs, idle time) with **End**; the sites
  browser control allowed pop-ups on, per browser, with a button that gives them back to Chrome's own setting; **Reload
  the extension** (refused while a session's call runs; `sonbal browser restart --extension --force` forces it); the
  quiet sites; and your limits as they are now.
- **On a hub**: the hub sessions and the browser each is bound to (an attached PC or the hub's own browser), with
  **Release** (the next call picks a browser again; a session on a PC ends there after 30 minutes without a call, one
  in the hub's own browser ends at once), the browsers a session can choose now, and the quiet sites.
- **Quiet sites** are the one setting the page changes (`browser.quiet_sites` in `config.yaml`, one host or
  `*.host` per line). The limits below are shown, not changed: they are
  set under **What an AI may do**.
- A page opened from a link an assistant was given (to enter keys) shows the page but cannot change it.

**The admin page itself is reachable.** Browser control does not keep its tabs off Sonbal's admin page (a deliberate choice: everything is allowed unless you limit it), and
a tab there has your admin sign-in. So an assistant could unlock locks, change a site's origins, accept an extension
pairing, change these limits, or approve a trade. "Set by you" in this guide therefore means "the `config` tool and the
chat cannot change it". To make it real, turn on `browser.block_admin: true`: session tabs then cannot open the admin
page (the browser blocks the request before it leaves, and the session's events say `admin_blocked`). The admin page's
**Locks** says so while it is off. Connector requests, `read_url` and `browser_open` have their own switch,
`admin.block_requests` (off by default; also set by you, under **What an AI may do** or in `config.yaml`): while it is on they refuse the admin page.

## Your limits

The limits are yours to set, on the admin page's **Settings**, **What an AI may do** (`sonbal open allow` on the PC whose browser it is) or in
`config.yaml`. "Set by you" here and elsewhere in this guide means that the
`config` tool and the chat cannot change it; a browser control tool that opens Sonbal's admin page can, through your
admin sign-in, unless you turn on `browser.block_admin` (**Locks** says so while it is off).

- `browser.run.permissions: sandbox` runs `browser_run` under Node's permission model: it reads only the Playwright
  module, `files.dirs`, the workspace and its own folder, writes only the workspace and its own folder, and starts no
  processes. It limits files and processes, not the network. A `files.dirs` entry that is the Sonbal home, inside it
  (other than the workspace), above it, or that holds the master key file is left out of the reads, and the call's
  note says so: a read of a parent folder cannot leave the home out. So is an entry with a `*` (Node reads it as a
  wildcard), a relative or `~` path, and a share, device or stream form. A kept entry is given to Node as its real path.
- `browser.upload_dirs`: the only folders uploads may come from ([Your own scripts](#your-own-scripts-sonbal-browser-cdp)).
- `browser.block_admin: true`: session tabs cannot open Sonbal's admin page (blocked in the browser before the request
  leaves, with `admin_blocked` in the session's events).
- `browser.secrets.check_origin: true`: a saved entry is typed only into the origins it lists
  ([Secrets and sign-in](#secrets-and-sign-in)).
- `browser.cert_pass: strict`: a certificate warning is not passed when the HSTS check could not tell.
- `browser.engines.agent_browser: latest` instead of `pinned` runs the newest agent-browser (back to the pinned one when
  it does not start). In `config.yaml` only.
- `browser.file_urls: deny` blocks every `file:` page. Sonbal's own home is blocked either way (its workspace folder may be
  shown).
- `browser.network_files` decides about files in network folders (Windows: `\\server\share`, `file://server/...`):
  `private` (default) allows servers on the home network, `any` every server, `off` none. Windows sends the user's sign-in
  to a server whose folder it opens, so `any` can let it out to the internet.
- `hub.browser_control: false` (on an attached PC): the hub's sessions cannot drive this PC's browser
  ([Hubs and attached PCs](#hubs-and-attached-pcs)).
- `browser.popups` (`work_sites`, `all`, `chrome_default`) and `browser.page_hook: off`: see
  [Sessions](#sessions) and [The extension and the dedicated window](#the-extension-and-the-dedicated-window). Unlike
  the limits above, the `config` tool can change these, and `browser.quiet_sites`.
- `browser.trace: true` (off by default, and not a limit) keeps every command a client sends through a session, one
  JSON line each, in `<home>/logs/browser-trace/<session id>.ndjson`, redacted.

A site rule's `browser` field ([Site rules](web-reading.md#site-rules)) tells the browser tools about one site.

## Limits worth knowing

These are where the tools do less than it may seem, as measured during development (Windows 11 x64, Chrome 158, one PC).

- **Measured on one platform.** Edge, macOS, Linux, other PCs and other Chrome UI languages were not measured. The
  engines ran on Windows x64 only. Names of Chrome's own buttons and lists (account list, save-password bubble,
  certificate warning) are known in Korean and English; other languages may not be found.
- **Saved-account picking and the save-password bubble** need the dedicated window (Windows UI Automation). In your own
  browser there is no browser process for Sonbal to drive, so those steps answer `needs_user` for you to finish.
- **Frames inside frames.** agent-browser's snapshot (0.45.1) gives refs inside the page's iframes, cross-origin ones
  and iframes nested in other iframes included (a two-level payment form is filled by ref). `browser_run`
  (`page.frameLocator`, `sonbal.fill`) reaches them too.
- **Small known behaviours:** an agent-browser `click` that opens a pop-up also leaves an empty `about:blank` tab in the
  session; while a dialog nobody answered is open, agent-browser commands fail at once until the 3 s policy answers; a
  tab sent to `about:blank` after a refused `file:` page refuses `open` too (close it and open a new tab); a bot check
  that never clears ends as `needs_user` after about 30 s, an answer rather than a failure; `sonbal.fetchFile` fetches
  through the page (with its cookies) by the browser's own loader, not through the extension.
- **A rare miss:** a pop-up that shows an alert while it loads did not join the session in about 1 of 6 test runs, and
  its alert stayed unanswered.
- **Keyboard and clipboard.** Physical keys follow the US layout; `korean: "2beolsik"` assumes the remote PC toggles
  Hangul with `Lang1`. In one test the first key pair in a fresh window nobody had clicked was lost: click first. Paste
  on macOS and Linux was tested with stand-in programs only, and the dedicated window on Linux needs `wl-copy` or
  `xclip`. A remote desktop copies the clipboard to the remote PC, whose history may keep a pasted secret: type secrets
  there with `keys` in `physical` mode.
- **Quiet mode** hides one debugger signal; sites use others. Its comparison tab (`compare.without_debugger`) is opened
  through the extension only.
- **Attached PCs.** A PC driven through its dedicated window loses the session's tabs when its daemon stops (the hub
  keeps the binding); a PC with the extension keeps them. A hub upgraded to the `:browser` image on an older volume may
  have to give `/data/browser` to the browser user once (its start log says so).

## Troubleshooting

| What you see | What to do |
|---|---|
| The browser tools are not listed | No extension is connected and no dedicated browser can start. `sonbal browser status` shows the link; the extension's toolbar button says why it is not connected. |
| A call timed out, or answered `still_running` or `not_executed` | `browser_tabs status` first: it shows the call line, the tabs, the engines, the link and whether the earlier call ran. Do not send a click or a payment twice. |
| A tab is stuck | `sonbal browser status --cdp` diagnoses each session by layer: the extension link, each tab (answering, a dialog from before Sonbal attached, a dialog loop, a Chrome warning, no frames because it is hidden), the engines, and the next step. A dialog from before Sonbal attached is not fixed by a restart: close it yourself, or `browser_tabs reload`. |
| Screenshots or waits stall | The window is minimized or hidden: `browser_tabs show`. |
| An engine misbehaves | `browser_tabs reset` restarts this session's engines only. `sonbal browser restart --relay` closes the gate's clients, `--extension` reloads the extension; both refuse while another session's call runs, unless `--force`. |
| `quiet_mode` | The tab is on a quiet site: use `browser_shot`, `browser_input`, `browser_read` or Sonbal's own `browser` commands, or `browser_tabs quiet off` when it was the session's choice. |
| A paste fails after an update | Reload the extension (new permissions such as `clipboardWrite` apply only after a reload). |
| `origin_mismatch` | `browser.secrets.check_origin` is on and the entry's origins do not include the page: add the origin on the admin page. |
| `needs_user` | Only you can do the step (a code, a CAPTCHA, a passkey, an account choice): do it in the window, then the assistant calls `browser_login {wait: true}`. |
| `node_unavailable` | The attached PC did not answer in time. The call may have run there: `browser_tabs status`, then decide. |
| `admin_blocked` | `browser.block_admin` is on: session tabs cannot open the admin page. |
| An upload is refused | The file is in the Sonbal home or outside `browser.upload_dirs`: copy it into the workspace (or a listed folder). |

For a closer look, `sonbal browser events --session <name>` lists a session's events, and `browser.trace: true` keeps
every command a client sent through a session, redacted, in `<home>/logs/browser-trace/`. The field checks still owed
before a release are listed in the project's notes; they need real sites and your own sign-ins.
