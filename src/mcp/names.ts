// What an AI writes when it guesses a core tool's arguments, put under the tool's own names. Runs before a token's
// scope is judged and before anything is recorded, so both see the call that is made.
import type { Core } from "../core/index.js";
import { originOf, resolveHost } from "../core/effects.js";
import type { ConnectorDef } from "../connectors/schema.js";

type Args = Record<string, unknown>;
const plain = (v: unknown): v is Args => typeof v === "object" && v !== null && !Array.isArray(v);

const CALL = { tool: ["name", "tool_name", "toolName", "id"], args: ["arguments", "input", "params", "parameters"] };
const CONNECTOR = { connector: ["id", "name", "service", "connector_id"] };
const SAME: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  use: CALL, browser_run: { code: ["script", "js", "javascript"] },
  batch: { calls: ["requests", "items", "tools"] },
  align: { series: ["calls", "items"] },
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

/** Whether the path alone goes to that host. An address on the second host of a connector was sent to its first, without a word. */
function goesTo(def: ConnectorDef, path: string, origin: string, account: unknown): boolean {
  try { return resolveHost(def, path, typeof account === "string" ? account : "default").origin === originOf(origin); } catch { return true; }
}

/** A whole address given as a path: the part after the host, when it is the connector's own host and the path leads there. */
function ownPath(core: Pick<Core, "registry">, a: Args): Args {
  if (typeof a.path !== "string" || !/^https?:\/\//i.test(a.path.trim())) return a;
  let u: URL;
  try { u = new URL(a.path.trim()); } catch { return a; }
  if (u.username || u.password) return a;
  const has = (hosts: Record<string, string> | undefined): boolean => Object.values(hosts ?? {}).some((h) => { try { return new URL(h).origin === u.origin; } catch { return false; } });
  const path = `${u.pathname}${u.search}`;
  if (typeof a.connector === "string") { const def = core.registry.get(a.connector)?.def; return def !== undefined && has(def.hosts) && goesTo(def, u.pathname, u.origin, a.account) ? { ...a, path } : a; }
  // No connector named: the one whose host it is, when that is one.
  const owners = core.registry.list().filter((c) => has(c.def.hosts));
  return owners.length === 1 && goesTo(owners[0]!.def, u.pathname, u.origin, a.account) ? { ...a, connector: owners[0]!.def.id, path } : a;
}

/** host: "odcloud" or "api.odcloud.kr" beside the path: get takes none, and picks the host by the path. Dropped where the path leads there. */
function withoutHost(core: Pick<Core, "registry">, a: Args, own: boolean): Args {
  if (own || typeof a.host !== "string" || typeof a.connector !== "string" || typeof a.path !== "string" || !a.path.startsWith("/")) return a;
  const hosts = core.registry.get(a.connector)?.def.hosts ?? {}, said = a.host.trim().replace(/\/+$/, "").toLowerCase();
  const key = Object.keys(hosts).find((k) => { if (k.toLowerCase() === said) return true; try { const u = new URL(hosts[k]!); return u.host === said || u.origin === said; } catch { return false; } });
  if (key === undefined || !goesTo(core.registry.get(a.connector)!.def, a.path.split("?")[0]!, hosts[key]!, a.account)) return a;
  const { host: _, ...rest } = a; return rest;
}

/** describe("kis kis_screen") and describe("kis_screen"): a connector's tool, asked for as if it were the connector. */
function ofItsTool(core: Pick<Core, "registry">, a: Args): Args {
  if (typeof a.connector !== "string" || a.tool !== undefined || core.registry.get(a.connector)) return a;
  const asked = a.connector.trim(), two = /^(\S+)\s+(\S+)$/.exec(asked);
  if (two && core.registry.get(two[1]!)) return { ...a, connector: two[1]!, tool: two[2]! };
  const id = core.registry.list().map((c) => c.def.id).filter((x) => asked.startsWith(`${x}_`)).sort((x, y) => y.length - x.length)[0];
  return id === undefined || two ? a : { ...a, connector: id, tool: asked };
}

/** {tool: "equity_ohlcv", symbol: "AAPL"}: the arguments written beside the tool's name, not in args. */
function putIn(call: Args, own: (k: string) => boolean): Args {
  if (typeof call.tool !== "string" || call.args !== undefined) return call;
  const beside = Object.keys(call).filter((k) => k !== "tool" && !own(k));
  return beside.length === 0 || beside.some((k) => CALL.tool.includes(k) || CALL.args.includes(k)) ? call : { ...Object.fromEntries(Object.entries(call).filter(([k]) => !beside.includes(k))), args: Object.fromEntries(beside.map((k) => [k, call[k]])) };
}

/** The inner tool's arguments sent as JSON text, as small models do; text that is no object stays, and is refused by its type. */
function fromText(text: string): unknown {
  try { const v: unknown = JSON.parse(text); return plain(v) ? v : text; } catch { return text; }
}

export function properNames(core: Pick<Core, "registry">, tool: string, args: unknown, input: Readonly<Record<string, unknown>>): unknown {
  if (!plain(args)) return args;
  const same = Object.hasOwn(SAME, tool) ? SAME[tool] : undefined;
  let out = same ? rename(args, same, (k) => Object.hasOwn(input, k)) : args;
  const inner = tool === "batch" ? "calls" : tool === "align" ? "series" : undefined;
  if (inner !== undefined && Array.isArray(out[inner])) {
    out = { ...out, [inner]: (out[inner] as unknown[]).map((c) => {
      if (!plain(c)) return c;
      const one = inner === "calls" ? putIn(rename(c, CALL, () => false), (k) => k === "i" || k === "label") : rename(c, CALL, () => false);
      return typeof one.tool === "string" && plain(one.args) ? { ...one, args: properNames(core, one.tool, one.args, {}) } : one;
    }) };
  }
  if (tool === "use") out = putIn(out, (k) => Object.hasOwn(input, k));
  // table: 1 is the first table; several words to search for are any of them.
  if (tool === "read_url" && typeof out.table === "number") out = { ...out, table: String(out.table) };
  if (tool === "read_url" && Array.isArray(out.search) && out.search.length > 0 && out.search.every((x) => typeof x === "string")) out = { ...out, search: out.search.join("|") };
  if (tool === "use" && typeof out.args === "string") out = { ...out, args: fromText(out.args) };
  if (tool === "use" && typeof out.tool === "string" && plain(out.args)) out = { ...out, args: properNames(core, out.tool, out.args, {}) };
  if (tool === "describe") return ofItsTool(core, out);
  return tool === "get" || tool === "send" ? withoutHost(core, ownPath(core, out), Object.hasOwn(input, "host")) : out;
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

/** A tool's own name, where a client's full one was written: mcp__<server>__<tool> is how some show the tools of a server. */
export const bareName = (name: string): string => name.replace(/^mcp__.+?__(?=[a-z])/i, "");
