// The PC side of external MCP servers through the hub (design 7 section 7): the catalog this PC sends the hub (servers
// and tools, never how they are started or their keys), and the `mcp.call` job that runs one of its tools here.
import { BRAND } from "../brand.js";
import type { Core } from "../core/index.js";
import { type Cause, type Effect, type Envelope, SonbalError, type SessionInfo } from "../core/types.js";
import { runMcpTool } from "../mcp-ext/call.js";
import { mcpEffect, mcpToolName, toolMatches } from "../mcp-ext/module.js";
import type { ServerState } from "../mcp-ext/servers.js";
import type { JobHandler } from "./handlers.js";

/** The job a hub sends to run a tool of this PC's MCP server, and the capability a PC with such servers lists. */
export const MCP_CALL = "mcp.call";
/** The largest catalog the hub takes (the PC trims to fit). */
export const MCP_CATALOG_MAX_BYTES = 4 * 1024 * 1024;
const TRIMMED_DESCRIPTION = 200;

export interface HubCatalogTool { name: string; tool: string; description: string; inputSchema: object; effect: Effect; listed: boolean }
export interface HubCatalogServer { id: string; title?: string; remote: boolean; state: ServerState["status"]; tools: HubCatalogTool[]; timeout_s?: number }
export interface HubCatalog { servers: HubCatalogServer[] }

/** True when this PC has an MCP server the hub may use (remote is not false). */
export function hasRemoteMcp(core: Pick<Core, "registry">): boolean {
  // remote: false servers count too: this PC's own Claude, relayed through the hub, uses them.
  return core.registry.list().some((c) => c.def.kind === "mcp");
}

/**
 * What this PC tells the hub: each server's id, title, state and tools (exposed name, server name, description, input
 * schema, effect, listed). A server with remote: false is listed without tools, so the hub can say why. Over
 * MCP_CATALOG_MAX_BYTES descriptions are cut, then whole servers are left out (`dropped`).
 */
export function hubCatalog(core: Pick<Core, "registry" | "mcp" | "mcpCatalog">, maxBytes = MCP_CATALOG_MAX_BYTES): { catalog: HubCatalog; dropped: string[] } {
  const servers: HubCatalogServer[] = core.registry.list().filter((c) => c.def.kind === "mcp").map(({ def }) => {
    const remote = def.remote !== false;

    const tools = (core.mcpCatalog.get(def.id)?.tools ?? []).filter((t) => !toolMatches(def.exclude, t.name)).map((t) => ({
      name: mcpToolName(def.id, t.name), tool: t.name, description: t.description, inputSchema: t.inputSchema,
      effect: mcpEffect(def, t), listed: toolMatches(def.list, t.name),
    }));
    return { id: def.id, title: def.title, remote, state: core.mcp.state(def.id).status, tools, ...(def.timeout_s !== undefined ? { timeout_s: def.timeout_s } : {}) };
  });
  const size = (c: HubCatalog): number => Buffer.byteLength(JSON.stringify(c));
  let catalog: HubCatalog = { servers };
  if (size(catalog) <= maxBytes) return { catalog, dropped: [] };
  catalog = { servers: servers.map((s) => ({ ...s, tools: s.tools.map((t) => ({ ...t, description: t.description.slice(0, TRIMMED_DESCRIPTION) })) })) };
  const dropped: string[] = [];
  // Largest servers go first, so the most servers stay.
  const bySize = [...catalog.servers].sort((a, b) => size({ servers: [b] }) - size({ servers: [a] }));
  while (size(catalog) > maxBytes && bySize.length > 0) {
    const big = bySize.shift()!;
    dropped.push(big.id);
    catalog = { servers: catalog.servers.filter((s) => s.id !== big.id) };
  }
  return { catalog, dropped };
}

const maskDeep = (v: unknown, redact: (s: string) => string): unknown =>
  typeof v === "string" ? redact(v) : Array.isArray(v) ? v.map((x) => maskDeep(x, redact))
    : v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskDeep(x, redact)])) : v;

interface McpCallArgs { connector: string; tool: string; args: Record<string, unknown>; timeout_s?: number; approval_id?: string; session?: { client?: string; id?: string; app?: string; age_ms?: number }; /** The call came from a session relayed from this PC (its remote: false servers are allowed). */ own_session?: boolean }

function argsOf(raw: unknown): McpCallArgs {
  const a = raw as Partial<McpCallArgs> | null;
  if (a === null || typeof a !== "object" || typeof a.connector !== "string" || typeof a.tool !== "string" || (a.args !== undefined && (typeof a.args !== "object" || a.args === null || Array.isArray(a.args)))) {
    throw new SonbalError("bad_request", "mcp.call needs connector, tool and args (an object)");
  }
  return { ...a, args: a.args ?? {} } as McpCallArgs;
}

/** `mcp.call`: runs a tool of this PC's server for the hub and answers its envelope (the hub records it too). */
export function createMcpJobHandlers(core: Core): { "mcp.call": JobHandler } {
  return {
    async [MCP_CALL](raw): Promise<Envelope> {
      const a = argsOf(raw);
      const def = core.registry.get(a.connector)?.def;
      if (def?.kind !== "mcp") throw new SonbalError("bad_request", `this PC has no MCP server ${a.connector}`);
      if (def.remote === false && a.own_session !== true) {
        throw new SonbalError("blocked_by_policy", "this server is turned off for use through the hub (remote: false in its definition on the PC)", {
          next_steps: [`use it from a ${BRAND.product} session on that PC, or set remote: true there`],
        });
      }
      const entry = core.mcpCatalog.get(def.id)?.tools.find((t) => t.name === a.tool);
      if (!entry || toolMatches(def.exclude, a.tool)) throw new SonbalError("bad_request", `${def.id} on this PC has no tool ${a.tool}`);
      const effect = mcpEffect(def, entry);
      if (effect === "trade" && (typeof a.approval_id !== "string" || a.approval_id === "")) {
        throw new SonbalError("blocked_by_policy", "a trade through the hub needs the hub's approval; nothing was sent");
      }
      const session: SessionInfo = { id: `hub-mcp-${a.connector}`, client: a.session?.client ?? "hub", route: "attached", capabilities: {} };
      const started = core.clock.now();
      const env = await runMcpTool(core, def, entry, a.args, { session, ...(typeof a.session?.id === "string" ? { turnOf: `hub:${a.session.id}` } : {}), ...(typeof a.session?.app === "string" && typeof a.session.age_ms === "number" ? { turnApp: { app: `hub:${a.session.app}`, since: core.clock.now() - a.session.age_ms } } : {}), ...(effect === "trade" ? { approvedBy: a.approval_id! } : {}) });
      const rec = await core.audit.write({
        session: { client: session.client, id: session.id, route: "attached" }, tool: mcpToolName(def.id, entry.name), connector: def.id, effect,
        result: { ok: env.ok === true, ...(typeof env.cause === "string" ? { cause: env.cause as Cause } : {}), elapsed_ms: Math.max(0, core.clock.now() - started) },
        note: `run for the hub${effect === "trade" ? ` (approved on the hub: ${a.approval_id})` : ""}`,
      }).catch(() => undefined);
      // Masked here: the hub never had this PC's keys and cannot mask them.
      return { ...(maskDeep(env, (s) => core.redactor.redact(s)) as Envelope), ...(rec !== undefined ? { pc_audit_id: rec } : {}) };
    },
  };
}
