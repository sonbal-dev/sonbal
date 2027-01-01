// Gate answers 90 funding rates whatever `limit` says, unless the call has both ends of a period; it keeps 180 days.
import type { ConnectorModule } from "../src/connectors/api.js";
import { epochOf } from "../src/connectors/template.js";
import type { Envelope } from "../src/core/types.js";

const BARE_MOST = 90, MOST = 1000, KEPT_S = 180 * 86_400;

export const gateio: ConnectorModule = {
  around: {
    funding_rate: async (run, given, ctx) => {
      const args: Record<string, unknown> = { ...given, ...(given.from !== undefined ? { from: epochOf(given.from, "epoch_s") } : {}), ...(given.to !== undefined ? { to: epochOf(given.to, "epoch_s_end") } : {}) };
      const not = ["from", "to"].find((k) => args[k] !== undefined && !Number.isFinite(Number(args[k])));
      if (not !== undefined) return { ok: false, cause: "bad_request", error: `${not} takes a day (2026-12-01) or Unix seconds; nothing was sent.` };
      const wanted = Number(args.limit ?? 10);
      if (!(wanted > BARE_MOST) && args.from === undefined && args.to === undefined) return run(args);
      const now = Math.floor(ctx.now() / 1000), oldest = now - KEPT_S + 600;   // a little inside, or the call is refused
      const to = Number(args.to ?? now), from = Math.max(Number(args.from ?? oldest), oldest);
      const env: Envelope = await run({ ...args, limit: MOST, from, to });
      if (!env.ok || !Array.isArray(env.data)) return env;
      const whole = args.limit === undefined, rows = whole ? env.data : env.data.slice(0, wanted), notes = env.note === undefined ? [] : [String(env.note)];
      if (Number(args.from ?? oldest) < oldest) notes.push("Gate keeps 180 days of funding rates: the rows before that are not to be had here");
      else if (args.from === undefined && !whole && rows.length < wanted) notes.push(`${wanted} rows were asked for; these ${rows.length} are all of the 180 days Gate keeps`);
      if (env.data.length === MOST) notes.push(`${MOST} rows are the most of one call, so there may be older ones: the same call again with to = the t of the last row minus 1`);
      return { ...env, data: rows, ...(notes.length > 0 ? { note: notes.join("; ") } : {}) };
    },
  },
};
