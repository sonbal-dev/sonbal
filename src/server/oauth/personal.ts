// Issuing a personal token by the owner's hand: the admin page's "Issue a personal token" and `server tokens --new`.
// Both write one oauth_token_issue audit record (never the token value), a failed one included.
import type { AuditInput, AuditLog } from "../../core/audit.js";
import type { Logger } from "../../core/log.js";
import type { TokenLimits } from "./scope.js";
import { clientLabel, PERSONAL_DAYS, type OAuthStore } from "./store.js";
import { errorText } from "../../core/util.js";

/** What the audit note says of a scope (never the token): its rule count and calls a minute. */
export const scopeNote = (l: TokenLimits | null | undefined): string =>
  l === undefined ? "" : l === null ? ", scope removed (no limit)"
    : `, ${l.deny ? `${l.deny.length} deny` : `scope ${l.allow.length}`} rule${(l.deny ?? l.allow).length === 1 ? "" : "s"}${l.per_minute !== undefined ? `, ${l.per_minute} calls a minute` : ""}`;

export type IssueResult =
  | { ok: true; token: string; id: string; client: string; expires: number; days: number }
  | { ok: false; cause: "bad_request" | "not_saved"; message: string };

/**
 * Issues a personal token for `name`, valid `days` (default 365). A bad name or number of days writes nothing and
 * no record; a store that cannot save writes a failed record. `where` ends the audit note ("on the admin page").
 */
export async function issuePersonalToken(
  store: OAuthStore, name: string, days: number | undefined,
  o: { where: string; session: AuditInput["session"]; audit: AuditLog; log: Pick<Logger, "info" | "error"> },
  limits?: TokenLimits,
): Promise<IssueResult> {
  const d = days ?? PERSONAL_DAYS.default;
  if (typeof name !== "string" || name.trim() === "" || name.trim().length > 60) {
    return { ok: false, cause: "bad_request", message: "Give the token a name of 1-60 characters (the app it is for); nothing was issued." };
  }
  if (!Number.isInteger(d) || d < PERSONAL_DAYS.min || d > PERSONAL_DAYS.max) {
    return { ok: false, cause: "bad_request", message: `days must be a whole number from ${PERSONAL_DAYS.min} to ${PERSONAL_DAYS.max}; nothing was issued.` };
  }
  let made: ReturnType<OAuthStore["issuePersonal"]> | undefined;
  let failure: string | undefined;
  try { made = store.issuePersonal(name, d, limits); } catch (e) { failure = errorText(e); }
  const label = clientLabel({ client_id: "personal", client_name: name.trim() });
  const note = made
    ? `issued a personal token for ${label}, valid ${d} days${scopeNote(limits)}, connection ${made.grant.id}, ${o.where}`
    : `issuing a personal token for ${label} ${o.where} failed: ${failure}`;
  try {
    await o.audit.write({ session: o.session, tool: "oauth_token_issue", effect: "admin", result: made ? { ok: true } : { ok: false, error: failure! }, note });
  } catch (e) {
    o.log.error(`audit write for oauth_token_issue failed: ${errorText(e)}`);
  }
  if (!made) {
    o.log.error(note);
    return { ok: false, cause: "not_saved", message: `The token could not be saved (${failure}); nothing was issued.` };
  }
  o.log.info(note);
  return { ok: true, token: made.token, id: made.grant.id, client: label, expires: made.grant.expires!, days: d };
}

export type EditResult =
  | { ok: true; id: string; client: string; expires?: number }
  | { ok: false; cause: "bad_request" | "unknown_token" | "not_saved"; message: string };

/**
 * Changes what a connection may use, of a personal token or of an app that signed in (`limits`: null is everything), and
 * renames a personal token and/or gives it a new expiry, `days` from now; the token value is unchanged. A bad request
 * or an unknown id writes no record; a change, or one that could not be saved, writes oauth_token_edit.
 */
export async function editPersonalToken(
  store: OAuthStore, id: string, change: { name?: string; days?: number; limits?: TokenLimits | null },
  o: { where: string; session: AuditInput["session"]; audit: AuditLog; log: Pick<Logger, "info" | "error"> },
): Promise<EditResult> {
  if (change.name === undefined && change.days === undefined && change.limits === undefined) return { ok: false, cause: "bad_request", message: "Give a new name, days or scope; nothing was changed." };
  if (change.name !== undefined && (change.name.trim() === "" || change.name.trim().length > 60)) {
    return { ok: false, cause: "bad_request", message: "A name has 1-60 characters; nothing was changed." };
  }
  const d = change.days;
  if (d !== undefined && (!Number.isInteger(d) || d < PERSONAL_DAYS.min || d > PERSONAL_DAYS.max)) {
    return { ok: false, cause: "bad_request", message: `days must be a whole number from ${PERSONAL_DAYS.min} to ${PERSONAL_DAYS.max}; nothing was changed.` };
  }
  const old = store.grants().find((g) => g.id === id);
  if (old !== undefined && !old.personal && (change.name !== undefined || d !== undefined)) {
    return { ok: false, cause: "bad_request", message: "An app that signed in keeps its own name and renews itself: only what it may use can be changed. Nothing was changed." };
  }
  if (old === undefined) {
    return { ok: false, cause: "unknown_token", message: `No connection has the id ${JSON.stringify(id.slice(0, 100))}; nothing was changed.` };
  }
  const what = [change.name !== undefined ? `name ${change.name.trim()}` : "", d !== undefined ? `valid ${d} days from now` : "",
    scopeNote(change.limits).replace(/^, /, "")].filter(Boolean).join(", ");
  const kind = old.personal ? "personal token" : `connection of ${clientLabel(old)},`;
  let g: ReturnType<OAuthStore["editPersonal"]> | undefined;
  let failure: string | undefined;
  try { g = old.personal ? store.editPersonal(id, change) : store.setLimits(id, change.limits ?? null); } catch (e) { failure = errorText(e); }
  const note = g ? `changed ${kind} ${id}: ${what}, ${o.where}` : `changing ${kind} ${id} ${o.where} failed: ${failure}`;
  try {
    await o.audit.write({ session: o.session, tool: "oauth_token_edit", effect: "admin", result: g ? { ok: true } : { ok: false, error: failure! }, note });
  } catch (e) {
    o.log.error(`audit write for oauth_token_edit failed: ${errorText(e)}`);
  }
  if (!g) {
    o.log.error(note);
    return { ok: false, cause: "not_saved", message: `The change could not be saved (${failure}).` };
  }
  o.log.info(note);
  return { ok: true, id, client: clientLabel(g), ...(g.expires === undefined ? {} : { expires: g.expires }) };
}
