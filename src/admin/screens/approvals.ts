// The trades that wait for the user's decision, and how trades are approved: /approvals and /settings/trades.
import type { ServerResponse } from "node:http";
import { APPROVAL_ID_PATTERN, type Approval } from "../../core/approvals.js";
import { DEFAULT_TRADE_SETTINGS, parseTradeSettings, type TradeSettings } from "../../core/trade-settings.js";
import { SonbalError, type Envelope } from "../../core/types.js";
import { approvalsPage, messagePage, text, tradeSettingsPage, type ApprovalRow, type Lang } from "../pages.js";
import { ADMIN_SESSION, HttpError, readBody, parseJson, needJson, PASS, type AdminContext, type Screen } from "../context.js";
import { errorText, isRecord } from "../../core/util.js";
import { alwaysFor } from "../../web/control/sign-in-rule.js";
import { AllowError, saveAllow } from "../allow.js";

/** Past approvals the page lists. */
const HISTORY_MAX = 50;
const ERROR_SHOWN_MAX = 300;

export function approvalsScreen(cx: AdminContext): Screen {
  const { core, o, safeJson, safeHtml, local, lockedText } = cx;

  /** What the page and GET /api/approvals show of an approval: no request, no hash, the result's outcome only. */
  function row(a: Approval): ApprovalRow {
    const d = a.description;
    const r = a.result;
    return {
      id: a.id, summary: String(d.summary), kind: String(d.kind),
      ...(Array.isArray(d.details) && d.details.length > 0 ? { details: d.details.map((x) => ({ name: String(x.name), value: String(x.value) })) } : {}),
      ...(d.amount ? { amount: { currency: d.amount.currency, value: d.amount.value, ...(d.amount.estimated ? { estimated: true } : {}) } } : {}),
      connector: a.connector, tool: a.tool, session: { client: a.session.client, route: a.session.route }, status: a.status,
      created: local(a.created), expires: local(a.expires),
      ...(a.status === "pending" ? { left_s: Math.max(0, Math.ceil((a.expires - core.clock.now()) / 1000)) } : {}),
      ...(a.decided ? { decided: { by: a.decided.by, decision: a.decided.decision, at: local(a.decided.at), ...(a.decided.note !== undefined ? { note: a.decided.note } : {}) } } : {}),
      ...(a.note !== undefined ? { note: a.note } : {}),
      ...(r ? { result: outcome(r, true) } : {}),
    };
  }

  /** A result's outcome: ok, cause and where the full answer is audited (the error text too, for the page). */
  function outcome(r: Envelope, withError: boolean): NonNullable<ApprovalRow["result"]> {
    return {
      ok: r.ok === true,
      ...(typeof r.cause === "string" ? { cause: r.cause } : {}),
      ...(withError && typeof r.error === "string" ? { error: r.error.slice(0, ERROR_SHOWN_MAX) } : {}),
      ...(typeof r.audit_id === "string" ? { audit_id: r.audit_id } : {}),
    };
  }

  function queue(): { pending: ApprovalRow[]; history: ApprovalRow[] } {
    const pending = core.approvals.pending();
    const history = core.approvals.recent(HISTORY_MAX + pending.length).filter((a) => a.status !== "pending").slice(0, HISTORY_MAX);
    // A trade asked for twice (e.g. a client that timed out and retried) shows as two waiting cards: both are marked.
    const twin = (a: Approval, b: Approval): boolean => a.id !== b.id && a.connector === b.connector
      && (a.description.summary === b.description.summary || a.hash === b.hash);
    const rows = pending.map((a) => ({ ...row(a), ...(pending.some((b) => twin(a, b)) ? { possible_duplicate: true as const } : {}) }));
    return { pending: rows, history: history.map(row) };
  }

  /** POST /api/approvals/<id>: the one way a person decides a trade outside the chat. */
  async function decide(id: string, body: string): Promise<{ id: string; status: string; result?: NonNullable<ApprovalRow["result"]> }> {
    const parsed = parseJson(body);
    // "always" goes with a sign-in question only: its site is signed in to without asking from then on.
    const always = isRecord(parsed) && parsed.always === true && parsed.decision === "approve";
    const decision = isRecord(parsed) && Object.keys(parsed).length === (always ? 2 : 1) ? parsed.decision : undefined;
    if (decision !== "approve" && decision !== "reject") {
      throw new HttpError(400, `The body must be {"decision": "approve"} or {"decision": "reject"}; nothing was decided.`);
    }
    const before = core.approvals.get(id);
    if (!before) throw new HttpError(404, `Unknown approval "${id}"; nothing was decided.`);
    if (always) {
      const site = before.tool === "browser_login" ? before.description.details?.find((d) => d.name === "site")?.value : undefined;
      if (site === undefined || before.status !== "pending") throw new HttpError(409, "Only a waiting sign-in question can be answered with always; nothing was decided.", { status: before.status });
      try { saveAllow(core, o.server !== undefined, { set: alwaysFor(core, String(site)) }, o.attached?.()?.hub); } catch (e) {
        if (e instanceof AllowError) throw new HttpError(e.status, `${e.message} Nothing was decided.`);
        throw e;
      }
    }
    let after: Approval | undefined;
    let refused: SonbalError | undefined;
    let broke: unknown;
    try {
      after = await core.approvals.decide(id, decision, "admin", "decided in the admin page");
    } catch (e) {
      if (!(e instanceof SonbalError) || e.cause !== "bad_request") { broke = e; throw e; }
      refused = e;
    } finally {
      const now = after ?? core.approvals.get(id);
      const failed = refused !== undefined || after === undefined;
      const why = refused ? refused.message : broke !== undefined ? errorText(broke) : "the decision did not complete";
      try {
        // A decision that was refused or broke records no method or decision: only an accepted one does.
        await core.audit.write({
          session: ADMIN_SESSION, tool: "admin_approvals", connector: before.connector, effect: "admin",
          result: failed ? { ok: false, ...(refused ? { cause: "bad_request" as const } : {}), error: why } : { ok: true },
          note: failed ? `${decision} ${id}${always ? " (always for this site)" : ""} ${refused ? "refused" : "failed"}: ${why}` : `${decision} ${id}${always ? " (always for this site)" : ""}: ${now?.status ?? "unknown"}`,
          approval: failed
            ? { id, ...(now ? { status: now.status } : {}) }
            : { id, method: "admin", decision, ...(now ? { status: now.status } : {}), ...(now?.decided ? { decided_at: new Date(now.decided.at).toISOString() } : {}) },
        });
      } catch (e) {
        core.log.error(`audit write for an admin approval decision failed: ${errorText(e)}`);
      }
    }
    if (refused) throw new HttpError(409, refused.message, { status: core.approvals.get(id)?.status });
    const a = after!;
    return { id: a.id, status: a.status, ...(a.result ? { result: outcome(a.result, false) } : {}) };
  }

  /** POST /api/settings/trades: validated as a whole; nothing is saved when any field is wrong. */
  async function saveTradeSettings(body: string, lang: Lang): Promise<{ ok: true; settings: TradeSettings }> {
    let parsed = parseJson(body);
    // A stale page (opened before chat_approval existed) sends no such field: the stored value stays, it is never loosened.
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && !("chat_approval" in parsed)) {
      let current: TradeSettings["chat_approval"] | undefined;
      try { current = core.tradeSettings.get().chat_approval; } catch { current = undefined; }
      if (current !== undefined) parsed = { ...parsed, chat_approval: current };
    }
    let clean: TradeSettings;
    try { clean = parseTradeSettings(parsed); } catch (e) {
      if (e instanceof SonbalError) throw new HttpError(400, e.message);
      throw e;
    }
    let failure: string | undefined;
    try {
      await core.tradeSettings.set(clean);
    } catch (e) {
      failure = errorText(e);
      if (e instanceof SonbalError && e.cause === "vault_locked") throw new HttpError(503, lockedText(lang));
      throw e;
    } finally {
      // The values are settings, not keys, so the record carries them as they were saved.
      try {
        await core.audit.write({
          session: ADMIN_SESSION, tool: "admin_trade_settings", effect: "admin",
          result: failure ? { ok: false, error: failure } : { ok: true },
          note: `trade approval settings ${failure ? `not saved (${failure})` : "saved"}: ${JSON.stringify(clean)}`,
        });
      } catch (e) {
        core.log.error(`audit write for admin trade settings failed: ${errorText(e)}`);
      }
    }
    core.log.info(`trade approval settings saved in the admin page: approval ${clean.approval}`);
    return { ok: true, settings: clean };
  }

  /** GET /settings/trades: the stored values, or the defaults with a warning when the stored ones are unreadable. */
  function settingsPage(res: ServerResponse, lang: Lang, full: boolean): void {
    const t = text(lang);
    let s: TradeSettings;
    let warning: string | undefined;
    try {
      s = core.tradeSettings.get();
    } catch (e) {
      if (e instanceof SonbalError && e.cause === "vault_locked") return safeHtml(res, 503, (n) => messagePage(lang, t.tradeSettings, n, lockedText(lang)));
      if (!(e instanceof SonbalError)) throw e;
      s = structuredClone(DEFAULT_TRADE_SETTINGS);
      warning = t.unreadable;
    }
    return safeHtml(res, 200, (n) => tradeSettingsPage(lang, s, n, { warning, pending: core.approvals.pending().length, full, hub: o.server !== undefined }));
  }

  return (v) => {
    const { req, res, path, method, lang, full, needFull } = v;

    if (method === "GET" && path === "/approvals") return safeHtml(res, 200, (n) => approvalsPage(lang, queue(), n, full, o.server !== undefined));

    if (method === "GET" && path === "/api/approvals") {
      const q = queue();
      return safeJson(res, 200, { pending: q.pending, recent: q.history });
    }

    if (method === "POST" && path.startsWith("/api/approvals/")) {
      needFull();
      needJson(req);
      // While the daemon stops, a decision would start a send the drain may cut off: none is taken.
      if (o.stopping?.() === true) throw new HttpError(409, text(lang).stoppingNow);
      let id: string;
      try { id = decodeURIComponent(path.slice("/api/approvals/".length)); } catch { id = ""; }
      if (!APPROVAL_ID_PATTERN.test(id)) throw new HttpError(404, "Unknown approval; nothing was decided.");
      return readBody(req).then((b) => decide(id, b)).then((r) => safeJson(res, 200, r));
    }

    if (method === "GET" && path === "/settings/trades") return settingsPage(res, lang, full);

    if (method === "POST" && path === "/api/settings/trades") {
      needFull();
      needJson(req);
      return readBody(req).then((b) => saveTradeSettings(b, lang)).then((r) => safeJson(res, 200, r));
    }

    return PASS;
  };
}
