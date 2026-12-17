// A renderer a plugin provides (design 3 section 8): read_url hands it the page's address, and it answers what a
// browser renderer answers. It runs in the plugin's own process (runner.ts) and gets its keys from the vault per call.
import { BRAND } from "../brand.js";
import type { Core } from "../core/index.js";
import { SonbalError, type Cause } from "../core/types.js";
import { keyIdOf } from "../plugins/manifest.js";
import type { Plugins } from "../plugins/plugins.js";
import { PluginCallError } from "../plugins/runner.js";
import type { InstalledPlugin } from "../plugins/store.js";
import { NOTE_MAX_CHARS, NOTES_MAX, type Renderer, type RenderRequest, type RenderResult } from "./render-types.js";

export const PLUGIN_PREFIX = "plugin:";
const CAUSES: ReadonlySet<string> = new Set(["rate_limited", "unreachable", "upstream_error", "not_configured", "blocked_by_policy", "bad_request", "plugin_error"]);

/** The note on a read a plugin gave as Markdown: the page's site rules and extraction did not run on it. */
export const markdownNote = (label: string): string => `${label} gave Markdown: site rules and page extraction were not applied`;

export const confirmWait = (id: string): string =>
  `plugin ${id} waits for the owner's confirmation (policy.extensions is confirm): confirm it on the ${BRAND.product} admin page (Keys page, Plugins)`;

export class PluginRenderer implements Renderer {
  readonly id: string;
  readonly label: string;

  constructor(private readonly core: Core, readonly plugin: InstalledPlugin, private readonly plugins: Plugins) {
    this.id = `${PLUGIN_PREFIX}${plugin.manifest.id}`;
    this.label = `the ${plugin.manifest.label} plugin`;
  }

  async render(req: RenderRequest, signal?: AbortSignal): Promise<RenderResult> {
    const m = this.plugin.manifest;
    if (this.core.config.get().policy.extensions === "confirm" && this.plugin.confirmed_at === undefined) {
      throw new SonbalError("blocked_by_policy", confirmWait(m.id), { next_steps: [`ask the user to confirm plugin ${m.id} on the ${BRAND.product} admin page`] });
    }
    // network.private_addresses: deny filters every request a browser here makes; a plugin's own process on this
    // network has no such filter, so it does not read then (as the user's own browser does not). A remote one reads
    // from elsewhere, where this network's addresses are not reachable.
    if (req.denyPrivate && m.network === "local") {
      throw new SonbalError("blocked_by_policy", `${this.label} reads from this network without the address filter that network.private_addresses: deny needs; it was not used`, { skip: true });
    }
    const keys: Record<string, string> = {};
    const missing: string[] = [];
    for (const [name, decl] of Object.entries(m.keys)) {
      const v = this.core.vault.resolveField(keyIdOf(m.id), undefined, name)?.value;
      if (v !== undefined && v !== "") { keys[name] = v; if (decl.secret !== false) this.core.redactor.register(v); } else if (decl.required !== false) missing.push(name);
    }
    if (missing.length) {
      throw new SonbalError("not_configured", `plugin ${m.id} needs its key${missing.length === 1 ? "" : "s"} ${missing.join(", ")}`, { next_steps: [`secret_request("${keyIdOf(m.id)}")`] });
    }
    const params = { url: req.url, ...(req.wait ? { wait: req.wait } : {}), timeout_ms: req.timeout_ms, max_bytes: req.max_bytes, deny_private: req.denyPrivate };
    let raw: unknown;
    try {
      raw = await this.plugins.runnerOf(this.plugin).call("render", params, keys, m.timeout_ms, signal);
    } catch (e) {
      if (!(e instanceof PluginCallError)) throw e;
      const cause = (e.shape.cause && CAUSES.has(e.shape.cause) ? e.shape.cause : e.shape.kind === "timeout" ? "unreachable" : "plugin_error") as Cause;
      throw new SonbalError(cause, this.core.redactor.redact(`${this.label}: ${e.message}`).slice(0, 1000), {
        ...(typeof e.shape.retry_in_s === "number" && e.shape.retry_in_s > 0 ? { retry_in_s: Math.ceil(e.shape.retry_in_s) } : {}),
      });
    }
    return this.result(raw, req);
  }

  /** The plugin's answer as a RenderResult, or why it is not one. */
  private result(raw: unknown, req: RenderRequest): RenderResult {
    const bad = (why: string): never => { throw new SonbalError("upstream_error", `${this.label} gave an answer ${BRAND.product} cannot use: ${why}`); };
    if (typeof raw !== "object" || raw === null) return bad("not an object");
    const o = raw as Record<string, unknown>;
    const final = typeof o.final_url === "string" && /^https?:\/\//.test(o.final_url) ? o.final_url : req.url;
    const status = typeof o.status === "number" && Number.isInteger(o.status) && o.status >= 0 && o.status < 1000 ? o.status : 200;
    const challenge = o.challenge === "waited" || o.challenge === "unresolved" ? o.challenge : "none";
    const notes = Array.isArray(o.notes) ? o.notes.filter((n): n is string => typeof n === "string").slice(0, NOTES_MAX).map((n) => this.core.redactor.redact(n).slice(0, NOTE_MAX_CHARS)) : [];
    const common = { final_url: final, status, challenge, ...(typeof o.title === "string" ? { title: o.title.slice(0, 500) } : {}) } as const;
    const size = (n: number): void => { if (n > req.max_bytes) bad(`${n} bytes, over the ${req.max_bytes}-byte limit`); };
    if (o.kind === "html") {
      if (typeof o.html !== "string") return bad("kind html without html");
      size(Buffer.byteLength(o.html));
      return { ...common, kind: "html", html: o.html, ...(notes.length ? { notes } : {}) };
    }
    if (o.kind === "markdown") {
      if (typeof o.markdown !== "string") return bad("kind markdown without markdown");
      const bytes = new TextEncoder().encode(o.markdown);
      size(bytes.length);
      return { ...common, kind: "file", file: { name: "page.md", mime: "text/markdown; charset=utf-8", bytes }, notes: [markdownNote(this.label), ...notes].slice(0, NOTES_MAX) };
    }
    if (o.kind === "file") {
      const f = o.file as Record<string, unknown> | undefined;
      if (!f || !(f.bytes instanceof Uint8Array) || typeof f.mime !== "string") return bad("kind file without file.bytes (Uint8Array) and file.mime");
      size(f.bytes.length);
      return { ...common, kind: "file", file: { name: typeof f.name === "string" ? f.name : "download", mime: f.mime, bytes: f.bytes }, ...(notes.length ? { notes } : {}) };
    }
    return bad(`kind must be html, markdown or file (got ${JSON.stringify(o.kind)?.slice(0, 40)})`);
  }
}
