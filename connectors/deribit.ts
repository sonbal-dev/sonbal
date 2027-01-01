// An option's name holds its expiry, strike and type (BTC-29JAN27-90000-C): a trial that was asked for the strikes with the
// most open interest had no column to add up by, and added eight strikes picked by eye.
import type { ConnectorModule } from "../src/connectors/api.js";
import { isRecord } from "../src/core/util.js";

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/** The expiry, strike and type in an option's name (a decimal strike is written 0d5), or undefined for anything else. */
export function partsOf(name: unknown): { expiry: string; strike: number; type: "call" | "put" } | undefined {
  const m = /^[A-Z0-9_]+-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:d\d+)?)-([CP])$/.exec(String(name)), month = MONTHS.indexOf(m?.[2] ?? "") + 1;
  if (!m || month === 0) return undefined;
  return { expiry: `20${m[3]}-${String(month).padStart(2, "0")}-${m[1]!.padStart(2, "0")}`, strike: Number(m[4]!.replace("d", ".")), type: m[5] === "C" ? "call" : "put" };
}

export const deribit: ConnectorModule = {
  around: {
    book_summary: async (run, args) => {
      const env = await run(args);
      if (!env.ok || !Array.isArray(env.data)) return env;
      let options = 0;
      const data = env.data.map((r) => { const p = isRecord(r) ? partsOf(r.instrument_name) : undefined; if (!p) return r; options++; return { instrument_name: (r as Record<string, unknown>).instrument_name, ...p, ...(r as Record<string, unknown>) }; });
      if (options === 0) return env;
      return { ...env, data, note: [env.note, 'expiry, strike and type are read from instrument_name. Add up over all options with where, never by eye: {"group_by": "type sum open_interest sum volume"} for the put/call ratio, {"group_by": "strike sum open_interest", "order_by": "open_interest desc 10"} for the strikes with the most'].filter(Boolean).join("; ") };
    },
  },
};
