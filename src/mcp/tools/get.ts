// get: a read request to a connector's API through the pipeline (a POST only when it classifies as a read).
import type { Core } from "../../core/index.js";
import type { ToolSpec } from "../toolset.js";
import { ACCOUNT_FIELD, callOption, FROM_FIELD, fromSession, requestOf } from "./common.js";

export function getTool(core: Core): ToolSpec {
  return {
    name: "get",
    description: "Read from a connector's API with the user's keys. Path may carry a query string; params are added to it. "
      + "Only requests that count as reads run here; anything else fails and needs send. "
      + "all needs a connector that declares paginate (describe shows it).",
    input: {
      connector: { type: "string", required: true, description: "Connector id." },
      path: { type: "string", required: true, description: "The part of the API's address after the host, e.g. /fred/series/observations. describe(connector) lists the paths." },
      params: { type: "object", description: "Query parameters." },
      body: { type: ["object", "array", "string", "number", "boolean"], description: "Request body, for read requests that use POST." },
      headers: { type: "object", description: "Extra headers, only those the connector allows." },
      account: ACCOUNT_FIELD,
      method: { type: "string", description: "GET (default). POST only for requests that are reads (queries)." },
      from: FROM_FIELD,
      fresh: { type: "boolean", description: "true: ask the provider again now, not the answer kept from a moment ago." },
    },
    readOnly: true,
    view: true,
    pages: true,
    auditArgs: ["connector", "path", "method", "account", "from", "fresh"],
    handler: (a, t) => {
      const req = { ...requestOf(a, typeof a.method === "string" ? a.method : "GET"), ...(a.fresh === true ? { cacheTtl: 0 } : {}) };
      const o = { tool: "get", session: t.session.info, mode: "get" as const, resent: t.resent, ...(t.via !== undefined ? { via: t.via } : {}), ...fromSession(core, a), ...callOption(t) };
      // all: true follows the connector's declared paging, one pipeline call per page.
      return t.pages ? core.pipeline.callAll(req, { ...o, pages: t.pages }) : core.pipeline.call(req, o);
    },
  };
}
