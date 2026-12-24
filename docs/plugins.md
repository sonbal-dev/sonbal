# Renderer plugins

A renderer plugin renders pages for `read_url` with code you add: another browser, a browser service, a stealth
engine. It answers what Sonbal's own renderers answer (rendered HTML, a file, or Markdown), so the page's site rules,
extraction and conversion apply as for any rendered page (not for Markdown, see below).

Two plugins come with the repository:

| Plugin | What it does | Needs |
|---|---|---|
| [`cloudflare-browser-run`](../plugins/cloudflare-browser-run) | Renders in Cloudflare Browser Run (`/content`), from Cloudflare's network | Your Cloudflare account id and an API token with **Browser Rendering - Edit** |
| [`stealth-patchright`](../plugins/stealth-patchright) | An example: renders in [patchright](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright), on this computer | `npm install` in its folder first |

## Installing

```sh
sonbal plugin add plugins/cloudflare-browser-run     # copies the folder to ~/.sonbal/plugins/<id>
sonbal plugin list                                   # state, network and which keys are missing
sonbal plugin remove cloudflare-browser-run          # its keys stay in the vault until you delete them
```

`plugin add --replace` installs a new version over an installed one. A plugin's keys are entered like a connector's:
`secret_request("plugin-<id>")` from the AI, `sonbal secret set plugin-<id> <field>`, or the admin page (Keys page,
Renderer plugins). They stay in the vault and go to the plugin's process with each call only.

On a hub, install the plugin inside the hub's container. The image carries the Cloudflare one: from an attached PC,
`sonbal plugin add cloudflare-browser-run --bundled` installs it on the hub (only plugins the hub's image carries, by
id: no code or path is sent), or `docker exec <container> node /app/dist/cli.mjs plugin add /app/plugins/cloudflare-browser-run`
on the server. Another plugin is copied in first (`docker cp`). Reads of the hub, attached PCs' included, run there. A plugin
added on an attached PC is used only by that PC's own reads.

## How reads use them

- `via: "auto"`: after the built-in renderers (on a hub after the PCs and the hub's own browser), when those could not
  read the page. The order among plugins is `web.renderers` (a list of plugin ids), then install time.
- `via: "plugin:<id>"`: that plugin alone, without a direct read. Useful to check a plugin or to choose its network.
- `web.browser.use` does not choose among plugins.
- A plugin declared `network: remote` reads from elsewhere (Cloudflare's network), so a site that blocked this network
  does not stop it; `network: local` (the default) rests with this network.
- Each step says which plugin read the page (`via: "plugin:<id>"`); a failure says the plugin's own reason, with
  `retry_in_s` when it gave one.

### Cloudflare Browser Run

On the Workers Free plan a Cloudflare account has 10 browser minutes a day. The plugin adds up the browser time
Cloudflare reports (`X-Browser-Ms-Used`) per UTC day and stops for the day at `daily_minutes` (default 10; 0 turns it
off on a paid plan), failing with `rate_limited` and the time to 00:00 UTC. A 429 with a short `Retry-After` is retried
once; a longer one fails with its wait. The page's own HTTP status and final address are not reported by the service:
the answer uses the asked address and 200.

### patchright example

`npm install` in `plugins/stealth-patchright` (patchright 1.65.2), then `sonbal plugin add plugins/stealth-patchright`.
It uses the installed Chrome when there is one, else patchright's Chromium (`npx patchright install chromium` in the
folder). Headless unless `PATCHRIGHT_HEADED=1` is in the daemon's environment. Paid engines (CloakBrowser and the like)
can be added the same way: copy this folder and replace `render`.

## Writing one

A plugin is a folder:

```yaml
# plugin.yaml
id: my-renderer            # 1 to 32 lowercase letters, digits and "-"; the folder name after install
kind: web_renderer         # the only kind so far
label: My renderer         # shown in steps: "the My renderer plugin"
entry: index.mjs           # an ES module in the folder
network: local             # local (this computer's network, the default) or remote
timeout_ms: 60000          # one call's limit (1000 to 120000); past it the process is stopped and started again
keys:                      # optional, declared like a connector's credentials
  token: { label: API token }
  region: { label: Region, secret: false, required: false }
```

```js
// index.mjs
export async function render(req, ctx) {
  // req: { url, wait?: { until: "load" | "domcontentloaded" | "networkidle", extra_ms? }, timeout_ms, max_bytes }
  // ctx: { keys: { token, region }, stateDir, signal }
  return { final_url: req.url, status: 200, kind: "html", html: "<html>...</html>" };
  // or { kind: "file", file: { name, mime, bytes: Uint8Array } }
  // or { kind: "markdown", markdown: "# ..." }: used as it is; the read notes that site rules and extraction were skipped
  // optional: title, challenge ("none" | "waited" | "unresolved"), notes: string[]
}
```

To fail with a cause Sonbal understands, throw an `Error` with `sonbalCause` (`rate_limited`, `not_configured`,
`unreachable`, `upstream_error`, `blocked_by_policy`, `bad_request`) and optionally `retryInS`. Anything else fails as
`plugin_error`. Messages are masked like every answer: a key value in them shows as `***`.

The plugin runs in its own Node process (`child_process.fork`), started on first use and reused; it does not get
Sonbal's environment variables. `stateDir` (`~/.sonbal/state/plugins/<id>`) is its own folder for anything it keeps.
Sonbal does not run `npm install`: bring dependencies in the folder (bundled, or a `node_modules` of its own), at most
300 MB.

## Policy

- `policy.extensions: allow` (the default): an installed plugin is used at once.
- `policy.extensions: confirm`: a new plugin waits until you confirm it on the admin page (Keys page, Page reading plugins,
  **Confirm**, from a full session); until then its step fails with that reason. Replacing a confirmed plugin keeps
  the confirmation. The owner can lock this setting on the admin page.
- `policy.plugin_sandbox: on` runs each plugin process under Node's permission model: it reads Sonbal's plugin host,
  its own folder and its state folder, writes only its state folder, and uses the network. It may start other programs,
  worker threads, native addons or WASI only when its `plugin.yaml` lists them in `uses` (`child_process`, `worker`,
  `addons`, `wasi`; the patchright example lists `child_process` for its browser). Node describes this model as a guard
  against mistakes and common leaks, not a boundary against hostile code. The default is `off` (the same rights as
  Sonbal's own process). On Node 22 the flag is experimental and the network is not covered.
  Install only plugins whose code you trust.
- Adding, replacing, removing and confirming a plugin is in the audit log (`cli_plugin_add`, `cli_plugin_remove`,
  `admin_plugin_confirm`).
