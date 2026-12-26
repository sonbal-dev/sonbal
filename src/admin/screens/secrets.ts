// One service's keys and its sign-in with the provider: /secrets/<id>, /connect/<id> and /connect/callback.
import type { IncomingMessage, ServerResponse } from "node:http";
import { AttachError, keysOnHub, storeKeysOnHub } from "../../attach/attach.js";
import { fillAfterStore } from "../../core/key-expiry-fill.js";
import { EXPIRY_FORMAT_ERROR, KEY_EXPIRES, validExpiryDate } from "../../core/key-expiry.js";
import { hasScreen } from "../../core/screen.js";
import { credentialsOf, PAGE_ENTRY_NS, SITE_NS } from "../../core/site.js";
import { DEFAULT_PROFILE, PROFILE_PATTERN } from "../../mcp/tools/common.js";
import { SealError, sealContext } from "../../server/transport-key.js";
import { messagePage } from "../ui/message.js";
import { type ServiceView, servicePage } from "../ui/services.js";
import { text, type FieldRow, type Lang } from "../pages.js";
import { HttpError, readBody, needJson, PASS, type AdminContext, type Screen } from "../context.js";
import { errorText, isRecord } from "../../core/util.js";

/** Connector sign-in (design 2026-12-15-connector-oauth): /connect/<id> starts it, the provider returns to /connect/callback. */
export const CONNECT_PREFIX = "/connect/";
export const CONNECT_CALLBACK = "/connect/callback";
/** J16: a hub never takes site sign-ins; they are kept on the PC whose browser uses them. */
const SITE_HUB = "site sign-ins are kept on the PC whose browser uses them (J16); enter them on that PC's own admin page";

export function secretsScreen(cx: AdminContext) {
  const { core, o, base, viaPublic, entryBlocked, transportKey, json, html, redirect } = cx;

  // The provider sends the browser back here; on a hub always the public address (the one registered with the provider).
  const callbackUrl = (): string => `${o.server?.publicBase ?? base()}${CONNECT_CALLBACK}`;

  const connectCallback = async (req: IncomingMessage, res: ServerResponse, url: URL, lang: Lang): Promise<void> => {
    const t = text(lang);
    if (entryBlocked(req)) return html(res, 403, (n) => messagePage(lang, t.lanOnly, n));
    const err = url.searchParams.get("error") ?? undefined;
    try {
      const done = await core.oauth.finish(url.searchParams.get("state") ?? "", url.searchParams.get("code") ?? undefined, err === undefined ? undefined : `${err}${url.searchParams.get("error_description") ? `: ${url.searchParams.get("error_description")}` : ""}`);
      return html(res, 200, (n) => messagePage(lang, t.signInDone, n, `${done.connector} (${done.profile})${done.scopes?.length ? ` · ${done.scopes.join(" ")}` : ""}`));
    } catch (e) {
      return html(res, 400, (n) => messagePage(lang, t.signInFailed, n, core.redactor.redact(e instanceof Error ? e.message : String(e))));
    }
  };

  /**
   * POST /api/secrets {connector, profile?, values?: {field: string}, sealed?: {field: Sealed}}. Sealed values are opened
   * here (each bound to its "<connector>\n<field>" slot) before anything is stored; through the public host only sealed
   * values are accepted (see the top of this file).
   */
  async function store(req: IncomingMessage, body: string, lang: Lang, full: boolean): Promise<{ stored: string[] }> {
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { throw new HttpError(400, "The request body is not valid JSON."); }
    if (!isRecord(parsed)) throw new HttpError(400, "The request body must be a JSON object.");
    const connector = parsed.connector;
    const ids = core.registry.list().map((c) => c.def.id);
    const def = typeof connector === "string" ? credentialsOf(core, connector) : undefined;
    if (typeof connector !== "string" || !def) throw new HttpError(400, `Unknown connector. Connectors: ${ids.join(", ") || "none"}.`, { connectors: ids });
    if (connector === SITE_NS && o.server && !hasScreen()) throw new HttpError(400, SITE_HUB);
    const profile = parsed.profile === undefined || parsed.profile === "" ? DEFAULT_PROFILE : parsed.profile;
    if (typeof profile !== "string" || !PROFILE_PATTERN.test(profile)) throw new HttpError(400, `Invalid profile name: use letters, digits, "_" and "-".`);
    const plain = parsed.values ?? {};
    const sealed = parsed.sealed ?? {};
    if (!isRecord(plain) || (parsed.values === undefined && parsed.sealed === undefined)) {
      throw new HttpError(400, "values must be an object of field name to value.");
    }
    if (!isRecord(sealed)) throw new HttpError(400, "sealed must be an object of field name to sealed value.");
    // Local mode has no transport key (and needs none: it is served on 127.0.0.1 only).
    if (!o.server && Object.keys(sealed).length > 0) throw new HttpError(400, "Sealed values are accepted in server mode only; send values.");
    // Through the tunnel a plain value would have crossed the tunnel provider in the clear: refused, whatever it holds.
    if (viaPublic(req) && Object.keys(plain).length > 0) throw new HttpError(400, text(lang).plainRefused);
    let pageEntry = parsed.page_entry;
    if (pageEntry !== undefined && typeof pageEntry !== "boolean") throw new HttpError(400, "page_entry must be true or false.");
    if (pageEntry !== undefined && connector === SITE_NS) throw new HttpError(400, "Page entry is a setting of connector keys, not of site sign-ins.");
    // Whether browser tools may type a connector's keys into a page is the user's decision: a keys-only session (the link an assistant holds) cannot take it.
    if (pageEntry !== undefined && !full) throw new HttpError(403, text(lang).keysOnly);
    // Only a change is recorded.
    if (typeof pageEntry === "boolean" && (core.vault.kvGet(PAGE_ENTRY_NS, connector)?.value === "on") === pageEntry) pageEntry = undefined;
    const declared = Object.keys(def.credentials);
    const undeclared = [...Object.keys(plain), ...Object.keys(sealed)].filter((f) => !declared.includes(f));
    if (undeclared.length) throw new HttpError(400, `${connector} has no credential field ${undeclared.join(", ")}. Fields: ${declared.join(", ") || "none"}.`, { fields: declared });
    const twice = Object.keys(plain).filter((f) => Object.hasOwn(sealed, f));
    if (twice.length) throw new HttpError(400, `${twice.join(", ")} came both plain and sealed; send each field once.`);
    const given: Array<[string, unknown]> = Object.entries(plain);
    for (const [f, v] of Object.entries(plain)) if (typeof v !== "string") throw new HttpError(400, `The value of ${f} must be a string.`);
    if (Object.keys(sealed).length > 0) {
      const key = await transportKey(lang);
      for (const [f, s] of Object.entries(sealed)) {
        let opened: string;
        try {
          opened = key.open(s, sealContext(connector, f));
        } catch (e) {
          if (!(e instanceof SealError)) throw e;
          core.log.warn(`admin key entry: the sealed value for ${connector}.${f} was refused (${e.message})`);
          throw new HttpError(400, text(lang).sealedBad.replace("{f}", f).replace("{why}", e.message));
        }
        // Masked from here on (a non-secret field, such as an account alias, is shown like any setting).
        if (def.credentials[f]!.secret ?? true) core.redactor.register(opened.trim());
        given.push([f, opened]);
      }
    }
    const entries: Array<[string, string]> = [];
    for (const [f, v] of given as Array<[string, string]>) {
      // A pasted key often carries a space or line break at either end, which upstream rejects as a wrong key.
      const value = v.trim();
      if (value !== "") entries.push([f, value]);
    }
    // Where a sign-in may be typed is the user's decision too (I2): a keys-only session cannot change a site's origins
    // (the same lines again change nothing and pass).
    if (connector === SITE_NS && !full) {
      const lines = (v: string | undefined): string => (v ?? "").split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean).join("\n");
      const given = entries.find(([f]) => f === "origins")?.[1];
      if (given !== undefined && lines(given) !== lines(core.vault.resolveField(SITE_NS, profile, "origins")?.value)) throw new HttpError(403, text(lang).originsKeysOnly);
    }
    if (entries.length === 0 && pageEntry === undefined && parsed.page_entry === undefined) throw new HttpError(400, "No values to store: every field was empty.");
    const expiry = entries.find(([f]) => f === KEY_EXPIRES)?.[1];
    if (expiry !== undefined && !validExpiryDate(expiry)) throw new HttpError(400, EXPIRY_FORMAT_ERROR);
    // New keys without a date: the old date belonged to the old keys (design 8 section 7), so it goes.
    const dropExpiry = expiry === undefined && Object.hasOwn(def.credentials, KEY_EXPIRES)
      && entries.some(([f]) => f !== KEY_EXPIRES && (def.credentials[f]!.secret ?? true))
      && core.vault.list(connector).some((e) => e.profile === profile && e.field === KEY_EXPIRES);
    const stored: string[] = [];
    let failure: string | undefined;
    // An attached PC keeps no connector keys of its own: they go to the hub's vault, sealed, or nowhere (site sign-ins
    // stay here: the browser on this PC types them).
    const onHub = !o.server && connector !== SITE_NS && entries.length > 0 && keysOnHub(core);
    if (onHub) {
      try {
        const clear = dropExpiry ? [KEY_EXPIRES] : [];
        stored.push(...(await storeKeysOnHub(core, connector, profile, entries, clear)).map((x) => `${x} (on the hub)`));
      } catch (e) {
        failure = errorText(e);
        await core.audit.write({
          session: { client: "admin", id: "admin", route: "admin" }, tool: "admin_secrets", connector, effect: "admin",
          note: `stored nothing on the hub; failed: ${failure}`,
        }).catch(() => {});
        throw new HttpError(e instanceof AttachError && e.unreachable ? 503 : 502,
          `The keys were not stored: this PC keeps its keys on the hub, and the hub said: ${failure.replace(/\.+$/, "")}. Nothing was stored on this PC either; try again once the hub answers`);
      }
      entries.length = 0;
    }
    try {
      for (const [f, v] of entries) {
        // vault.set registers a secret value with the redactor before anything else can print it.
        await core.vault.set(connector, profile, f, v, { source: "admin", secret: def.credentials[f]!.secret ?? true });
        stored.push(`${connector}.${profile}.${f}`);
      }
      if (dropExpiry && !onHub) { await core.vault.delete(connector, profile, KEY_EXPIRES); stored.push(`${connector}.${profile}.${KEY_EXPIRES} cleared (new keys without a date)`); }
      if (!onHub && connector !== SITE_NS) fillAfterStore(core, connector, profile, entries.map(([f]) => f));
      // Whether browser tools may type this connector's keys into a page: the user's decision, taken here only.
      if (pageEntry === true) { await core.vault.kvSet(PAGE_ENTRY_NS, connector, "on"); stored.push(`page entry on for ${connector}`); }
      else if (pageEntry === false) { await core.vault.kvDelete(PAGE_ENTRY_NS, connector); stored.push(`page entry off for ${connector}`); }
    } catch (e) {
      failure = errorText(e);
    } finally {
      try {
        await core.audit.write({
          session: { client: "admin", id: "admin", route: "admin" }, tool: "admin_secrets", connector, effect: "admin",
          note: `stored ${stored.join(", ") || "nothing"}${Object.keys(sealed).length ? " (sealed in the browser)" : ""}${failure ? `; failed: ${failure}` : ""}`,
        });
      } catch (e) {
        core.log.error(`audit write for admin key entry failed: ${errorText(e)}`);
      }
    }
    if (failure) throw new HttpError(503, `Could not store the key: ${failure}`, { stored });
    return { stored };
  }

  const route: Screen = (v) => {
    const { req, res, url, path, method, lang, full } = v;
    const page = (o: ServiceView) => (n: string): string => servicePage(cx.frame(v, n, "services"), o);

    if (method === "GET" && path.startsWith(CONNECT_PREFIX)) {
      let id: string;
      try { id = decodeURIComponent(path.slice(CONNECT_PREFIX.length)); } catch { id = ""; }
      const profile = url.searchParams.get("profile") || DEFAULT_PROFILE;
      if (!PROFILE_PATTERN.test(profile)) return html(res, 400, (n) => messagePage(lang, text(lang).invalidProfile, n));
      if (!core.oauth.signsIn(id)) return html(res, 404, (n) => messagePage(lang, text(lang).unknown, n));
      if (entryBlocked(req)) return html(res, 403, (n) => messagePage(lang, text(lang).lanOnly, n));
      return core.oauth.start(id, profile, callbackUrl()).then(
        (to) => (to === undefined ? html(res, 200, (n) => messagePage(lang, text(lang).signInDone, n, `${id} (${profile})`)) : redirect(res, to)),
        (e: unknown) => html(res, 400, (n) => messagePage(lang, text(lang).signInFailed, n, core.redactor.redact(e instanceof Error ? e.message : String(e)))),
      );
    }

    if (method === "GET" && path.startsWith("/secrets/")) {
      let id: string;
      try { id = decodeURIComponent(path.slice("/secrets/".length)); } catch { id = ""; }
      const def = credentialsOf(core, id);
      if (id === SITE_NS && o.server && !hasScreen()) return html(res, 400, (n) => messagePage(lang, SITE_HUB, n));
      if (!def) return html(res, 404, (n) => messagePage(lang, text(lang).unknown, n));
      const shown = url.searchParams.get("profile") || DEFAULT_PROFILE;
      if (!PROFILE_PATTERN.test(shown)) return html(res, 400, (n) => messagePage(lang, text(lang).invalidProfile, n));
      const only = url.searchParams.get("fields")?.split(",").filter(Boolean);
      const have = core.vault.list(id);
      const fields: FieldRow[] = Object.entries(def.credentials)
        .filter(([f]) => only === undefined || only.includes(f))
        .map(([name, c]) => {
          const secret = c.secret ?? true;
          // A non-secret field starts from a link's prefill_<field>; a site's origins also from what is stored (the user
          // sees and may change both; a stored line is never dropped by a prefill).
          let prefill: string | undefined;
          // A keys-only session sees a site's origins but cannot change them (I2): only what is stored, read-only.
          const readOnly = id === SITE_NS && name === "origins" && !full;
          if (!secret) {
            const given = readOnly ? undefined : url.searchParams.get(`prefill_${name}`) ?? undefined;
            const stored = id === SITE_NS && name === "origins" ? core.vault.resolveField(SITE_NS, shown, name)?.value : undefined;
            const lines = [...(stored?.split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean) ?? [])];
            if (given !== undefined && given.trim() !== "" && !lines.includes(given.trim())) lines.push(given.trim());
            if (lines.length) prefill = lines.join("\n");
          }
          return {
            name, label: c.label, secret, ...(readOnly ? { help: text(lang).originsKeysOnly, readOnly: true } : c.help ? { help: c.help } : {}),
            registered: have.some((e) => e.profile === shown && e.field === name),
            ...(prefill !== undefined ? { prefill } : {}), ...(id === SITE_NS && name === "origins" ? { multiline: true } : {}),
          };
        });
      const declared = Object.keys(def.credentials);
      const pageEntry = id === SITE_NS || !full ? undefined : core.vault.kvGet(PAGE_ENTRY_NS, id)?.value === "on";
      if (only?.length && fields.length === 0) {
        return html(res, 400, (n) => messagePage(lang, text(lang).noSuchFields, n, `${only.join(", ")} / ${declared.join(", ") || "-"}`));
      }
      if (entryBlocked(req)) return html(res, 200, page({ connector: id, title: def.title, profile: shown, fields, blocked: text(lang).lanOnly }));
      const seal = o.server ? (viaPublic(req) ? "required" as const : "optional" as const) : undefined;
      const lanOnly = o.server !== undefined && core.config.get().server.secret_entry === "lan_only";
      const oauthDecl = core.oauth.signsIn(id);
      let signIn: { connected: boolean; href: string; callback: string; detail?: string } | undefined;
      if (oauthDecl) {
        const st = core.oauth.status(id, shown);
        signIn = {
          connected: st.connected, href: `${CONNECT_PREFIX}${encodeURIComponent(id)}?profile=${encodeURIComponent(shown)}`, callback: callbackUrl(),
          ...(st.connected && st.connected_at ? { detail: `${st.connected_at.slice(0, 10)}${st.scopes?.length ? ` · ${st.scopes.join(" ")}` : ""}` } : {}),
        };
      }
      // The connector's profiles, each with its non-secret fields (an account number, masked but for its last four).
      const profiles = id === SITE_NS ? undefined : [...new Set([DEFAULT_PROFILE, ...have.map((e) => e.profile)])].sort((x, y) => (x === DEFAULT_PROFILE ? -1 : y === DEFAULT_PROFILE ? 1 : x.localeCompare(y)))
        .map((name) => {
          const shownFields = Object.entries(def.credentials).filter(([f, c]) => c.secret === false && f !== "key_expires")
            .map(([f]) => have.find((e) => e.profile === name && e.field === f)).filter((e): e is NonNullable<typeof e> => e !== undefined)
            .map((e) => { const v = core.vault.resolveField(id, name, e.field)?.value ?? ""; return `${e.field} ${v.length > 4 ? `…${v.slice(-4)}` : v}`; });
          return { name, ...(shownFields.length ? { detail: shownFields.join(", ") } : {}) };
        });
      return html(res, 200, page({ connector: id, title: def.title, profile: shown, fields, ...(seal ? { seal } : {}), lanOnly, ...(pageEntry !== undefined ? { pageEntry } : {}), ...(signIn ? { signIn } : {}), ...(profiles ? { profiles } : {}) }));
    }

    if (method === "GET" && path === "/api/transport-key" && o.server) {
      return transportKey(lang).then((k) => json(res, 200, { jwk: k.publicJwk() }));
    }

    if (method === "POST" && path === "/api/secrets") {
      if (entryBlocked(req)) throw new HttpError(403, text(lang).lanOnly);
      needJson(req);
      return readBody(req).then((b) => store(req, b, lang, full)).then((r) => json(res, 200, r));
    }

    return PASS;
  };

  return { route, connectCallback, callbackUrl };
}
