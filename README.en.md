# Sonbal

Sonbal (손발, "hands and feet") lets your AI assistant fetch data and get work done with **your own** API keys,
sign-ins and network, and see it through to the end. It runs on your PC (or a home server) as an MCP server for
Claude Desktop, Claude Code, Codex and claude.ai.

[한국어](README.md)

- **APIs with your keys.** About 50 built-in connectors: exchanges and brokers (Binance, Upbit, Bithumb, OKX, Bybit,
  Gate, KIS, Kiwoom, DB, NH), market and macro data (FRED, ECB, BLS, BEA, IMF, OECD, World Bank, Yahoo, Tiingo, ...),
  Korean public data (KOSIS, ECOS, OpenDART, data.go.kr, Seoul, KB부동산, R-ONE, laws, ...). Keys stay in a local
  encrypted vault; the assistant never sees them, and answers have them masked.
- **Your network.** Requests go out from your own machine, so region blocks on cloud IPs (exchange APIs, brokers)
  do not apply.
- **Web pages and documents.** `read_url` reads HTML, PDF, HWP/HWPX, DOCX and XLSX into Markdown, and renders pages
  that need JavaScript, a bot check or a sign-in in the browser you already use, through the Sonbal extension.
- **Browser control.** Tools that drive tabs in your own Chrome or Edge, sign in with your saved logins without
  showing the passwords, and fill forms, including payment iframes.
- **Trades with approval.** Orders, cancels and transfers on real-money hosts wait for your approval in the chat or
  on the admin page; testnets and paper accounts do not.
- **Realtime.** Live quotes and your own fills over WebSockets from the exchanges and brokers above.
- **Your additions.** Add an API with a small YAML file (`connector_add`), a code plugin, or another MCP server behind
  Sonbal. Everything is logged in an audit trail you can query.

## Install

Ask an AI that can run commands (Claude Code, the Claude app's Code tab, Codex):

> Install Sonbal by following https://github.com/sonbal-dev/sonbal/blob/main/llms-install.md and report each step.

It installs Node if needed (checked against the official checksums), installs Sonbal under `~/.sonbal`, registers it
with Claude Desktop, Claude Code and Codex, starts it and makes a first keyless request. No administrator rights are
needed. For chat-only apps, the release also has `sonbal.mcpb`: open it and click Install.

Then add keys by asking the assistant, for example "open the FRED key page": a local page opens and you type the key
there. Do not paste keys into the chat. `sonbal status` and `sonbal doctor` check the install, `sonbal uninstall`
removes it (keys and settings in `~/.sonbal` stay unless you add `--purge`). `sonbal issues` lists the last 7 days'
failures by who has to act (Sonbal, usage, setup, provider), slow calls and the assistants' feedback;
`sonbal issues resolve <id>` folds one you handled.

Tested: Windows 11 (install to first request), Linux (Debian 12 container). macOS has an install script but has not
been tried on a real Mac yet.

## How the assistant uses it

| Tools | What for |
|---|---|
| `find`, `describe` | Search connectors and their tools; paths, limits, whether keys are set |
| `get`, `send`, `use`, `batch`, `sequence` | Reads, writes, a connector's own tools by name, many reads at once, calls in order |
| `read_url`, `read_image` | Web pages and documents as Markdown, images as image blocks |
| `browser`, `browser_run`, `browser_read`, `browser_tabs`, ... | Driving your browser ([docs/browser-control.md](docs/browser-control.md)) |
| `realtime_subscribe`, `realtime_read` | Live quotes and fills |
| `secret_request`, `connector_add`, `audit_query`, `status`, `help` | Keys, extensions, the audit trail, health, help topics |

Long answers come in parts (`page.next_offset`), every answer names its source and time, and failures say why, when
to retry and which other source to try. `help()` lists the topics.

## Documents

- [docs/agent-instructions.md](docs/agent-instructions.md): what to add to `CLAUDE.md`, `AGENTS.md` or claude.ai
  preferences so your assistant uses Sonbal first and fetches to the end
- [docs/connectors.md](docs/connectors.md): built-in connectors, profiles, key expiry, sign-in (OAuth 2), order
  tools, realtime
- [docs/web-reading.md](docs/web-reading.md): `read_url`, the browser extension, the dedicated browser, site rules
- [docs/browser-control.md](docs/browser-control.md): the browser tools and their settings
- [docs/remote.md](docs/remote.md): using Sonbal from claude.ai, your phone and other PCs, on your own PC or as a
  home-server hub in Docker
- [docs/mcp-servers.md](docs/mcp-servers.md): other MCP servers behind Sonbal, including ones that need a sign-in
- [docs/plugins.md](docs/plugins.md): code plugins
- [skills/](skills/): research procedures for assistants (data collection, equity reports, Korean web research,
  account automation)

## Security model and limits

- Keys never leave your machine (or your hub); they are masked in answers and logs, and every call is recorded in the
  audit log. A key sent to a hub (from the admin page or an attached PC) is sealed end to end with hybrid ECDH P-256 +
  ML-KEM-768, so it stays protected even if one of the two is broken later ([docs/remote.md](docs/remote.md)).
- A record of a write, trade or admin action is on disk before the call answers; a read's record within a second
  (`audit.fsync: always` makes every record wait). Workspace files untouched for 30 days are removed
  (`files.workspace_keep_days`, 0 keeps them).
- Sonbal allows by default and lets you restrict: writes, extensions, private addresses, saving files and more can be
  chosen on the admin page's Allowed tab (`sonbal open allow`), and some can be locked on its Locks tab.
- Trade approval guards against the assistant acting on its own. It does not guard against other programs running with
  your user rights, which could click Approve. For real money keep the approval mode on "confirm" and watch the
  approval page yourself (`help("approvals")`).
- `kbland`, `yahoo` and a few others use unofficial endpoints; their answers say so.

## License

Apache-2.0. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
