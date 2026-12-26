// The tool lists of the external MCP servers (design 7 section 5.2), kept in state/mcp-catalog.json so that find,
// describe and the tool list never start a server. A list is fetched when a definition is new or changed (its
// fingerprint), and again when the server says its tools changed. Under policy.extensions: confirm a new or changed
// definition is not started, not even to list its tools, until the owner confirms it (design 13.1).
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { BRAND } from "../brand.js";
import type { ConnectorDef } from "../connectors/schema.js";
import { SonbalError } from "../core/types.js";
import { writeDurable } from "../core/durable.js";
import type { Core } from "../core/index.js";
import type { SessionInfo } from "../core/types.js";

export interface CatalogTool { name: string; description: string; inputSchema: object; annotations?: ToolAnnotations }
export interface CatalogEntry { id: string; fingerprint: string; fetched_at: number; tools: CatalogTool[]; error?: string; /** Failed fetches in a row. */ failures?: number }

export const WAITING_CONFIRM = "waiting for confirmation on the admin page (policy.extensions is confirm): it is not started until then";
const SESSION: SessionInfo = { id: "mcp-catalog", client: BRAND.cli, route: "cli", capabilities: {} };
/**
 * A list that failed for any other reason (the server was unreachable, say at a hub's start) is fetched again this
 * long after its last try. Without it a failed list stayed empty until the definition changed: the server's tools
 * were never listed, so no call started it again. The wait doubles with each failure in a row, up to 16 times (80
 * minutes), so a server that refuses (a 403 from its firewall) is not asked every five minutes all day.
 */
export const RETRY_FAILED_MS = 5 * 60_000;
const RETRY_MAX_DOUBLINGS = 4;
export const retryWaitMs = (failures: number): number => RETRY_FAILED_MS * 2 ** Math.min(Math.max(failures - 1, 0), RETRY_MAX_DOUBLINGS);

/** sha256 of the definition with its keys sorted: the placeholders, never key values. */
export function fingerprintOf(def: ConnectorDef): string {
  const canon = (v: unknown): unknown => Array.isArray(v) ? v.map(canon)
    : v !== null && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v;
  return createHash("sha256").update(JSON.stringify(canon(def))).digest("hex");
}

/** How long a call waits for a failed list that is fetched again because it was asked for. */
export const ASKED_WAIT_MS = 10_000;

/** How often a server's own tools/list_changed may start a fetch. */
export const NOTIFY_PACE_MS = 10_000;
const sameList = (a: CatalogEntry, b: CatalogEntry): boolean =>
  a.fingerprint === b.fingerprint && a.error === b.error && JSON.stringify(a.tools) === JSON.stringify(b.tools);

export class McpCatalog extends EventEmitter {
  private entries: Record<string, CatalogEntry>;
  private confirmed: Record<string, string>;   // id -> the fingerprint the owner confirmed
  private readonly inflight = new Map<string, Promise<CatalogEntry>>();
  private readonly queued = new Map<string, Promise<CatalogEntry>>();
  private readonly file: string;
  private readonly confirmFile: string;

  constructor(private readonly core: Core) {
    super();
    this.file = join(core.paths.state, "mcp-catalog.json");
    this.confirmFile = join(core.paths.state, "mcp-confirmed.json");
    this.entries = readJson(this.file);
    this.confirmed = readJson(this.confirmFile);
    core.registry.on("changed", () => this.sync());
    core.mcp.on("tools_changed", (id: string) => this.serverChanged(id));
    // A list that failed (a key not registered yet, a server that would not start) is fetched again when keys change
    // or the confirm policy does.
    const retry = (): void => this.retryAll();
    core.vault.on("changed", retry);
    core.config.on("change", retry);
    this.on("changed", () => core.registry.exposureChanged());
    this.sync();
    this.timer = setInterval(() => this.retryFailed(), RETRY_FAILED_MS);
    this.timer.unref?.();
  }

  private readonly timer: ReturnType<typeof setInterval>;

  /**
   * Fetches every failed list again now: something it may have failed for has changed (a key, the confirm policy), or
   * the program has only now come up (its own address, which a sign-in needs, was not known at the first try).
   */
  retryAll(): void {
    this.sync();   // one just signed in to has no list yet
    for (const e of Object.values(this.entries)) if (e.error !== undefined && !this.inflight.has(e.id) && !this.core.registry.needsSignIn(e.id)) void this.refresh(e.id).catch(() => undefined);
    // A fetch running now may have started before the change: look again once it ends.
    for (const [id, job] of this.inflight) {
      void job.then((e) => { if (e.error !== undefined) void this.refresh(id).catch(() => undefined); }, () => undefined);
    }
  }

  /** Fetches again every failed list (not one waiting for confirmation) whose last try is RETRY_FAILED_MS old. */
  retryFailed(): void {
    const now = this.core.clock.now();
    for (const e of Object.values(this.entries)) {
      if (e.error === undefined || e.error === WAITING_CONFIRM || this.inflight.has(e.id) || this.core.registry.needsSignIn(e.id) || now - e.fetched_at < retryWaitMs(e.failures ?? 1)) continue;
      void this.refresh(e.id).catch(() => undefined);
    }
  }

  /**
   * Someone asks for this server now: a failed list is fetched again at once, not at its next turn (the user has just
   * started the phone's app). Answers the entry as it is then; a server that takes longer than ASKED_WAIT_MS goes on alone.
   */
  async asked(id: string): Promise<CatalogEntry | undefined> {
    const e = this.entries[id];
    if (e?.error === undefined || e.error === WAITING_CONFIRM || !this.core.registry.usable(id)) return e;
    this.core.mcp.lift(id);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((ok) => { timer = setTimeout(ok, ASKED_WAIT_MS); });
    await Promise.race([this.refresh(id).then(() => undefined, () => undefined), late]);
    clearTimeout(timer);
    return this.entries[id];
  }

  stop(): void {
    if (this.saving !== undefined) this.saveNow();
    clearInterval(this.timer);
    for (const t of this.paced.values()) clearTimeout(t);
    this.paced.clear();
  }

  /** A server's own "my tools changed": at most one fetch per NOTIFY_PACE_MS, so one that says it at every list does not loop. */
  private serverChanged(id: string): void {
    if (this.paced.has(id)) { this.again.add(id); return; }
    void this.refresh(id).catch(() => undefined);
    const t = setTimeout(() => {
      this.paced.delete(id);
      if (this.again.delete(id)) this.serverChanged(id);
    }, NOTIFY_PACE_MS);
    t.unref?.();
    this.paced.set(id, t);
  }
  private readonly paced = new Map<string, NodeJS.Timeout>();
  private readonly again = new Set<string>();

  get(id: string): CatalogEntry | undefined { return this.entries[id]; }
  all(): CatalogEntry[] { return Object.values(this.entries); }

  needsConfirm(id: string): boolean {
    const def = this.def(id);
    return def !== undefined && this.core.config.get().policy.extensions === "confirm" && this.confirmed[id] !== fingerprintOf(def);
  }

  confirm(id: string): void {
    const def = this.def(id);
    if (!def) return;
    this.confirmed[id] = fingerprintOf(def);
    writeDurable(this.confirmFile, JSON.stringify(this.confirmed, null, 1));
    void this.refresh(id);
  }

  /** Fetches `id`'s tool list (starting the server when it is not running) and stores it; a failure is stored as the entry's error. */
  refresh(id: string): Promise<CatalogEntry> {
    const running = this.inflight.get(id);
    if (running) {   // a change during a fetch gets its own fetch after it; one is enough for every change until it starts
      let next = this.queued.get(id);
      if (next === undefined) {
        const go = (): Promise<CatalogEntry> => { this.queued.delete(id); return this.refresh(id); };
        this.queued.set(id, next = running.then(go, go));
      }
      return next;
    }
    const job = this.fetch(id).finally(() => this.inflight.delete(id));
    this.inflight.set(id, job);
    return job;
  }

  private async fetch(id: string): Promise<CatalogEntry> {
    const def = this.def(id);
    if (!def) throw new Error(`${id} is not an external MCP server connector`);
    const fingerprint = fingerprintOf(def);
    let entry: CatalogEntry;
    if (this.needsConfirm(id)) entry = { id, fingerprint, fetched_at: this.core.clock.now(), tools: [], error: WAITING_CONFIRM };
    else {
      try {
        const tools = await this.core.mcp.listTools(id, SESSION);
        entry = {
          id, fingerprint, fetched_at: this.core.clock.now(),
          tools: tools.map((t) => ({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema, ...(t.annotations ? { annotations: t.annotations } : {}) })),
        };
      } catch (e) {
        const before = this.entries[id];
        const failures = before?.error !== undefined && before.fingerprint === fingerprint ? (before.failures ?? 1) + 1 : 1;
        entry = { id, fingerprint, fetched_at: this.core.clock.now(), 
          // A server that is only away (a phone that sleeps, a PC program that crashed) keeps the tools it last told.
          tools: before?.fingerprint === fingerprint && !(e instanceof SonbalError && e.cause === "not_configured") ? before.tools : [],
          error: this.core.redactor.redact(e instanceof Error ? e.message : String(e)), failures };
      }
    }
    if (this.def(id) === undefined) return entry;   // removed while fetching
    // The same list again (or the same failure) is no change: telling it would rebuild every session's tool list.
    const had = this.entries[id];
    if (had !== undefined && sameList(had, entry)) {
      had.fetched_at = entry.fetched_at;
      if (entry.failures !== undefined) had.failures = entry.failures;
      this.save();
      return had;
    }
    this.entries[id] = entry;
    this.save();
    this.emit("changed", id);
    return entry;
  }

  /** New and changed definitions get their lists; removed ones lose theirs. A server nobody signed in to is not contacted: it would only refuse. */
  private sync(): void {
    const ids = new Set<string>();
    for (const c of this.core.registry.list()) {
      if (c.def.kind !== "mcp") continue;
      ids.add(c.def.id);
      const e = this.entries[c.def.id];
      if (!e || e.fingerprint !== fingerprintOf(c.def)) {
        if (!this.inflight.has(c.def.id) && !this.core.registry.needsSignIn(c.def.id)) void this.refresh(c.def.id).catch(() => undefined);
      }
    }
    let removed = false;
    for (const id of Object.keys(this.entries)) if (!ids.has(id)) { delete this.entries[id]; removed = true; }
    if (removed) { this.save(); this.emit("changed"); }
  }

  private def(id: string): ConnectorDef | undefined {
    const d = this.core.registry.get(id)?.def;
    return d?.kind === "mcp" ? d : undefined;
  }

  /** Written once for all the lists that came in together (at a start, every server's), and at the stop. */
  private save(): void {
    this.saving ??= setImmediate(() => this.saveNow());
  }
  private saving: NodeJS.Immediate | undefined;

  private saveNow(): void {
    clearImmediate(this.saving);
    this.saving = undefined;
    try { writeDurable(this.file, JSON.stringify(this.entries)); } catch (e) { this.core.log.error(`saving the MCP tool lists failed: ${e instanceof Error ? e.message : String(e)}`); }
  }
}

function readJson<T>(file: string): Record<string, T> {
  try {
    const v = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, T> : {};
  } catch { return {}; }
}
