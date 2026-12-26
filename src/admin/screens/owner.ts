// A hub's owner: sign-in, sign-out and the first password: /login, /logout and /setup (design 6.4).
import type { IncomingMessage, ServerResponse } from "node:http";
import { serverText } from "../../server/login-pages.js";
import { isHttps, OwnerError, safeNext, type OwnerAccount } from "../../server/owner.js";
import { COOKIE_NAME, SERVER_SESSION_TTL_MS } from "../auth.js";
import { loginPage, setupPage } from "../ui/doors.js";
import type { Lang } from "../pages.js";
import { ADMIN_SESSION, HttpError, readBody, parseJson, needJson, cookieOf, type AdminContext } from "../context.js";
import { errorText, isRecord } from "../../core/util.js";

export function ownerScreen(cx: AdminContext) {
  const { core, o, auth, isOwner, send, json, html, redirect } = cx;

  /** The owner's session cookie: 30 days, Lax so links from other sites (OAuth) arrive signed in, Secure over HTTPS. */
  const ownerCookie = (req: IncomingMessage, value: string): string =>
    `${COOKIE_NAME}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SERVER_SESSION_TTL_MS / 1000}`
    + (isHttps(req, o.server?.publicBase) ? "; Secure" : "");

  async function auditOwner(tool: "admin_login" | "admin_setup" | "admin_logout", ok: boolean, note: string): Promise<void> {
    try {
      await core.audit.write({ session: ADMIN_SESSION, tool, effect: "admin", result: ok ? { ok: true } : { ok: false, error: note }, note });
    } catch (e) {
      core.log.error(`audit write for ${tool} failed: ${errorText(e)}`);
    }
  }

  const lockedJson = (res: ServerResponse, lang: Lang, wait: number): void =>
    send(res, 429, "application/json", JSON.stringify({ ok: false, error: serverText(lang).locked.replace("{s}", String(wait)), wait_s: wait }),
      undefined, { "retry-after": String(wait) });

  /** POST /login {password, next?}: a full owner session for 30 days. */
  async function signIn(req: IncomingMessage, res: ServerResponse, owner: OwnerAccount, body: string, lang: Lang): Promise<void> {
    const t = serverText(lang);
    const parsed = parseJson(body);
    if (!isRecord(parsed) || typeof parsed.password !== "string") throw new HttpError(400, `The body must be {"password": "...", "next": "/..."}.`);
    if (!owner.hasPassword()) throw new HttpError(409, t.setupFirst, { setup: "/setup" });
    // A try while locked is refused before the check and not recorded, so a flood of them writes nothing.
    const locked = owner.lockedFor();
    if (locked !== undefined) return lockedJson(res, lang, locked);
    const r = await owner.verify(parsed.password);
    if (r.ok) {
      const cookie = auth.newSession("full", SERVER_SESSION_TTL_MS);
      await auditOwner("admin_login", true, "owner signed in");
      return send(res, 200, "application/json", JSON.stringify({ ok: true, next: safeNext(parsed.next) }), undefined, { "set-cookie": ownerCookie(req, cookie) });
    }
    await auditOwner("admin_login", false, `owner sign-in failed: wrong password${r.wait_s !== undefined ? `; sign-in locked for ${r.wait_s} s` : ""}`);
    if (r.wait_s !== undefined) return lockedJson(res, lang, r.wait_s);
    return json(res, 401, { ok: false, error: t.wrongPassword });
  }

  /**
   * POST /logout (owner session, JSON, the hub's Origin): ends this browser's session on the server and expires its
   * cookie. Other browsers and connected apps stay signed in (a new owner password ends those).
   */
  async function signOut(req: IncomingMessage, res: ServerResponse): Promise<void> {
    auth.end(cookieOf(req));
    await auditOwner("admin_logout", true, "owner signed out in one browser");
    const expired = `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` + (isHttps(req, o.server?.publicBase) ? "; Secure" : "");
    return send(res, 200, "application/json", JSON.stringify({ ok: true, next: "/login" }), undefined, { "set-cookie": expired });
  }

  /** POST /setup {code, password, next?}: sets (or replaces) the owner password and signs this browser in. */
  async function setUp(req: IncomingMessage, res: ServerResponse, owner: OwnerAccount, body: string, lang: Lang): Promise<void> {
    const t = serverText(lang);
    const parsed = parseJson(body);
    if (!isRecord(parsed) || typeof parsed.code !== "string" || typeof parsed.password !== "string") {
      throw new HttpError(400, `The body must be {"code": "...", "password": "...", "next": "/..."}.`);
    }
    // Not refused while sign-in is locked: a setup code is one of the owner's ways back in (it has its own limit).
    const replacing = owner.hasPassword();
    try {
      await owner.setPassword(parsed.code, parsed.password);
    } catch (e) {
      if (!(e instanceof OwnerError)) throw e;
      // Only a try against a live code is recorded (at most 5 per code), so a flood writes nothing.
      if (e.code === "bad_code") await auditOwner("admin_setup", false, "owner setup refused: wrong setup code");
      const message = { bad_code: t.badCode, no_code: t.badCode, expired: t.expired, short: t.short, long: t.long }[e.code];
      return json(res, 400, { ok: false, error: message, cause: e.code });
    }
    // The new password ended every session (onPasswordChange below); this browser gets a fresh one.
    const cookie = auth.newSession("full", SERVER_SESSION_TTL_MS);
    await auditOwner("admin_setup", true, `owner password ${replacing ? "replaced; every session ended" : "set"} with a setup code`);
    return send(res, 200, "application/json", JSON.stringify({ ok: true, next: safeNext(parsed.next) }), undefined, { "set-cookie": ownerCookie(req, cookie) });
  }

  /** /login and /setup; GET shows the page (the setup page while no password exists), POST takes JSON. */
  function ownerPages(req: IncomingMessage, res: ServerResponse, owner: OwnerAccount, url: URL, lang: Lang): Promise<void> | void {
    const method = req.method ?? "GET";
    if (method === "GET") {
      const next = safeNext(url.searchParams.get("next"));
      if (url.pathname === "/login" && owner.hasPassword() && isOwner(req)) return redirect(res, next);
      if (url.pathname === "/setup" || !owner.hasPassword()) return html(res, 200, (n) => setupPage(lang, n, { next, replacing: owner.hasPassword() }));
      return html(res, 200, (n) => loginPage(lang, n, { next }));
    }
    if (method === "POST") {
      needJson(req);
      return readBody(req).then((b) => (url.pathname === "/login" ? signIn(req, res, owner, b, lang) : setUp(req, res, owner, b, lang)));
    }
    return json(res, 405, { ok: false, error: "Use GET or POST." });
  }

  return { ownerPages, signOut };
}
