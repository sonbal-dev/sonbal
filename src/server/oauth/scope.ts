// A personal token's scope (design 2026-12-20-token-scope): the tools it may call, the connectors and path prefixes
// `get` may read, and how many tool calls a minute it may make. A token without one is unrestricted, as before.
//
// Rules are lines of text, the same on the admin page and on the command line:
//   <tool>                        that tool (a core tool or a connector tool such as yahoo_chart)
//   get <connector> <path-prefix> get may read that connector's paths that start with the prefix
// Blank lines and anything after # are ignored.
//
// Or the other way round (design 2026-12-23-token-deny), a list of what the token may NOT do, everything else being
// open as for a connected app: trades, writes, connector <id>, get <connector> <path-prefix>, <tool>, <tool-prefix>*.

/**
 * What a grant stores: the rule lines as given (trimmed, comments dropped) and the calls allowed per minute. With
 * `deny` the token may do everything but what those lines name, and `allow` is empty (a version that does not know
 * `deny` then refuses everything instead of opening it).
 */
export interface TokenLimits { allow: string[]; deny?: string[]; per_minute?: number }

/** What a deny list blocks. `broken`: the stored rules could not be read, so everything is refused. */
export interface ParsedDeny {
  trades: boolean; writes: boolean; tools: Set<string>; prefixes: string[]; connectors: Set<string>;
  /** Path prefixes per connector, in comparablePath form. */
  paths: Map<string, string[]>;
  broken?: true;
}

/** The rules read: tool names, and for `get` each connector's path prefixes. */
export interface ParsedScope { tools: Set<string>; paths: Map<string, string[]>; per_minute?: number; deny?: ParsedDeny; /** The deny list's lines, for the instructions. */ denied?: string[] }

/** Tools that run other tools: allowed to a scoped token without a rule, their inner calls are checked one by one. */
export const SCOPE_WRAPPERS: ReadonlySet<string> = new Set(["batch", "align", "use", "sequence"]);

/** Calls a minute a token may be given at most. */
export const PER_MINUTE_MAX = 6000;
/** Rule lines a token may carry at most. */
export const SCOPE_RULES_MAX = 200;

/**
 * Read-only tools a scoped token never calls, listed or not: they reach the user's browser, keys, settings, sign-ins,
 * live streams, other sessions' records, or any address through the home network. Every tool that is not read-only is
 * refused too (send, orders, connector_add, ...), by the toolset's own read-only flag.
 */
export function alwaysRefused(tool: string): boolean {
  return /^browser/.test(tool) || /^secret_/.test(tool) || /^oauth_/.test(tool) || /^realtime_/.test(tool) || /^web_rule_/.test(tool)
    || /^connector_/.test(tool)
    || ["config", "audit_query", "approval_result", "feedback", "read_url", "read_image"].includes(tool);
}

const TOOL_NAME = /^[A-Za-z0-9_.-]{1,100}$/;

/** Why a path may not be matched against a prefix: undefined when it is a plain absolute path. */
export function pathProblem(path: string): string | undefined {
  if (!path.startsWith("/")) return "the path must start with /";
  if (path.includes("\\")) return "the path has a backslash";
  if (/%2e|%2f|%5c|%00/i.test(path)) return "the path has an encoded dot, slash or backslash";
  if (path.split("/").some((seg) => seg === ".." || seg === ".")) return "the path has a . or .. segment";
  return undefined;
}

/** The path `get` asks for, as it is matched: what comes before ? or #. */
export const matchedPath = (path: string): string => path.split(/[?#]/, 1)[0]!;

/** What a check needs to know of this hub: whether a tool exists and whether it is read-only, whether a connector exists. */
export interface ScopeKnown { tool(name: string): { readOnly: boolean } | undefined; connector(id: string): boolean }

export type ScopeRead = { ok: true; limits: TokenLimits; scope: ParsedScope } | { ok: false; message: string };

/**
 * Reads rule lines (one per line; `text` may hold several lines) and the calls a minute. `known` checks the names
 * against this hub; without it only the form is checked. Any bad line refuses the whole scope, naming the line.
 */
export function readScope(text: string | readonly string[], perMinute: number | undefined, known?: ScopeKnown): ScopeRead {
  const lines = (typeof text === "string" ? text.split(/\r?\n/) : [...text].flatMap((l) => String(l).split(/\r?\n/)))
    .map((l) => l.replace(/#.*$/, "").trim()).filter((l) => l !== "");
  if (lines.length === 0) return { ok: false, message: "A scope needs at least one rule (a tool name, or get <connector> <path>)." };
  if (lines.length > SCOPE_RULES_MAX) return { ok: false, message: `A scope has at most ${SCOPE_RULES_MAX} rules.` };
  if (perMinute !== undefined && (!Number.isInteger(perMinute) || perMinute < 1 || perMinute > PER_MINUTE_MAX)) {
    return { ok: false, message: `Calls a minute must be a whole number from 1 to ${PER_MINUTE_MAX}, or empty for no limit.` };
  }
  const tools = new Set<string>();
  const paths = new Map<string, string[]>();
  for (const line of lines) {
    const parts = line.split(/\s+/);
    const bad = (why: string): ScopeRead => ({ ok: false, message: `Rule "${line.slice(0, 200)}": ${why}.` });
    if (parts[0] === "get" && parts.length > 1) {
      if (parts.length !== 3) return bad("a get rule is get <connector> <path prefix>, such as get binance /fapi/v1/klines");
      const [, connector, prefix] = parts as [string, string, string];
      if (!TOOL_NAME.test(connector)) return bad("not a connector id");
      if (known && !known.connector(connector)) return bad(`there is no connector ${connector} on this hub`);
      const why = pathProblem(prefix);
      if (why !== undefined) return bad(why);
      paths.set(connector, [...(paths.get(connector) ?? []), prefix]);
      tools.add("get");
      continue;
    }
    if (parts.length !== 1) return bad("a rule is a tool name, or get <connector> <path prefix>");
    const tool = parts[0]!;
    if (!TOOL_NAME.test(tool)) return bad("not a tool name");
    if (tool === "get") return bad("get needs a connector and a path prefix: get <connector> <path prefix>");
    if (SCOPE_WRAPPERS.has(tool)) continue;
    if (alwaysRefused(tool)) return bad(`${tool} is never allowed to a scoped token`);
    if (known) {
      const t = known.tool(tool);
      if (!t) return bad(`there is no tool ${tool} on this hub`);
      if (!t.readOnly) return bad(`${tool} changes something, and a scoped token only reads`);
    }
    tools.add(tool);
  }
  return {
    ok: true,
    limits: { allow: lines, ...(perMinute !== undefined ? { per_minute: perMinute } : {}) },
    scope: { tools, paths, ...(perMinute !== undefined ? { per_minute: perMinute } : {}) },
  };
}

/**
 * A path as the deny list compares it: decoded, one slash at a time, . and .. resolved, lower case, without ? and #.
 * Undefined when it cannot be decoded; such a request is refused where a path rule could apply.
 */
export function comparablePath(path: string): string | undefined {
  let p = matchedPath(path);
  try {
    for (let i = 0; i < 4; i++) {
      const next = decodeURIComponent(p);
      if (next === p) break;
      if (i === 3) return undefined;
      p = next;
    }
  } catch { return undefined; }
  const out: string[] = [];
  const parts = p.replace(/\\/g, "/").split("/");
  for (const seg of parts) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop(); else out.push(seg);
  }
  const last = parts[parts.length - 1]!;
  return `/${out.join("/")}${out.length > 0 && (last === "" || last === "." || last === "..") ? "/" : ""}`.toLowerCase();
}

/** Tools a token with a deny rule never calls: each could undo a rule (the same API under a new id, another effect). */
const DENY_KEEPS: ReadonlySet<string> = new Set(["connector_add", "connector_import", "connector_remove", "config"]);

/** Reads a deny list (see the head of this file). No line at all is fine: then only the calls a minute hold. */
export function readDeny(text: string | readonly string[], perMinute: number | undefined, known?: ScopeKnown): ScopeRead {
  const lines = (typeof text === "string" ? text : text.join("\n")).split(/\r?\n/).map((l) => l.replace(/#.*$/, "").trim()).filter((l) => l !== "");
  if (lines.length > SCOPE_RULES_MAX) return { ok: false, message: `A scope has at most ${SCOPE_RULES_MAX} rules.` };
  if (perMinute !== undefined && (!Number.isInteger(perMinute) || perMinute < 1 || perMinute > PER_MINUTE_MAX)) {
    return { ok: false, message: `Calls a minute must be a whole number from 1 to ${PER_MINUTE_MAX}, or empty for no limit.` };
  }
  const deny: ParsedDeny = { trades: false, writes: false, tools: new Set(), prefixes: [], connectors: new Set(), paths: new Map() };
  for (const line of lines) {
    const parts = line.split(/\s+/);
    const bad = (why: string): ScopeRead => ({ ok: false, message: `Rule "${line.slice(0, 200)}": ${why}.` });
    const [head, id, prefix] = parts as [string, string | undefined, string | undefined];
    if ((head === "connector" || head === "get") && id !== undefined) {
      if (parts.length !== (head === "get" ? 3 : 2)) return bad(head === "get" ? "a get rule is get <connector> <path prefix>" : "a connector rule is connector <id>");
      if (!TOOL_NAME.test(id)) return bad("not a connector id");
      if (known && !known.connector(id)) return bad(`there is no connector ${id} on this hub`);
      if (head === "connector") { deny.connectors.add(id); continue; }
      if (!prefix!.startsWith("/")) return bad("the path must start with /");
      const p = comparablePath(prefix!);
      if (p === undefined) return bad("the path cannot be decoded");
      deny.paths.set(id, [...(deny.paths.get(id) ?? []), p]);
      continue;
    }
    if (parts.length !== 1) return bad("a rule is trades, writes, connector <id>, get <connector> <path prefix>, a tool name, or a name ending in *");
    if (head === "connector") return bad("name the connector: connector <id>");
    if (head === "trades" || head === "writes") { deny[head] = true; continue; }
    if (head.endsWith("*")) {
      const start = head.slice(0, -1);
      if (!TOOL_NAME.test(start)) return bad("put a name before the *, such as browser*");
      deny.prefixes.push(start);
      continue;
    }
    if (!TOOL_NAME.test(head)) return bad("not a tool name");
    if (known && !known.tool(head)) return bad(`there is no tool ${head} on this hub`);
    deny.tools.add(head);
  }
  const per = perMinute !== undefined ? { per_minute: perMinute } : {};
  return { ok: true, limits: { allow: [], deny: lines, ...per }, scope: { tools: new Set(), paths: new Map(), ...per, deny, denied: lines } };
}

const denies = (d: ParsedDeny): boolean => d.broken === true || d.trades || d.writes || d.tools.size + d.prefixes.length + d.connectors.size + d.paths.size > 0;

/**
 * Whether a deny list blocks this tool call: by the tool's name, by what it does, and by its connector (its own, or the
 * one its arguments name). What it then sends is checked again by denyBlocksRequest.
 */
export function denyBlocks(d: ParsedDeny, tool: string, args: unknown, target: { readOnly: boolean; effect?: string; connector?: string }): Blocked | undefined {
  if (d.broken) return { tool, reason: "this token's rules could not be read, so it may do nothing" };
  if (d.tools.has(tool) || d.prefixes.some((p) => tool.startsWith(p))) return { tool, reason: `${tool} is blocked for this token` };
  if (DENY_KEEPS.has(tool) && denies(d)) return { tool, reason: `${tool} could undo this token's rules, so it is blocked for it` };
  if (SCOPE_WRAPPERS.has(tool)) return undefined;
  if (d.writes && !target.readOnly) return { tool, reason: `${tool} changes something, which is blocked for this token` };
  if ((d.trades || d.writes) && target.effect === "trade") return { tool, reason: `${tool} trades, which is blocked for this token` };
  const named = typeof args === "object" && args !== null ? (args as Record<string, unknown>).connector : undefined;
  for (const c of [target.connector, named]) {
    if (typeof c === "string" && d.connectors.has(c)) return { tool, connector: c, reason: `${c} is blocked for this token` };
  }
  return undefined;
}

/** Whether a deny list blocks a request on its way out, whichever tool made it. */
export function denyBlocksRequest(d: ParsedDeny, r: { connector: string; path: string; effect: string }): string | undefined {
  if (d.broken) return "this token's rules could not be read, so it may do nothing";
  if (d.connectors.has(r.connector)) return `${r.connector} is blocked for this token`;
  if (r.effect === "trade" && (d.trades || d.writes)) return "trades are blocked for this token";
  if (r.effect !== "read" && d.writes) return "requests that change something are blocked for this token";
  const prefixes = d.paths.get(r.connector);
  if (!prefixes) return undefined;
  const p = comparablePath(r.path);
  if (p === undefined) return `the path cannot be decoded, and this token has path rules for ${r.connector}`;
  return prefixes.some((x) => p.startsWith(x)) ? `${r.connector} ${p} is blocked for this token` : undefined;
}

/** A stored scope read again (its lines were checked when it was saved; a bad one refuses everything). */
/** Whether a connection with these limits could take part in the rooms: read them and write in them. */
export function mayTalk(limits: TokenLimits | undefined): boolean {
  if (limits === undefined) return true;
  const { deny } = scopeOf(limits);   // a list of what is allowed only ever reads
  return deny !== undefined && denyBlocks(deny, "room", {}, { readOnly: true }) === undefined && denyBlocks(deny, "room_post", {}, { readOnly: false }) === undefined;
}

export function scopeOf(limits: TokenLimits): ParsedScope {
  if (limits.deny !== undefined) {
    const r = readDeny(limits.deny, limits.per_minute);
    return r.ok ? r.scope : {
      tools: new Set(), paths: new Map(),
      deny: { trades: true, writes: true, tools: new Set(), prefixes: [], connectors: new Set(), paths: new Map(), broken: true },
    };
  }
  const r = readScope(limits.allow, limits.per_minute);
  return r.ok ? r.scope : { tools: new Set(), paths: new Map() };
}

/** What a refusal names: the tool, and for get the connector and path. */
export interface Blocked { tool: string; connector?: string; path?: string; reason: string }

/**
 * Whether a scoped token may make this call: undefined when it may, else what was blocked. `readOnly` is the tool's own
 * flag; `connectorOf` gives a connector tool's connector (for describe and find, which only reach the scope's).
 */
export function scopeBlocks(scope: ParsedScope, tool: string, args: unknown, readOnly: boolean): Blocked | undefined {
  if (SCOPE_WRAPPERS.has(tool)) return undefined;
  if (!readOnly) return { tool, reason: `${tool} changes something, and this token only reads` };
  if (alwaysRefused(tool)) return { tool, reason: `${tool} is never allowed to a scoped token` };
  if (!scope.tools.has(tool)) return { tool, reason: `${tool} is not in this token's scope` };
  if (tool !== "get") return undefined;
  const a = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
  const connector = typeof a.connector === "string" ? a.connector : "";
  const path = typeof a.path === "string" ? a.path : "";
  const prefixes = scope.paths.get(connector);
  if (!prefixes) return { tool, connector, path, reason: `get on ${connector || "(no connector)"} is not in this token's scope` };
  const why = pathProblem(path);
  if (why !== undefined) return { tool, connector, path, reason: `${why}, which a scoped token may not send` };
  const p = matchedPath(path);
  if (!prefixes.some((x) => p.startsWith(x))) return { tool, connector, path, reason: `get on ${connector} ${p} is not in this token's scope` };
  return undefined;
}

/** The connectors a scope reaches: those of its get rules and of its connector tools. */
export function scopeConnectors(scope: ParsedScope, connectorOf: (tool: string) => string | undefined): Set<string> {
  const out = new Set(scope.paths.keys());
  for (const t of scope.tools) { const c = connectorOf(t); if (c !== undefined) out.add(c); }
  return out;
}

/** Calls a minute, per token: a 60 s window of call times in memory (it starts again when the hub restarts). */
export class CallCounter {
  private readonly seen = new Map<string, number[]>();
  /** Counts a call for `key` at `now` if it fits; else how many seconds until one does. */
  take(key: string, perMinute: number, now: number): { ok: true } | { ok: false; retry_in_s: number } {
    const kept = (this.seen.get(key) ?? []).filter((t) => now - t < 60_000);
    if (kept.length >= perMinute) {
      this.seen.set(key, kept);
      return { ok: false, retry_in_s: Math.max(1, Math.ceil((kept[0]! + 60_000 - now) / 1000)) };
    }
    kept.push(now);
    this.seen.set(key, kept);
    return { ok: true };
  }
}

/**
 * What a form asks for: undefined when it names no limit, null for everything (an empty list and no calls a minute),
 * else the rules read against this hub. An empty `deny` holds only the calls a minute. Used for personal tokens and for
 * apps that signed in, on the Apps and PCs page and on the approval page.
 */
export function limitsFromBody(b: Record<string, unknown>, known: ScopeKnown): { ok: true; limits: TokenLimits | null | undefined } | { ok: false; message: string } {
  const no = (message: string): { ok: false; message: string } => ({ ok: false, message });
  if (b.allow === undefined && b.deny === undefined && b.per_minute === undefined) return { ok: true, limits: undefined };
  if (b.allow !== undefined && b.deny !== undefined) return no("Give allow or deny, not both.");
  if (b.deny !== undefined && typeof b.deny !== "string") return no("deny is the rules as text, one a line.");
  const allow = b.allow === undefined ? undefined : Array.isArray(b.allow) && b.allow.every((x) => typeof x === "string") ? b.allow.join("\n") : b.allow;
  if (allow !== undefined && typeof allow !== "string") return no("allow is the rules as text, one a line.");
  const per = b.per_minute === null || b.per_minute === "" ? undefined : b.per_minute;
  if (per !== undefined && typeof per !== "number") return no("per_minute is a number of calls, or empty for no limit.");
  if (b.deny !== undefined) {
    if (b.deny.trim() === "" && per === undefined) return { ok: true, limits: null };
    return readDeny(b.deny, per, known);
  }
  if (allow === undefined || allow.trim() === "") {
    return per !== undefined ? no("Calls a minute go with a scope: give the allowed tools too.") : { ok: true, limits: null };
  }
  return readScope(allow, per, known);
}
