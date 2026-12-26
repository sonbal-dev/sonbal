// What the user allows: /allow.
import { menuStates, allowPage } from "../ui/settings.js";
import { AllowError, allowView, saveAllow } from "../allow.js";
import { ADMIN_SESSION, HttpError, readBody, parseJson, needJson, PASS, type AdminContext, type Screen } from "../context.js";
import { errorText } from "../../core/util.js";

export function allowScreen(cx: AdminContext): Screen {
  const { core, o, safeJson, safeHtml } = cx;

  /** POST /api/allow: what the user allows, audited as admin_allow. */
  async function changeAllow(body: string): Promise<{ ok: true; done: string }> {
    let done: string;
    try { done = saveAllow(core, o.server !== undefined, parseJson(body), o.attached?.()?.hub); } catch (e) {
      if (e instanceof AllowError) throw new HttpError(e.status, e.message);
      throw e;
    }
    core.log.info(`admin page: ${done}`);
    await core.audit.write({ session: ADMIN_SESSION, tool: "admin_allow", effect: "admin", note: done }).catch((e: unknown) => core.log.error(`audit write for admin_allow failed: ${errorText(e)}`));
    return { ok: true, done };
  }

  return (v) => {
    const { req, res, path, method, lang, full, needFull } = v;

    if (method === "GET" && (path === "/allow" || path === "/settings" && !o.server)) {
      return safeHtml(res, 200, (n) => allowPage(cx.frame(v, n, "settings"), { states: menuStates(cx, lang), index: path === "/settings" }, allowView(core, o.server !== undefined, o.attached?.()?.hub)));
    }

    if (method === "POST" && path === "/api/allow") {
      needFull();
      needJson(req);
      return readBody(req).then((b) => changeAllow(b)).then((r) => safeJson(res, 200, r));
    }

    return PASS;
  };
}
