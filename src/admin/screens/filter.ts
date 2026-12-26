// The context filter: /filter.
import { UNLOCK_PATH } from "../../filter/lock.js";
import { filterPage } from "../ui/filter.js";
import { menuStates } from "../ui/settings.js";
import { FilterError, filterView, saveFilter, unlockFilter, type KnownApp } from "../filter.js";
import { ADMIN_SESSION, HttpError, readBody, parseJson, needJson, PASS, type AdminContext, type Screen } from "../context.js";
import { errorText } from "../../core/util.js";

/** The page waits at most this long for the names of the rules in "taken out lately". */
const NAMES_MS = 2_000;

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
      // Which rule each removed sentence fits is asked now that the user looks; a slow model leaves the joint names for this time.
      const named = core.config.get().filters.locked ? Promise.resolve() : core.filter.nameRecent(20).catch(() => undefined);
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<void>((done) => { timer = setTimeout(done, NAMES_MS); });
      return Promise.race([named, late]).finally(() => { clearTimeout(timer); }).then(() => safeHtml(res, 200, (n) => filterPage(cx.frame(v, n, "settings"), { states: menuStates(cx, lang) }, filterView(core, connectedApps()))));
    }

    // The decision models there are, with their prices, for the page's lists.
    if (method === "GET" && path === "/api/filter/models") return core.filter.judge.choices({ ...ADMIN_SESSION, capabilities: {} }).then((models) => safeJson(res, 200, { models }));

    // Today's calls of free models: {} when OpenRouter did not say.
    if (method === "GET" && path === "/api/filter/free") return core.filter.judge.freeToday({ ...ADMIN_SESSION, capabilities: {} }).then((free) => safeJson(res, 200, free ?? {}));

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
