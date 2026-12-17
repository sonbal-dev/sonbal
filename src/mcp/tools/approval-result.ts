// approval_result: reads how a trade approval ended. It only reads: it never approves, rejects or changes anything;
// the user decides in the chat or in the admin page.
import { BRAND } from "../../brand.js";
import { RESTART_PENDING_NOTE, type Approval } from "../../core/approvals.js";
import type { Core } from "../../core/index.js";
import { stamp } from "../../core/time.js";
import type { ToolSpec } from "../toolset.js";
import { fail } from "./common.js";

export function approvalResultTool(core: Core): ToolSpec {
  return {
    name: "approval_result",
    description: "How a trade approval ended (pass the approval id of a needs_approval answer): status pending, approved, rejected, expired, "
      + "executed or failed, who decided, and the sent request's answer. Read-only: it cannot approve or reject anything, "
      + "only the user can. Never send a trade again to find out what happened.",
    input: { id: { type: "string", required: true, description: "The approval id from the needs_approval answer." } },
    readOnly: true,
    view: true,
    auditArgs: ["id"],
    async handler(a) {
      const id = String(a.id ?? "");
      const ap = core.approvals.get(id);
      if (!ap) {
        return fail(`No approval "${id}".`, "bad_request", {
          next_steps: [`audit_query {"effect": "trade"} lists recent trades; approvals before this daemon started may only be there.`],
        });
      }
      const tz = core.config.get().timezone;
      const data: Record<string, unknown> = {
        id: ap.id, status: ap.status, summary: ap.description.summary, kind: ap.description.kind,
        ...(ap.description.amount ? { amount: ap.description.amount } : {}),
        created: stamp(ap.created, tz), expires: stamp(ap.expires, tz),
        ...(ap.decided ? { decided: { by: ap.decided.by, at: stamp(ap.decided.at, tz), decision: ap.decided.decision } } : {}),
        ...(ap.note ? { note: ap.note } : {}),
        ...(ap.result ? { result: ap.result } : {}),
      };
      const steps = nextSteps(ap);
      if (steps.length > 0) data.next_steps = steps;
      return { ok: true, data };
    },
  };
}

function nextSteps(ap: Approval): string[] {
  const steps: string[] = [];
  switch (ap.status) {
    case "pending":
      steps.push(`Waiting for the user. If the approvals page is not open, tell them to run \`${BRAND.cli} open\`. Ask again with approval_result("${ap.id}"); do not send the trade again.`);
      break;
    case "approved":
      steps.push(`Approved and being sent now. Ask again with approval_result("${ap.id}") in a moment; do not send the trade again.`);
      break;
    case "rejected":
      steps.push("The user rejected it; nothing was sent. Do not send it again unless the user asks.");
      break;
    case "expired":
      steps.push(ap.note === RESTART_PENDING_NOTE
        ? "The daemon restarted while it waited, so it ended; nothing was sent. Sending the trade again asks for a new approval."
        : "It expired before a decision; nothing was sent. Sending the trade again asks for a new approval.");
      break;
    default:
  }
  const r = ap.result;
  // After a daemon restart only a summary of the answer is kept here; the full answer is in the audit log.
  if (r && typeof r.audit_id === "string" && typeof r.retrieved_at !== "string") {
    steps.push(`Read the full answer with audit_query {"id": "${r.audit_id}"}.`);
  }
  return steps;
}
