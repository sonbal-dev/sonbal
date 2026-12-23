// What an AI writes when it guesses a core tool's arguments, put under the tool's own names. Runs before a token's
// scope is judged and before anything is recorded, so both see the call that is made.
import type { Core } from "../core/index.js";

type Args = Record<string, unknown>;
const plain = (v: unknown): v is Args => typeof v === "object" && v !== null && !Array.isArray(v);

const CALL = { tool: ["name", "tool_name", "toolName"], args: ["arguments", "input", "params", "parameters"] };
const CONNECTOR = { connector: ["id", "name", "service", "connector_id"] };
const SAME: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  use: CALL,
  batch: { calls: ["requests", "items", "tools"] },
  get: { connector: CONNECTOR.connector, path: ["url", "endpoint"], params: ["query", "args", "parameters"] },
  describe: { connector: [...CONNECTOR.connector, "query"] }, status: CONNECTOR, secret_request: CONNECTOR,
  call_result: { call_id: ["id"] }, approval_result: { id: ["approval_id"] }, audit_query: { id: ["audit_id"] },
  realtime_read: { subscription: ["id", "subscription_id"] }, realtime_stop: { subscription: ["id", "subscription_id"] },
  help: { topic: ["query", "name"] }, find: { query: ["q", "search", "text", "keyword", "keywords"], limit: ["max_results", "count", "n"] },
  read_url: { url: ["address", "link", "uri"] }, read_image: { url: ["address", "link", "uri"] },
};

function rename(args: Args, same: Readonly<Record<string, readonly string[]>>, own: (k: string) => boolean): Args {
  let out = args;
  for (const [to, froms] of Object.entries(same)) {
    if (out[to] !== undefined) continue;
    const given = froms.filter((f) => out[f] !== undefined && !own(f));
    if (given.length !== 1) continue;
    const { [given[0]!]: v, ...rest } = out;
    out = { ...rest, [to]: v };
  }
  return out;
}

/** A whole address given as a path: the part after the host, when it is the connector's own host. */
function ownPath(core: Pick<Core, "registry">, a: Args): Args {
  if (typeof a.path !== "string" || !/^https?:\/\//i.test(a.path.trim())) return a;
  let u: URL;
  try { u = new URL(a.path.trim()); } catch { return a; }
  if (u.username || u.password) return a;
  const has = (hosts: Record<string, string> | undefined): boolean => Object.values(hosts ?? {}).some((h) => { try { return new URL(h).origin === u.origin; } catch { return false; } });
  const path = `${u.pathname}${u.search}`;
  if (typeof a.connector === "string") return has(core.registry.get(a.connector)?.def.hosts) ? { ...a, path } : a;
  // No connector named: the one whose host it is, when that is one.
  const owners = core.registry.list().filter((c) => has(c.def.hosts));
  return owners.length === 1 ? { ...a, connector: owners[0]!.def.id, path } : a;
}

export function properNames(core: Pick<Core, "registry">, tool: string, args: unknown, input: Readonly<Record<string, unknown>>): unknown {
  if (!plain(args)) return args;
  const same = Object.hasOwn(SAME, tool) ? SAME[tool] : undefined;
  let out = same ? rename(args, same, (k) => Object.hasOwn(input, k)) : args;
  if (tool === "batch" && Array.isArray(out.calls)) {
    out = { ...out, calls: out.calls.map((c) => {
      if (!plain(c)) return c;
      const one = rename(c, CALL, () => false);
      return typeof one.tool === "string" && plain(one.args) ? { ...one, args: properNames(core, one.tool, one.args, {}) } : one;
    }) };
  }
  if (tool === "use" && typeof out.tool === "string" && plain(out.args)) out = { ...out, args: properNames(core, out.tool, out.args, {}) };
  return tool === "get" || tool === "send" ? ownPath(core, out) : out;
}

/** The ids most like a wrong one: the same letters, one inside the other, or up to two letters apart. */
export function nearest(given: string, ids: readonly string[]): string[] {
  const bare = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const g = bare(given);
  if (g.length < 2) return [];
  const score = (id: string): number => {
    const b = bare(id);
    if (b === g) return 0;
    if (g.length >= 3 && b.length >= 3 && (b.includes(g) || g.includes(b))) return 1;
    const d = distance(g, b);
    return d <= (Math.min(g.length, b.length) >= 5 ? 2 : 1) ? 1 + d : Infinity;
  };
  return ids.map((id) => [id, score(id)] as const).filter(([, s]) => s < Infinity).sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([id]) => id);
}

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length]!;
}
