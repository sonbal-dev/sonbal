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
import { writeDurable } from "../core/durable.js";
import type { Core } from "../core/index.js";
import type { SessionInfo } from "../core/types.js";

export interface CatalogTool { name: string; description: string; inputSchema: object; annotations?: ToolAnnotations }
export interface CatalogEntry { id: string; fingerprint: string; fetched_at: number; tools: CatalogTool[]; error?: string }

export const WAITING_CONFIRM = "waiting for confirmation on the admin page (policy.extensions is confirm): it is not started until then";
const SESSION: SessionInfo = { id: "mcp-catalog", client: BRAND.cli, route: "cli", capabilities: {} };

/** sha256 of the definition with its keys sorted: the placeholders, never key values. */
export function fingerprintOf(def: ConnectorDef): string {
  const canon = (v: unknown): unknown => Array.isArray(v) ? v.map(canon)
    : v !== null && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v;
  return createHash("sha256").update(JSON.stringify(canon(def))).digest("hex");
}

export class McpCatalog extends EventEmitter {
  private entries: Record<string, CatalogEntry>;
  private confirmed: Record<string, string>;   // id -> the fingerprint the owner confirmed
  private readonly inflight = new Map<string, Promise<CatalogEntry>>();
  private readonly file: string;
  private readonly confirmFile: string;

  constructor(private readonly core: Core) {
    super();
    this.file = join(core.paths.state, "mcp-catalog.json");
    this.confirmFile = join(core.paths.state, "mcp-confirmed.json");
    this.entries = readJson(this.file);
    this.confirmed = readJson(this.confirmFile);
    core.registry.on("changed", () => this.sync());
    core.mcp.on("tools_changed", (id: string) => { void this.refresh(id); });
    // A list that failed (a key not registered yet, a server that would not start) is fetched again when keys change
    // or the confirm policy does.
    const retry = (): void => {
      for (const e of Object.values(this.entries)) if (e.error !== undefined && !this.inflight.has(e.id)) void this.refresh(e.id).catch(() => undefined);
      // A fetch running now may have started before the change: look again once it ends.
      for (const [id, job] of this.inflight) {
        void job.then((e) => { if (e.error !== undefined) void this.refresh(id).catch(() => undefined); }, () => undefined);
      }
    };
    core.vault.on("changed", retry);
    core.config.on("change", retry);
    this.on("changed", () => core.registry.exposureChanged());
    this.sync();
  }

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
    if (running) return running.then(() => this.refresh(id));   // a change during a fetch gets its own fetch after it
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
        entry = { id, fingerprint, fetched_at: this.core.clock.now(), tools: [], error: this.core.redactor.redact(e instanceof Error ? e.message : String(e)) };
      }
    }
    if (this.def(id) === undefined) return entry;   // removed while fetching
    this.entries[id] = entry;
    this.save();
    this.emit("changed", id);
    return entry;
  }

  /** New and changed definitions get their lists; removed ones lose theirs. */
  private sync(): void {
    const ids = new Set<string>();
    for (const c of this.core.registry.list()) {
      if (c.def.kind !== "mcp") continue;
      ids.add(c.def.id);
      const e = this.entries[c.def.id];
      if (!e || e.fingerprint !== fingerprintOf(c.def)) {
        if (!this.inflight.has(c.def.id)) void this.refresh(c.def.id).catch(() => undefined);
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

  private save(): void {
    try { writeDurable(this.file, JSON.stringify(this.entries)); } catch (e) { this.core.log.error(`saving the MCP tool lists failed: ${e instanceof Error ? e.message : String(e)}`); }
  }
}

function readJson<T>(file: string): Record<string, T> {
  try {
    const v = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, T> : {};
  } catch { return {}; }
}
