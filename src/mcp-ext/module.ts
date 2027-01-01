// The connector module of a kind: mcp connector: one tool per tool in the server's cached list (design 7 section 5.3),
// named <id>_<tool> (made safe and at most 64 characters), minus the definition's exclude. The tools take the server's
// own JSON Schema (the toolset validates against it); `list` decides which appear in the client's tool list.
import { createHash } from "node:crypto";
import type { ConnectorModule } from "../connectors/api.js";
import type { ConnectorDef } from "../connectors/schema.js";
import { wildcard } from "../core/effects.js";
import type { Core } from "../core/index.js";
import { type Effect, SonbalError } from "../core/types.js";
import type { CatalogEntry, CatalogTool } from "./catalog.js";
import { pressNextTools, THEN, THEN_NOTE, THEN_SCHEMA } from "./press-next.js";
import { carriesScreen, SCREEN_AFTER_NOTE } from "./screen-after.js";

export const MCP_NAME_MAX = 64;

/**
 * `<id>_<tool>` (a tool whose own name starts with `<id>_` keeps it: android_tap, not android_android_tap) with characters
 * outside [A-Za-z0-9_-] as "_"; past 64 characters: 55 characters, "_", 8 hex of its sha256.
 */
export function mcpToolName(id: string, tool: string): string {
  const name = (tool.startsWith(`${id}_`) && tool.length > id.length + 1 ? tool : `${id}_${tool}`).replace(/[^A-Za-z0-9_-]/g, "_");
  if (name.length <= MCP_NAME_MAX) return name;
  return `${name.slice(0, 55)}_${createHash("sha256").update(`${id}_${tool}`).digest("hex").slice(0, 8)}`;
}

/** The first effects rule whose match.tool fits the tool; else read when the server marks it readOnlyHint, else write. */
export function mcpEffect(def: ConnectorDef, t: Pick<CatalogTool, "name" | "annotations">): Effect {
  for (const rule of def.effects ?? []) {
    if (rule.match.tool !== undefined && wildcard(rule.match.tool).test(t.name)) return rule.effect;
  }
  return t.annotations?.readOnlyHint === true ? "read" : "write";
}

/** What the toolset needs to treat a module tool as an external MCP tool. */
export interface McpToolInfo { connector: string; tool: string; schema: object; listed: boolean }

/** The module of `def`; `core()` is read when its tools are, so it can be made before the core exists. */
export function mcpModule(def: ConnectorDef, core: () => Core | undefined): ConnectorModule {
  // The registry and the toolset read `tools` once per tool, so the list is kept until the catalog has a new entry (a
  // fetch replaces the entry, it never edits one). Building it on every read stalled a hub for minutes (2026-12-22).
  let builtFrom: CatalogEntry | undefined;
  let built: NonNullable<ConnectorModule["tools"]> = {};
  return {
    get tools() {
      const c = core();
      const entry = c?.mcpCatalog?.get(def.id);
      if (entry !== undefined && entry === builtFrom) return built;
      const out: NonNullable<ConnectorModule["tools"]> = {};
      for (const t of entry?.tools ?? []) {
        if (toolMatches(def.exclude, t.name)) continue;
        const short = mcpToolName(def.id, t.name).slice(def.id.length + 1);
        if (Object.hasOwn(out, short)) continue;   // a server with both "x" and "<id>_x": the first keeps the name
        const goesOn = pressNextTools(def, entry?.tools ?? [], t.name) !== undefined && !Object.hasOwn((t.inputSchema as { properties?: object }).properties ?? {}, THEN);
        const info: McpToolInfo = { connector: def.id, tool: t.name, schema: goesOn ? withThen(t.inputSchema) : t.inputSchema, listed: toolMatches(def.list, t.name) };
        out[short] = {
          description: carriesScreen(def, t.name) ? `${t.description.trimEnd()}\n${goesOn ? `${THEN_NOTE} ` : ""}${SCREEN_AFTER_NOTE}` : t.description, effect: mcpEffect(def, t), mcp: info,
          // The toolset runs it (runMcpTool with the call's session, progress and signal); code reaches it with ctx.use.
          handler: async () => { throw new SonbalError("plugin_error", `${def.id}_${short} runs through the toolset: call use("${def.id}_${short}", args)`); },
        };
      }
      builtFrom = entry;
      built = out;
      return out;
    },
  };
}

// A server that names no inputs stays free in them: `then` alone would read as the only one, and every other be refused.
const withThen = (schema: object): object => ({ ...schema, ...(Object.keys((schema as { properties?: object }).properties ?? {}).length === 0 ? { additionalProperties: true } : {}), properties: { ...(schema as { properties?: object }).properties, [THEN]: THEN_SCHEMA } });

/** Whether a tool name matches a list or exclude entry (* matches any characters, as in effects). */
export function toolMatches(patterns: readonly string[] | undefined, tool: string): boolean {
  return (patterns ?? []).some((p) => wildcard(p).test(tool));
}
