// audit_query: reads the audit log (newest first). Values are already masked there.
import type { Core } from "../../core/index.js";
import { FILTER_REMOVED, type AuditRecord } from "../../core/audit.js";
import { withMain, type ToolSpec } from "../toolset.js";
import { issueReport } from "../../core/issues.js";
import { timeOrSpan } from "../../core/time.js";
import { meetsWhere } from "../../core/envelope.js";
import { fail } from "./common.js";
import { withoutRules } from "../../filter/lock.js";

/** The record without the sentences the user's context filter took out (only how many there were) or asked about. */
function withoutRemoved(rec: AuditRecord): AuditRecord {
  // What the filter asked its model holds the page's sentences and the user's rules.
  if (rec.tool === "filter" && rec.body !== undefined) { const { body: _body, ...rest } = rec; return rest; }
  const got = rec.body?.received;
  if (typeof got !== "object" || got === null || !Object.hasOwn(got, FILTER_REMOVED)) return rec;
  const list = (got as Record<string, unknown>)[FILTER_REMOVED];
  return { ...rec, body: { ...rec.body, received: { ...got, [FILTER_REMOVED]: `${Array.isArray(list) ? list.length : "some"} removed (shown to the user on the admin page only)` } } };
}

/** The parts of a record a condition can name. */
const PARTS = new Set(["ts", "id", "session", "tool", "connector", "via", "effect", "args", "request", "result", "body", "body_ref", "note", "call_id", "sequence_id", "same_as", "late", "approval", "origin", "pc_id", "pc_ts", "feedback", "order_by", "group_by", "changes"]);

export function auditQueryTool(core: Core): ToolSpec {
  return {
    name: "audit_query",
    description: "Look up what was called before: newest first, filtered by time, tool, connector, effect or text. "
      + "A write's full response is kept here: pass its audit_id as id. Page long results with offset. where searches the whole period: {ok: false} is what failed, {elapsed_ms: \">10000\"} what was slow, {client: \"~claude\"} who called. "
      + "report: \"issues\" groups failures by who has to act (Sonbal, usage, setup, provider), slow and repeated calls and open feedback instead (since defaults to 7 days ago).",
    input: {
      id: { type: "string", description: "One record by its audit_id, with its full stored request and response body (also a long one)." },
      since: { type: "string", description: "Date/time (ISO 8601, any offset) or a span back from now (30m, 2h, 7d); only records at or after it." },
      until: { type: "string", description: "The same forms; only records at or before it." },
      connector: { type: "string", description: "Connector id." },
      tool: { type: "string", description: "Tool name, e.g. read_url." },
      effect: { type: "string", enum: ["read", "write", "trade", "admin"], description: "Kind of call." },
      text: { type: "string", description: "Words to look for in the record (case-insensitive)." },
      limit: { type: "integer", description: "Maximum number of records (default 50, at least 1)." },
      report: { type: "string", enum: ["issues"], description: "issues: a grouped problem report for the period instead of records." },
    },
    readOnly: true,
    view: true,
    columns: {
      ok: "result.ok", error: "result.error", cause: "result.cause", elapsed_ms: "result.elapsed_ms", http_status: "result.http_status", cached: "result.cached", bytes: "result.bytes",
      client: "session.client", route: "session.route", session_id: "session.id", url: "request.url", method: "request.method", params: "request.params",
    },
    auditArgs: ["id", "since", "until", "connector", "tool", "effect", "text", "limit", "report"],
    async handler(a, t) {
      const shown = (rec: AuditRecord): AuditRecord => (core.config.get().filters.locked ? withoutRules(withoutRemoved(rec)) : withoutRemoved(rec));
      if (typeof a.id === "string") {
        const rec = await core.audit.get(a.id);
        return rec ? { ok: true, data: shown(rec) } : fail(`No audit record "${a.id}" (it may be older than the retention period).`, "bad_request");
      }
      const when: Record<string, string> = {};
      for (const k of ["since", "until"] as const) {
        const v = a[k];
        if (typeof v !== "string") continue;
        const at = timeOrSpan(v, core.clock.now());
        if (at === undefined) return fail(`"${k}" is not a date/time: "${v}". Use ISO 8601, e.g. 2026-11-18T09:00:00+09:00, or a span back from now: 30m, 2h, 7d.`, "bad_request");
        when[k] = new Date(at).toISOString();
      }
      if (a.report === "issues") {
        const since = when.since ?? new Date(core.clock.now() - 7 * 86_400_000).toISOString();
        const until = when.until ?? new Date(core.clock.now()).toISOString();
        const rows = await core.audit.query({ since, until, limit: Number.MAX_SAFE_INTEGER, ...(typeof a.connector === "string" ? { connector: a.connector } : {}) });
        return { ok: true, data: issueReport(rows, since, until) };
      }
      const q = {
        ...when,
        ...(typeof a.connector === "string" ? { connector: a.connector } : {}),
        ...(typeof a.tool === "string" ? { tool: a.tool } : {}),
        ...(typeof a.effect === "string" ? { effect: a.effect } : {}),
        ...(typeof a.text === "string" ? { text: a.text, ...(core.config.get().filters.cover.search ? { seen: shown } : {}) } : {}),
      };
      // where is looked for in the whole period: applied to the newest records only, "none in 30 days" would be untrue.
      const where = t.view?.where;
      const limit = typeof a.limit === "number" ? Math.max(1, Math.floor(a.limit)) : 50;
      const found = await core.audit.query({ ...q, limit: limit + 1, ...(where ? { keep: (rec: AuditRecord) => meetsWhere(shown(rec), where) } : {}) });
      const strange = found.length > 0 || where === undefined ? [] : Object.keys(where).filter((k) => !PARTS.has(k.split(".")[0]!));
      const hints = strange.length > 0 ? { hints: [`A record has no part called ${strange.map((k) => `"${k}"`).join(", ")}, so nothing could fit. The parts: ts, tool, connector, effect, ok, error, cause, elapsed_ms, client, route, url, args, note.`] } : {};
      const note = found.length > limit ? { note: `the newest ${limit} records that fit are here and there are older ones: a higher limit gives more` } : {};
      // The records are the list to page and filter, also when they are few and one holds a longer list.
      return withMain({ ok: true, data: found.slice(0, limit).map(shown), ...note, ...hints }, []);
    },
  };
}
