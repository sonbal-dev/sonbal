// Bundle connectors (kind: bundle): one tool over several sources of the same kind of data. The source order comes
// from the code (or config `sources`), and every source that failed or was skipped before the answer is named in
// `tried`, so a value from another source is never passed off as the first one's.
import { askKey } from "../core/ask-key.js";
import type { Envelope } from "../core/types.js";
import type { ConnectorContext } from "./api.js";
import type { ConnectorDef } from "./schema.js";

/** One source that did not give the answer: its connector, the failure cause and a short error. */
export interface Attempt { connector: string; cause?: string; error?: string }

/** A source order; `ignored` lists the ids that were asked for but left out (not members, unknown or disabled). */
export type SourceOrder = string[] & { ignored?: string[] };

const ERROR_CHARS = 300;
/** Causes after which the next source is not tried: the request may have gone through, or the user must act. */
const STOP_CAUSES: ReadonlySet<string> = new Set(["outcome_unknown", "needs_approval", "blocked_by_policy"]);

/**
 * The sources a connector's code should try, in order: `sources[key]` from the config file when set, else
 * `fallback`. For a bundle the key is always the bundle's own category (so describe and its tools agree) and only
 * its members are kept; for any other caller the key is `category`. Ids that are not active connectors are dropped
 * too. Every dropped id is listed in `ignored`, never discarded silently.
 */
export function sourceOrder(
  lookup: (id: string) => ConnectorDef | undefined, sources: Record<string, string[]>,
  caller: string, category: string, fallback: string[],
): SourceOrder {
  const me = lookup(caller);
  const bundle = me?.kind === "bundle" ? me : undefined;
  const key = bundle?.category ?? category;
  const wanted = [...new Set(Object.hasOwn(sources, key) ? sources[key]! : fallback)];
  const allowed = (id: string): boolean => lookup(id) !== undefined && (bundle === undefined || (bundle.members ?? []).includes(id));
  const order: SourceOrder = wanted.filter(allowed);
  const ignored = wanted.filter((id) => !allowed(id));
  if (ignored.length) order.ignored = ignored;
  return order;
}

/**
 * Error text is cut only when it comes from an envelope: the pipeline has already redacted it. A thrown message
 * is kept whole, since cutting before redaction could leave part of a key that the renderer no longer recognises.
 */
function attemptOf(connector: string, env: Envelope, cut: boolean): Attempt {
  const error = typeof env.error === "string" ? (cut && env.error.length > ERROR_CHARS ? `${env.error.slice(0, ERROR_CHARS - 3)}...` : env.error) : undefined;
  return { connector, ...(typeof env.cause === "string" ? { cause: env.cause } : {}), ...(error !== undefined ? { error } : {}) };
}

/**
 * Reads from the usable connectors of `order`, one after another, until one answers ok. For reads only: never use
 * it for writes, which must not be sent to a second provider after the first may have acted.
 *
 * - The first success is returned as is, with `tried` listing the sources that were skipped (no keys:
 *   `cause: not_configured`) or failed before it, never the successful one.
 * - outcome_unknown, needs_approval and blocked_by_policy stop the search: that answer comes back with `tried`.
 * - When every source fails, the last failure comes back with every attempt in `tried`, a secret_request next
 *   step for each skipped source, and `alternatives` without the sources already tried.
 * - When no source is usable, nothing is sent and the answer is not_configured, pointing at the first source.
 * - Ids the order left out (`SourceOrder.ignored`) are reported as `sources_ignored` on every answer.
 */
export async function firstOk(ctx: ConnectorContext, order: string[], call: (connector: string) => Promise<Envelope>): Promise<Envelope> {
  const ignored = (order as SourceOrder).ignored;
  const extra = ignored?.length ? { sources_ignored: [...ignored] } : {};
  const usable = new Map(order.map((c) => [c, ctx.usable(c)]));
  if (![...usable.values()].some(Boolean)) {
    if (order.length === 0) {
      return {
        ok: false, cause: "not_configured",
        error: "No source is available for this request: none of its connectors is active.",
        next_steps: ["Check sources and connectors.disabled in the config file; find(\"<keywords>\") lists the connectors."],
        ...extra,
      };
    }
    return {
      ok: false, cause: "not_configured",
      error: `No source can be used: ${order.join(", ")} ${order.length === 1 ? "needs keys that are" : "need keys that are"} not registered.`,
      next_steps: [askKey(order[0]!)],
      alternatives: order,
      ...extra,
    };
  }
  const tried: Attempt[] = [];
  const skipped: string[] = [];
  let last: Envelope | undefined;
  for (const connector of order) {
    if (!usable.get(connector)) {
      tried.push({ connector, cause: "not_configured" });
      skipped.push(connector);
      continue;
    }
    let env: Envelope;
    let thrown = false;
    try {
      env = await call(connector);
    } catch (e) {
      thrown = true;
      env = { ok: false, cause: "plugin_error", connector, error: `The call to ${connector} failed: ${e instanceof Error ? e.message : String(e)}` };
    }
    if (env.ok === true) return { ...env, ...(tried.length ? { tried } : {}), ...extra };
    tried.push(attemptOf(connector, env, !thrown));
    last = env;
    if (typeof env.cause === "string" && STOP_CAUSES.has(env.cause)) return { ...env, tried, ...extra };
  }
  const out: Envelope = { ...last!, tried, ...extra };
  const done = new Set(tried.map((t) => t.connector));
  if (Array.isArray(out.alternatives)) {
    const rest = (out.alternatives as unknown[]).filter((a) => typeof a === "string" && !done.has(a));
    if (rest.length) out.alternatives = rest; else delete out.alternatives;
  }
  const next = [...(Array.isArray(out.next_steps) ? out.next_steps as unknown[] : []), ...skipped.map((id) => askKey(id))];
  if (next.length) out.next_steps = next;
  return out;
}
