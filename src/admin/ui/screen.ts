// The menu's own addresses: /, /inbox and /services; the settings have a screen each. Also the addresses these pages had before.
import { PASS, type AdminContext, type Screen } from "../context.js";
import { queue } from "../screens/approvals.js";
import { homeData } from "../screens/home.js";
import { OWNER } from "../../rooms/store.js";
import { inboxPage } from "./inbox.js";
import { servicesPage } from "./services.js";

export function menuScreen(cx: AdminContext): Screen {
  const { core, redirect, html, safeHtml } = cx;
  return (v) => {
    const { res, path, lang } = v;
    if (v.method !== "GET") return PASS;
    // The rooms once there is one; until then the services, where a new user begins.
    if (path === "/") return redirect(res, core.rooms.enabled() && core.rooms.store.roomsOf(OWNER).length > 0 ? "/rooms" : "/services");
    // A browser keeps the #<approval> of the address.
    if (path === "/approvals") return redirect(res, "/inbox");
    if (path === "/new" || path.startsWith("/new/")) return redirect(res, `/${path.slice(4).replace(/^\/+/, "")}${v.url.search}`);
    if (path === "/services") return html(res, 200, (n) => servicesPage(cx.frame(v, n, "services"), homeData(cx, lang), v.url.searchParams.get("view")));
    if (path === "/inbox") {
      const update = core.updates?.waiting();
      safeHtml(res, 200, (n) => inboxPage(cx.frame(v, n, "inbox"), { ...queue(cx), ...homeData(cx, lang), notices: core.notices.list(20), extensions: core.extension.pending().length, ...(update ? { update } : {}) }));
      return core.updates?.seen();   // counted in the menu until now
    }
    return PASS;
  };
}
