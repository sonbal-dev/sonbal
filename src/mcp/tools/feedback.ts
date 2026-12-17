// feedback: an agent records a problem it met while using Sonbal, for the issues report (audit_query report: "issues").
import { auditSession, FEEDBACK_KINDS, type FeedbackKind } from "../../core/audit.js";
import type { Core } from "../../core/index.js";
import type { ToolSpec } from "../toolset.js";
import { fail } from "./common.js";

const MAX_TEXT = 2000;

export function feedbackTool(core: Core): ToolSpec {
  return {
    name: "feedback",
    description: "Record a problem with Sonbal for its maintainers: a wrong or confusing answer, a missing feature, a slow call, "
      + "a workaround you needed, or something the user calls a problem. One short line; it stays in the local audit log.",
    input: {
      text: { type: "string", required: true, description: "What happened and what you expected, in one or two sentences." },
      kind: { type: "string", enum: [...FEEDBACK_KINDS], description: "Default other." },
      tool: { type: "string", description: "The Sonbal tool it is about." },
      connector: { type: "string", description: "The connector it is about." },
      audit_id: { type: "string", description: "The audit_id of the call it is about." },
    },
    readOnly: true,
    async handler(a, t) {
      const text = typeof a.text === "string" ? a.text.trim() : "";
      if (!text) return fail(`"text" is required: say what happened and what you expected.`, "bad_request");
      const kind: FeedbackKind = typeof a.kind === "string" && (FEEDBACK_KINDS as readonly string[]).includes(a.kind) ? a.kind as FeedbackKind : "other";
      const id = await core.audit.write({
        session: auditSession(t.session.info),
        tool: "feedback",
        ...(typeof a.connector === "string" && a.connector ? { connector: a.connector } : {}),
        effect: "admin",
        note: core.redactor.redact(text.slice(0, MAX_TEXT)),
        feedback: {
          kind,
          ...(typeof a.tool === "string" && a.tool ? { about_tool: a.tool } : {}),
          ...(typeof a.audit_id === "string" && a.audit_id ? { about_id: a.audit_id } : {}),
        },
        result: { ok: true },
      });
      return { ok: true, data: { recorded: id, kind }, audit_id: id };
    },
  };
}
