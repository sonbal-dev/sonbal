// Connector registry: reads built-in and user folders, applies overrides, hot-reloads and supports add/remove.
import { explained } from "./explain.js";
import { parseWindows } from "../core/limiter.js";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import type { ConfigStore } from "../core/config.js";
import { originOf, type EffectIndex } from "../core/effects.js";
import type { Notices } from "../core/notices.js";
import type { SecretBroker } from "../core/secrets.js";
import type { Vault } from "../core/vault.js";
import { SITE_NS } from "../core/site.js";
import type { CatalogEntry, CatalogInfo, ConnectorModule, ConnectorContext } from "./api.js";
import { declarativeModule } from "./declarative.js";
import { profileHost } from "./profiles.js";
import { ID_PATTERN, parseConnector, type ConnectorDef, type FormatError } from "./schema.js";
import { writeDurable } from "../core/durable.js";

export { BUILTIN_MODULES } from "./builtin.js";

export interface LoadedConnector { def: ConnectorDef; module: ConnectorModule; builtin: boolean; source: string; overridesBuiltin: boolean }
export interface LoadError { source: string; id?: string; line?: number; message: string }

const DEBOUNCE_MS = 300;
const RETRY_MS = 5000;
const DEFAULT_PROFILE = "default";
const REFUSED_KINDS: Record<string, string> = {
  plugin: "User code plugins arrive in stage 2; use kind: http for now",
};

export interface RegistryOptions {
  builtinDir: string; userDir: string; builtinModules: Record<string, ConnectorModule>;
  config: ConfigStore; vault: Vault; broker: SecretBroker; notices: Notices; effects: EffectIndex;
  reservedToolNames?: string[];   // exposed names owned by core tools; a connector tool with the same name is not exposed
  /** The module of a kind: mcp connector (its tools come from the server's cached tool list); without it such a connector has no tools. */
  mcpModule?: (def: ConnectorDef) => ConnectorModule;
  /** Whether the user signed in to a kind: mcp connector whose definition says it needs that (oauth.required). */
  signedIn?: (id: string) => boolean;
}

/** `<dist>/connectors` next to the bundle, else `<repo>/connectors` when running from source. */
export function resolveBuiltinDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const bundled = join(here, "connectors");
  if (basename(dirname(here)) === "src" && !existsSync(bundled)) return join(here, "..", "..", "connectors");
  return bundled;
}

/**
 * A connector's catalog (its provider's own list of functions, CatalogEntry) from the file beside its definition:
 * `<id>/apis.json` for `<id>/connector.yaml`, `<id>.apis.json` for `<id>.yaml`. Absent: undefined. A file that is not
 * a list of entries with an id and a path is reported in `errs` and left out; the connector still loads.
 */
export function catalogFileOf(file: string): string {
  return basename(file) === "connector.yaml" ? join(dirname(file), "apis.json") : file.replace(/\.yaml$/, ".apis.json");
}

/**
 * apis.json: a list of entries, or {as_of, source, docs, apis: [entries]} that also says where the list came from.
 */
function readCatalog(file: string, id: string, errs: LoadError[]): { catalog: CatalogEntry[]; info?: CatalogInfo } | undefined {
  const path = catalogFileOf(file);
  if (!existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    const head = !Array.isArray(parsed) && typeof parsed === "object" && parsed !== null ? parsed as Record<string, unknown> : undefined;
    const rows = head ? head.apis : parsed;
    if (!Array.isArray(rows)) throw new Error("it is neither a JSON list nor an object with an apis list");
    const bad = rows.findIndex((r) => typeof r !== "object" || r === null || typeof (r as CatalogEntry).id !== "string" || typeof (r as CatalogEntry).path !== "string");
    if (bad >= 0) throw new Error(`entry ${bad} has no string id and path`);
    rows.forEach((r: CatalogEntry, i) => {
      if (r.limit === undefined) return;
      try { parseWindows(String(r.limit)); } catch { throw new Error(`entry ${i} (${r.id}) has limit "${String(r.limit)}", which is not a rate limit such as 2/s`); }
    });
    const info: CatalogInfo = {};
    for (const k of ["as_of", "source", "docs"] as const) if (typeof head?.[k] === "string") info[k] = head[k] as string;
    return { catalog: rows as CatalogEntry[], ...(Object.keys(info).length ? { info } : {}) };
  } catch (e) {
    errs.push({ source: path, id, message: `API list left out: ${(e as Error).message}` });
    return undefined;
  }
}

const frozen = <T>(v: T): T => {
  if (typeof v === "object" && v !== null && !Object.isFrozen(v)) { Object.freeze(v); for (const x of Object.values(v)) frozen(x); }
  return v;
};
/**
 * The parsed form of each definition file by its text: a reload (one added connector reloads both folders) parses only
 * what changed, instead of holding every other call for the time all of them take. Frozen, since registries share it.
 */
const PARSED = new Map<string, { text: string; parsed: ReturnType<typeof parseConnector> }>();
function parsedOnce(file: string, text: string, id: string): ReturnType<typeof parseConnector> {
  const known = PARSED.get(file);
  if (known?.text === text) return known.parsed;
  const parsed = frozen(parseConnector(text, id));
  PARSED.set(file, { text, parsed });
  return parsed;
}

/** Source files of one folder: `<id>.yaml` and `<id>/connector.yaml`. A plain file wins over a folder of the same id. */
function scan(dir: string): Array<{ id: string; file: string }> {
  let names: string[];
  try { names = readdirSync(dir).sort(); } catch { return []; }
  const out = new Map<string, string>();
  for (const n of names) if (n.endsWith(".yaml")) out.set(n.slice(0, -5), join(dir, n));
  for (const n of names) {
    const f = join(dir, n, "connector.yaml");
    if (!n.endsWith(".yaml") && !out.has(n) && existsSync(f)) out.set(n, f);
  }
  return [...out].map(([id, file]) => ({ id, file }));
}

export class Registry extends EventEmitter {
  private builtins = new Map<string, LoadedConnector>();
  private users = new Map<string, LoadedConnector>();
  private errs: LoadError[] = [];
  private reported = new Map<string, string>();
  private signature?: string;
  private watcher?: FSWatcher;
  private timer?: NodeJS.Timeout;
  private active?: { builtins: unknown; users: unknown; disabled: unknown; list: LoadedConnector[]; byId: Map<string, LoadedConnector> };
  private exposure: Array<{ name: string; id: string; tool: string }> = [];
  private clashes: LoadError[] = [];
  private watchErr?: LoadError;
  private fault?: LoadError;
  private wantWatch = false;
  private listening = false;
  private retry?: NodeJS.Timeout;
  private readonly onConfig = (): void => this.refresh();

  constructor(private readonly o: RegistryOptions) {
    super();
    this.load();
  }

  load(): void {
    this.fault = undefined;
    this.loadFiles();
    if (this.wantWatch && !this.watcher) this.arm();
  }

  private loadFiles(): void {
    const errs: LoadError[] = [];
    const builtins = new Map<string, LoadedConnector>();
    for (const { id, file } of scan(this.o.builtinDir)) {
      const r = this.read(id, file, true, undefined, errs);
      if (r) builtins.set(id, r);
    }
    const users = new Map<string, LoadedConnector>();
    for (const { id, file } of scan(this.o.userDir)) {
      const r = this.read(id, file, false, builtins.get(id), errs);
      if (r) users.set(id, r);
      else if (this.users.has(id)) users.set(id, this.users.get(id)!); // a broken file keeps the previous definition
    }
    this.builtins = builtins;
    this.users = users;
    this.errs = errs;
    this.report(errs);
    this.refresh();
  }

  watch(): void {
    this.wantWatch = true;
    if (!this.listening) { this.listening = true; this.o.config.on("change", this.onConfig); }
    if (!this.watcher) this.arm();
  }

  close(): void {
    this.wantWatch = false;
    clearTimeout(this.timer);
    clearTimeout(this.retry);
    this.stopWatcher();
    if (this.listening) { this.listening = false; this.o.config.off("change", this.onConfig); }
  }

  /** Starts the folder watcher; a failure is recorded, reported and retried, never thrown. */
  private arm(): void {
    try {
      mkdirSync(this.o.userDir, { recursive: true });
      const w = watch(this.o.userDir, { recursive: true }, () => {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          try { this.load(); } catch (e) { this.setFault(`reload failed: ${(e as Error).message}`); }
        }, DEBOUNCE_MS);
      });
      w.on("error", (e) => { this.stopWatcher(); this.watchFailed(`folder watcher stopped: ${e.message}`); });
      this.watcher = w;
      this.watchErr = undefined;
    } catch (e) {
      this.watcher = undefined;
      this.watchFailed(`cannot watch the connector folder: ${(e as Error).message}`);
    }
  }

  private watchFailed(message: string): void {
    const first = this.watchErr?.message !== message;
    this.watchErr = { source: this.o.userDir, message };
    if (first) this.tell(message);
    clearTimeout(this.retry);
    if (this.wantWatch) {
      this.retry = setTimeout(() => { if (this.wantWatch && !this.watcher) this.arm(); }, RETRY_MS);
      this.retry.unref();
    }
  }

  private setFault(message: string): void {
    this.fault = { source: this.o.userDir, message };
    this.tell(message);
  }

  private tell(message: string): void {
    void this.o.notices.add({ kind: "connector_invalid", message: `Connector folder: ${message}` }).catch(() => {});
  }

  private stopWatcher(): void {
    this.watcher?.close();
    this.watcher = undefined;
  }

  get(id: string): LoadedConnector | undefined {
    return this.activeNow().byId.get(id);
  }

  /** The user's own definitions that loaded (including an override of a built-in one), with the file each came from. */
  userDefinitions(): LoadedConnector[] {
    return [...this.users.values()];
  }

  /** Active connectors: the user definition wins over the built-in one; disabled ids are left out. */
  list(): LoadedConnector[] {
    return [...this.activeNow().list];   // a copy: callers sort it
  }

  /** list() and get(), worked out again only when the definitions or connectors.disabled changed (get runs many times a call). */
  private activeNow(): { list: LoadedConnector[]; byId: Map<string, LoadedConnector> } {
    const disabled = this.o.config.get().connectors.disabled;
    const a = this.active;
    if (a !== undefined && a.builtins === this.builtins && a.users === this.users && a.disabled === disabled) return a;
    const off = new Set(disabled);
    const all = new Map<string, LoadedConnector>([...this.builtins, ...this.users]);
    const list = [...all.values()].filter((c) => !off.has(c.def.id)).sort((x, y) => x.def.id.localeCompare(y.def.id));
    const byId = new Map<string, LoadedConnector>();
    for (const c of list) if (!byId.has(c.def.id)) byId.set(c.def.id, c);
    this.active = { builtins: this.builtins, users: this.users, disabled, list, byId };
    return this.active;
  }

  /** Connectors switched off in the config (connectors.disabled) that exist, so an agent can still be told about them. */
  disabledIds(): string[] {
    const known = new Set([...this.builtins.keys(), ...this.users.keys()]);
    return this.o.config.get().connectors.disabled.filter((id) => known.has(id)).sort();
  }

  allDefs(): Array<{ def: ConnectorDef; builtin: boolean }> {
    return [...this.builtins.values(), ...this.users.values()].map((c) => ({ def: c.def, builtin: c.builtin }));
  }

  errors(): LoadError[] {
    return [...this.errs, ...this.clashes, ...(this.watchErr ? [this.watchErr] : []), ...(this.fault ? [this.fault] : [])];
  }

  /** Tool names exposed to agents (`<id>_<tool>`), after removing collisions. */
  exposedTools(): Array<{ name: string; id: string; tool: string }> { return this.exposure; }

  /** A connector's tools changed outside its definition (an MCP server's tool list): recompute names and tell listeners. */
  exposureChanged(): void {
    this.computeExposure();
    this.emit("changed");
  }

  /**
   * The hosts a connector's keys belong to. For a built-in id these are the built-in definition's hosts, also when a
   * user definition overrides it, so a key sent to an override's other host is noticed as a new host.
   */
  ownerHosts(id: string): string[] {
    const c = this.builtins.get(id) ?? this.users.get(id);
    // An external MCP server's keys belong to its own addresses: its url and second_url, or mcp:<id> for a local (stdio) server.
    if (c?.def.kind === "mcp") {
      if (c.def.transport !== "http" || c.def.url === undefined) return [`mcp:${id}`];
      return c.def.second_url === undefined ? [c.def.url] : [c.def.url, c.def.second_url];
    }
    return Object.values(c?.def.hosts ?? {});
  }

  /**
   * Whether a non-default profile may use the default profile's value of a field:
   * - never for an identity field (`secret: false` with `profiles: true`, e.g. an account number);
   * - never when the profile goes to a different host than the default profile (e.g. a paper-trading or test host):
   *   the default keys belong to the default host;
   * - otherwise yes: profiles on the same host share keys (`profiles: true` means a field may differ, not must).
   */
  borrowsDefault(id: string, profile: string, field: string): boolean {
    if (id === SITE_NS) return false;   // a site sign-in never takes another site's value
    const def = this.get(id)?.def;
    if (!def) return true;
    const creds = def.credentials ?? {};
    const decl = Object.hasOwn(creds, field) ? creds[field] : undefined;
    if (decl?.profiles === true && decl.secret === false) return false;
    return !otherHost(def, profile);
  }

  /**
   * True when every required credential resolves for at least one profile (or none is required). A bundle is usable
   * when at least one of its members is (members that are bundles count through their own members; a cycle counts
   * as not usable).
   */
  /** An MCP server that does nothing before the user signs in, and they have not. */
  needsSignIn(id: string): boolean {
    const def = this.get(id)?.def;
    return def?.kind === "mcp" && typeof def.oauth === "object" && def.oauth.required === true && this.o.signedIn?.(id) !== true;
  }

  usable(id: string): boolean {
    return this.usableFrom(id, new Set());
  }

  private usableFrom(id: string, seen: ReadonlySet<string>): boolean {
    const def = this.get(id)?.def;
    if (!def || seen.has(id)) return false;
    if (def.kind === "bundle") {
      const next = new Set([...seen, id]);
      return (def.members ?? []).some((m) => this.usableFrom(m, next));
    }
    if (this.needsSignIn(id)) return false;
    const required = Object.entries(def.credentials ?? {}).filter(([, c]) => c.required !== false).map(([f]) => f);
    if (required.length === 0) return true;
    const profiles = new Set([DEFAULT_PROFILE, ...this.o.vault.profiles(id)]);
    return [...profiles].some((p) => required.every((f) => this.o.vault.resolveField(id, p, f) !== undefined));
  }

  /** `catalog`: the API list to keep beside the definition (`<id>.apis.json`); a later add without one keeps the file. */
  add(id: string, definition: string | Record<string, unknown>, catalog?: unknown): { ok: true; source: string; tools: string[]; warnings: string[] } | { ok: false; errors: FormatError[] } {
    if (!ID_PATTERN.test(id)) return { ok: false, errors: [{ message: `id "${id}" must be lowercase letters, digits and underscores` }] };
    const text = typeof definition === "string" ? definition : stringify(definition);
    const parsed = parseConnector(text, id);
    if (!parsed.def) return { ok: false, errors: parsed.errors };
    const refused = REFUSED_KINDS[parsed.def.kind];
    if (refused) return { ok: false, errors: [{ line: kindLine(text), message: refused }] };
    const problem = this.overrideProblem(parsed.def, text);
    if (problem) return { ok: false, errors: [problem] };

    const source = join(this.o.userDir, `${id}.yaml`);
    mkdirSync(this.o.userDir, { recursive: true });
    writeDurable(source, text);   // whole or not at all, and kept across a crash
    if (catalog !== undefined) writeDurable(catalogFileOf(source), `${JSON.stringify(catalog)}\n`);
    this.load();
    const warnings: string[] = [];
    if (this.builtins.has(id)) warnings.push(`This replaces the built-in connector "${id}".`);
    if (Object.hasOwn(this.o.builtinModules, id)) warnings.push(`This keeps the built-in code for "${id}"; its hosts stay those of the built-in, and its credential fields should too.`);
    const isBundle = parsed.def.kind === "bundle";
    if (isBundle && !Object.hasOwn(this.o.builtinModules, id)) {
      warnings.push(`A bundle gets its tools from built-in code, and there is none for "${id}", so ${id} has no tools.`);
    }
    if (isBundle) {
      const unknown = (parsed.def.members ?? []).filter((m) => !this.get(m));
      if (unknown.length) warnings.push(`Members not available (unknown or disabled): ${unknown.join(", ")}.`);
    }
    if (this.o.config.get().connectors.disabled.includes(id)) warnings.push(`${id} is disabled in config (connectors.disabled), so it is not available yet.`);
    else if (isBundle && !this.usable(id)) warnings.push(`None of the members of ${id} (${(parsed.def.members ?? []).join(", ")}) is usable yet; use secret_request on a member to ask the user for its keys.`);
    else if (!this.usable(id)) warnings.push(`No key is registered for ${id} yet; use secret_request to ask the user for it.`);
    void this.o.notices.add({ kind: "connector_added", connector: id, message: `Connector ${id} was added.` }).catch(() => {});
    for (const e of this.clashes) if (e.id === id) warnings.push(e.message);
    return { ok: true, source, tools: this.exposure.filter((t) => t.id === id).map((t) => t.name), warnings };
  }

  remove(id: string): { ok: boolean; message: string } {
    if (!ID_PATTERN.test(id)) return { ok: false, message: `"${id}" is not a valid connector id.` };
    const file = join(this.o.userDir, `${id}.yaml`), dir = join(this.o.userDir, id);
    const hasFile = existsSync(file), hasDir = existsSync(join(dir, "connector.yaml"));
    if (!hasFile && !hasDir) {
      if (this.builtins.has(id)) {
        return { ok: false, message: `${id} is built in and cannot be removed. To hide it, add "${id}" to connectors.disabled in the config file.` };
      }
      return { ok: false, message: `No user connector named "${id}".` };
    }
    if (hasFile) { rmSync(file, { force: true }); rmSync(catalogFileOf(file), { force: true }); }
    if (hasDir) rmSync(dir, { recursive: true, force: true });
    this.users.delete(id);
    this.active = undefined;
    this.load();
    const back = this.builtins.has(id) ? ` The built-in ${id} is active again.` : "";
    return { ok: true, message: `Removed connector ${id}.${back}` };
  }

  /** Reads one source file into a LoadedConnector; problems are appended to `errs`. */
  private read(id: string, file: string, builtin: boolean, overrides: LoadedConnector | undefined, errs: LoadError[]): LoadedConnector | undefined {
    let text: string;
    try { text = readFileSync(file, "utf8"); } catch (e) {
      errs.push({ source: file, id, message: `cannot read file: ${(e as Error).message}` });
      return undefined;
    }
    const parsed = builtin ? parsedOnce(file, text, id) : parseConnector(text, id);
    if (!parsed.def) {
      for (const e of parsed.errors) errs.push({ source: file, id, ...(e.line !== undefined ? { line: e.line } : {}), message: e.message });
      return undefined;
    }
    const refused = REFUSED_KINDS[parsed.def.kind];
    if (refused && !builtin) {
      const line = kindLine(text);
      errs.push({ source: file, id, ...(line !== undefined ? { line } : {}), message: refused });
      return undefined;
    }
    const problem = overrides ? this.overrideProblem(parsed.def, text, overrides.def) : undefined;
    if (problem) {
      errs.push({ source: file, id, ...(problem.line !== undefined ? { line: problem.line } : {}), message: problem.message });
      return undefined;
    }
    const module = this.moduleFor(parsed.def);
    const read = module.catalog ? undefined : readCatalog(file, id, errs);
    // Without docs of its own, a list points to the connector's docs.
    const info = read && (read.info?.docs || !parsed.def.docs ? read.info : { ...read.info, docs: parsed.def.docs });
    const withCatalog = read ? { ...module, catalog: read.catalog, ...(info ? { catalogInfo: info } : {}) } : module;
    return { def: parsed.def, module: withCatalog, builtin, source: file, overridesBuiltin: overrides !== undefined };
  }

  /**
   * A user definition replacing a built-in that has code must keep the built-in's hosts: the code (signing, tokens)
   * would otherwise send the built-in's keys to hosts the built-in's money and effect rules never covered.
   */
  private overrideProblem(def: ConnectorDef, text: string, builtin = this.builtins.get(def.id)?.def): FormatError | undefined {
    if (!builtin || !Object.hasOwn(this.o.builtinModules, def.id)) return undefined;
    if (def.kind !== builtin.kind) {
      const line = keyLine(text, "kind");
      return {
        ...(line !== undefined ? { line } : {}),
        message: `kind must stay ${builtin.kind} as in the built-in ${def.id}, because its built-in code is kept. `
          + `To define another kind of connector, use a new id (e.g. ${def.id}_custom) instead of overriding ${def.id}.`,
      };
    }
    const norm = (hosts: Record<string, string>): string => JSON.stringify(Object.entries(hosts).map(([k, v]) => [k, originOf(v)]).sort());
    if (norm(def.hosts) !== norm(builtin.hosts)) {
      const line = keyLine(text, "hosts");
      const want = Object.entries(builtin.hosts).map(([k, v]) => `${k}: ${v}`).join(", ");
      return {
        ...(line !== undefined ? { line } : {}),
        message: `hosts must stay those of the built-in ${def.id} (${want}), because its built-in code is kept. `
          + `To use other hosts, copy the definition under a new id (e.g. ${def.id}_custom) instead of overriding ${def.id}.`,
      };
    }
    for (const [p, b] of Object.entries(builtin.profiles ?? {})) {
      if (b.host === undefined) continue;
      const got = Object.hasOwn(def.profiles ?? {}, p) ? def.profiles![p]!.host : undefined;
      if (got === b.host) continue;
      const line = keyLine(text, "profiles") ?? keyLine(text, "hosts");
      return {
        ...(line !== undefined ? { line } : {}),
        message: `profile "${p}" must keep host "${b.host}" as in the built-in ${def.id}, because its built-in code is kept. `
          + `To change profile hosts, copy the definition under a new id (e.g. ${def.id}_custom) instead of overriding ${def.id}.`,
      };
    }
    return undefined;
  }

  /** True when the connector runs built-in code (a built-in module), which alone may renew params after approval. */
  hasBuiltinCode(id: string): boolean {
    return Object.hasOwn(this.o.builtinModules, id);
  }

  /** The code module (if any) replaces prepare; softError and tools are merged with the declarative ones, module first. */
  private moduleFor(def: ConnectorDef): ConnectorModule {
    if (def.kind === "mcp") return this.o.mcpModule?.(def) ?? { tools: {} };
    const code = Object.hasOwn(this.o.builtinModules, def.id) ? this.o.builtinModules[def.id] : undefined;
    const decl = declarativeModule(def, (text, profile) => this.o.broker.compile(text, def.id, profile));
    if (!code) {
      // A definition without built-in code never renews params after approval (design 6.7: an approval covers one request).
      const { refresh: _never, ...plain } = decl as ConnectorModule;
      return { ...plain, tools: explained(plain.tools ?? {}) };
    }
    const softError = code.softError && decl.softError
      ? (data: unknown, res: Parameters<NonNullable<ConnectorModule["softError"]>>[1], info?: { profile: string }) => code.softError!(data, res, info) ?? decl.softError(data, res)
      : code.softError ?? decl.softError;
    const rewrite = code.rewrite?.bind(code), declared = decl.prepare;
    const around = Object.fromEntries(Object.entries(code.around ?? {}).flatMap(([name, wrap]) => {
      const t = decl.tools?.[name];
      return t === undefined ? [] : [[name, { ...t, handler: (args: Record<string, unknown>, ctx: ConnectorContext) => wrap((a) => t.handler(a, ctx), args, ctx) }]];
    }));
    return {
      ...code, prepare: code.prepare ?? (rewrite && declared ? async (req, ctx) => declared(await rewrite(req, ctx), ctx) : declared), softError, tools: explained({ ...decl.tools, ...around, ...code.tools }),
      ...(code.noData === undefined && decl.noData !== undefined ? { noData: decl.noData } : {}),
      // oauth2: renewing an expired sign-in token, unless the code handles retries itself.
      ...(code.retryHint === undefined && decl.retryHint !== undefined ? { retryHint: decl.retryHint } : {}),
      ...(code.rejectedForSure === undefined && decl.rejectedForSure !== undefined ? { rejectedForSure: decl.rejectedForSure } : {}),
    };
  }

  /** Feeds the effect index, then tells listeners if definitions or the disabled list changed. */
  private refresh(): void {
    this.o.effects.rebuild(this.allDefs());
    this.computeExposure();
    const sig = JSON.stringify([this.allDefs().map((d) => [d.builtin, d.def]), this.list().map((c) => c.def.id)]);
    const changed = this.signature !== undefined && sig !== this.signature;
    this.signature = sig;
    if (changed) this.emit("changed");
  }

  /** First claim wins: built-in before user, then id order. Reserved core names are never taken. */
  private computeExposure(): void {
    const taken = new Map<string, string>(), out: Array<{ name: string; id: string; tool: string }> = [], clashes: LoadError[] = [];
    for (const n of this.o.reservedToolNames ?? []) taken.set(n, "a core tool");
    const active = this.list().sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.def.id.localeCompare(b.def.id));
    for (const c of active) {
      for (const tool of toolNames(c)) {
        const name = `${c.def.id}_${tool}`, owner = taken.get(name);
        if (owner === undefined) { taken.set(name, c.def.id); out.push({ name, id: c.def.id, tool }); }
        else clashes.push({ source: c.source, id: c.def.id, message: `tool ${name} is not exposed: the name is already used by ${owner}` });
      }
    }
    this.exposure = out; this.clashes = clashes;
  }

  /** One connector_invalid notice per source whenever its set of problems changes. */
  private report(errs: LoadError[]): void {
    const now = new Map<string, LoadError[]>();
    for (const e of errs) now.set(e.source, [...(now.get(e.source) ?? []), e]);
    for (const [source, list] of now) {
      const key = JSON.stringify(list.map((e) => [e.line, e.message]));
      if (this.reported.get(source) === key) continue;
      const first = list[0]!;
      const where = first.line !== undefined ? ` (line ${first.line})` : "";
      void this.o.notices.add({
        kind: "connector_invalid", ...(first.id ? { connector: first.id } : {}),
        message: `Connector file ${basename(source)} is invalid${where}: ${first.message}`,
      }).catch(() => {});
    }
    this.reported = new Map([...now].map(([s, l]) => [s, JSON.stringify(l.map((e) => [e.line, e.message]))]));
  }
}

/**
 * True when a profile declares a host the default profile does not use. A profile's declared host is its own or its
 * family's (profileHost: "paper_fo" uses the host of a declared "paper"). The default profile's hosts follow
 * `resolveHost` for a request without a profile host: its own declared host when it has one; otherwise the host of
 * every route, the "default" host, and the only host when there is exactly one. When that set is empty the default
 * profile has no host at all, so a profile declaring its own host borrows nothing. A profile without a declared host
 * is never "other".
 */
function otherHost(def: ConnectorDef, profile: string): boolean {
  const hostOf = (p: string): string | undefined => profileHost(def, p);
  const own = hostOf(profile);
  if (own === undefined || !Object.hasOwn(def.hosts, own)) return false;
  const origin = (key: string): string => originOf(def.hosts[key]!);
  const declared = hostOf(DEFAULT_PROFILE);
  const keys = Object.keys(def.hosts);
  const base = new Set<string>();
  if (declared !== undefined && Object.hasOwn(def.hosts, declared)) base.add(declared);
  else {
    for (const r of def.routes ?? []) if (Object.hasOwn(def.hosts, r.host)) base.add(r.host);
    if (Object.hasOwn(def.hosts, "default")) base.add("default");
    if (keys.length === 1) base.add(keys[0]!);
  }
  return ![...base].some((k) => origin(k) === origin(own));
}

function keyLine(text: string, key: string): number | undefined {
  const i = text.search(new RegExp(`^${key}\\s*:`, "m"));
  return i < 0 ? undefined : text.slice(0, i).split("\n").length;
}

function kindLine(text: string): number | undefined {
  return keyLine(text, "kind");
}

function toolNames(c: LoadedConnector): string[] {
  const names = new Set<string>([...(c.def.tools ?? []).map((t) => t.name), ...Object.keys(c.module.tools ?? {})]);
  return [...names];
}
