// One line per external MCP server (status, sonbal mcp list): its process state, tools, listed tools, last error.
import { toolMatches } from "./module.js";
import type { Core } from "../core/index.js";

export interface McpSummary { id: string; state: string; tools: number; listed: number; error?: string; waits_confirmation?: true; hub?: string }

/** An attached PC: the servers its last catalog push left out because the catalog was too large. */
export const notSentToHub: { ids: string[] } = { ids: [] };

export function mcpSummary(core: Core): McpSummary[] {
  return core.registry.list().filter((c) => c.def.kind === "mcp").map((c) => {
    const id = c.def.id, st = core.mcp.state(id), entry = core.mcpCatalog.get(id);
    const tools = entry?.tools.filter((t) => !toolMatches(c.def.exclude, t.name)) ?? [];
    const listed = tools.filter((t) => toolMatches(c.def.list, t.name)).length;
    const error = entry?.error ?? st.last_error;
    return {
      id, state: st.status, tools: tools.length, listed,
      ...(error !== undefined ? { error } : {}), ...(core.mcpCatalog.needsConfirm(id) ? { waits_confirmation: true as const } : {}),
      ...(notSentToHub.ids.includes(id) ? { hub: "not sent to the hub (catalog too large)" } : {}),
    };
  }).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
