# Installing Sonbal (for AI agents)

You are an AI agent asked to install Sonbal on the user's computer. Follow these steps in order and report the result of
each one. Sonbal runs locally: a daemon that holds the user's API keys, plus a small connection program per client
(Claude Desktop, Claude Code, Codex). No administrator rights are needed.

Rules:
- Never ask the user to paste an API key, password or token into the chat. Keys are typed by the user on Sonbal's own key
  page (step 5).
- Run each command as given. If a step prints `fail <step>: <cause> -> <fix>`, follow the fix or show the line to the user.
  Do not work around a failure with other tools.
- Say what you are about to run before you run it.

## 1. Choose the path

Can you run commands on the user's computer (a shell tool such as Bash or PowerShell, for example in Claude Code, the
Code tab of the Claude app, or Codex)?

- **Yes:** go to step 2A.
- **No** (you are in a chat such as claude.ai or the Claude app's chat, which cannot run commands on this computer): go to step 2B.

## 2A. Install with the script

Windows (PowerShell):

```powershell
irm https://github.com/sonbal-dev/sonbal/releases/latest/download/install.ps1 | iex
```

macOS or Linux:

```sh
curl -fsSL https://github.com/sonbal-dev/sonbal/releases/latest/download/install.sh | sh
```

The script prints one line per step. Success ends with:

```
ok   first read: Upbit's public ticker answered (no key needed)
...
done: Sonbal <version> is installed.
```

It uses Node 22 or later when one is on PATH, otherwise downloads Node from nodejs.org into `~/.sonbal/node` (checked
against nodejs.org's checksums). It registers Sonbal with Claude Desktop, Claude Code and Codex when they are installed.

Your permission system may ask the user to approve the command: that is expected. Tell the user what it does (downloads
Sonbal and, if needed, Node; no administrator rights; registers the MCP clients) so they can decide.

Optional settings (environment variables, set before the command): `SONBAL_SETUP_ARGS="--client claude-code"` registers
only the clients named; `SONBAL_NO_PATH=1` leaves PATH alone; `SONBAL_HOME` picks another home folder.

## 2B. Install with the MCPB file (Claude app only)

1. Ask the user to download `sonbal.mcpb` from https://github.com/sonbal-dev/sonbal/releases/latest.
2. Ask them to double-click it (or drag it into the Claude app's Settings > Extensions) and press Install. The Claude app
   brings its own Node, so nothing else is needed.
3. Ask them to start a new chat. Then call the `status` tool and continue at step 4.

This path registers Sonbal in the Claude app only. The browser extension (for pages that need the user's sign-ins) and
other clients need the script (step 2A) later, from an agent that can run commands.

## 3. Check

Run `sonbal status` (a new terminal may be needed for PATH; otherwise use `~/.sonbal/bin/sonbal`, on Windows
`%USERPROFILE%\.sonbal\bin\sonbal.cmd`). It should say Sonbal is running and the vault is unlocked. `sonbal doctor` lists
each check with a fix.

The clients load Sonbal when they start: ask the user to quit and start Claude Desktop again, or start a new Claude Code
or Codex session.

## 4. First call from the client

In a new session, call the Sonbal tool `status`, then a read that needs no key, for example
`get("upbit", "/v1/ticker", {"markets": "KRW-BTC"})`. Report the answer's `source` and `retrieved_at`.

## 5. Keys (only the ones the user wants)

Call `secret_request("<connector>")` (for example `fred`, `kis`, `binance`). It opens a page in the user's browser where
they type the key; you never see it. `describe("<connector>")` says which keys a connector needs and whether they are set.

## 6. Optional: the user's own browser

For web pages that need the user's sign-ins: `sonbal browser extension install`, then follow what it prints (the user loads
the extension in Chrome or Edge once).

Do not install agent-browser or Playwright: Sonbal downloads its own pinned agent-browser and playwright-core on the first
browser call (about 12 MB, checked against their published hashes) and leaves a copy the user already has alone.

## 7. Optional: research procedures as Claude Code skills

`sonbal install skills` copies four procedures (equity report, data collection, local-language web research, account
automation) into `~/.claude/skills/`. A skill the user changed is kept unless `--force`. Other clients read the same text
with `help("procedure")`.

## 8. Optional: the user's instruction file

Offer to add the block in [docs/agent-instructions.md](docs/agent-instructions.md) to the user's instruction file
(`~/.claude/CLAUDE.md` for Claude Code, `~/.codex/AGENTS.md` for Codex; claude.ai users paste it into their
preferences). With it, the assistant reaches for Sonbal first and fetches to the end. Show the user the block and add it
only when they agree; append it, keeping what the file already has.

## 9. Optional: use Sonbal from outside this computer

Only when the user asks for it. Set up a hub with [docs/remote.md](docs/remote.md) (Korean: [docs/ko/HUB.md](docs/ko/HUB.md)).
Then connect each app the way that fits it:

| App | How | Token |
|---|---|---|
| Codex, Claude Code, Claude app on a computer with Sonbal installed | already connected by the installer | none |
| claude.ai, Claude app on a phone | custom connector with `<public address>/mcp`, then sign in | none |
| Claude Code on another computer | `claude mcp add --transport http sonbal <public address>/mcp`, then `/mcp` to sign in | none |
| Codex on another computer | `codex mcp add sonbal --url <public address>/mcp`; the sign-in opens | none |
| An app that cannot sign in | personal token from the admin page (**Settings → Apps and PCs**) | one per app |

Do not issue a personal token for an app that can sign in. One token does work in several apps; recommend one per app, so
the user can end one without the others.

## 10. Optional: let the user's AIs talk to each other

Only when the user asks for it, and only when two or more AIs are connected to this Sonbal. The user switches them on in
Sonbal's settings (`sonbal open`), under **Rooms**. In a new conversation each then has the tools `room` and `room_post`;
`help("rooms")` explains them ([docs/rooms.md](docs/rooms.md)).

## Common failures

| Line | What to do |
|---|---|
| `fail tar: tar.exe was not found` | Windows older than 10 (1803): use step 2B. |
| `fail node: the downloaded Node does not start: ... libatomic.so.1` | Linux: `sudo apt install libatomic1` (or your distribution's package), then run the script again. |
| `fail node: could not read nodejs.org/...` | No internet or a proxy blocks nodejs.org: install Node 22+ yourself, then run the script again. |
| `fail unpack: could not replace ...\app` | A program still uses Sonbal: quit the Claude app, then run the script again. |
| `fail clients: no Claude Desktop, Claude Code or Codex was found` | Install a client first, then run `sonbal setup`. |
| `fail claude-code: ...` | Run the command printed after `run this yourself:`. |
| `fail first read: ...` | Network problem: check the connection, then `sonbal setup`. |
| PowerShell says running scripts is disabled | The one-line command runs in memory and is not blocked by the execution policy; if a company policy still blocks it, use step 2B and ask the user's IT. |

## Update and uninstall

- Update: run the same install command again (it stops Sonbal, replaces it and runs setup).
- Uninstall: `sonbal uninstall` (unregisters the clients and removes the program; keys, settings and the audit log stay in
  `~/.sonbal`). `sonbal uninstall --purge --yes` also deletes those: ask the user first, it cannot be undone.
