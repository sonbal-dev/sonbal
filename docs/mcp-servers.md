# External MCP servers

Sonbal can run other MCP servers for you. You add a server once, as a connector with `kind: mcp`; Sonbal starts it,
keeps its keys in the vault, records every call in the audit log with keys masked, and offers its tools to every
client connected to Sonbal. On a hub, a phone's app (claude.ai) can use the servers of an attached PC.

## Adding a server

From another client's settings (Claude Code, Claude Desktop, Codex):

```
sonbal mcp import                 # preview: ids, which values become vault keys, conflicts
sonbal mcp import --apply         # add them; keys move into the vault
sonbal mcp import --from claude --only notes --apply
sonbal mcp import --file servers.json
```

- Values named like keys (`TOKEN`, `KEY`, `SECRET`, `PASSWORD`, `PASS`, `AUTH`, `CREDENTIAL`), the `Authorization`
  header, `--api-key value` / `--token=value` arguments and such URL query values move into the vault; the definition
  keeps a `{{secret.<field>}}` placeholder. Codex `bearer_token_env_var` is read from the current environment.
- A long value that looks random but has no key-like name is named in the preview (`maybe_secrets`) and left in place;
  `--secret NAME` moves it too.
- The preview never prints a value. Servers named `sonbal` and SSE-only servers are skipped; an id that already exists is
  left alone.
- After `--apply` Sonbal fetches each server's tools and names tools that look like orders or transfers (`order`, `buy`,
  `sell`, `transfer`, `withdraw`) so you can mark them as trades.

AI clients can do the same with the `connector_import` tool on the PC (preview by default, `apply: true` to add).

By hand, with `connector_add` or a YAML file in the connectors folder:

```yaml
sonbal: 1
id: notes
kind: mcp
title: Notes
transport: stdio            # or http
command: npx                # stdio: command, args, cwd, env
args: ["-y", "notes-mcp"]
env:
  NOTES_TOKEN: "{{secret.token}}"
credentials:
  token: { label: Notes API token }
list: [search]              # tools to put in the client's tool list (* matches any characters)
exclude: ["*delete*"]       # tools never offered (* matches any characters)
effects:
  - match: { tool: "order_*" }
    effect: trade
timeout_s: 60               # one call's limit, 1 to 200
idle_minutes: 0             # 0: keep it running (the state it holds survives)
remote: true                # false: not offered to the hub
```

An `http` server takes `url` and `headers` (Streamable HTTP with a fixed header such as a bearer token). Servers that
need an OAuth sign-in are not supported yet. `{{secret.<field>}}` works in `env`, `args`, `headers` and `url`.

A stdio command that is not found answers `not_configured` with the command name; install it or give its full path.

## Using its tools

- Tools are hidden from the tool list by default, so a server with many tools does not crowd it. `find("<words>")`
  finds them; `describe("<id>")` lists a server's tools, state and last error; `describe("<id>", "<tool>")` shows one
  tool's own input schema; `use("<id>_<tool>", {args})` runs it. Tools in `list` appear in the tool list.
- Arguments are checked against the server's JSON Schema before the server sees them.
- Read answers have the usual view options (`fields`, `where`, `fmt`, `max_chars`, `save`, `offset`) unless the tool has
  an input of that name.
- A tool is a read when the server marks it `readOnlyHint`, otherwise a write. `effects` rules override that;
  `effect: trade` makes a tool wait for your approval like an order.

## Failures

| Situation | Answer |
|---|---|
| The server reports an error (`isError`) | `upstream_error` with its text |
| A read takes longer than `timeout_s` | `unreachable` with `retry_in_s` |
| A write or trade takes longer than `timeout_s` | `outcome_unknown`: check the state before sending it again |
| The server crashed | started again on the next call; the answer notes that state it held may be gone |
| It fails to start 3 times in 30 s | it rests 5 minutes; calls say when it is tried again |
| `policy.extensions: confirm` and the server is new or changed | `blocked_by_policy` until you confirm it on the admin page (Keys) |

At most 4 calls run at once per server; more wait their turn. `sonbal mcp list`, `sonbal mcp restart <id>` and
`sonbal mcp logs <id>` (stderr, keys masked) help when a server misbehaves; `status` lists each server's state.

## Through the hub

An attached PC sends the hub the list of its servers and tools (names, descriptions, input schemas, effects; never
commands, addresses or keys) when it connects and when the list changes. The hub's sessions then see those tools:

- A call runs on one PC: `node: "<PC name>"` picks it; otherwise a PC's own Claude (relayed through the hub) uses that
  PC when it has the server; otherwise the PC this session last used for that server; otherwise the most recently
  active PC that has it.
- A PC that is off keeps its tools in the list; calling one answers `unreachable` with the PC's name and the other PCs
  that have the server. It never moves to another PC by itself.
- A trade is approved on the hub (in the chat, or on the hub's approvals page) before the PC runs it; the PC refuses a
  trade from the hub without that approval.
- `remote: false` keeps a server from other devices: only its own PC's Claude, relayed through the hub, sees and uses
  it.
- The list is limited to 4 MB; past that the PC shortens descriptions, then leaves out the largest servers
  (`sonbal mcp list` says which).
