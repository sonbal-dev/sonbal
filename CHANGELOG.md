# Changelog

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
