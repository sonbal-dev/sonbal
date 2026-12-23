// The context filter: /filter.
import { UNLOCK_PATH } from "../../filter/lock.js";
import { FilterError, filterPage, filterView, saveFilter, unlockFilter, type KnownApp } from "../filter.js";
import { ADMIN_SESSION, HttpError, readBody, parseJson, needJson, PASS, type AdminContext, type Screen } from "../context.js";
import { errorText } from "../../core/util.js";

export function filterScreen(cx: AdminContext): Screen {
  const { core, o, safeJson, safeHtml } = cx;

  /** The apps connected to this hub, as the context filter names them: attached PCs, then the apps with a grant. */
  function connectedApps(): KnownApp[] {
    const pcs = (o.server?.nodes?.store?.list() ?? []).map((n): KnownApp => ({ name: n.name, pc: true }));
    const store = o.server?.oauth?.store;
    const apps = (store?.grants() ?? []).flatMap((g): KnownApp[] => { const name = g.client_name ?? store?.client(g.client_id)?.client_name; return name === undefined ? [] : [{ name }]; });
    return [...pcs, ...apps];
  }

  /** POST /api/filter: the context filter's settings, audited as admin_filter (without what the rules say). */
  async function changeFilter(body: string, unlock = false): Promise<{ ok: true; done: string }> {
    let done: string;
    try { done = unlock ? unlockFilter(core) : saveFilter(core, parseJson(body)); } catch (e) {
      if (e instanceof FilterError) throw new HttpError(e.status, e.message);
      throw e;
    }
    core.log.info(`admin page: ${done}`);
    await core.audit.write({ session: ADMIN_SESSION, tool: "admin_filter", effect: "admin", note: done }).catch((e: unknown) => core.log.error(`audit write for admin_filter failed: ${errorText(e)}`));
    return { ok: true, done };
  }

  return (v) => {
    const { req, res, path, method, lang, full, needFull } = v;

    if (method === "GET" && path === "/filter") {
      return safeHtml(res, 200, (n) => filterPage(lang, filterView(core, connectedApps()), n, { pending: core.approvals.pending().length, full, hub: o.server !== undefined }));
    }

    // The decision models there are, with their prices, for the page's lists.
    if (method === "GET" && path === "/api/filter/models") return core.filter.judge.choices({ ...ADMIN_SESSION, capabilities: {} }).then((models) => safeJson(res, 200, { models }));

    if (method === "POST" && path === UNLOCK_PATH) {
      needFull();
      needJson(req);
      return readBody(req).then((b) => changeFilter(b, true)).then((r) => safeJson(res, 200, r));
    }

    if (method === "POST" && path === "/api/filter") {
      needFull();
      needJson(req);
      return readBody(req).then((b) => changeFilter(b)).then((r) => safeJson(res, 200, r));
    }

    return PASS;
  };
}
