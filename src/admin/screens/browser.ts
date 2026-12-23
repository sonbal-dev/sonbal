// The browser extension and how the browser tools may act: /browser.
import { hasScreen } from "../../core/screen.js";
import { extensionsPage, extensionView, installGuide } from "../../web/extension/install.js";
import { isProfileName } from "../../web/extension/launch.js";
import { BROWSER_CONTROL_SCRIPT, BrowserControlError, browserControlPage, browserControlSection, browserControlView, changeBrowserControl } from "../browser-control.js";
import { extensionPage, type ExtensionPageView, type Lang } from "../pages.js";
import { ADMIN_SESSION, HttpError, readBody, parseJson, needJson, PASS, type AdminContext, type Screen } from "../context.js";
import { errorText, isRecord } from "../../core/util.js";

export function browserScreen(cx: AdminContext): Screen {
  const { core, o, safeJson, safeHtml, local } = cx;

  /** The user's own browser may be on this machine: a PC, or a hub with a screen. */
  const ownBrowser = !o.server || hasScreen();

  /** The Browser extension page's data: pairings, waiting extensions and the install steps; no token, no hash. */
  function extensionPageView(lang: Lang): ExtensionPageView {
    const v = extensionView(core.extension, { dir: core.paths.extensionDir, port: core.extension.port ?? 0 });
    return {
      ...v,
      pairings: v.pairings.map((p) => ({ ...p, last_seen: local(p.last_seen) })),
      pending: v.pending.map((p) => ({ ...p, at: local(p.at) })),
      guide: installGuide(lang, core.paths.extensionDir, `${extensionsPage("chrome")} (Edge: ${extensionsPage("edge")})`),
    };
  }

  /**
   * POST /api/extension {action, key | id, profile?}: accept or reject a waiting extension (key), or pin, unpin, set the
   * profile of or remove a pairing (id). Every change is audited.
   */
  async function changeExtension(body: string): Promise<{ ok: true; done: string }> {
    const parsed = parseJson(body);
    const b = isRecord(parsed) ? parsed : {};
    const action = b.action, key = b.key, id = b.id;
    const hub = core.extension;
    const pairing = typeof id === "string" ? hub.pairings.get(id) : undefined;
    const needPairing = (): NonNullable<typeof pairing> => {
      if (!pairing) throw new HttpError(404, "No pairing has that id; nothing was changed.");
      return pairing;
    };
    let done: string;
    switch (action) {
      case "accept": {
        if (typeof key !== "string") throw new HttpError(400, 'Send {"action": "accept", "key": "<pending key>"}.');
        const p = hub.accept(key);
        if (!p) throw new HttpError(404, "That extension is no longer waiting (its browser closed or it disconnected); nothing was paired.");
        done = `accepted the browser extension ${p.name}`;
        break;
      }
      case "reject": {
        if (typeof key !== "string") throw new HttpError(400, 'Send {"action": "reject", "key": "<pending key>"}.');
        if (!hub.reject(key)) throw new HttpError(404, "That extension is no longer waiting; nothing was rejected.");
        done = "rejected a waiting browser extension";
        break;
      }
      case "pin": { const p = needPairing(); hub.pairings.pin(p.id); done = `made ${p.name} the default browser extension`; break; }
      case "unpin": {
        const p = needPairing();
        if (hub.pairings.pinned() === p.id) hub.pairings.pin(undefined);
        done = `${p.name} is no longer the default browser extension`;
        break;
      }
      case "profile": {
        const p = needPairing();
        if (!isProfileName(b.profile)) throw new HttpError(400, 'The profile must be a browser profile folder name such as "Default" or "Profile 1"; nothing was changed.');
        hub.pairings.setProfile(p.id, b.profile);
        done = `set the browser profile of ${p.name} to ${b.profile}`;
        break;
      }
      case "remove": { const p = needPairing(); hub.pairings.remove(p.id); done = `removed the browser extension pairing ${p.name}`; break; }
      default: throw new HttpError(400, 'action must be one of "accept", "reject", "pin", "unpin", "profile", "remove".');
    }
    core.log.info(`admin page: ${done}`);
    try {
      await core.audit.write({ session: ADMIN_SESSION, tool: "admin_extension", effect: "admin", note: done });
    } catch (e) {
      core.log.error(`audit write for admin_extension failed: ${errorText(e)}`);
    }
    return { ok: true, done };
  }

  /** POST /api/browser-control: one change of the Browser control panel, audited as admin_browser_control. */
  async function changeControl(body: string): Promise<{ ok: true; done: string }> {
    let done: string;
    try {
      done = await changeBrowserControl(core, o.server !== undefined, parseJson(body));
    } catch (e) {
      if (e instanceof BrowserControlError) throw new HttpError(e.status, e.message);
      throw e;
    }
    core.log.info(`admin page: ${done}`);
    try {
      await core.audit.write({ session: ADMIN_SESSION, tool: "admin_browser_control", effect: "admin", note: done });
    } catch (e) {
      core.log.error(`audit write for admin_browser_control failed: ${errorText(e)}`);
    }
    return { ok: true, done };
  }

  return (v) => {
    const { req, res, path, method, lang, full, needFull } = v;

    // The browser extension is the user's own browser on this machine: one without a screen has none.
    if (ownBrowser && method === "GET" && path === "/browser") {
      const control = { html: browserControlSection(lang, browserControlView(core, o.server !== undefined), full), script: BROWSER_CONTROL_SCRIPT };
      return safeHtml(res, 200, (n) => extensionPage(lang, extensionPageView(lang), n, { pending: core.approvals.pending().length, full, control, hub: o.server !== undefined }));
    }

    // There /browser is the browser control page alone; elsewhere the same panel is under the extension.
    if (!ownBrowser && method === "GET" && path === "/browser") {
      return safeHtml(res, 200, (n) => browserControlPage(lang, browserControlView(core, true), n, { pending: core.approvals.pending().length, full }));
    }

    if (method === "GET" && path === "/api/browser-control") return safeJson(res, 200, browserControlView(core, o.server !== undefined));

    if (method === "POST" && path === "/api/browser-control") {
      needFull();
      needJson(req);
      return readBody(req).then((b) => changeControl(b)).then((r) => safeJson(res, 200, r));
    }

    if (ownBrowser && method === "GET" && path === "/api/extension") return safeJson(res, 200, extensionPageView(lang));

    if (ownBrowser && method === "POST" && path === "/api/extension") {
      needFull();
      needJson(req);
      return readBody(req).then((b) => changeExtension(b)).then((r) => safeJson(res, 200, r));
    }

    return PASS;
  };
}
