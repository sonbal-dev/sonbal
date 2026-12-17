// use: runs any tool by name, also one that the exposure setting hides from the tool list.
import type { ToolSpec, Toolset } from "../toolset.js";
import { withView } from "../toolset.js";

export function useTool(toolset: Toolset): ToolSpec {
  return {
    name: "use",
    description: "Call a tool by name with its arguments, e.g. use(\"fred_series\", {\"series_id\": \"DGS10\"}). Works for every connector tool, "
      + "also those not in the tool list. Paging options (offset, max_chars, ...) go inside args.",
    input: {
      tool: { type: "string", required: true, description: "Tool name, from find or describe." },
      args: { type: "object", description: "Arguments of that tool." },
    },
    readOnly: false,
    auditArgs: ["tool"],      // never args: they may carry a value the inner tool does not audit
    async handler(a, t) {
      const r = await toolset.runWithView(String(a.tool), (a.args ?? {}) as Record<string, unknown>, t);
      return withView(r.env, r.view);
    },
  };
}
