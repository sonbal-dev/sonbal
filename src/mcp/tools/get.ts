// get: a read request to a connector's API through the pipeline (a POST only when it classifies as a read).
import type { Core } from "../../core/index.js";
import type { ToolSpec } from "../toolset.js";
import { ACCOUNT_FIELD, callOption, requestOf } from "./common.js";

export function getTool(core: Core): ToolSpec {
  return {
    name: "get",
    description: "Read from a connector's API with the user's keys. Path may carry a query string; params are added to it. "
      + "Only requests that count as reads run here; anything else fails and needs send. Long answers are paged: pass next_offset as offset. "
      + "all: true fetches every page of an API whose connector declares paginate (describe shows it) and merges them.",
    input: {
      connector: { type: "string", required: true, description: "Connector id." },
      path: { type: "string", required: true, description: "API path, e.g. /fred/series/observations." },
      params: { type: "object", description: "Query parameters." },
      body: { type: ["object", "array", "string", "number", "boolean"], description: "Request body, for read requests that use POST." },
      headers: { type: "object", description: "Extra headers, only those the connector allows." },
      account: ACCOUNT_FIELD,
      method: { type: "string", description: "GET (default). POST only for requests that are reads (queries)." },
    },
    readOnly: true,
    view: true,
    pages: true,
    auditArgs: ["connector", "path", "method", "account"],
    handler: (a, t) => {
      const req = requestOf(a, typeof a.method === "string" ? a.method : "GET");
      const o = { tool: "get", session: t.session.info, mode: "get" as const, resent: t.resent, ...(t.via !== undefined ? { via: t.via } : {}), ...callOption(t) };
      // all: true follows the connector's declared paging, one pipeline call per page.
      return t.pages ? core.pipeline.callAll(req, { ...o, pages: t.pages }) : core.pipeline.call(req, o);
    },
  };
}
