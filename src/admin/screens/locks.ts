// The settings the user has locked: /locks.
import { LOCKABLE } from "../../core/locks.js";
import { SonbalError } from "../../core/types.js";
import { menuStates, locksPage } from "../ui/settings.js";
import { type Lang } from "../pages.js";
import { ADMIN_SESSION, HttpError, readBody, parseJson, needJson, PASS, type AdminContext, type Screen } from "../context.js";
import { errorText } from "../../core/util.js";

export function locksScreen(cx: AdminContext): Screen {
  const { core, o, safeJson, safeHtml, lockedText } = cx;

  /** POST /api/locks {key, locked}: locks or unlocks one setting; every change is audited. */
  async function changeLock(body: string, lang: Lang): Promise<{ ok: true; locks: Record<string, string> }> {
    const parsed = parseJson(body);
    const b = (parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}) as Record<string, unknown>;
    if (typeof b.key !== "string" || typeof b.locked !== "boolean") throw new HttpError(400, 'Send {"key": "<setting>", "locked": true|false}.');
    const key = b.key, locked = b.locked;
    let failure: string | undefined;
    try {
      await core.locks.set(key, locked);
    } catch (e) {
      failure = errorText(e);
      if (e instanceof SonbalError && e.cause === "vault_locked") throw new HttpError(503, lockedText(lang));
      if (e instanceof SonbalError && e.cause === "bad_request") throw new HttpError(400, e.message);
      throw e;
    } finally {
      try {
        await core.audit.write({
          session: ADMIN_SESSION, tool: "lock", effect: "admin",
          result: failure ? { ok: false, error: failure } : { ok: true },
          note: `${JSON.stringify({ key, locked })} ${locked ? "locked" : "unlocked"}${failure ? ` (not saved: ${failure})` : ""}`,
        });
      } catch (e) {
        core.log.error(`audit write for admin lock failed: ${errorText(e)}`);
      }
    }
    core.log.info(`setting ${key} ${locked ? "locked" : "unlocked"} in the admin page`);
    return { ok: true, locks: core.locks.get() };
  }

  /** GET /locks: every lockable setting with the config.yaml value, the strict value and the lock state. */
  function locksView(): Array<{ key: string; file: string; strict: string; locked: boolean }> {
    const locks = core.locks.get();
    const file = core.config.fileConfig() as unknown as Record<string, unknown>;
    return Object.entries(LOCKABLE).map(([key, strict]) => {
      let v: unknown = file;
      for (const p of key.split(".")) v = v && typeof v === "object" ? (v as Record<string, unknown>)[p] : undefined;
      return { key, file: v === undefined ? "-" : String(v), strict, locked: Object.hasOwn(locks, key) };
    });
  }

  return (v) => {
    const { req, res, path, method, lang, full, needFull } = v;

    if (method === "GET" && path === "/locks") {
      const more = { blockAdmin: o.server !== undefined || core.config.get().browser.block_admin, ...(core.vault.state === "locked" ? { vaultLocked: lockedText(lang) } : {}) };
      return safeHtml(res, 200, (n) => locksPage(cx.frame(v, n, "settings"), { states: menuStates(cx, lang) }, locksView(), more));
    }

    if (method === "POST" && path === "/api/locks") {
      needFull();
      needJson(req);
      return readBody(req).then((b) => changeLock(b, lang)).then((r) => safeJson(res, 200, r));
    }

    return PASS;
  };
}
