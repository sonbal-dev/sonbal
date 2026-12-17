// Imports MCP servers from other clients' settings (design 7 section 8): Claude Code (~/.claude.json, global and per
// project), Claude Desktop (claude_desktop_config.json) and Codex (~/.codex/config.toml). Keys move into the vault and
// the definitions keep placeholders; a plan never holds a key's value where it can be printed.
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { stringify } from "yaml";
import { BRAND } from "../brand.js";
import type { ConnectorDef } from "../connectors/schema.js";
import type { Core } from "../core/index.js";
import { SonbalError } from "../core/types.js";

export type ImportFrom = "claude" | "desktop" | "codex" | "file";
export const IMPORT_SOURCES: readonly ImportFrom[] = ["claude", "desktop", "codex"];

/** One server entry as another client has it (values included: never print a candidate). */
export interface ImportCandidate {
  from: ImportFrom; file: string; name: string;
  transport: "stdio" | "http" | "sse";
  command?: string; args?: string[]; env?: Record<string, string>; cwd?: string;
  url?: string; headers?: Record<string, string>;
  /** Codex: the variable holding a bearer token (its value is read from the environment given to readSources). */
  bearer_env?: { name: string; value?: string };
  /** Codex env_vars: passed through from the environment, nothing to move. */
  inherit?: string[];
}

export interface ImportItem {
  id: string;
  /** Where it was found: file#name, one per merged copy. */
  sources: string[];
  /** As it will be written: placeholders for keys; an unmoved maybe-secret shows as a marker. */
  def: Record<string, unknown>;
  secrets: Array<{ field: string; from: "env" | "header" | "arg" | "url" | "env_var" }>;
  /** Long values that look like keys but have no key-like name: named here, left in place unless --secret names them. */
  maybe_secrets: string[];
  trade_hints: string[];
  conflict?: "exists" | "renamed";
  notes: string[];
}
export interface ImportPlan { items: ImportItem[]; skipped: Array<{ source: string; name: string; reason: string }> }
export interface ImportResult { id: string; ok: boolean; tools: number; error?: string; trade_hints: string[]; skipped?: string }

/** The real definition and key values behind each item, out of sight of JSON.stringify. */
const hidden = new WeakMap<ImportItem, { def: Record<string, unknown>; values: Record<string, string> }>();

const SECRET_WORD = /token|key|secret|password|pass|auth|credential/i;
const HIDDEN_MARK = "<value kept: may be a key; move it with --secret NAME>";
const TRADE_WORD = /order|buy|sell|transfer|withdraw/i;
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const strings = (v: unknown): string[] | undefined => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined;
const stringMap = (v: unknown): Record<string, string> | undefined =>
  isRecord(v) ? Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string")) : undefined;

function fromJsonServers(from: ImportFrom, file: string, servers: unknown): ImportCandidate[] {
  if (!isRecord(servers)) return [];
  const out: ImportCandidate[] = [];
  for (const [name, raw] of Object.entries(servers)) {
    if (!isRecord(raw)) continue;
    const type = typeof raw.type === "string" ? raw.type : typeof raw.url === "string" ? "http" : "stdio";
    const transport = type === "sse" ? "sse" : type === "http" || type === "streamable-http" ? "http" : "stdio";
    const args = strings(raw.args), env = stringMap(raw.env), headers = stringMap(raw.headers);
    out.push({
      from, file, name, transport,
      ...(typeof raw.command === "string" ? { command: raw.command } : {}), ...(args ? { args } : {}), ...(env ? { env } : {}),
      ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
      ...(typeof raw.url === "string" ? { url: raw.url } : {}), ...(headers ? { headers } : {}),
    });
  }
  return out;
}

function readJson(file: string): unknown {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch (e) {
    throw new SonbalError("bad_request", `${file} is not valid JSON (${e instanceof Error ? e.message : String(e)})`);
  }
}

function claudeCode(file: string): ImportCandidate[] {
  const j = readJson(file);
  if (!isRecord(j)) return [];
  const out = fromJsonServers("claude", file, j.mcpServers);
  if (isRecord(j.projects)) for (const p of Object.values(j.projects)) if (isRecord(p)) out.push(...fromJsonServers("claude", file, p.mcpServers));
  return out;
}

function codex(file: string, env: Record<string, string | undefined>): ImportCandidate[] {
  let t: Record<string, unknown>;
  try { t = parseToml(readFileSync(file, "utf8")) as Record<string, unknown>; } catch (e) {
    throw new SonbalError("bad_request", `${file} is not valid TOML (${e instanceof Error ? e.message : String(e)})`);
  }
  if (!isRecord(t.mcp_servers)) return [];
  const out: ImportCandidate[] = [];
  for (const [name, raw] of Object.entries(t.mcp_servers)) {
    if (!isRecord(raw)) continue;
    const args = strings(raw.args), envMap = stringMap(raw.env), headers = stringMap(raw.http_headers), inherit = strings(raw.env_vars);
    const bearer = typeof raw.bearer_token_env_var === "string" ? raw.bearer_token_env_var : undefined;
    out.push({
      from: "codex", file, name, transport: typeof raw.url === "string" ? "http" : "stdio",
      ...(typeof raw.command === "string" ? { command: raw.command } : {}), ...(args ? { args } : {}), ...(envMap ? { env: envMap } : {}),
      ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
      ...(typeof raw.url === "string" ? { url: raw.url } : {}), ...(headers ? { headers } : {}),
      ...(bearer ? { bearer_env: { name: bearer, ...(env[bearer] !== undefined ? { value: env[bearer] } : {}) } } : {}),
      ...(inherit?.length ? { inherit } : {}),
    });
  }
  return out;
}

/** Every server entry in the chosen clients' settings files (a missing file is skipped). */
export function readSources(o: { home: string; appData?: string; from?: string[]; file?: string; env?: Record<string, string | undefined> }): ImportCandidate[] {
  const env = o.env ?? process.env;
  if (o.file !== undefined) {
    if (!existsSync(o.file)) throw new SonbalError("bad_request", `${o.file} does not exist`);
    if (o.file.toLowerCase().endsWith(".toml")) return codex(o.file, env);
    const j = readJson(o.file);
    return isRecord(j) && isRecord(j.projects) ? claudeCode(o.file) : fromJsonServers("file", o.file, isRecord(j) ? j.mcpServers ?? j.servers : undefined);
  }
  const from = o.from?.length ? o.from : IMPORT_SOURCES;
  for (const f of from) if (!IMPORT_SOURCES.includes(f as ImportFrom)) throw new SonbalError("bad_request", `unknown source ${f}: use ${IMPORT_SOURCES.join(", ")}`);
  const appData = o.appData ?? process.env.APPDATA ?? join(o.home, process.platform === "darwin" ? "Library/Application Support" : ".config");
  const out: ImportCandidate[] = [];
  const claude = join(o.home, ".claude.json"), desktop = join(appData, "Claude", "claude_desktop_config.json"), cx = join(o.home, ".codex", "config.toml");
  if (from.includes("claude") && existsSync(claude)) out.push(...claudeCode(claude));
  if (from.includes("desktop") && existsSync(desktop)) { const j = readJson(desktop); out.push(...fromJsonServers("desktop", desktop, isRecord(j) ? j.mcpServers : undefined)); }
  if (from.includes("codex") && existsSync(cx)) out.push(...codex(cx, env));
  return out;
}

const idOf = (name: string): string => (name.toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^_+|_+$/g, "") || "server").slice(0, 32);
const fieldOf = (name: string): string => name.toLowerCase().replace(/^-+/, "").replace(/[^a-z0-9_]/g, "_").replace(/^_+|_+$/g, "") || "key";
const looksRandom = (v: string): boolean => v.length >= 32 && /[a-z]/i.test(v) && /\d/.test(v) && !/[\s/\\]/.test(v) && !/^https?:/i.test(v);

/** Same server: same command, args, url and env names and values. */
const fingerprint = (c: ImportCandidate): string => createHash("sha256").update(JSON.stringify([
  c.transport, c.command ?? "", c.args ?? [], c.url ?? "", Object.entries(c.env ?? {}).sort(), Object.entries(c.headers ?? {}).sort(), c.bearer_env?.name ?? "",
])).digest("hex");

/** Turns a candidate into a definition with placeholders, collecting key values. */
function convert(c: ImportCandidate, id: string, force: Set<string>): { item: Omit<ImportItem, "id" | "sources" | "conflict">; def: Record<string, unknown>; values: Record<string, string> } {
  const values: Record<string, string> = {}, secrets: ImportItem["secrets"] = [], maybe: string[] = [], notes: string[] = [];
  const shown: Record<string, unknown> = {};
  const take = (name: string, value: string, from: ImportItem["secrets"][number]["from"]): string => {
    let field = fieldOf(name);
    for (let n = 2; Object.hasOwn(values, field) && values[field] !== value; n++) field = `${fieldOf(name)}_${n}`;
    if (!Object.hasOwn(values, field)) { values[field] = value; secrets.push({ field, from }); }
    return `{{secret.${field}}}`;
  };
  const named = (name: string): boolean => SECRET_WORD.test(name) || force.has(name) || force.has(name.toUpperCase());
  /** A URL with its password and key-named query values moved into the vault (anything else kept as it was). */
  const urlOf = (raw: string, from: "url" | "arg"): string => {
    let u: URL;
    try { u = new URL(raw); } catch { return raw; }
    if (!/^https?:$/.test(u.protocol)) return raw;
    const user = u.username ? `${u.username}${u.password ? `:${take(`${decodeURIComponent(u.username)}_password`, decodeURIComponent(u.password), from)}` : ""}@` : "";
    const entries = [...u.searchParams.entries()];
    const query = entries.length ? `?${entries.map(([k, v]) => `${encodeURIComponent(k)}=${named(k) ? take(k, v, from) : encodeURIComponent(v)}`).join("&")}` : "";
    return `${u.protocol}//${user}${u.host}${u.pathname}${query}${u.hash}`;
  };
  /** "Name: value" (a header given as an argument): the value moves when the name is a key's or Authorization. */
  const headerArg = (raw: string): string | undefined => {
    const m = /^([A-Za-z0-9_-]+):\s*(.+)$/.exec(raw);
    if (!m || !(/^authorization$/i.test(m[1]!) || named(m[1]!))) return undefined;
    const scheme = /^(Bearer|Basic|Token)\s+(.+)$/i.exec(m[2]!);
    return `${m[1]}: ${scheme ? `${scheme[1]} ${take(m[1]!, scheme[2]!, "arg")}` : take(m[1]!, m[2]!, "arg")}`;
  };

  const def: Record<string, unknown> = { [BRAND.formatKey]: 1, id, kind: "mcp", title: c.name, transport: c.transport === "sse" ? "http" : c.transport };
  if (c.transport === "stdio") {
    def.command = c.command;
    if (c.args?.length) {
      const args = [...c.args], showArgs = [...c.args];
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        const eq = /^(--?[A-Za-z0-9_-]+)=(.+)$/.exec(a);
        if (eq && named(eq[1]!.replace(/^-+/, ""))) { args[i] = showArgs[i] = `${eq[1]}=${take(eq[1]!, eq[2]!, "arg")}`; continue; }
        const flag = /^--?([A-Za-z0-9_-]+)$/.exec(a);
        if (flag && named(flag[1]!) && i + 1 < args.length) {
          args[i + 1] = showArgs[i + 1] = take(flag[1]!, args[i + 1]!, "arg"); i++; continue;
        }
        const header = headerArg(a);
        if (header !== undefined) { args[i] = showArgs[i] = header; continue; }
        if (/^https?:\/\//i.test(a)) { args[i] = showArgs[i] = urlOf(a, "arg"); continue; }
        if (looksRandom(a)) { maybe.push(`arg ${i + 1}`); showArgs[i] = HIDDEN_MARK; }
      }
      def.args = args; shown.args = showArgs;
    }
    if (c.cwd !== undefined) def.cwd = c.cwd;
  } else {
    def.url = urlOf(c.url ?? "", "url");
    const headers: Record<string, string> = {}, showHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(c.headers ?? {})) {
      if (/^authorization$/i.test(k) || named(k)) {
        const m = /^(Bearer|Basic|Token)\s+(.+)$/i.exec(v);
        headers[k] = showHeaders[k] = m ? `${m[1]} ${take(k, m[2]!, "header")}` : take(k, v, "header");
      } else if (looksRandom(v)) { headers[k] = v; showHeaders[k] = HIDDEN_MARK; maybe.push(`header ${k}`); } else headers[k] = showHeaders[k] = v;
    }
    if (c.bearer_env) {
      if (c.bearer_env.value !== undefined) headers.Authorization = showHeaders.Authorization = `Bearer ${take(c.bearer_env.name, c.bearer_env.value, "env_var")}`;
      else notes.push(`${c.bearer_env.name} (its bearer token) is not set here: set it with ${BRAND.cli} secret set ${id} ${fieldOf(c.bearer_env.name)} and add the Authorization header`);
    }
    if (Object.keys(headers).length) { def.headers = headers; shown.headers = showHeaders; }
    if (c.transport === "sse") notes.push("an SSE server: imported as http (Streamable HTTP); it may not answer");
  }
  if (c.env && Object.keys(c.env).length) {
    const env: Record<string, string> = {}, showEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(c.env)) {
      if (named(k)) env[k] = showEnv[k] = take(k, v, "env");
      else if (looksRandom(v)) { env[k] = v; showEnv[k] = HIDDEN_MARK; maybe.push(`env ${k}`); } else env[k] = showEnv[k] = v;
    }
    def.env = env; shown.env = showEnv;
  }
  if (c.inherit?.length) notes.push(`${c.inherit.join(", ")} pass through from ${BRAND.product}'s own environment`);
  if (secrets.length) def.credentials = Object.fromEntries(secrets.map((s) => [s.field, { label: s.field }]));
  // Last guard: nothing shown may still hold a value that moved to the vault.
  const moved = Object.values(values).filter((v) => v.length >= 4);
  const guard = (v: unknown): unknown => typeof v === "string" ? (moved.some((m) => v.includes(m)) ? HIDDEN_MARK : v)
    : Array.isArray(v) ? v.map(guard) : v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, guard(x)])) : v;
  return { item: { def: guard({ ...def, ...shown }) as Record<string, unknown>, secrets, maybe_secrets: maybe, trade_hints: [], notes }, def, values };
}

/** What import would do: ids, placeholders, conflicts, skipped entries. Values stay out of the returned object. */
export function planImport(cands: ImportCandidate[], o: { existing: string[]; only?: string[]; forceSecret?: string[] }): ImportPlan {
  const skipped: ImportPlan["skipped"] = [];
  const groups = new Map<string, { c: ImportCandidate; sources: string[] }>();
  for (const c of cands) {
    const source = `${c.file}#${c.name}`;
    if (c.name.toLowerCase() === BRAND.serverName || c.command === BRAND.cli) { skipped.push({ source, name: c.name, reason: `${BRAND.product} itself` }); continue; }
    if (c.transport === "sse") { skipped.push({ source, name: c.name, reason: "SSE servers are not supported; only stdio and Streamable HTTP" }); continue; }
    if (c.transport === "stdio" && !c.command) { skipped.push({ source, name: c.name, reason: "no command" }); continue; }
    const fp = `${idOf(c.name)}:${fingerprint(c)}`;
    const g = groups.get(fp);
    if (g) g.sources.push(source); else groups.set(fp, { c, sources: [source] });
  }
  const taken = new Set<string>(), existing = new Set(o.existing), force = new Set(o.forceSecret ?? []);
  const items: ImportItem[] = [];
  for (const { c, sources } of groups.values()) {
    const base = idOf(c.name);
    let id = base, conflict: ImportItem["conflict"];
    for (let n = 2; taken.has(id); n++) { id = `${base.slice(0, 29)}_${n}`; conflict = "renamed"; }
    taken.add(id);
    if (existing.has(id)) conflict = "exists";
    const { item, def, values } = convert(c, id, force);
    const full: ImportItem = { id, sources, ...item, ...(conflict ? { conflict } : {}) };
    hidden.set(full, { def, values });
    items.push(full);
  }
  const only = o.only?.length ? new Set(o.only) : undefined;
  return { items: only ? items.filter((i) => only.has(i.id)) : items, skipped };
}

/**
 * Writes each planned server (an existing id is left alone), stores its keys, and fetches its tool list unless
 * fetchTools is false. Returns per server how it went, with tool names that look like trades.
 */
export async function applyImport(plan: ImportPlan, core: Core, o: { fetchTools?: boolean } = {}): Promise<ImportResult[]> {
  const out: ImportResult[] = [];
  for (const item of plan.items) {
    const h = hidden.get(item);
    if (!h) { out.push({ id: item.id, ok: false, tools: 0, error: "not from this plan", trade_hints: [] }); continue; }
    if (item.conflict === "exists" || core.registry.get(item.id)) { out.push({ id: item.id, ok: false, tools: 0, trade_hints: [], skipped: `${item.id} already exists; remove it first or import under another name` }); continue; }
    for (const [field, value] of Object.entries(h.values)) await core.vault.set(item.id, "default", field, value, { source: "cli", secret: true });
    const r = core.registry.add(item.id, stringify(h.def));
    if (!r.ok) { out.push({ id: item.id, ok: false, tools: 0, error: r.errors.map((e) => e.message).join("; "), trade_hints: [] }); continue; }
    if (o.fetchTools === false) { out.push({ id: item.id, ok: true, tools: 0, trade_hints: [] }); continue; }
    const entry = await core.mcpCatalog.refresh(item.id).catch(() => core.mcpCatalog.get(item.id));
    const names = entry?.tools.map((t) => t.name) ?? [];
    const hints = names.filter((n) => TRADE_WORD.test(n));
    item.trade_hints = hints;
    out.push({ id: item.id, ok: entry?.error === undefined, tools: names.length, ...(entry?.error !== undefined ? { error: entry.error } : {}), trade_hints: hints });
  }
  return out;
}
