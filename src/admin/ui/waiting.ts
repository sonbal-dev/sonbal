// What waits for the user's yes besides trades and sign-ins: a plugin or an MCP server to confirm, a key's first use
// somewhere new, a browser extension to accept. To do lists them; the menu counts them.
import type { Core } from "../../core/index.js";
import { GRANT_NS } from "../../core/secrets.js";

export const waitingGrants = (core: Core): Array<{ key: string; id: string; connector: string; origin: string }> =>
  core.vault.state === "locked" ? [] : core.vault.kvEntries(GRANT_NS).filter(([, v]) => v === "waiting").map(([key]) => {
    const [id = "", connector = "", origin = ""] = key.split("|");
    return { key, id, connector, origin };
  });

/** How many things wait for the user now; a new version counts until they saw it on To do. */
export function waiting(core: Core): number {
  const plugins = core.config.get().policy.extensions === "confirm" ? core.plugins.store.scan().plugins.filter((p) => p.confirmed_at === undefined).length : 0;
  const servers = core.registry.list().filter((c) => c.def.kind === "mcp" && core.mcpCatalog.needsConfirm(c.def.id)).length;
  return core.approvals.pending().length + waitingGrants(core).length + plugins + servers + core.extension.pending().length + (core.updates?.waiting()?.seen === false ? 1 : 0);
}
