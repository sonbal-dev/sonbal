// send: any request, including writes. It takes no offset: paging a write would send it again.
import type { Core } from "../../core/index.js";
import type { ToolSpec } from "../toolset.js";
import { ACCOUNT_FIELD, callOption, FROM_FIELD, fromSession, requestOf } from "./common.js";

export function sendTool(core: Core): ToolSpec {
  return {
    name: "send",
    description: "Send a request that may change something (POST, PUT, PATCH, DELETE, or any call that is not a plain read) with the user's keys. "
      + "A write is never retried. If the answer comes back as unreachable, check the state with a read before sending again.",
    input: {
      connector: { type: "string", required: true, description: "Connector id." },
      path: { type: "string", required: true, description: "API path." },
      method: { type: "string", required: true, description: "HTTP method." },
      params: { type: "object", description: "Query parameters." },
      body: { type: ["object", "array", "string", "number", "boolean"], description: "Request body." },
      headers: { type: "object", description: "Extra headers, only those the connector allows." },
      account: ACCOUNT_FIELD,
      from: FROM_FIELD,
    },
    readOnly: false,
    view: true,
    viewOmit: ["offset"],
    auditArgs: ["connector", "path", "method", "account", "from"],
    handler: (a, t) => core.pipeline.call(
      requestOf(a, String(a.method)),
      // Run from a read-only call (ctx.use), send stays read-only: only requests that classify as reads go out.
      {
        tool: "send", session: t.session.info, mode: t.mode === "get" ? "get" : "send", resent: t.resent, ...(t.via !== undefined ? { via: t.via } : {}),
        ...(t.progress !== undefined ? { progress: t.progress } : {}), ...fromSession(core, a), ...callOption(t),
      },
    ),
  };
}
