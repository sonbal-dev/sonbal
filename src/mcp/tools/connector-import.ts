// connector_import: copies MCP servers from Claude Code, Claude Desktop or Codex settings on this computer (design 7
// section 8). Preview by default; apply writes the definitions and moves the keys into the vault.
import { hasScreen } from "../../core/screen.js";
import { homedir } from "node:os";
import { BRAND } from "../../brand.js";
import type { Core } from "../../core/index.js";
import { SonbalError } from "../../core/types.js";
import { applyImport, IMPORT_SOURCES, planImport, readSources } from "../../mcp-ext/import.js";
import type { ToolSpec } from "../toolset.js";
import { fail } from "./common.js";

const LOCAL_ROUTES = new Set(["local", "cli", "admin"]);

export function connectorImportTool(core: Core): ToolSpec {
  return {
    name: "connector_import",
    description: `Import MCP servers from Claude Code, Claude Desktop or Codex settings on this computer as ${BRAND.product} connectors (kind: mcp). `
      + "Without apply it only shows the plan (ids, which values become vault keys, conflicts); key values are never shown. With apply it writes them, "
      + "stores the keys and fetches each server's tools.",
    input: {
      from: { type: "array", items: { type: "string", enum: [...IMPORT_SOURCES] }, description: "Which clients to read (default all)." },
      only: { type: "array", items: { type: "string" }, description: "Import only these ids (as the plan names them)." },
      secret: { type: "array", items: { type: "string" }, description: "Also move these names (env, header, arg flag) into the vault, e.g. a value the plan lists in maybe_secrets." },
      apply: { type: "boolean", description: "Write the definitions and keys (default false: preview)." },
    },
    readOnly: false,
    auditArgs: ["from", "only", "secret", "apply"],
    async handler(a, t) {
      if ((core.nodeJobs !== undefined && !hasScreen()) || !LOCAL_ROUTES.has(t.session.info.route)) {
        return fail("These settings live on a PC: run it on the PC that has these settings.", "bad_request", {
          next_steps: [`On that PC: ${BRAND.cli} mcp import (preview), then ${BRAND.cli} mcp import --apply.`],
        });
      }
      try {
        const cands = readSources({ home: homedir(), ...(Array.isArray(a.from) ? { from: a.from as string[] } : {}) });
        const plan = planImport(cands, {
          existing: core.registry.list().map((c) => c.def.id),
          ...(Array.isArray(a.only) ? { only: a.only as string[] } : {}), ...(Array.isArray(a.secret) ? { forceSecret: a.secret as string[] } : {}),
        });
        if (a.apply !== true) {
          return {
            ok: true, data: plan,
            next_steps: plan.items.length ? ["Check the plan, then call again with apply: true (and only / secret as needed)."] : ["No servers found in those settings."],
          };
        }
        const results = await applyImport(plan, core);
        const hints = results.filter((r) => r.trade_hints.length);
        return {
          ok: true, data: { results, skipped: plan.skipped },
          ...(hints.length ? {
            next_steps: hints.map((r) => `${r.id} has tools that may place orders or move money (${r.trade_hints.join(", ")}): mark them effect: trade in its definition so they need approval.`),
          } : {}),
        };
      } catch (e) {
        if (e instanceof SonbalError) return fail(e.message, e.cause);
        throw e;
      }
    },
  };
}
