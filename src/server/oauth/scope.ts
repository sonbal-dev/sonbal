// A personal token's scope (design 2026-12-20-token-scope): the tools it may call, the connectors and path prefixes
// `get` may read, and how many tool calls a minute it may make. A token without one is unrestricted, as before.
//
// Rules are lines of text, the same on the admin page and on the command line:
//   <tool>                        that tool (a core tool or a connector tool such as yahoo_chart)
//   get <connector> <path-prefix> get may read that connector's paths that start with the prefix
// Blank lines and anything after # are ignored.

/** What a grant stores: the rule lines as given (trimmed, comments dropped) and the calls allowed per minute. */
export interface TokenLimits { allow: string[]; per_minute?: number }

/** The rules read: tool names, and for `get` each connector's path prefixes. */
export interface ParsedScope { tools: Set<string>; paths: Map<string, string[]>; per_minute?: number }

/** Tools that run other tools: allowed to a scoped token without a rule, their inner calls are checked one by one. */
export const SCOPE_WRAPPERS: ReadonlySet<string> = new Set(["batch", "use", "sequence"]);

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

/** A stored scope read again (its lines were checked when it was saved; a bad one refuses everything). */
export function scopeOf(limits: TokenLimits): ParsedScope {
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
