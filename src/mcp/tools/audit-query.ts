// audit_query: reads the audit log (newest first). Values are already masked there.
import type { Core } from "../../core/index.js";
import type { ToolSpec } from "../toolset.js";
import { issueReport } from "../../core/issues.js";
import { fail } from "./common.js";

export function auditQueryTool(core: Core): ToolSpec {
  return {
    name: "audit_query",
    description: "Look up what was called before: newest first, filtered by time, connector, effect or text. "
      + "A write's full response is kept here: pass its audit_id as id. Page long results with offset. "
      + "report: \"issues\" groups failures by who has to act (Sonbal, usage, setup, provider), slow and repeated calls and open feedback instead (since defaults to 7 days ago).",
    input: {
      id: { type: "string", description: "One record by its audit_id, with its full stored request and response body (also a long one)." },
      since: { type: "string", description: "Date/time (ISO 8601, any offset); only records at or after it." },
      until: { type: "string", description: "Date/time (ISO 8601, any offset); only records at or before it." },
      connector: { type: "string", description: "Connector id." },
      effect: { type: "string", enum: ["read", "write", "trade", "admin"], description: "Kind of call." },
      text: { type: "string", description: "Words to look for in the record (case-insensitive)." },
      limit: { type: "integer", description: "Maximum number of records (default 50, at least 1)." },
      report: { type: "string", enum: ["issues"], description: "issues: a grouped problem report for the period instead of records." },
    },
    readOnly: true,
    view: true,
    auditArgs: ["id", "since", "until", "connector", "effect", "text", "limit", "report"],
    async handler(a) {
      if (typeof a.id === "string") {
        const rec = await core.audit.get(a.id);
        return rec ? { ok: true, data: rec } : fail(`No audit record "${a.id}" (it may be older than the retention period).`, "bad_request");
      }
      const when: Record<string, string> = {};
      for (const k of ["since", "until"] as const) {
        const v = a[k];
        if (typeof v !== "string") continue;
        const d = new Date(v);
        if (Number.isNaN(d.getTime())) return fail(`"${k}" is not a date/time: "${v}". Use ISO 8601, e.g. 2026-11-18T09:00:00+09:00.`, "bad_request");
        when[k] = d.toISOString();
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
        ...(typeof a.effect === "string" ? { effect: a.effect } : {}),
        ...(typeof a.text === "string" ? { text: a.text } : {}),
        ...(typeof a.limit === "number" ? { limit: Math.max(1, Math.floor(a.limit)) } : {}),
      };
      return { ok: true, data: await core.audit.query(q) };
    },
  };
}
