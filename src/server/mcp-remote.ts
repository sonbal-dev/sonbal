// The hub side of external MCP servers (design 7 section 7): the catalogs attached PCs send, the tools they offer to
// the hub's sessions (a phone's claude.ai), and the call that runs one on its PC. A call never moves to another PC:
// the one it goes to is the `node` the caller names, else the PC this session last used for it, else the most recently
// active PC that has the server. A trade is approved here, on the hub, before the PC is asked.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "../attach/mirror.js";
import { BRAND } from "../brand.js";
import type { Core } from "../core/index.js";
import { type Effect, type Envelope, SonbalError, type SessionInfo } from "../core/types.js";
import { MCP_CALL, type HubCatalog, type HubCatalogServer } from "../attach/mcp-jobs.js";
import type { ProgressUpdate } from "../core/pipeline.js";
import type { JobHub } from "./jobs.js";
import type { NodeRecord } from "./nodes.js";
import { isRecord } from "../core/util.js";

export interface RemoteTool {
  name: string; connector: string; tool: string; description: string; inputSchema: object; effect: Effect; listed: boolean;
  /** false: the server has remote: false on its PC; only sessions relayed from that PC see and use it. */
  remote: boolean;
  node: { id: string; name: string; online: boolean; last_seen?: number };
}
export interface RemoteCallContext { session: SessionInfo; progress?: (p: ProgressUpdate) => void; signal?: AbortSignal }

/** How long past the server's own limit the hub waits for the PC's answer. */
const JOB_GRACE_S = 15;
const DEFAULT_TIMEOUT_S = 60;
const STATE_FILE = "hub-mcp.json";

/** The catalog a PC sent, checked: the shape the hub relies on, nothing else kept. */
export function parseCatalog(raw: unknown): HubCatalog {
  if (!isRecord(raw) || !Array.isArray(raw.servers)) throw new SonbalError("bad_request", "the catalog needs servers (a list)");
  const servers: HubCatalogServer[] = [];
  for (const s of raw.servers) {
    // A server that does not fit is left out; the PC's other servers still reach the hub.
    if (!isRecord(s) || typeof s.id !== "string" || !/^[a-z0-9_]{1,200}$/.test(s.id) || !Array.isArray(s.tools)) continue;
    const tools = s.tools.filter((t): t is Record<string, unknown> => isRecord(t) && typeof t.name === "string" && typeof t.tool === "string").map((t) => ({
      name: t.name as string, tool: t.tool as string, description: typeof t.description === "string" ? t.description : "",
      inputSchema: isRecord(t.inputSchema) ? t.inputSchema : { type: "object" },
      effect: (["read", "write", "trade"].includes(t.effect as string) ? t.effect : "write") as Effect, listed: t.listed === true,
    }));
    servers.push({
      id: s.id, ...(typeof s.title === "string" ? { title: s.title } : {}), remote: s.remote !== false,
      state: (typeof s.state === "string" ? s.state : "stopped") as HubCatalogServer["state"], tools,
      ...(typeof s.timeout_s === "number" && s.timeout_s > 0 && s.timeout_s <= 200 ? { timeout_s: s.timeout_s } : {}),
    });
  }
  return { servers };
}

export class HubMcp {
  private catalogs: Record<string, HubCatalog> = {};
  /** session id -> connector -> the PC it last used. */
  private readonly lastUsed = new Map<string, Map<string, string>>();
  private readonly file: string;

  constructor(private readonly core: Core, private readonly jobs: JobHub, private readonly nodes: { list(): NodeRecord[] }) {
    this.file = join(core.paths.state, STATE_FILE);
    if (existsSync(this.file)) {
      try {
        const raw = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
        if (isRecord(raw)) for (const [id, c] of Object.entries(raw)) { try { this.catalogs[id] = parseCatalog(c); } catch { /* dropped */ } }
      } catch (e) { core.log.warn(`the attached PCs' MCP server lists could not be read (${e instanceof Error ? e.message : String(e)}); they come again when the PCs connect`); }
    }
    jobs.onChange(() => this.prune());
  }

  /** Drops the catalogs of PCs no longer attached (revoked or detached); runs when the PCs change. */
  prune(): void {
    const known = new Set(this.nodes.list().map((n) => n.id));
    const gone = Object.keys(this.catalogs).filter((id) => !known.has(id));
    for (const id of gone) this.forget(id);
  }

  /** Stores a PC's catalog (the route checks its size); the hub's tool list follows. */
  setCatalog(nodeId: string, raw: unknown): HubCatalog {
    const c = parseCatalog(raw);
    const had = Object.hasOwn(this.catalogs, nodeId) ? this.catalogs[nodeId] : undefined;
    // A PC sends its list at every connect: the same one again is no change (it would rebuild every session's tool list).
    if (had !== undefined && JSON.stringify(had) === JSON.stringify(c)) return had;
    this.catalogs[nodeId] = c;
    this.save();
    this.core.registry.exposureChanged();
    return c;
  }

  /** A revoked PC's catalog goes with it. */
  forget(nodeId: string): void {
    if (!Object.hasOwn(this.catalogs, nodeId)) return;
    delete this.catalogs[nodeId];
    this.save();
    this.core.registry.exposureChanged();
  }

  private save(): void {
    writeAtomic(this.file, JSON.stringify(this.catalogs));
  }

  private online(nodeId: string): boolean {
    return this.jobs.pick(MCP_CALL, nodeId)?.id === nodeId;
  }

  /**
   * Every tool every known PC offers (a PC that is off keeps its tools; a call says it is off). A remote: false server's
   * tools are seen only by a session relayed from its own PC (`viewer.node`); "all" includes them for every caller.
   */
  tools(viewer: SessionInfo | "all" = "all"): RemoteTool[] {
    const known = new Map(this.nodes.list().map((n) => [n.id, n]));
    const out: RemoteTool[] = [];
    for (const [nodeId, c] of Object.entries(this.catalogs)) {
      const n = known.get(nodeId);
      if (!n) continue;
      const node = { id: n.id, name: n.name, online: this.online(n.id), ...(n.last_seen !== undefined ? { last_seen: n.last_seen } : {}) };
      for (const s of c.servers) {
        if (!s.remote && viewer !== "all" && viewer.node !== nodeId) continue;
        for (const t of s.tools) out.push({ name: t.name, connector: s.id, tool: t.tool, description: `${s.title ?? s.id} (on ${n.name}): ${t.description}`, inputSchema: t.inputSchema, effect: t.effect, listed: t.listed, remote: s.remote, node });
      }
    }
    return out;
  }

  /** The servers that PCs have but turned off for the hub (remote: false), by name, for a clear refusal. */
  private refusedServer(connector: string): string | undefined {
    for (const [nodeId, c] of Object.entries(this.catalogs)) {
      if (c.servers.some((s) => s.id === connector && !s.remote)) return this.nodes.list().find((n) => n.id === nodeId)?.name;
    }
    return undefined;
  }

  /** The tools with this name on each PC (one name can be on several PCs). */
  candidates(name: string, viewer: SessionInfo | "all" = "all"): RemoteTool[] {
    return this.tools(viewer).filter((t) => t.name === name);
  }

  /** Why a name is not a remote tool when a PC has its server turned off for the hub; undefined otherwise. */
  refusal(name: string): string | undefined {
    const id = Object.values(this.catalogs).flatMap((c) => c.servers).find((s) => name.startsWith(`${s.id}_`) && !s.remote)?.id;
    if (id === undefined) return undefined;
    return `${id} on ${this.refusedServer(id) ?? "a PC"} is turned off for use through the hub (remote: false in its definition on that PC)`;
  }

  timeoutOf(nodeId: string, connector: string): number {
    const s = this.catalogs[nodeId]?.servers.find((x) => x.id === connector);
    return s?.timeout_s ?? DEFAULT_TIMEOUT_S;
  }

  /**
   * Picks the PC for `name`: `node` (a PC name or id) when given; else the PC this session is relayed from, when it has
   * the server; else the one this session last used for it; else the most recently active PC that has it. Throws when
   * none fits; the PC may be off (the call then says so).
   */
  choose(name: string, session: SessionInfo, node?: string): RemoteTool {
    const all = this.candidates(name, session);
    if (all.length === 0) {
      const refused = this.refusal(name);
      if (refused !== undefined && this.candidates(name).length > 0) throw new SonbalError("blocked_by_policy", refused, { next_steps: ["use it from a session on that PC"] });
      throw new SonbalError("bad_request", `no attached PC offers ${name}`, { next_steps: [`find("${name}")`] });
    }
    if (node !== undefined) {
      const hit = all.find((t) => t.node.name === node || t.node.id === node);
      if (!hit) throw new SonbalError("bad_request", `${node} does not offer ${name}; PCs that do: ${all.map((t) => t.node.name).join(", ")}`);
      return hit;
    }
    const own = session.node !== undefined ? all.find((t) => t.node.id === session.node) : undefined;
    if (own) return own;
    const last = this.lastUsed.get(session.id)?.get(all[0]!.connector);
    const remembered = last !== undefined ? all.find((t) => t.node.id === last) : undefined;
    if (remembered) return remembered;
    const recency = (t: RemoteTool): string => this.nodes.list().find((n) => n.id === t.node.id)?.last_request ?? "";
    return [...all].sort((a, b) => (recency(a) < recency(b) ? 1 : recency(a) > recency(b) ? -1 : 0))[0]!;
  }

  /** Runs `name` on its PC (see choose). A trade is approved on the hub first; the PC then runs it without asking. */
  async call(ctx: RemoteCallContext, name: string, args: Record<string, unknown>, node?: string): Promise<Envelope> {
    let t: RemoteTool;
    try { t = this.choose(name, ctx.session, node); } catch (e) {
      if (e instanceof SonbalError) return { ok: false, cause: e.cause, error: e.message, endpoint: name, ...e.extra };
      throw e;
    }
    const others = this.candidates(name).filter((x) => x.node.id !== t.node.id).map((x) => x.node.name);
    if (!t.node.online) {
      const seen = t.node.last_seen !== undefined ? new Date(t.node.last_seen).toISOString() : undefined;
      return {
        ok: false, cause: "unreachable", retry_in_s: 60, source: `mcp:${t.connector}@${t.node.name}`, endpoint: t.tool,
        error: `${t.node.name}, the PC that has ${t.connector}, is not connected${seen ? ` (last seen ${seen})` : ""}; nothing was sent`,
        next_steps: [
          `Turn ${t.node.name} on (with ${BRAND.product} running) and call again.`,
          ...others.map((o) => `${o} also has it: call again with node: "${o}".`),
        ],
      };
    }
    const perSession = this.lastUsed.get(ctx.session.id) ?? new Map<string, string>();
    perSession.set(t.connector, t.node.id);
    this.lastUsed.set(ctx.session.id, perSession);
    const timeoutS = this.timeoutOf(t.node.id, t.connector);
    const send = async (approvalId?: string): Promise<Envelope> => {
      try {
        const r = await this.jobs.send(t.node.id, MCP_CALL, {
          connector: t.connector, tool: t.tool, args, timeout_s: timeoutS, session: {
            client: ctx.session.client, id: ctx.session.id,
            ...(ctx.session.app !== undefined && ctx.session.since !== undefined ? { app: ctx.session.app.grant, age_ms: Date.now() - ctx.session.since } : {}),
          },
          ...(ctx.session.node === t.node.id ? { own_session: true } : {}),
          ...(approvalId !== undefined ? { approval_id: approvalId } : {}),
        }, (timeoutS + JOB_GRACE_S) * 1000);
        if (!isRecord(r)) throw new SonbalError("upstream_error", `${t.node.name} sent no answer`);
        return { ...(r as Envelope), source: `mcp:${t.connector}@${t.node.name}` };
      } catch (e) {
        if (e instanceof SonbalError && e.cause === "unreachable" && t.effect !== "read") {
          return {
            ok: false, cause: "outcome_unknown", source: `mcp:${t.connector}@${t.node.name}`, endpoint: t.tool,
            error: `${t.node.name} stopped answering during ${t.tool}; it may have run it`,
            next_steps: [`check the state before sending ${t.tool} again`],
          };
        }
        if (e instanceof SonbalError && e.cause === "unreachable") {
          return {
            ok: false, cause: "unreachable", retry_in_s: 60, source: `mcp:${t.connector}@${t.node.name}`, endpoint: t.tool,
            error: `${t.node.name}, the PC that has ${t.connector}, did not answer: ${e.message}`,
            next_steps: [`Check that ${t.node.name} is on with ${BRAND.product} running, then call again.`, ...others.map((o) => `${o} also has it: call again with node: "${o}".`)],
          };
        }
        if (e instanceof SonbalError) return { ok: false, cause: e.cause, error: e.message, source: `mcp:${t.connector}@${t.node.name}`, endpoint: t.tool, ...e.extra };
        throw e;
      }
    };
    if (t.effect === "trade") {
      return this.core.pipeline.approveToolTrade({
        connector: t.connector, tool: t.tool, args, session: ctx.session, ...(ctx.progress ? { progress: ctx.progress } : {}),
        run: (approvalId) => send(approvalId),
      });
    }
    return send();
  }
}

/** The largest catalog the hub's route reads. */
