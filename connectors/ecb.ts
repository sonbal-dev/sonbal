// ecb_series: the ECB joins several values with "+" inside one place of a key (M.DE+FR.L); whole keys joined that way
// (M.DE.L+M.FR.L) are answered with an error about the number of dimensions.
import type { ConnectorModule } from "../src/connectors/api.js";
import { toldIfEnded } from "../src/connectors/ended.js";

/** Whole keys that differ in one place only, as one key; anything else as it was. */
export function joinedKey(key: string): string {
  const places = key.split(".").length, parts: string[][] = [];
  // A "+" between two whole keys stands in a piece between two dots: "Z+M" in "M.DE.L.Z+M.FR.L.Z".
  for (const piece of key.split("+")) {
    const last = parts.at(-1);
    if (last === undefined || piece.includes(".")) parts.push(piece.split(".")); else return key;
  }
  const size = parts[0]!.length;
  if (parts.length < 2 || size < 2 || places !== parts.length * (size - 1) + 1 || parts.some((p) => p.length !== size)) return key;
  const values = parts[0]!.map((_, i) => [...new Set(parts.map((p) => p[i]!))]);
  return values.filter((v) => v.length > 1).length === 1 ? values.map((v) => v.join("+")).join(".") : key;
}

export const ecb: ConnectorModule = {
  around: {
    series: async (run, args, ctx) => {
      const r = await run(typeof args.key === "string" ? { ...args, key: joinedKey(args.key.trim()) } : args);
      if (typeof r.data !== "string" || args.end !== undefined) return r;
      const lines = r.data.trim().split(/\r?\n/), at = lines[0]!.split(",").indexOf("TIME_PERIOD");
      return at < 0 ? r : toldIfEnded(r, { periods: lines.slice(1).map((l) => l.split(",")[at]), now: ctx.now(), next: `Look for the one that goes on: find("<words of it>").` });
    },
  },
};
