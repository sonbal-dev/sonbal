// A broker sends an account's list (holdings, orders) in parts and says in a header that more follow. Read as it came,
// the first 50 holdings of KIS looked like all of them. The own-account tools read on to the end here.
import type { Envelope } from "../../core/types.js";
import { asObject } from "../helpers.js";

/** At most this many parts: 20 of KIS are 1,000 holdings. */
export const MOST_PARTS = 20;

/** How one broker says that more follows: the arguments of the next request, or undefined at the end. */
export type NextPart<T> = (env: Envelope) => T | undefined;

/** Of the call, not of the account: the key of the next part, the broker's "ok". */
const OF_THE_CALL = /^(?:ctx_area_|rt_cd$|msg|return_|rsp_)/i;
const without = (o: Record<string, unknown>, list: string): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([k]) => k !== list && !OF_THE_CALL.test(k)));

/**
 * The whole list at data[list] (the first of `lists` that is there): the first answer with the rows of the ones after it. Its other fields (the account's
 * totals) stay those of the first part; parts that give other ones are kept beside it. A part that fails leaves
 * complete: false and says so, as holdings that are missing must never look like holdings there are not.
 */
export async function everyPart<T>(lists: string | readonly string[], ask: (next?: T) => Promise<Envelope>, next: NextPart<T>): Promise<Envelope> {
  const first = await ask();
  let at = first.ok ? next(first) : undefined;
  if (at === undefined) return first;
  const head = asObject(first.data), names = typeof lists === "string" ? [lists] : lists, list = names.find((k) => Array.isArray(head[k])) ?? names[0]!, rows = Array.isArray(head[list]) ? [...head[list] as unknown[]] : [];
  const totals = without(head, list), kept: unknown[] = [];
  let parts = 1, why: string | undefined;
  for (; at !== undefined; parts++) {
    if (parts >= MOST_PARTS) { why = `it was read up to ${MOST_PARTS} parts`; break; }
    const env = await ask(at);
    if (!env.ok) { why = `part ${parts + 1} failed: ${String(env.error)}`; break; }
    const given = asObject(env.data), more = given[list], other = without(given, list);
    if (Array.isArray(more)) rows.push(...more);
    if (JSON.stringify(other) !== JSON.stringify(totals)) kept.push(other);
    const following = next(env);
    // The same key again would go round for ever.
    at = JSON.stringify(following) === JSON.stringify(at) ? undefined : following;
  }
  const { upstream: _u, ...env } = first;
  return {
    ...env, data: { ...totals, [list]: rows, ...(kept.length > 0 ? { other_fields_of_later_parts: kept } : {}) }, complete: why === undefined,
    note: [first.note, why === undefined ? `${list} is whole: ${rows.length} rows, read in ${parts} parts` : `NOT all of the account: ${list} has ${rows.length} rows and more follow (${why}). Say so; call again later for all of them`].filter(Boolean).join("; "),
  };
}
