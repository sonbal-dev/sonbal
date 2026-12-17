// Ending connected apps by the owner's hand: the admin page's "Disconnect" / "Disconnect all" and `server tokens
// --revoke` / `--revoke-all`. Both write one oauth_revoke audit record per action, a failed one included.
import type { AuditInput, AuditLog } from "../../core/audit.js";
import type { Logger } from "../../core/log.js";
import { clientLabel, type Grant, type OAuthStore } from "./store.js";

export type DisconnectTarget = { grant: string } | { all: true };

export type DisconnectResult =
  | { ok: true; ended: Array<{ id: string; client: string }> }
  | { ok: false; cause: "unknown_grant"; message: string }
  | { ok: false; cause: "not_saved"; message: string };

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Ends one grant or every grant (pending codes too). `where` ends the audit note ("on the admin page", "from the
 * CLI"). An unknown grant changes nothing and writes no record. When the grants file cannot be written the store has
 * already forgotten the grant, so the app is refused until a restart reads the old file again: the result says so.
 */
export async function disconnect(
  store: OAuthStore, target: DisconnectTarget,
  o: { where: string; session: AuditInput["session"]; audit: AuditLog; log: Pick<Logger, "info" | "error"> },
): Promise<DisconnectResult> {
  const one = "grant" in target ? store.grants().find((g) => g.id === target.grant) : undefined;
  if ("grant" in target && !one) {
    return { ok: false, cause: "unknown_grant", message: `No connected app has the id ${JSON.stringify(target.grant.slice(0, 100))}; nothing was disconnected.` };
  }
  const what = one ? clientLabel(one) : "every connected app";
  let ended: Grant[] = [];
  let failure: string | undefined;
  try {
    ended = one ? [store.revokeGrant(one.id)!] : store.revokeAll();
  } catch (e) {
    failure = errorText(e);
  }
  const note = failure !== undefined
    ? `disconnecting ${what} ${o.where} was not saved: ${failure}`
    : `disconnected ${what} ${o.where}${one ? "" : ` (${ended.length} connection(s) ended${ended.length ? `: ${ended.map(clientLabel).join(", ")}` : ""})`}`;
  try {
    await o.audit.write({
      session: o.session, tool: "oauth_revoke", effect: "admin", result: failure === undefined ? { ok: true } : { ok: false, error: failure }, note,
    });
  } catch (e) {
    o.log.error(`audit write for oauth_revoke failed: ${errorText(e)}`);
  }
  if (failure !== undefined) {
    o.log.error(note);
    return { ok: false, cause: "not_saved", message: `The disconnection could not be saved (${failure}). The app is refused until the hub restarts; disconnect it again then.` };
  }
  o.log.info(note);
  return { ok: true, ended: ended.map((g) => ({ id: g.id, client: clientLabel(g) })) };
}
