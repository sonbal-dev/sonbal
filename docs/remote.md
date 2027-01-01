# Using Sonbal from other devices (the hub)

A hub is a Sonbal that apps outside the machine can reach: claude.ai (web, desktop, mobile), Claude Code and other
apps connect to it as a remote MCP connector, so every device gets the same tools without any setup of its own.
Your keys stay in its vault.

It runs in one of two places, and works the same in both:

| Where | Good for | How |
|---|---|---|
| **The PC you use** | One PC, no server, no Docker. Apps outside use this PC's keys and your everyday Chrome, while the PC is on. | "On your own PC" below, then steps 4 and 6. |
| **A machine that stays on** (home server, NAS, small VPS) | Answers while your PCs are off, and several PCs share it. | Docker, from step 1. |

**Which way in do you need?** A hub does not depend on Cloudflare; this guide only uses it as the example.

| You want to use the hub from | The hub needs |
|---|---|
| PCs at home only | No public address. List the hub's LAN address in `server.lan_hosts` and attach each PC with `http://<that address>`. |
| Home and away, claude.ai, phone apps | One public HTTPS address: Cloudflare Tunnel (this guide), Tailscale Funnel, or a domain of your own with port 443 forwarded to a reverse proxy such as Caddy or nginx that has a certificate. The rules are in step 5. |
| Only the PC Sonbal runs on | No hub: Sonbal runs on the PC by itself. |

A PC on the hub's own network talks to it directly and encrypted, whichever public address you chose ("The home link",
step 9).

## On your own PC

Sonbal is installed on the PC as usual; remote access is added to it. Nothing you use now changes.

1. Get an HTTPS address that leads to this PC. Without a domain of your own, Tailscale Funnel gives one: install
   Tailscale on this PC only, then run `tailscale funnel --bg 7662`. It prints the address,
   `https://<pc name>.<your tailnet>.ts.net`. (Cloudflare Tunnel with a domain works too: point it to
   `http://127.0.0.1:7662`.)
2. Turn remote access on with that address:

   ```sh
   sonbal remote on https://<pc name>.<your tailnet>.ts.net
   ```

   Sonbal then listens on `127.0.0.1:7662` for the tunnel only, starts when you sign in to the PC, and prints a
   setup code. Open `<address>/setup` and choose the owner password with it (step 4).
3. Connect your apps to `<address>/mcp` (step 6).

`sonbal remote status` shows the address; `sonbal remote off` closes it again and keeps the password and the connected
apps for the next time. The tunnel is a program of its own: `tailscale funnel reset` ends that one.

While remote access is on, the admin page asks for the owner password on this PC too, once in 30 days for each address.

**An app you connect can use this PC's browser with your sign-ins**, as Claude on the PC does. To keep connected apps
out of it, block "Drive this PC's browser from the hub's apps" under **What an AI may do** in the admin page's settings (`hub.browser_control`).
Approve only apps you know.

In the rest of this guide, run `sonbal <command>` where it says `docker compose exec sonbal node dist/cli.mjs <command>`.

## On a machine that stays on

You need: Docker, and a way to reach the container over HTTPS from the internet (this guide uses a Cloudflare
Tunnel; the rules for other tunnels are in step 5).

The shell commands in this guide assume Linux on the hub machine. On a Windows hub, run them in WSL (or translate
them to PowerShell yourself).

## 1. Create the master key

The master key encrypts the vault. Keep it out of the data volume, so a backup of the volume alone cannot open
the vault.

```sh
openssl rand -base64 32 > sonbal_master_key.txt
sudo chown 1000:1000 sonbal_master_key.txt
chmod 400 sonbal_master_key.txt
```

Why `chown 1000:1000`: compose mounts the file into the container with the host file's owner and mode, and the
container runs as the image's `node` user (uid 1000). A file that only your own host user can read is
unreadable inside the container unless your user happens to be uid 1000. The alternative is to leave the file
owned by you with mode `644` and keep it in a directory only you can enter (`chmod 700 <dir>`), so the file mode
is not what protects it.

Back this file up somewhere other than the data volume (a password manager works). Without it the vault cannot
be opened.

Back up the keys themselves too. An attached PC keeps its keys on the hub only, so the hub's vault is the one copy.
The hub's admin page has **Key backup** in its settings (and the hub's own CLI has `sonbal secret backup <file>` and
`sonbal secret restore <file> [--replace]`): it writes every key into one file encrypted with a passphrase you
choose (scrypt, AES-256-GCM). The file does not need the master key, so it rebuilds the vault after a lost disk or
master key. On the hub's page the passphrase is sealed in the browser to the hub's transport key, so a tunnel in
front of the hub never sees it. A paired PC cannot make or read a backup: only the owner can (its device token is
not allowed these commands). A restore keeps the keys already stored unless you tick "replace".

Where Sonbal looks for the key, in order:

1. `SONBAL_MASTER_KEY` (the base64 key itself in the environment). It wins over everything else, but anyone who
   can run `docker inspect` can read it; the secret file below is the better choice.
2. A secret file: `SONBAL_MASTER_KEY_FILE` if set, otherwise `/run/secrets/sonbal_master_key` (where the compose
   example mounts it). Sonbal only reads this file; it never writes it.
3. Neither: Sonbal creates a key file inside the data volume and adds a notice on the admin page that a backup
   of the volume then holds both the key and the vault.

## 2. Build and start

From the repository root:

```sh
docker build -f docker/Dockerfile -t sonbal --build-arg SONBAL_BUILD=$(git rev-parse --short=7 HEAD) .
cp docker/compose.example.yaml compose.yaml
```

`SONBAL_BUILD` is optional: it names the build that `/health`, `sonbal hub status` on an attached PC and the admin page
show next to the version (the image has no git history to read it from). Without it the build shows as `unknown`.

Edit `compose.yaml`: put your tunnel token in `TUNNEL_TOKEN`. In the Cloudflare dashboard, give the tunnel a
public hostname (for example `sonbal.example.com`) whose service is `http://sonbal:7662`. Then:

```sh
docker compose up -d
docker compose logs sonbal
```

The image runs `node dist/daemon.mjs --server --home /data` as a non-root user, listens on `0.0.0.0:7662` and
has a health check on `/health`. The compose example also publishes the admin page on the server machine itself,
at `http://127.0.0.1:7662`; to open it from other machines on your LAN, publish `7662:7662` instead and list
the address in `server.lan_hosts` (step 3).

**Building on one machine, running on another.** A NAS or small server is often a poor place to build the image.
Build it on your PC and hand it over through a private container registry, for example GitHub's (`ghcr.io`):

```sh
gh auth refresh -s write:packages          # once, on the PC that builds
gh auth token | docker login ghcr.io -u <your GitHub user> --password-stdin
docker tag sonbal:browser ghcr.io/<owner>/sonbal:<build>
docker push ghcr.io/<owner>/sonbal:<build>
```

A package pushed this way is private. On the server, store a token that can only read packages (a classic personal
access token with `read:packages`) as the registry login of your container platform (`docker login ghcr.io`, or the
registry credentials screen of a NAS app platform), and set the compose `image:` to `ghcr.io/<owner>/sonbal:<build>`.
After each push, change the tag (or pull `latest`) and restart the container; only the changed layers travel. The
image holds no keys (they live in the data volume), but it holds the code, so keep the package private for as long as
the code is. Without a registry, `docker save <image> | gzip` on the PC and `docker load` on the server move the
whole image as a file; check the file (`gzip -t`) before loading it.

**A hub that reads pages itself.** The plain image has no browser, so a page that needs JavaScript is rendered by
an attached PC (section 9). To let the hub render too, build the browser image on top of it:

```sh
docker build -f docker/Dockerfile -t sonbal .
docker build -f docker/Dockerfile.browser -t sonbal:browser .
```

It adds Debian's Chromium and sets `SONBAL_BROWSER_NO_SANDBOX=1` (a container has no user namespaces for Chrome's
sandbox). Use `sonbal:browser` in `compose.yaml`. The browser profile is `/data/browser/profile` on the volume, and
the first render downloads its `playwright-core` module into `/data/modules`. The log says at start whether the
hub found a browser. The image finds Chromium by itself, so `web.browser.path` can stay unset on the hub. That key and
`web.browser.downloads_dir` are not copied to attached PCs (section 9, "The settings copy"): each machine keeps its own.

## 3. Settings

Settings live in `/data/config.yaml` inside the data volume. To write it from the hub machine (this replaces
the whole file, so include every setting you want; `docker compose exec sonbal cat /data/config.yaml` shows the
current one):

```sh
docker compose exec -T sonbal sh -c 'cat > /data/config.yaml' <<'EOF'
server:
  public_url: https://sonbal.example.com
EOF
docker compose restart sonbal
```

| Setting | Meaning |
|---|---|
| `server.listen` | Address inside the container. Default `0.0.0.0:7662`. |
| `server.public_url` | The address people reach you at, as an origin only: `https://sonbal.example.com` (https, no path; plain `http` is accepted only for `localhost`/`127.0.0.1`). Until it is set, `/mcp` and the OAuth endpoints answer 404 "Set server.public_url first", so no app can connect or sign in. |
| `server.lan_hosts` | Extra addresses you open the admin page with from your LAN, written as the browser sends them, `host:port` (for example `nas.example.test:7662`). |
| `server.secret_entry` | `any` (default): keys can be entered on the public address and on LAN hosts. `lan_only`: only on a LAN host. |
| `server.oauth.access_ttl_s` | Access token lifetime in seconds. Default `3600`. |
| `server.oauth.refresh_ttl_days` | Refresh token lifetime in days. Default `30`; renewed, and the token replaced, on each use. |
| `server.oauth.extra_redirects` | Redirect URIs allowed besides claude.ai's callback and programs on the computer you sign in on (exact https URLs). **Allow** on the Apps and PCs page adds to it. |

Sonbal reads `server.public_url`, `server.listen`, `server.lan_hosts` and the token lifetimes when it starts:
restart the container after changing them. The other settings apply as soon as the file is saved.

**Settings**, **Apps and PCs** on the admin page (`/remote`) shows these settings as the running hub uses them and says when
`config.yaml` has a change that needs a restart. It does not edit them. An assistant cannot change them either:
the `config` tool refuses every `server.*` and `audit.*` key, and `hub.*` (an attached PC's own link to its hub,
step 9) (it can still read them, and it can change other
settings such as `policy.*`, `network.*` and `files.*`, except a setting you locked under **Settings**, **Locks** on the admin page;
step 6, "What connected apps can reach", says what that means on a hub).

Requests whose `Host` is not the public host, a listed LAN host, or `127.0.0.1`/`localhost` with the listening
port are refused.

**Key entry.** A tunnel ends TLS at its provider, so on the public address the admin page encrypts each key in
your browser to a key pair only the hub holds (hybrid ECDH P-256 + ML-KEM-768, HKDF-SHA256, AES-256-GCM; a browser
or Node without ML-KEM falls back to ECDH P-256 alone), and the hub refuses keys
sent there unencrypted: the tunnel provider never sees a key in plain form. Browsers can encrypt only on HTTPS
(or `localhost`), so on a plain-HTTP LAN host the page sends keys as typed; those requests stay on your network
and never cross the tunnel. With `server.secret_entry: lan_only`, keys cannot be entered through the public
address at all, only from a LAN host. The tunnel must forward the original `Host` (do not set it to rewrite
Host to `localhost`); a write from an https page outside `localhost` is treated as coming through the tunnel
either way. This does not protect against a tunnel provider that rewrites the page itself; choose a tunnel you
trust. A key you paste into a chat instead (the `secret_set` tool) has already passed through the AI app.

## 4. Become the owner

On first start with no owner password, the log shows a one-time code:

```
Setup code: <8 characters> (valid 30 minutes; run "sonbal server setup-code" for a new one)
```

Open the admin page (the public URL once `server.public_url` is set, a LAN host, or `http://127.0.0.1:7662` on
the server itself); with no owner password it shows the setup page. Enter the code and choose a password of at
least 8 characters. The code works once.

Lost the password, or the code expired? On the server:

```sh
docker compose exec sonbal node dist/cli.mjs server setup-code       # prints a new code
docker compose exec -T sonbal node dist/cli.mjs server set-password  # reads the new password from stdin
```

Both also clear a sign-in lock. They only work for someone who can run commands on the server. The container
already has `SONBAL_HOME=/data`, which is how the command finds the running daemon. A new owner password, set
either way, signs out every browser and disconnects every connected app: each one must sign in and be approved
again.

A sign-in lasts 30 days. **Sign out** at the end of the admin page's settings list ends it in that browser only (use it on a
computer that is not yours); other browsers and connected apps stay signed in. To end every session at once, set a
new owner password.

## 5. Tunnel rules

- Do not put an access gate (Cloudflare Access or similar) in front of `/mcp`, `/.well-known/*`, `/oauth/*` or
  `/node/*`. If your AIs use the [rooms](rooms.md), leave out `/room-watch/*` and `/room-file/*` too: programs beside an
  AI open them, with a secret in the address and no sign-in. Anthropic's
  cloud has to reach the first three without signing in; Sonbal does its own OAuth sign-in there. `/node/*` is where attached PCs (step 9) connect with their own device token. A gate in
  front of the admin pages only (every other path: `/`, `/login`, `/setup`, `/allow`, `/filter`, `/browser`, `/inbox`, `/services`,
  `/settings/*`, `/rooms`, `/locks`, `/backup`, `/secrets/*`, `/remote`, `/logout`, `/api/*`) is fine; it adds a second sign-in before the owner's.
- Forward the original `Host` header (the public hostname). Do not rewrite it to `localhost` or the container
  name: Sonbal tells tunnel requests from LAN ones by it.
- Turn off response buffering. The MCP connection streams events and long calls need them to arrive as they are
  produced. Cloudflare Tunnel is not expected to buffer them; that streaming works through it is still to be
  confirmed in the field test, so check this first if long calls stall, and if you add a proxy in between. An
  attached PC keeps one more stream open, `/node/jobs`, which carries only a small `ping` event between jobs.
- `/mcp` refuses a request whose `Origin` header names another website (403). Requests with no `Origin` (Claude
  Code, servers), with your public URL's origin, or with `https://claude.ai` are accepted. A proxy that adds or
  rewrites `Origin` breaks this.
- Optional firewall: you can limit `/mcp` and `/oauth/*` to Anthropic's outbound range `160.79.104.0/21` (check
  Anthropic's current published list) plus your own address. Claude Code on your PC also signs in through
  `/oauth/*` and connects to `/mcp` from your own address, so that address must be on the list.
- Requests from another service's servers (a web app on Vercel, AWS, ...) come from data center addresses. In
  Cloudflare, keep Bot Fight Mode off for the hub's host and leave `/mcp` out of any challenge or "block AI bots"
  rule: a challenge page is HTML a server cannot pass. The security level and Browser Integrity Check can also
  challenge a request with a poor reputation address or no `User-Agent`; send a `User-Agent` from your server, and
  if its calls get an HTML `403` or a challenge page instead of JSON, add a WAF skip rule for the `/mcp` path.
- Other tunnels (for example Tailscale Funnel) and a reverse proxy of your own work under the same conditions: HTTPS, a
  fixed address, and paths, the `Host` header and streamed answers passed through unchanged and unbuffered.

## 6. Add the connector

The address to paste is your public URL plus `/mcp`. **Settings**, **Apps and PCs**, **Connect an app** on the admin page shows it with a copy button:

```
https://sonbal.example.com/mcp
```

**claude.ai (web, desktop, mobile, Cowork).** Add a custom connector (in claude.ai's connector settings; the
exact menu path is still to be confirmed in the field test), name it and paste the address. claude.ai then sends
you to the hub: sign in with your owner password and approve the connection on the consent page. Whether a
connector added on the web shows up in the mobile app as well is also still to be confirmed in the field test.

**Claude Code.**

```sh
claude mcp add --transport http sonbal https://sonbal.example.com/mcp
```

Then authenticate it from Claude Code (the `/mcp` command, pick `sonbal`; to be confirmed in the field test). A
browser opens on the hub for the same sign-in and approval. Claude Code receives the answer on
`http://localhost:<port>/callback` or `http://127.0.0.1:<port>/callback`. The hub allows any address on the computer you sign in on (`localhost`, `127.0.0.1`,
`[::1]`, any port and path), so other programs that sign in through the browser connect the same way.

**Codex.** The sign-in opens in the browser by itself (hub 0.1.20 or later; checked with codex-cli 0.163.0):

```sh
codex mcp add sonbal --url https://sonbal.example.com/mcp
```

**An app that says it cannot sign in, or "Redirect URI ... is not allowed".** After a sign-in the hub sends access only to
addresses it knows, so an app it has not met is turned away there.

1. On the admin page open **Settings, Apps and PCs**. The app is listed for an hour under **Apps waiting to be allowed**.
2. Check that the site is the one of the app you have just tried to connect, and press **Allow**. Anyone can send such a
   request, so go by the site, not by the name.
3. Connect again in the app, sign in with your owner password and approve.

An allowed address can be removed on the same page under **Addresses and token settings**.

**ChatGPT (web, desktop, mobile).** Has its own return address for every connection, so each one has to be allowed as above.
You can also put it in beforehand. The steps are OpenAI's as of December 2026 and have not been tried
with a hub yet; your account or workspace must allow custom MCP servers.

1. In ChatGPT open Plugins, press the plus button, **Add custom MCP server**, and enter the address above.
2. Copy the redirect address ChatGPT shows for this server: `https://chatgpt.com/connector/oauth/<id>`.
3. Add it to the hub's `config.yaml`. It applies as soon as the file is saved:

   ```yaml
   server:
     oauth:
       extra_redirects:
         - https://chatgpt.com/connector/oauth/<id>
   ```

4. Connect in ChatGPT, sign in with your owner password and approve.

Codex in the ChatGPT desktop app is connected by the Codex command above.

The consent page says what you are allowing: the app can use every tool, including keys, writes and trade
requests. A trade request is asked in that app's chat when the app supports in-chat questions, otherwise on the
admin page under **To do**; whoever answers that question approves the trade. So approve only a connection you
started yourself just now. Anyone who adds your hub's address as a connector in their own account (their own
claude.ai, for example) can send you a link to this page, and it looks just like your own request; if you approve
it, that person's chat answers the trade questions from then on.

**What connected apps can reach.** The hub sends requests from its own network. A connected app can add an API
definition (`connector_add`) and read from it (`get`), and with the default `network.private_addresses: allow`
nothing stops those requests from going to private addresses: your router's page, NAS apps and anything else on
the hub's LAN, which claude.ai cannot reach on its own. Every such request is in the audit log.
`network.private_addresses: deny` refuses them. It is enforced on every connector request, with or without keys,
and on every redirect hop: a request to a loopback, LAN, link-local or other non-public address, or to a name that
resolves to one, is refused before anything is sent, as `blocked_by_policy` naming `network.private_addresses`.
A name that cannot be resolved is not refused by this check; the request goes on and fails as `unreachable`.
The check resolves the name before the request, so a DNS answer that changes in between (DNS rebinding) is not
covered; use a network-level rule as well if that matters to you.
On a hub reachable from the internet, lock it: open the admin page, go to **Settings**, **Locks** and lock
`network.private_addresses`. A locked setting is `deny` whatever `config.yaml` says and whatever a connected app
writes with the `config` tool, and only you can unlock it on the admin page. Locking closes the direct route from
connectors to your LAN, with two gaps: the DNS-rebinding case above, and a read that was answered and cached while
the setting was still `allow`, which can be answered again from the cache until that API's cache time ends
(a request that is served from the cache is not sent, so the check does not run for it). Sonbal's own OAuth
client-metadata fetch is separate and always refuses private addresses.

**Checklist for a hub reachable from the internet.**

- Lock `network.private_addresses` under **Settings**, **Locks** on the admin page (above), ideally before you connect the first
  app. The same page can lock the other settings that only get stricter when locked: `policy.writes` (deny),
  `policy.secret_set_tool` (off), `files.save` (listed), `audit.reads` and `audit.writes` (full),
  `policy.secret_scope` (confirm: a key's first use by another connector, to a new host or in raw form waits on the
  admin page) and `policy.plugin_sandbox` (on: plugin processes run under Node's permission model). One caveat:
  `policy.writes: deny` does not cover a connector definition that declares its own effects (a user-added connector
  can classify a POST as a read). `policy.extensions: confirm` makes a renderer plugin installed in the container
  (`docker exec ... sonbal plugin add`) wait for your confirmation on the admin page before a read uses it.
- Consider the trade setting `chat_approval: local_only` (admin page, **Settings**, **Trade approvals**). By default
  (`any_session`) a connected app that supports in-chat questions is asked in its own chat to approve a trade, so
  whoever is chatting in that app answers it. With `local_only`, a remote app is never asked: its trades wait on
  **To do** on the admin page, and only a local client (one connected through the local connection program, not
  through the public `/mcp` address) can still be asked in its chat. The Claude apps on a PC attached to the hub
  (section 9) count as local here: they are still asked in their chat under `local_only`, because that PC is yours.
  Its device token therefore carries your chat approval: whoever holds it can approve trades in a chat. Keep it to
  your own PCs, attach over `https` when the hub is reachable from outside, and disconnect a PC you lose at once
  (section 9, "What a device token can do").
- Keep `server.secret_entry: lan_only` if you do not need to enter keys through the public address (step 3).

Locks are stored encrypted in the vault, not in `config.yaml`, and the `config` tool cannot change or remove them:
it refuses a locked key as `blocked_by_policy` and names the admin page; `config get` lists the locked keys in
`locked`, and `status` shows them as `locks`. If the vault is locked at start, the locks cannot be read and
`config.yaml` applies alone until the vault opens (a notice says so). Locking or unlocking needs a full owner
session on the admin page, and every change is written to the audit log.

**Connected apps.** The admin page's Apps and PCs page lists each connection as `<app name> (<client id>)` with its
scope, when it connected and when it was last used, with **Disconnect** and **Disconnect all**. On the hub:

```sh
docker compose exec sonbal node dist/cli.mjs server tokens                      # list (grant id, app, last used)
docker compose exec sonbal node dist/cli.mjs server tokens --revoke <grant id>  # end one
docker compose exec sonbal node dist/cli.mjs server tokens --revoke-all         # end every one
```

A disconnected app's next request is refused (401); it reconnects only by signing in and being approved again.
Every approval and disconnection is in the audit log (`oauth_grant`, `oauth_revoke`).

**Which way for which app.** Codex, Claude Code and the Claude app on a PC with Sonbal installed are connected by the
installer. claude.ai, the Claude app on a phone, Claude Code and Codex on another computer (`codex mcp add sonbal --url
<public_url>/mcp`, hub 0.1.20 or later) sign in and need no token. A personal token is for the rest. One token works in
several apps, but one per app is better: you can end just that one, and the log says which app did what.

**Apps that cannot sign in with OAuth (personal tokens).** Some agents have no connector setting at all and can
only send HTTP requests from a shell. For those, issue a personal token on the admin page (**Settings**, **Apps and PCs**, **Connect an app**, **An app that cannot
sign in**: an app name and 1-3650 days, default 365) or on the hub:

```sh
docker compose exec sonbal node dist/cli.mjs server tokens --new Pickle --days 365
```

The token is shown once. The app sends every MCP request to `<public_url>/mcp` with the header
`Authorization: Bearer <token>`: first `initialize`, then its calls with the `Mcp-Session-Id` the hub returned.
The token can use every tool, like a connected app, and the connection is listed as `<name> (personal)` with its
expiry; **Disconnect** ends it at once. **Edit** (or `server tokens --edit <grant> [--name X] [--days N]` on the hub)
renames it or gives it a new expiry counted from today, and the app keeps the same token. It has no refresh token:
edit its days before it expires, or issue a new one. Issuing and editing are in the audit log as
`oauth_token_issue` and `oauth_token_edit` (never the token itself). An attached PC can list the hub's connections
with `sonbal server tokens`; issuing, editing and ending them stay on the hub. Requests from an app's servers still pass through your
tunnel's bot rules (section 5).

**What a connected app may use.** An app that signs in (claude.ai, ChatGPT, Claude Code on another computer) may use
everything, unless you choose less: on the page where you approve it, or later with **Edit** beside it on the
**Connections** page. The choices and rules are those of personal tokens below, calls a minute included, and a change
holds from the app's next call. It is for the connection, not for a single chat: every claude.ai conversation, on the
web and on the phone, shares one. When the app signs in again, the approval page starts with what you chose before.
Blocking `trades` for claude.ai, for example, leaves it everything but orders and transfers.

**Scoped personal tokens.** A token you put in another service's settings (a web app's server, a scheduled job)
should be able to do only what that service needs. Under **What it may use**, choose **Only what I list** when you
issue or edit it: one rule a line, and optionally **Calls a minute**. **Everything** is an unrestricted token.

```text
datagokr_derivative_price
yahoo_chart
upbit_candles
get binance /fapi/v1/klines
get kis /uapi/overseas-futureoption/v1/quotations/
describe
find
```

- A rule is a tool name (a core tool or a connector tool such as `yahoo_chart`), or `get <connector> <path prefix>`:
  `get` may then read only that connector's paths that start with the prefix (what comes before `?`). A path with
  `..`, `\` or an encoded dot or slash is refused, so `/uapi/overseas-futureoption/v1/quotations/` does not reach
  the account paths beside it. Blank lines and anything after `#` are ignored.
- A scoped token only reads. Tools that change something (send, orders, `secret_set`, `connector_add`, ...) are
  refused even if listed, and so are these read-only ones, which reach your browser, keys, settings, sign-ins,
  live streams, other records or any address through your network: `browser*`, `secret_request`, `config`,
  `oauth_*`, `realtime_*`, `web_rule_*`, `audit_query`, `approval_result`, `feedback`, `read_url`, `read_image`.
  Issuing such a rule fails and names the line.
- `batch`, `align`, `use` and `sequence` need no rule; each call they run gets the same check. The token's tool list
  (`tools/list`) holds only what it may call, `find` and `describe` show only the connectors in its scope, and its
  server instructions name the scope.
- **Calls a minute** (1-6000) counts every tool call, a batch's items one by one, over the last 60 seconds. Over it,
  a call answers `rate_limited` with `retry_in_s`. The count starts again when the hub restarts.
- An edit applies to the token's next call. On the hub's CLI:
  `server tokens --new <name> --allow 'yahoo_chart; get binance /fapi/v1/klines' --per-minute 60`
  (`--allow-file <file>` takes one rule a line; `--edit <grant> --no-scope` removes the scope; `--edit` takes the
  grant of an app that signed in too).

**Blocking a few things instead.** For an app that should do nearly everything, choose **Everything except what I
list**. The token then works like a connected app, writes and the browser included, except for the lines you give:

```text
trades
connector binance
get kis /uapi/domestic-stock/v1/trading/
browser*
read_url
```

- `trades`: orders, cancels and transfers. `writes`: everything that changes something, trades and driving the browser
  included. `connector <id>`: all of a connector. `get <connector> <path prefix>`: every request to those paths. A
  tool name, or its start with `*`.
- The rules hold for the request that goes out, not only for the tool's name: `send`, `use`, `batch` or a tool that
  combines several sources does not get around them, and a path is compared after decoding and tidying it. A blocked
  trade never asks for your approval.
- `connector_add`, `connector_import`, `connector_remove` and `config` are blocked along with any rule, since they
  could undo it. A site can still be read as a web page unless you also block `browser*` and `read_url`.
- On the hub's CLI: `server tokens --new <name> --deny 'trades; browser*'`.

### Calling /mcp from a server

The address is `<public_url>/mcp`, the transport MCP Streamable HTTP. Send every request as a `POST` with
`Authorization: Bearer <token>`, `Content-Type: application/json` and `Accept: application/json, text/event-stream`,
and no `Origin` header. Keep the token on the server; never send it to a browser.

1. `initialize`. The answer's `Mcp-Session-Id` header names the session; send it on every later request.

   ```sh
   curl -sS -D - https://<your hub>/mcp \
     -H "Authorization: Bearer $SONBAL_TOKEN" -H "Content-Type: application/json" \
     -H "Accept: application/json, text/event-stream" \
     -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"my-app","version":"1"}}}'
   ```

2. `notifications/initialized` (no answer body), with the session header.
3. `tools/call`, as many as you need, with the session header. The answer comes as an event stream
   (`event: message` then `data: {...}`) or as JSON; read `result.content[0].text`, which is the tool's JSON answer.

   ```sh
   curl -sS https://<your hub>/mcp -H "Authorization: Bearer $SONBAL_TOKEN" -H "Content-Type: application/json" \
     -H "Accept: application/json, text/event-stream" -H "Mcp-Session-Id: $SESSION" \
     -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"yahoo_chart","arguments":{"symbol":"MCL=F","range":"1y","interval":"1d"}}}'
   ```

A session that sits idle for 30 minutes is closed: on `404` for the session, run `initialize` again. Other
arguments, for the calls a market data app needs:

| Call | `name` | `arguments` |
|---|---|---|
| KRX futures, one day | `datagokr_derivative_price` | `{"kind": "StockFutures", "date": "20261218", "like": "코스피200"}` |
| CME continuous contract, daily | `yahoo_chart` | `{"symbol": "MCL=F", "range": "1y", "interval": "1d"}` |
| Upbit KRW market, daily | `upbit_candles` | `{"market": "KRW-BTC", "interval": "days", "count": 200}` |
| Binance perpetual, daily | `get` | `{"connector": "binance", "path": "/fapi/v1/klines", "params": {"symbol": "BTCUSDT", "interval": "1d", "limit": "500"}}` |
| KIS overseas futures, daily | `get` | `{"connector": "kis", "path": "/uapi/overseas-futureoption/v1/quotations/daily-ccnl", "headers": {"tr_id": "HHDFC55020100"}, "params": {"srs_cd": "MHIZ26", "exch_cd": "HKEx", "close_date_time": "20261218", "qry_tp": "Q", "qry_cnt": "30", "start_date_time": "", "qry_gap": "", "index_key": ""}}` (rows in `data.output2`, oldest first; the fields are in `describe("kis", search: "daily-ccnl")`) |

Several at once: `{"name": "batch", "arguments": {"calls": [{"tool": "yahoo_chart", "args": {...}}, ...]}}` (up to 20).

What the answers look like:

- Success: `{"ok": true, "data": ..., "source": ..., "endpoint": ..., "retrieved_at": ..., "audit_id": ...}`. A long
  answer comes in parts: while `page.next_offset` is set, call again with `"offset": <next_offset>`.
- A call outside the token's scope: `{"ok": false, "cause": "token_scope", "error": "get on kis /uapi/domestic-stock/... is not
  in this token's scope; nothing was sent", "blocked": {"tool": "get", "connector": "kis", "path": "..."}}`.
- Over the token's calls a minute: `{"ok": false, "cause": "rate_limited", "retry_in_s": 12, "blocked": {"tool": "...", "per_minute": 60}}`.
- A provider's own failure: `{"ok": false, "cause": "upstream_error" | "rate_limited" | "unreachable" | ..., "error": ..., "next_steps": [...]}`.
- HTTP errors before any tool runs: `401` with `invalid_token` (unknown, expired or disconnected token), `403` for an
  `Origin` of another site, `404` for a session that ended.

Every call is in the hub's audit log under the token's name, refusals included.

**An app whose connector form asks for a client ID.** Some apps do not register themselves (no dynamic client
registration) and want a client ID typed in. Add the app's callback address to `server.oauth.extra_redirects`,
restart the hub, register the app once from your PC with a `POST` to `<public_url>/oauth/register`
(`{"client_name": "...", "redirect_uris": ["<callback>"], "token_endpoint_auth_method": "none"}`) and type the
returned `client_id` into the app.

## 7. Troubleshooting

**Admin page says the vault is locked, or `docker compose exec sonbal node dist/cli.mjs status` prints
`vault: locked (secret-file) - cannot read master key secret file /run/secrets/sonbal_master_key: EACCES`.**
The container's `node` user (uid 1000) cannot read the key file. Fix the owner and mode as in step 1
(`sudo chown 1000:1000 sonbal_master_key.txt && chmod 400 sonbal_master_key.txt`), then
`docker compose up -d --force-recreate sonbal`. The daemon keeps running while the vault is locked, so the
container will look healthy; meanwhile apps cannot sign in (`/mcp` and `/oauth/*` answer 503 with the reason,
and **Apps and PCs** shows it).

**`/mcp` or the sign-in answers 404 "Set server.public_url first".** Set `server.public_url` (step 3) and
restart the container.

**The admin page answers "Foreign Host header refused."** You opened it on an address that is not the public
URL, a `server.lan_hosts` entry (with its port) or `127.0.0.1`/`localhost`. Add the address to
`server.lan_hosts` and restart.

## 8. Backups and updates

- Back up the data volume (`sonbal-data`) and, separately, `sonbal_master_key.txt`.
- **To do** on the admin page says when a newer version is out. To update: pull the new source, `docker build -f docker/Dockerfile -t sonbal .`, then `docker compose up -d`.

## 9. Attaching your PC

A PC that runs Sonbal (with Claude Desktop or Claude Code on it, connected through the local connection program
that `sonbal install claude-desktop` and `sonbal install claude-code` set up) can be attached to your hub. From
then on the Claude apps on that PC are served by the hub: the same tools, keys, connectors, limits and audit log
as claude.ai gets. What has to happen on the PC itself still does: key entry pages open in the PC's browser,
saved files land in the PC's workspace, and notices show on the PC. When the hub cannot be reached, the PC answers
on its own (below).

Every program on that PC that starts the local connection program shares the PC's attachment: it is not approved on its own
and is not in the list of apps. Press the PC on the **Apps and PCs** page to see which programs use it, by the names they give
themselves, and when each was last used. To limit or disconnect one alone, connect it to the hub's own address instead (section 6).

Whether this works with the real Claude Desktop and Claude Code on a PC is to be confirmed in the field test; the
automated tests drive the local connection program directly.

### Pair

On the hub, make a pairing code: on the admin page under **Settings**, **Apps and PCs** (`/remote`), or with

```sh
docker compose exec sonbal node dist/cli.mjs server pair-code
```

The code has 8 characters, works once and for 10 minutes; a new code replaces the previous one, and five wrong
tries end it. On the PC:

```sh
sonbal attach https://sonbal.example.com
```

It checks the address and the hub's version, then asks for the code (hidden as you type, so it stays out of your
shell history). Give the hub's address as an origin, with no path: the hub's `server.public_url`, or a
`server.lan_hosts` address for a PC on your home network (the hub accepts requests only on its public host, a
`server.lan_hosts` entry or `127.0.0.1`/`localhost`, step 3). The PC tells the hub the address it attached with, and
the hub builds the key entry and approval links it hands that PC on it; the PC opens pages on that address and on
the hub's `server.public_url` (which the hub tells it), never on another. `http://` is accepted for a hub on your
home network, but the PC's device token then travels in plain text on that network until the home link is up (key values
never do; see below). Attach over `https` when the hub is reachable from outside.

**The home link.** An attached PC on the hub's own network does not go through the tunnel: it connects straight to an
address in the hub's `server.lan_hosts`, encrypted, and uses `hub.url` when that does not work (away from home, or the
address changed). It needs one thing on the hub: its LAN address in `server.lan_hosts`, on a port your LAN can reach
(`7662:7662` in the compose file). `sonbal hub status` shows the way in use. Turn it off with `hub.home_link: false` in
the PC's `config.yaml`.

- At every start the PC makes a new 32-byte key and hands it to the hub over `hub.url`, sealed to the hub's pinned
  transport key (P-256 and ML-KEM-768 together), so the tunnel provider cannot read it. Both sides keep it in memory only.
- The connection is TLS 1.3 with that key as the proof of identity on both sides; no certificate is accepted. The key
  exchange is X25519 with ML-KEM-768 (post-quantum) when both run Node with OpenSSL 3.5, else X25519.
- A machine at that address that does not hold the key gets nothing: not the device token, not a request. The PC never
  falls back to an unencrypted connection there.
- Phones, claude.ai and other apps call the hub from their own servers, so they always use the public address.

| Option | Meaning |
|---|---|
| `--code <code>` | The pairing code, instead of being asked for it (it then lands in your shell history). |
| `--name <pc name>` | How the PC is shown on the hub (1 to 64 characters). Default: the computer's host name, cut to 64 characters. |
| `--keys move\|keep\|skip` | `move` (default): each key in the PC's vault is sent to the hub, and the PC's copies of the keys the hub took are deleted once the attach has finished. `keep`: the PC keeps its own copy too (used only while it answers on its own; nothing keeps the two in step). `skip`: no key is sent. |
| `--connectors move\|skip` | `move` (default): the PC's own connector files are sent to the hub. `skip`: none are. |
| `--overwrite <id>` | On a clash the hub's copy is kept and the clash is listed. Name a key (`<connector>.<profile>.<field>`, for example `fred.default.api_key`) or a connector id to replace the hub's copy instead. Give it once per id. |

In order, `attach`:

1. checks the versions. A hub takes PCs of its own version and older ones back to 0.1 (after 1.0, of the same major); a PC
   with a newer minor version than the hub does not attach, so update the hub first. Otherwise it stops with "update the
   hub" or "update this PC", before the code is used;
2. pairs: the hub gives the PC a node id, a device token (the hub keeps only its hash) and its transport public
   key, which the PC pins;
3. sends the keys. Each value is sealed on the PC to the hub's pinned key (the same hybrid scheme as key entry, step 3;
   a pin made before ML-KEM-768 was added takes the hub's ML-KEM key on the next send),
   so no plain key value crosses the link or the tunnel. Before each sending step the PC compares the hub's
   current key with the pinned one and stops with "the hub's key changed" if they differ. A key whose connector
   the hub does not have is not sent, unless that connector is being moved too;
4. sends the PC's own connectors, then the keys of the connectors that just arrived;
5. lists the settings whose values differ between the PC's `config.yaml` and the hub's (the hub's win, below);
6. writes `hub.url` into the PC's `config.yaml`;
7. registers the daemon to start at logon: a Task Scheduler task named `Sonbal` on Windows (a logon trigger for your
   user, so it runs only while you are signed in; it starts the daemon through `conhost.exe --headless`, so no
   console window shows that would stop the daemon when closed, which needs Windows 10 1809 or later; it does not
   use "run whether the user is logged on or not", whose logon could not open the vault),
   `~/Library/LaunchAgents/Sonbal.plist` on macOS, and the systemd user unit `~/.config/systemd/user/sonbal.service`
   on Linux. If this fails, the attach still stands and says so; start the daemon with `sonbal start` after logon.
   That these start the daemon at a real logon, and that no window shows on Windows, is to be confirmed in the field
   test;
8. restarts the daemon attached. If the restart fails, the report is printed anyway with what to do
   (`sonbal stop`, then `sonbal start`).

If a step from 3 to 6 fails, the PC's previous pairing is put back and its keys stay as they were; the message
lists what already reached the hub and names the new node to disconnect on the hub. Attaching again (to another hub,
or to the same one) replaces the attachment: once it has finished, the PC asks the earlier hub to end its earlier
node (3 seconds at most). The report says whether it did; if that hub could not be told, it names the node to
disconnect there.

### What moves and what stays

- **Keys.** Connector keys live in the hub's vault only. `attach` sends them sealed and, with the default
  `--keys move`, deletes the PC's copies; from then on keys entered on the PC (its key entry page, `secret set`,
  the `secret_set` tool) are stored on the hub, sealed, and never in the PC's vault. If the hub does not answer,
  nothing is stored and the PC says so. Site sign-ins stay on the PC whose browser types them. The PC's vault and
  its master key never leave the PC; a PC without a hub keeps its keys in its own vault as before.
- **Connectors.** The PC's own connector files go to the hub. Built-in connectors exist on both.
- **Settings.** The hub's settings apply (next section). `attach` lists the settings that differ, so you can see
  what changes on the PC.
- **Audit.** Calls served by the hub are in the hub's audit log, with route `attached` and the PC's name as the
  client. The PC's own CLI commands and the calls it answers on its own are in the PC's log (and go to the hub
  later, see standalone mode).
- **Files.** A `save` from an attached session is written on the PC, in its workspace and under its own
  `files.save` rules. A `connector_add` with a file path reads the file on the PC: the PC reads a file for the hub
  only when its own client named that path in a `connector_add` call within the last 60 seconds, and never a file
  under its Sonbal home folder (vault, state).
- **Web pages.** A page that needs a browser is rendered on an attached PC, in its own browser through the Sonbal
  extension when one is paired there, else in its dedicated browser window; an attached session's address on the
  PC's own network (`localhost`, a NAS, a printer) is fetched on that PC; and `browser_open` from claude.ai or an
  attached session opens on a PC. The hub never sends a PC its own local addresses. See
  [Attached PCs](web-reading.md#attached-pcs).

### The settings copy

The hub sends attached PCs a copy of its settings when they connect, and again about a second after a change:

- `config.yaml`. The PC's own file is rewritten to the hub's text, except for the sections that describe the PC
  itself, which stay as the PC has them: `server`, `hub`, `admin`, `daemon`, `timezone`, `files.dirs`,
  `web.browser.path`, `web.browser.downloads_dir`, and what only you choose about that PC's browser: `web.browser.use`,
  `web.browser.exclude`, `browser.upload_dirs`, `browser.sign_in`, `browser.secrets`, `browser.block_admin`,
  `browser.file_urls`, `browser.network_files`, `browser.cert_pass`, `browser.run` and `browser.engines`. The other settings about that PC's
  browser and files (such as `browser.popups` or `files.save`) follow the hub until you choose them on the PC's own
  What an AI may do page: from then on your choice there stays. That page shows only what holds on the PC; the network, keys and
  writes are on the hub's. A PC `config.yaml` with errors is not overwritten; a notice says so.
- The hub's user connectors, written to the PC's connectors folder as `<id>.yaml` with the first line
  `# mirrored from hub`. A PC connector with the same id is replaced; a mirrored one the hub no longer has is
  removed. Other PC connector files are left alone.
- The trade settings and the locks.

The copy never carries keys, audit records or waiting approvals. Until the first copy has arrived, every trade
the PC answers on its own waits for approval, whatever the PC's own trade setting says.

### The CLI on an attached PC

These commands act on the hub, and their answers say so ("on the hub ..."): `secret set`, `secret import`,
`secret list`, `secret check`, `secret delete`, `connector add`, `connector list` and `connector remove`. A key typed
into `secret set` and the values of a `secret import` file are sealed on the PC before they are sent; the file of
`connector add` or `secret import` is read on the PC and sent as its contents. All other commands (`status`,
`connector test`, `audit`, `logs`, `open`, `doctor` and so on) act on the PC.

A PC attached with `--keys keep` (or before `move` became the default) still holds its own copies; it uses them
only while it answers on its own, and they are not kept in step with the hub. `secret list` names them after the
hub's list (names only). `secret list --local` lists the PC's own copies, and
`secret delete <connector> [field] --local` deletes one from the PC only (the hub's copy stays).

### What a device token can do

A device token opens the same tool set a connected app gets: the PC's Claude sessions can use every tool through
`/node/mcp`, including writes and trade requests. It is a bearer secret, kept in the PC's vault, and it carries your
chat approval on that PC: an attached PC's Claude apps are asked to approve a trade in their chat even under
`chat_approval: local_only` (section 6), so whoever holds the token can approve trades in a chat. Attach over `https`
when the hub is reachable from outside, and disconnect a PC you lose at once with
`sonbal server nodes --revoke <id>` on the hub or on the **Connections** page: its token stops working on the next
request. Besides the tool set, it can run only
these hub CLI commands over `/node/cli`: `status`, `secret-check`, `secret-list`, `secret-delete`, `connector-list`,
`connector-remove`, `connector-test`, `redaction-check`, `server-nodes` and `server-tokens` (listing only),
`secret-set-sealed` and `secret-import-text` (sealed values only), `connector-add-def` and `server-config-text`.
Anything else is refused (403) and recorded. A device token cannot make pairing or setup codes, set the owner
password, disconnect PCs or apps, send a plain key value, or make the hub read its own files. The hub's audit log
records the PC's tool calls (route `attached`, the PC's name as the client) and these CLI commands (effect
`admin`), as well as pairing, uploads and disconnecting. If a PC is lost,
disconnect it (below): its token stops working at once.

### When the hub cannot be reached (standalone mode)

The PC switches to answering on its own when its job stream to the hub drops, or when two connection attempts in a
row fail (each waits up to 5 seconds for the hub to start answering). A failed attempt is a network error, or an HTTP answer that says the hub is not there:
503, 521 to 523 or 530 from a tunnel or proxy in front of a hub that is down (Cloudflare answers 530),
and 503 from a hub that is stopping. The cause shows the status and at most 200 characters of the answer's text,
not the tunnel's whole error page. 502, 504 and 524 (the proxy lost the hub or gave up waiting) mean the request may have reached the hub;
401 or 403 mean the hub no longer accepts this PC (it was disconnected there): the PC switches at once, and the cause
says to run `sonbal attach <hub address>` again.

Each time the job stream connects (again), the PC greets the hub and checks it: a hub whose version no
longer fits ("update the hub" or "update this PC") or shows a transport key other than the one pinned at pairing ("the
hub's key changed; run `sonbal attach <hub address>` again") is not used, and the PC stays standalone with that
cause until it is fixed. Meanwhile:

- every tool answer carries `notice: "hub unreachable (<cause>); answered by this PC on its own"`;
- sessions already open move to the PC at their next request (when nothing of theirs is waiting at the hub), and
  new sessions start on the PC;
- the PC uses its own vault, which holds no connector keys unless it was attached with `--keys keep` (so reads that need a key fail with `not_configured` until the hub is back), and its copy of the hub's settings;
- connectors that use secret keys run on half their limits;
- a request that may already have reached the hub is never run again on the PC: it ends as `outcome_unknown`;
- the PC tries the hub again every 5 seconds for the first five minutes, then every 30 seconds.

When the hub is back, new sessions go to the hub again, and a session the PC answered on its own goes back to the hub
at its next request: the PC opens a new hub session for the same client (its initialize is replayed), so the client
does not need a restart. A call the PC was already running finishes on the PC. Your own tabs that its browser
sessions took meanwhile are let go (they stay open); the tabs they opened stay theirs until the session's idle end.
When no session is answered by the PC
any more, the PC uploads its audit records from that time to the hub. The hub adds each
record once, under an id of its own, marked `origin: <PC name>` (the PC's id is kept as `pc_id`). The PC's admin page
meanwhile shows a banner; while the job stream is up, the PC's admin pages that the hub also has (the start page,
Services, Trade approvals, Locks, Key backup) lead to the hub's.

`hub.fallback` in the PC's `config.yaml` decides this: `local` (default) as above, or `fail`, which answers every
call with "hub unreachable (<cause>)" instead of answering on the PC (for a hub the PC refused after its check:
"hub refused (<cause>)"); `sonbal hub status` and the admin page's banner then say that calls fail rather than
that the PC answers on its own.

### Browser control through the hub

A session on the hub drives an attached PC's browser: the hub forwards each browser call to the PC as a `browser.control`
job, and the PC runs it under its own settings and vault (a site sign-in is typed only on the PC that holds it). A PC
advertises this while it has your browser's extension paired or a dedicated browser window. With no such PC online, the
hub uses its own browser when it has one (`docker/Dockerfile.browser`, the `:browser` image: Chromium runs as the OS
user `sonbal-browser` through one `sudo` rule, with only `/data/browser` shared with the daemon, group-owned and sticky;
the daemon's own files stay in `/data/state`). Build it on
top of the base image:

```
docker build -f docker/Dockerfile -t sonbal .
docker build -f docker/Dockerfile.browser -t sonbal:browser .
```

A volume created by an older `:browser` image keeps its files; the daemon gives `/data/browser` to the browser's group
once at start, and on every start closes the other entries of `/data` to everyone but its own user. See "Browser control tools" in
`docs/browser-control.md` for the tools' behaviour on a hub.

A PC can keep the hub's sessions off its browser: `hub.browser_control: false` in the PC's `config.yaml` (default
`true`). The PC then does not offer browser control to the hub and refuses such a call with `blocked_by_policy`. On a hub
that runs on your own PC the same setting keeps connected apps off that PC's browser; its own clients still use it.

### Status, detach and the hub's view

On the PC, `sonbal hub status` shows the state (`attached` or `standalone`, and with `hub.fallback: fail` that calls
fail meanwhile), the hub and its version, the node id, the job stream (up or down) and its last signal, the number of
tool calls relayed since the daemon started, the client sessions the PC answers on its own, and while standalone,
since when and why (`--json` also gives `fallback`). A daemon that is
not attached although `hub.url` is set says why: the vault was locked when it started (open it, then restart the
daemon), it was attached after the daemon started ("attached in settings; restart the daemon"), or the PC holds no
pairing for that hub.

`sonbal detach` tells the hub (it waits 3 seconds at most), so the hub revokes the PC's token and closes its
stream. It then removes the pairing, `hub.url`, the settings-copy state and the logon start, and restarts the
daemon on its own. Connector files the settings copy wrote stay on the PC; the command lists them. Keys that were
moved with `--keys move` stay on the hub only. If the hub could not be told, disconnect the PC there (the report
names its node id). If the detach stops after the daemon's link to the hub has ended, the daemon is restarted
anyway, in whatever mode its settings now say; if a restart fails, the report is printed with what to do.

On the hub, the **Connections** page (`/remote`) lists each PC with its name, id, version, whether it is connected
and when it was last heard from. It makes pairing codes and disconnects a PC; both need a full owner session and
are recorded in the audit log. On the command line:

```sh
docker compose exec sonbal node dist/cli.mjs server nodes                  # list
docker compose exec sonbal node dist/cli.mjs server nodes --revoke <id>    # disconnect one
```

Still to be confirmed in the field test: the job stream and the relay through a real tunnel (Cloudflare Tunnel),
the logon start on real Windows, macOS and Linux, and the desktop notices and browser opening on a real PC.
