// The PCs attached to a hub: /nodes (design 6.5).
import { PAIR_TTL_MS, type NodeStore } from "../../server/nodes.js";
import { nodesPage, text, type Lang, type NodesView } from "../pages.js";
import { ADMIN_SESSION, HttpError, readBody, parseJson, needJson, PASS, type AdminContext, type Screen } from "../context.js";
import { errorText, isRecord } from "../../core/util.js";

export function nodesScreen(cx: AdminContext): Screen {
  const { core, o, safeJson, safeHtml, local } = cx;

  const nodesDown = (srv: NonNullable<typeof o.server>): string => srv.nodes?.unavailable ?? "the node store did not open";

  const needNodes = (srv: NonNullable<typeof o.server>, lang: Lang): NodeStore => {
    const store = srv.nodes?.store;
    if (!store) throw new HttpError(503, text(lang).storeDown.replace("{why}", nodesDown(srv)));
    return store;
  };

  /** The Attached PCs page's data: no token and no hash. */
  function nodesView(srv: NonNullable<typeof o.server>): NodesView {
    const store = srv.nodes?.store;
    return {
      store: store ? { available: true } : { available: false, reason: nodesDown(srv) },
      nodes: (store?.list() ?? []).map((n) => ({
        id: n.id, name: n.name, version: n.version, paired: local(n.paired_at),
        ...(n.last_seen === undefined ? {} : { last_signal: local(n.last_seen) }), connected: srv.nodes?.jobs?.connected(n.id) ?? false,
      })),
    };
  }

  async function auditNodes(tool: "admin_nodes_pair_code" | "admin_nodes_revoke", note: string): Promise<void> {
    try {
      await core.audit.write({ session: ADMIN_SESSION, tool, effect: "admin", note });
    } catch (e) {
      core.log.error(`audit write for ${tool} failed: ${errorText(e)}`);
    }
  }

  /** POST /api/nodes/pair-code: a single-use code for a PC to attach with (shown once; never on the page itself). */
  async function newPairCode(srv: NonNullable<typeof o.server>, lang: Lang): Promise<{ ok: true; code: string; expires_in_s: number }> {
    const { code } = needNodes(srv, lang).pairCode();
    core.log.info("a PC pairing code was issued (admin page)");
    await auditNodes("admin_nodes_pair_code", `issued a PC pairing code on the admin page (single use, valid ${PAIR_TTL_MS / 60_000} minutes)`);
    return { ok: true, code, expires_in_s: PAIR_TTL_MS / 1000 };
  }

  /** POST /api/nodes/revoke {id}: the node's token stops working and its job stream closes (as `server nodes --revoke`). */
  async function disconnectNode(srv: NonNullable<typeof o.server>, body: string, lang: Lang): Promise<{ ok: true; revoked: { id: string; name: string } }> {
    const parsed = parseJson(body);
    const id = isRecord(parsed) && Object.keys(parsed).length === 1 && typeof parsed.id === "string" ? parsed.id : undefined;
    if (id === undefined) throw new HttpError(400, `The body must be {"id": "<node id>"}; nothing was disconnected.`);
    const store = needNodes(srv, lang);
    const n = store.list().find((x) => x.id === id);
    if (!n || !store.revoke(id)) throw new HttpError(404, "No attached PC has that id; nothing was disconnected.");
    srv.nodes?.jobs?.drop(id);
    core.log.info(`PC "${n.name}" (node ${id}) was disconnected on the admin page`);
    await auditNodes("admin_nodes_revoke", `disconnected attached PC "${n.name}" (node ${id}) on the admin page; its token no longer works`);
    return { ok: true, revoked: { id, name: n.name } };
  }

  return (v) => {
    const { req, res, path, method, lang, needFull } = v;

    if (o.server && method === "GET" && path === "/nodes") {
      const srv = o.server;
      needFull();   // the owner gate above already asks for a full session; said here too, like the POSTs
      return safeHtml(res, 200, (n) => nodesPage(lang, nodesView(srv), n, core.approvals.pending().length));
    }

    if (o.server && method === "GET" && path === "/api/nodes") {
      needFull();
      return safeJson(res, 200, nodesView(o.server));
    }

    if (o.server && method === "POST" && path === "/api/nodes/pair-code") {
      const srv = o.server;
      needFull();
      needJson(req);
      return readBody(req).then(() => newPairCode(srv, lang)).then((r) => safeJson(res, 200, r));
    }

    if (o.server && method === "POST" && path === "/api/nodes/revoke") {
      const srv = o.server;
      needFull();
      needJson(req);
      return readBody(req).then((b) => disconnectNode(srv, b, lang)).then((r) => safeJson(res, 200, r));
    }

    return PASS;
  };
}
