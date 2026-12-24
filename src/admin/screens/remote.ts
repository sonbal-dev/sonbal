// A hub's connected apps, attached PCs and personal tokens, the Connections page: /remote (design 6.4).
import { MCP_PATH } from "../../server/mcp-http.js";
import { publicBase } from "../../server/mode.js";
import { validExtraRedirect } from "../../server/oauth/clients.js";
import { disconnect as endConnections } from "../../server/oauth/disconnect.js";
import { editPersonalToken, issuePersonalToken } from "../../server/oauth/personal.js";
import { readDeny, readScope, type TokenLimits } from "../../server/oauth/scope.js";
import { clientLabel } from "../../server/oauth/store.js";
import { remotePage, text, type Lang, type RemoteView } from "../pages.js";
import { ADMIN_SESSION, HttpError, readBody, parseJson, needJson, PASS, type AdminContext, type Screen } from "../context.js";
import { isRecord } from "../../core/util.js";
import { nodesView } from "./nodes.js";

export function remoteScreen(cx: AdminContext): Screen {
  const { core, toolset, o, json, safeJson, safeHtml, local } = cx;

  /**
   * The Connections page's data. public_url, lan_hosts and the token lifetimes are the ones the hub runs with (read at
   * start); when config.yaml now says otherwise, restart_to_apply names them. Grants carry no token or hash material.
   */
  function remoteView(srv: NonNullable<typeof o.server>): RemoteView {
    const cfg = core.config.get().server;
    const store = srv.oauth?.store;
    const configured = { access_s: cfg.oauth.access_ttl_s, refresh_days: cfg.oauth.refresh_ttl_days };
    const lifetimes = store?.lifetimes() ?? configured;
    const restart = [
      ...(publicBase(core.config.get()) !== srv.publicBase ? ["server.public_url"] : []),
      ...(cfg.lan_hosts.join("\n") !== srv.lanHosts.join("\n") ? ["server.lan_hosts"] : []),
      ...(lifetimes.access_s !== configured.access_s ? ["server.oauth.access_ttl_s"] : []),
      ...(lifetimes.refresh_days !== configured.refresh_days ? ["server.oauth.refresh_ttl_days"] : []),
    ];
    return {
      ...(srv.publicBase === undefined ? {} : { public_url: srv.publicBase, mcp_url: `${srv.publicBase}${MCP_PATH}` }),
      secret_entry: cfg.secret_entry, lan_hosts: [...srv.lanHosts], token_lifetimes: lifetimes,
      extra_redirects: cfg.oauth.extra_redirects.map((uri) => ({ uri, usable: validExtraRedirect(uri) })),
      store: store ? { available: true } : { available: false, reason: storeDownReason(srv) },
      apps: (store?.grants() ?? []).map((g) => ({
        id: g.id, client: clientLabel(g), client_id: g.client_id, scope: g.scope, created: local(g.created), last_used: local(g.last_used),
        ...(g.personal ? { personal: true as const, expires: local(g.expires!) } : {}),
        ...(g.limits ? { limits: g.limits } : {}),
      })),
      ...(restart.length ? { restart_to_apply: restart } : {}),
    };
  }

  /** Why the token store is missing: the classified reason the daemon gave (never a raw error text). */
  const storeDownReason = (srv: NonNullable<typeof o.server>): string => srv.oauth?.unavailable ?? "the token store did not open";

  /** POST /api/remote/revoke {grant} or {all: true}: ends connections; one oauth_revoke audit record either way. */
  async function disconnect(srv: NonNullable<typeof o.server>, body: string, lang: Lang): Promise<{ ok: true; ended: Array<{ id: string; client: string }> }> {
    const parsed = parseJson(body);
    const one = isRecord(parsed) && Object.keys(parsed).length === 1 ? parsed : undefined;
    const all = one?.all === true;
    const grant = typeof one?.grant === "string" ? one.grant : undefined;
    if (!all && grant === undefined) throw new HttpError(400, `The body must be {"grant": "<id>"} or {"all": true}; nothing was disconnected.`);
    const store = srv.oauth?.store;
    if (!store) throw new HttpError(503, text(lang).storeDown.replace("{why}", storeDownReason(srv)));
    const r = await endConnections(store, all ? { all: true } : { grant: grant! }, {
      where: "on the admin page", session: ADMIN_SESSION, audit: core.audit, log: core.log,
    });
    if (!r.ok) throw new HttpError(r.cause === "unknown_grant" ? 404 : 503, r.message);
    return r;
  }

  /**
   * POST /api/remote/token {name, days?}: issues a personal token for an app that cannot sign in with OAuth. The
   * answer carries the token once; nothing else ever shows it again. One oauth_token_issue audit record.
   */
  async function issueToken(srv: NonNullable<typeof o.server>, body: string, lang: Lang): Promise<{ ok: true; token: string; id: string; client: string; expires: string; mcp_url?: string }> {
    const parsed = parseJson(body);
    const keys = isRecord(parsed) ? Object.keys(parsed) : [];
    if (!isRecord(parsed) || typeof parsed.name !== "string" || (parsed.days !== undefined && typeof parsed.days !== "number")
      || keys.some((k) => !["name", "days", "allow", "deny", "per_minute"].includes(k))) {
      throw new HttpError(400, `The body must be {"name": "<app>", "days": <1-3650>, "allow": "<rules, one a line>" or "deny": "<rules>", "per_minute": <n>} (all but name optional); nothing was issued.`);
    }
    const limits = scopeFromBody(parsed, "issued");
    const store = srv.oauth?.store;
    if (!store) throw new HttpError(503, text(lang).storeDown.replace("{why}", storeDownReason(srv)));
    const r = await issuePersonalToken(store, parsed.name, parsed.days as number | undefined, {
      where: "on the admin page", session: ADMIN_SESSION, audit: core.audit, log: core.log,
    }, limits ?? undefined);
    if (!r.ok) throw new HttpError(r.cause === "bad_request" ? 400 : 503, r.message);
    return {
      ok: true, token: r.token, id: r.id, client: r.client, expires: local(r.expires),
      ...(srv.publicBase === undefined ? {} : { mcp_url: `${srv.publicBase}${MCP_PATH}` }),
    };
  }

  /**
   * The scope a token body asks for (design 2026-12-20-token-scope): undefined when it names none, null when `allow` is
   * empty (the scope is removed: no limit), else the rules read against this hub. A bad rule is a 400 naming it. `deny`
   * is the other kind of list (design 2026-12-23-token-deny); empty, it holds only the calls a minute.
   */
  function scopeFromBody(b: Record<string, unknown>, done: string): TokenLimits | null | undefined {
    if (b.allow === undefined && b.deny === undefined && b.per_minute === undefined) return undefined;
    if (b.allow !== undefined && b.deny !== undefined) throw new HttpError(400, `Give allow or deny, not both; nothing was ${done}.`);
    if (b.deny !== undefined && typeof b.deny !== "string") throw new HttpError(400, `deny is the rules as text, one a line; nothing was ${done}.`);
    const allow = b.allow === undefined ? undefined : Array.isArray(b.allow) && b.allow.every((x) => typeof x === "string") ? b.allow.join("\n") : b.allow;
    if (allow !== undefined && typeof allow !== "string") throw new HttpError(400, `allow is the rules as text, one a line; nothing was ${done}.`);
    const per = b.per_minute === null || b.per_minute === "" ? undefined : b.per_minute;
    if (per !== undefined && typeof per !== "number") throw new HttpError(400, `per_minute is a number of calls, or empty for no limit; nothing was ${done}.`);
    if (b.deny !== undefined) {
      if (b.deny.trim() === "" && per === undefined) return null;
      const r = readDeny(b.deny, per, toolset.scopeKnown());
      if (!r.ok) throw new HttpError(400, `${r.message} Nothing was ${done}.`);
      return r.limits;
    }
    if (allow === undefined || allow.trim() === "") {
      if (per !== undefined) throw new HttpError(400, `Calls a minute go with a scope: give the allowed tools too; nothing was ${done}.`);
      return null;
    }
    const r = readScope(allow, per, toolset.scopeKnown());
    if (!r.ok) throw new HttpError(400, `${r.message} Nothing was ${done}.`);
    return r.limits;
  }

  /** POST /api/remote/token/edit {grant, name?, days?, allow?, per_minute?}: renames a personal token, gives it a new expiry from now, or changes its scope. */
  async function editToken(srv: NonNullable<typeof o.server>, body: string, lang: Lang): Promise<{ ok: true; id: string; client: string; expires: string }> {
    const p = parseJson(body);
    const keys = isRecord(p) ? Object.keys(p) : [];
    if (!isRecord(p) || typeof p.grant !== "string" || (p.name !== undefined && typeof p.name !== "string") || (p.days !== undefined && typeof p.days !== "number")
      || keys.some((k) => !["grant", "name", "days", "allow", "deny", "per_minute"].includes(k))) {
      throw new HttpError(400, `The body must be {"grant": "<id>", "name": "<app>", "days": <1-3650>, "allow": "<rules>" ("" removes the scope) or "deny": "<rules>", "per_minute": <n> or null}; nothing was changed.`);
    }
    const limits = scopeFromBody(p, "changed");
    const store = srv.oauth?.store;
    if (!store) throw new HttpError(503, text(lang).storeDown.replace("{why}", storeDownReason(srv)));
    const r = await editPersonalToken(store, p.grant, {
      ...(p.name === undefined ? {} : { name: p.name as string }), ...(p.days === undefined ? {} : { days: p.days as number }),
      ...(limits === undefined ? {} : { limits }),
    }, { where: "on the admin page", session: ADMIN_SESSION, audit: core.audit, log: core.log });
    if (!r.ok) throw new HttpError(r.cause === "bad_request" ? 400 : r.cause === "unknown_token" ? 404 : 503, r.message);
    return { ok: true, id: r.id, client: r.client, expires: local(r.expires) };
  }

  return (v) => {
    const { req, res, path, method, lang, needFull } = v;

    if (o.server && method === "GET" && path === "/remote") {
      const srv = o.server;
      return safeHtml(res, 200, (n) => remotePage(lang, remoteView(srv), nodesView(srv, local), n, core.approvals.pending().length));
    }

    if (o.server && method === "GET" && path === "/api/remote") return safeJson(res, 200, remoteView(o.server));

    if (o.server && method === "POST" && path === "/api/remote/token") {
      const srv = o.server;
      needFull();
      needJson(req);
      // Not through the redactor: the store registered the new token with it, and this answer is the one place the
      // owner gets to see it. Every other field is the owner's own input or the hub's address.
      return readBody(req).then((b) => issueToken(srv, b, lang)).then((r) => json(res, 200, r));
    }

    if (o.server && method === "POST" && path === "/api/remote/token/edit") {
      const srv = o.server;
      needFull();
      needJson(req);
      return readBody(req).then((b) => editToken(srv, b, lang)).then((r) => safeJson(res, 200, r));
    }

    if (o.server && method === "POST" && path === "/api/remote/revoke") {
      const srv = o.server;
      needJson(req);
      return readBody(req).then((b) => disconnect(srv, b, lang)).then((r) => safeJson(res, 200, r));
    }

    return PASS;
  };
}
