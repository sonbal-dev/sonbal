// The padlock on the context filter's rules (design 2026-12-23-filter-lock): while filters.locked is on, nothing Sonbal
// answers shows what the rules say. The filter itself works as before.
import type { AuditRecord } from "../core/audit.js";
import type { Config } from "../core/config.js";

type Plain = Record<string, unknown>;

/** The path the page's own Unlock button posts to; browser control refuses it in the tabs it holds. */
export const UNLOCK_PATH = "/api/filter/unlock";
export const HIDDEN_RULES = (n: number): string => `locked by the user: ${n} rule${n === 1 ? "" : "s"}, not shown`;

/** The settings as they may be shown: the rules of a locked filter as their number only. */
export function shownConfig(c: Config): Plain {
  if (!c.filters.locked) return c as unknown as Plain;
  // The apps a rule names are part of the rule; the whole filter's own list stays.
  return { ...c, filters: { ...c.filters, rules: HIDDEN_RULES(c.filters.rules.length) } };
}

/** Whether a dotted settings key reaches the rules or the lock itself. */
export const lockedKey = (path: readonly string[]): boolean => path[0]?.toLowerCase() === "filters" && (path.length === 1 || /^(?:rules|locked)$/i.test(path[1]!));

/** An audit record without what an earlier call wrote into the filter's settings, or a rule's name in why a press was held. */
export function withoutRules(rec: AuditRecord): AuditRecord {
  let out = rec;
  if (rec.note !== undefined && /^args .*"filters/is.test(rec.note)) out = { ...out, note: "args of a change to the context filter's settings (locked by the user: not shown)" };
  const error = rec.result?.error;
  if (rec.result !== undefined && error?.includes("the user's rule \"")) out = { ...out, result: { ...rec.result, error: error.replace(/the user's rule ".*" \((?=\d+%\))/s, "one of the user's rules (") } };
  return out;
}
