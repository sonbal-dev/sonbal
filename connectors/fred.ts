import type { ConnectorModule } from "../src/connectors/api.js";
import { toldIfEnded } from "../src/connectors/ended.js";
import { PART_OF } from "../src/core/types.js";

const field = (r: unknown, k: string): unknown => (r !== null && typeof r === "object" ? (r as Record<string, unknown>)[k] : undefined);

export const fred: ConnectorModule = {
  around: {
    series: async (run, args, ctx) => {
      const r = await run(args);
      // The first N oldest rows say nothing of the end.
      if (!r.ok || !Array.isArray(r.data) || (args.sort_order !== "desc" && (args.limit !== undefined || PART_OF in r))) return r;
      return toldIfEnded(r, { periods: r.data.map((x) => field(x, "date")), end: args.end, now: ctx.now(), next: `Its title and frequency: get("fred", "/fred/series", {series_id: "${String(args.series_id)}"}); one that goes on: get("fred", "/fred/series/search", {search_text: "<words>"}).` });
    },
  },
};
