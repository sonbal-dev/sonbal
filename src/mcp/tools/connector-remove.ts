// connector_remove: deletes a user connector (a built-in one can only be hidden through config).
import type { Core } from "../../core/index.js";
import type { ToolSpec } from "../toolset.js";
import { fail } from "./common.js";

export function connectorRemoveTool(core: Core): ToolSpec {
  return {
    name: "connector_remove",
    description: "Remove a user connector. Keys registered for it stay in the vault and are used again if it is added back.",
    input: { id: { type: "string", required: true, description: "Connector id." } },
    readOnly: false,
    auditArgs: ["id"],
    async handler(a) {
      const id = String(a.id);
      const kept = core.vault.has(id);
      const r = core.registry.remove(id);
      if (!r.ok) return fail(r.message, "bad_request");
      return {
        ok: true,
        data: { id, removed: true, message: r.message },
        ...(kept ? { note: "Keys registered for this connector stay in the vault; the user can delete them on the admin page." } : {}),
      };
    },
  };
}
