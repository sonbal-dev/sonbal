// Running one external MCP tool (design 7 section 6): the confirm gate, a trade's approval, the call with its time
// limit and progress, and the answer as an envelope. A read past its time answers unreachable; a write or trade past
// its time answers outcome_unknown, since the server may have done it.
import { BRAND } from "../brand.js";
import type { ConnectorDef } from "../connectors/schema.js";
import type { Core } from "../core/index.js";
import type { ProgressUpdate } from "../core/pipeline.js";
import { type Envelope, SonbalError, type SessionInfo } from "../core/types.js";
import type { CatalogTool } from "./catalog.js";
import { WAITING_CONFIRM } from "./catalog.js";
import { mcpEffect } from "./module.js";
import { toEnvelope } from "./result.js";
import { McpCallTimeout } from "./servers.js";

export const DEFAULT_TIMEOUT_S = 60;

export interface McpRunContext {
  session: SessionInfo; progress?: (p: ProgressUpdate) => void; signal?: AbortSignal; resent?: boolean;
  /** Set by a PC running a hub's mcp.call: the hub's approval of this trade, so it is not asked again. */
  approvedBy?: string;
}

export async function runMcpTool(core: Core, def: ConnectorDef, t: CatalogTool, args: Record<string, unknown>, ctx: McpRunContext): Promise<Envelope> {
  try {
    return await runChecked(core, def, t, args, ctx);
  } catch (e) {
    if (e instanceof SonbalError) return { ok: false, error: core.redactor.redact(e.message), cause: e.cause, source: `mcp:${def.id}`, endpoint: t.name, ...e.extra };
    throw e;
  }
}

async function runChecked(core: Core, def: ConnectorDef, t: CatalogTool, args: Record<string, unknown>, ctx: McpRunContext): Promise<Envelope> {
  if (core.mcpCatalog.needsConfirm(def.id)) {
    throw new SonbalError("blocked_by_policy", `${def.id} is ${WAITING_CONFIRM}`, { next_steps: [`confirm ${def.id} on the ${BRAND.product} admin page (Keys page)`] });
  }
  const effect = mcpEffect(def, t);
  const timeoutMs = (def.timeout_s ?? DEFAULT_TIMEOUT_S) * 1000;
  const run = async (): Promise<Envelope> => {
    try {
      const { result, restarted } = await core.mcp.call(def.id, t.name, args, {
        timeoutMs, session: ctx.session,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        ...(ctx.progress ? { onProgress: (message: string) => ctx.progress!({ progress: 0, message }) } : {}),
      });
      return toEnvelope(result, { connector: def.id, tool: t.name, restarted, read: effect === "read" });
    } catch (e) {
      if (e instanceof McpCallTimeout && effect !== "read") {
        throw new SonbalError("outcome_unknown", `${def.id} did not answer ${t.name} within ${timeoutMs / 1000} s; it may have done it`, {
          next_steps: [`check the state before sending ${t.name} again`],
        });
      }
      throw e;
    }
  };
  if (effect === "trade" && ctx.approvedBy === undefined) return core.pipeline.approveToolTrade({ connector: def.id, tool: t.name, args, session: ctx.session, progress: ctx.progress, run });
  return run();
}
