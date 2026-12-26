// The first page: the services and their keys, notices, and what waits for a yes (key uses, plugins, MCP servers).
import { keyExpiries } from "../../core/key-expiry.js";
import { GRANT_NS } from "../../core/secrets.js";
import { SITE_NS } from "../../core/site.js";
import { keyIdOf, PLUGIN_ID_PATTERN } from "../../plugins/manifest.js";
import { serverText } from "../../server/login-pages.js";
import { indexPage, type ConnectorRow } from "../pages.js";
import { ADMIN_SESSION, HttpError, readBody, parseJson, needJson, PASS, type AdminContext, type Screen } from "../context.js";
import { errorText } from "../../core/util.js";

export function homeScreen(cx: AdminContext): Screen {
  const { core, o, json, html, safeJson } = cx;

  /** An external MCP server's row on the keys page: its process state, tool count, last error, confirmation. */
  function mcpRow(id: string): NonNullable<ConnectorRow["mcp"]> {
    const entry = core.mcpCatalog.get(id), st = core.mcp.state(id);
    const signIn = core.registry.needsSignIn(id), error = signIn ? undefined : entry?.error ?? st.last_error;
    // A remote server that is down for now is nothing the user can mend; a program that does not start or a refused key is.
    const away = error !== undefined && core.registry.get(id)?.def.transport === "http" && !/key was refused|sign-in/.test(error);
    return { ...(signIn ? { signIn } : {}), ...(away ? { away } : {}), state: st.status, tools: entry?.tools.length ?? 0, ...(error !== undefined ? { error } : {}), waits: core.mcpCatalog.needsConfirm(id) };
  }

  return (v) => {
    const { req, res, path, method, lang, needFull } = v;

    if (method === "GET" && path === "/") {
      // A bundle has no keys of its own (its members do), so it has no row on the key page.
      const rows = core.registry.list().filter((c) => c.def.kind !== "bundle").map((c) => ({
        id: c.def.id, title: c.def.title ?? c.def.id, ...(c.def.category ? { category: c.def.category } : {}), usable: core.registry.usable(c.def.id), hasKeys: core.vault.has(c.def.id),
        needsKeys: Object.keys(c.def.credentials ?? {}).length > 0,
        ...(keyExpiries(core, c.def.id).length ? { expiry: keyExpiries(core, c.def.id) } : {}),
        // One whose key or address was never entered has no server to speak of.
        ...(c.def.kind === "mcp" && (core.registry.usable(c.def.id) || core.registry.needsSignIn(c.def.id) || core.vault.has(c.def.id)) ? { mcp: mcpRow(c.def.id) } : {}),
      }));
      const warning = o.server && o.server.publicBase === undefined ? serverText(lang).publicUrlMissing : undefined;
      const sites = new Map<string, string[]>();
      for (const e of core.vault.list(SITE_NS)) sites.set(e.profile, [...(sites.get(e.profile) ?? []), e.field]);
      const siteRows = [...sites].map(([name, fields]) => ({ name, fields }));
      const confirm = core.config.get().policy.extensions === "confirm";
      const pluginRows = core.plugins.store.scan().plugins.map((p) => ({
        id: p.manifest.id, label: p.manifest.label, waits: confirm && p.confirmed_at === undefined,
        ...(Object.keys(p.manifest.keys).length ? { keyId: keyIdOf(p.manifest.id) } : {}),
      }));
      const grants = core.vault.state === "locked" ? [] : core.vault.kvEntries(GRANT_NS).filter(([, v]) => v === "waiting").map(([key]) => {
        const [id = "", connector = "", origin = ""] = key.split("|");
        return { key, id, connector, origin };
      });
      return html(res, 200, (n) => indexPage(lang, rows, core.notices.list(20), n, core.approvals.pending().length, warning, o.server !== undefined, siteRows, pluginRows, grants));
    }

    if (method === "GET" && path === "/api/notices") return json(res, 200, { notices: core.notices.list(50) });

    if (method === "POST" && path === "/api/secret-grants") {
      needFull();
      needJson(req);
      return readBody(req).then(async (b) => {
        const body = parseJson(b) as { key?: unknown; allow?: unknown } | undefined;
        const key = body?.key;
        if (typeof key !== "string" || core.vault.kvGet(GRANT_NS, key) === undefined) throw new HttpError(404, "No such key use is waiting.");
        const allow = body?.allow === true;
        if (allow) await core.vault.kvSet(GRANT_NS, key, "allowed"); else await core.vault.kvDelete(GRANT_NS, key);
        const done = `${allow ? "allowed" : "dismissed"} key use ${key.replace(/\|/g, " / ")}`;
        await core.audit.write({ session: ADMIN_SESSION, tool: "admin_secret_grant", effect: "admin", note: done }).catch((e: unknown) => core.log.error(`audit write for admin_secret_grant failed: ${errorText(e)}`));
        return { ok: true as const, done };
      }).then((r) => safeJson(res, 200, r));
    }

    if (method === "POST" && path === "/api/plugins/confirm") {
      needFull();
      needJson(req);
      return readBody(req).then(async (b) => {
        const id = (parseJson(b) as { id?: unknown } | undefined)?.id;
        if (typeof id !== "string" || !PLUGIN_ID_PATTERN.test(id)) throw new HttpError(400, "id must be an installed plugin's id");
        try { core.plugins.store.confirm(id); } catch (e) { throw new HttpError(404, e instanceof Error ? e.message : String(e)); }
        const done = `confirmed renderer plugin ${id}`;
        core.log.info(`admin page: ${done}`);
        await core.audit.write({ session: ADMIN_SESSION, tool: "admin_plugin_confirm", connector: keyIdOf(id), effect: "admin", note: done }).catch((e: unknown) => core.log.error(`audit write for admin_plugin_confirm failed: ${errorText(e)}`));
        return { ok: true as const, done };
      }).then((r) => safeJson(res, 200, r));
    }

    if (method === "POST" && path === "/api/mcp/confirm") {
      needFull();
      needJson(req);
      return readBody(req).then(async (b) => {
        const id = (parseJson(b) as { id?: unknown } | undefined)?.id;
        if (typeof id !== "string" || core.registry.get(id)?.def.kind !== "mcp") throw new HttpError(404, "id must be an external MCP server's connector id");
        core.mcpCatalog.confirm(id);
        const done = `confirmed MCP server ${id}`;
        core.log.info(`admin page: ${done}`);
        await core.audit.write({ session: ADMIN_SESSION, tool: "admin_mcp_confirm", connector: id, effect: "admin", note: done }).catch((e: unknown) => core.log.error(`audit write for admin_mcp_confirm failed: ${errorText(e)}`));
        return { ok: true as const, done };
      }).then((r) => safeJson(res, 200, r));
    }

    return PASS;
  };
}
