// A backup of the keys, and its return: /backup.
import { keysOnHub } from "../../attach/attach.js";
import { BRAND } from "../../brand.js";
import { SonbalError } from "../../core/types.js";
import { checkPassphrase, makeBackup, openBackup, restoreBackup, vaultEntries } from "../../core/vault-backup.js";
import { SealError, sealContext } from "../../server/transport-key.js";
import { menuStates, backupPage } from "../ui/settings.js";
import { text, type Lang } from "../pages.js";
import { ADMIN_SESSION, HttpError, readBody, needJson, PASS, type AdminContext, type Screen } from "../context.js";
import { isRecord } from "../../core/util.js";

export function backupScreen(cx: AdminContext): Screen {
  const { core, o, transportKey, json, safeHtml, lockedText } = cx;

  /** POST /api/backup and /api/restore: the passphrase comes plain (a PC's loopback page) or sealed (always accepted). */
  async function backupOrRestore(making: boolean, raw: string, lang: Lang): Promise<Record<string, unknown>> {
    let b: unknown;
    try { b = JSON.parse(raw); } catch { throw new HttpError(400, "The body is not JSON."); }
    if (!isRecord(b)) throw new HttpError(400, "The body must be a JSON object.");
    let pass: unknown = b.passphrase;
    if (b.sealed !== undefined) {
      try { pass = (await transportKey(lang)).open(b.sealed, sealContext("_backup", "passphrase")); } catch (e) {
        if (!(e instanceof SealError)) throw e;
        throw new HttpError(400, `The sealed passphrase was refused (${e.message}).`);
      }
    } else if (o.server !== undefined) {
      throw new HttpError(400, "Send the passphrase sealed (the page does this): the hub's address may pass through a tunnel.");
    }
    try {
      const passphrase = checkPassphrase(pass);
      if (making) {
        const entries = vaultEntries(core.vault);
        const at = new Date(core.clock.now()).toISOString();
        const file = makeBackup(entries, passphrase, at);
        await core.audit.write({ session: ADMIN_SESSION, tool: "admin_key_backup", effect: "admin", note: `made a key backup of ${entries.length} entries` });
        return { ok: true, count: entries.length, file, name: `${BRAND.cli}-keys-${at.slice(0, 10)}.json` };
      }
      if (typeof b.file_text !== "string") throw new HttpError(400, "file_text must be the backup file's text.");
      const opened = openBackup(b.file_text, passphrase);
      const r = await restoreBackup(core.vault, opened.entries, b.replace === true, "admin");
      await core.audit.write({ session: ADMIN_SESSION, tool: "admin_key_restore", effect: "admin", note: `restored a key backup made ${opened.created_at || "(no date)"}: ${r.added} added, ${r.replaced} replaced, ${r.kept} kept` });
      return { ok: true, ...r, created_at: opened.created_at };
    } catch (e) {
      if (e instanceof SonbalError) throw new HttpError(e.cause === "vault_locked" ? 423 : 400, e.message);
      throw e;
    }
  }

  return (v) => {
    const { req, res, path, method, lang, full, needFull } = v;

    if (method === "GET" && path === "/backup") {
      const more = { onHub: o.server === undefined && keysOnHub(core), ...(core.vault.state === "locked" ? { vaultLocked: lockedText(lang) } : {}) };
      return safeHtml(res, 200, (n) => backupPage(cx.frame(v, n, "settings"), { states: menuStates(cx, lang) }, more));
    }

    if (method === "POST" && (path === "/api/backup" || path === "/api/restore")) {
      needFull();
      needJson(req);
      if (o.server === undefined && keysOnHub(core)) throw new HttpError(409, text(lang).backupOnHub);
      return readBody(req).then((b) => backupOrRestore(path === "/api/backup", b, lang)).then((r) => json(res, 200, r));
    }

    return PASS;
  };
}
