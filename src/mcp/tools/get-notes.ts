// What a plain get can tell about the provider's answer without knowing the provider: a number of rows cut to the
// provider's own most, and a web page where data should be. Both came back as a full and good answer.
import { PART_OF, type Envelope, type PartOf } from "../../core/types.js";
import { isRecord } from "../../core/util.js";

const HOW_MANY = /^(?:count|limit|rows|size|num|page_?size|per_?page|max_?results|outputsize|display|num_?of_?rows)$/i;
const TOTAL = /total|count/i;

/** The lists of an answer, down to three names deep. */
function lists(v: unknown, depth = 0): unknown[][] {
  if (Array.isArray(v)) return v.length === 2 && Array.isArray(v[1]) ? [v[1] as unknown[]] : [v];
  return isRecord(v) && depth < 3 ? Object.values(v).flatMap((x) => lists(x, depth + 1)) : [];
}
function totals(v: unknown, depth = 0): number[] {
  return isRecord(v) && depth < 3 ? Object.entries(v).flatMap(([k, x]) => (TOTAL.test(k) && /^\d+$/.test(String(x)) ? [Number(x)] : totals(x, depth + 1))) : [];
}

export function withNotes(env: Envelope, path: string, params: unknown): Envelope {
  if (!env.ok) return env;
  const say = (note: string): string => [env.note, note].filter(Boolean).join("; ");
  if (typeof env.data === "string") {
    if (!/^\s*(?:<!doctype html|<html)/i.test(env.data)) return env;
    return { ...env, note: say(`this is a web page, not data: most likely the API has no such path. describe("${String(env.connector ?? "<connector>")}", search: "<word>") lists the paths with the part they begin with; read_url reads a page meant for people`) };
  }
  const asked = [...new URLSearchParams(path.split("?")[1] ?? "").entries(), ...(isRecord(params) ? Object.entries(params) : [])].find(([k, v]) => HOW_MANY.test(k) && /^\d+$/.test(String(v)));
  if (asked === undefined) return env;
  const wanted = Number(asked[1]), given = Math.max(0, ...lists(env.data).map((l) => l.length));
  // A round number below the one asked for is a provider's own most; a list that simply ended is seldom one.
  if (!(wanted > given) || given < 50 || given % 50 !== 0 || totals(env.data).includes(given)) return env;
  const rest = "for the others ask again for the time or page after these rows, with the arguments of this path";
  return { ...env, note: say(`${asked[0]} ${wanted} was asked for and ${given} rows came, which is most likely all this provider gives in one call, so there may be more: ${rest}`), [PART_OF]: { here: given, rest } satisfies PartOf } as Envelope;
}
