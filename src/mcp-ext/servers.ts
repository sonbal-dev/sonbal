// The external MCP servers this machine runs (design 7 section 5): one SDK client per kind: mcp connector, started
// on first use and kept running (idle_minutes 0) so the state a server holds survives between calls. A server that
// fails to start three times within 30 s is not started again for 5 minutes. Calls per server run at most
// `concurrency` at a time. Its stderr is kept (the last 200 lines) for `sonbal mcp logs`, masked when read.
import { EventEmitter } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { type CallToolResult, ErrorCode, McpError, type Tool, ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { BRAND } from "../brand.js";
import type { ConnectorDef } from "../connectors/schema.js";
import type { Core } from "../core/index.js";
import { killPidTree } from "../core/kill-tree.js";
import { SonbalError, type SessionInfo } from "../core/types.js";
import { buildLaunch } from "./launch.js";
import { McpOAuth, mcpUsesOAuth } from "./oauth.js";

export type ServerStatus = "stopped" | "starting" | "running" | "backoff" | "waiting_confirm";
export interface ServerState { status: ServerStatus; since: number; last_error?: string; retry_at?: number; pid?: number }
export interface ServerTimers { setTimeout(f: () => void, ms: number): NodeJS.Timeout; clearTimeout(t: NodeJS.Timeout): void }

export const DEFAULT_CONCURRENCY = 4;
const START_FAILS = 3;
const START_WINDOW_MS = 30_000;
const BACKOFF_MS = 5 * 60_000;
const START_TIMEOUT_MS = 30_000;
const STDERR_LINES = 200;

/** A call that ran past its time; the server was told to cancel it (notifications/cancelled). */
/** A server that does not start: what gives the data another way first, then what the user can look at. */
const whenDown = (id: string, def: ConnectorDef): string[] => [
  ...(def.without_key ? [`Without ${id}: ${def.without_key}`] : []),
  `The user can see why in a terminal: ${BRAND.cli} mcp logs ${id}; and start it again: ${BRAND.cli} mcp restart ${id}`,
];

export class McpCallTimeout extends SonbalError {
  readonly timedOut = true;
  constructor(id: string, ms: number) {
    super("unreachable", `${id} did not answer within ${Math.round(ms / 1000)} s; the call was cancelled at the server`, { retry_in_s: 10 });
  }
}

interface Entry {
  fingerprint: string; state: ServerState; client?: Client; transport?: Transport; starting?: Promise<Client>;
  fails: number[]; stderr: string[]; partial: string; restartedPending: boolean; stopping: boolean;
  active: number; waiters: Array<() => void>; idle?: NodeJS.Timeout;
}

export class McpServers extends EventEmitter {
  private readonly entries = new Map<string, Entry>();
  private readonly concurrency: number;
  private readonly timers: ServerTimers;
  private closed = false;

  constructor(private readonly core: Core, o: { concurrency?: number; timers?: ServerTimers } = {}) {
    super();
    this.concurrency = o.concurrency ?? DEFAULT_CONCURRENCY;
    this.timers = o.timers ?? { setTimeout: (f, ms) => setTimeout(f, ms).unref(), clearTimeout: (t) => clearTimeout(t) };
  }

  state(id: string): ServerState {
    return { ...(this.entries.get(id)?.state ?? { status: "stopped", since: this.core.started }) };
  }

  /** The server's stderr, last lines first in order, masked. */
  logs(id: string): string[] {
    const e = this.entries.get(id);
    return (e?.stderr ?? []).map((l) => this.core.redactor.redact(l));
  }

  async listTools(id: string, session: SessionInfo): Promise<Tool[]> {
    const { client } = await this.ready(id, session);
    const tools: Tool[] = [];
    let cursor: string | undefined;
    do {
      const r = await client.listTools(cursor !== undefined ? { cursor } : {});
      tools.push(...r.tools);
      cursor = r.nextCursor;
    } while (cursor !== undefined);
    return tools;
  }

  async call(id: string, tool: string, args: Record<string, unknown>, o: { timeoutMs: number; signal?: AbortSignal; onProgress?: (message: string) => void; session: SessionInfo }):
    Promise<{ result: CallToolResult; restarted: boolean }> {
    const e = this.entry(id);
    await this.slot(e);
    try {
      const { client, restarted } = await this.ready(id, o.session);
      try {
        const result = await client.callTool({ name: tool, arguments: args }, undefined, {
          timeout: o.timeoutMs,
          ...(o.signal ? { signal: o.signal } : {}),
          ...(o.onProgress ? { onprogress: (p: { progress: number; total?: number; message?: string }) => o.onProgress!(p.message ?? `${p.progress}${p.total !== undefined ? `/${p.total}` : ""}`) } : {}),
        }) as CallToolResult;
        return { result, restarted };
      } catch (err) {
        throw this.callError(id, e, err, o.timeoutMs);
      }
    } finally {
      this.release(e);
    }
  }

  async restart(id: string): Promise<void> {
    await this.stop(id);
    const e = this.entries.get(id);
    if (e) { e.fails = []; e.state = { status: "stopped", since: this.core.clock.now() }; }
  }

  async stop(id: string): Promise<void> {
    const e = this.entries.get(id);
    if (!e) return;
    if (e.idle) { this.timers.clearTimeout(e.idle); delete e.idle; }
    const { client, state } = e;
    if (!client) return;
    e.stopping = true;
    delete e.client; delete e.transport;
    if (state.pid !== undefined) await killPidTree(state.pid);
    await client.close().catch(() => undefined);
    e.state = { status: "stopped", since: this.core.clock.now() };
    e.stopping = false;
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.entries.keys()].map((id) => this.stop(id)));
  }

  private def(id: string): ConnectorDef {
    const def = this.core.registry.get(id)?.def;
    if (def?.kind !== "mcp") throw new SonbalError("bad_request", `${id} is not an external MCP server connector`);
    return def;
  }

  private entry(id: string): Entry {
    let e = this.entries.get(id);
    if (!e) {
      e = { fingerprint: "", state: { status: "stopped", since: this.core.clock.now() }, fails: [], stderr: [], partial: "", restartedPending: false, stopping: false, active: 0, waiters: [] };
      this.entries.set(id, e);
    }
    return e;
  }

  private async slot(e: Entry): Promise<void> {
    if (e.idle) { this.timers.clearTimeout(e.idle); delete e.idle; }
    if (e.active < this.concurrency) { e.active++; return; }
    await new Promise<void>((resolve) => e.waiters.push(resolve));
  }

  private release(e: Entry): void {
    const next = e.waiters.shift();
    if (next) { next(); return; }
    e.active--;
    if (e.active > 0 || !e.client) return;
    const id = [...this.entries].find(([, x]) => x === e)?.[0];
    const minutes = id !== undefined ? this.core.registry.get(id)?.def.idle_minutes ?? 0 : 0;
    if (minutes > 0 && id !== undefined) e.idle = this.timers.setTimeout(() => { delete e.idle; void this.stop(id); }, minutes * 60_000);
  }

  /** The running client, started (or restarted) when needed. `restarted`: the server had stopped on its own since the last call. */
  private async ready(id: string, session: SessionInfo): Promise<{ client: Client; restarted: boolean }> {
    if (this.closed) throw new SonbalError("unreachable", `${BRAND.product} is shutting down; ${id} was not called`);
    const def = this.def(id);
    const e = this.entry(id);
    const fingerprint = JSON.stringify(def);
    if (e.client && e.fingerprint !== fingerprint) await this.stop(id);   // the definition changed: start the new one
    if (e.client) return { client: e.client, restarted: false };
    if (!e.starting) {
      e.starting = this.start(id, def, e, session).finally(() => { delete e.starting; });
      e.fingerprint = fingerprint;
    }
    const client = await e.starting;
    const restarted = e.restartedPending;
    e.restartedPending = false;
    return { client, restarted };
  }

  private async start(id: string, def: ConnectorDef, e: Entry, session: SessionInfo): Promise<Client> {
    const now = this.core.clock.now();
    if (e.state.status === "backoff" && e.state.retry_at !== undefined) {
      if (now < e.state.retry_at) {
        throw new SonbalError("unreachable", `${id} failed to start ${START_FAILS} times; it is not started again until the pause ends. Last error: ${e.state.last_error ?? "unknown"}`,
          { retry_in_s: Math.ceil((e.state.retry_at - now) / 1000), next_steps: whenDown(id, def) });
      }
      e.fails = [];
    }
    e.state = { status: "starting", since: now };
    let launch: Awaited<ReturnType<typeof buildLaunch>>;
    try {
      launch = await buildLaunch(def, {
        broker: this.core.broker, redactor: this.core.redactor, session, stateDir: this.core.paths.state, baseEnv: process.env, platform: process.platform,
      });
    } catch (err) {
      throw this.startError(id, def, e, err);
    }
    let transport: Transport;
    if (launch.transport === "stdio") {
      const t = new StdioClientTransport({ command: launch.command, args: launch.args, cwd: launch.cwd, env: launch.env, stderr: "pipe" });
      t.stderr?.on("data", (chunk: Buffer) => this.addStderr(e, chunk.toString("utf8")));
      transport = t;
    } else {
      // A server that wants a sign-in gets the vault-backed OAuth storage (only when the admin page can take the callback).
      const redirect = mcpUsesOAuth(def) ? this.core.oauth.callback?.() : undefined;
      const authProvider = redirect !== undefined ? this.core.mcpOAuth.provider(id, "default", redirect) : undefined;
      transport = new StreamableHTTPClientTransport(new URL(launch.url), { requestInit: { headers: launch.headers }, ...(authProvider ? { authProvider } : {}) });
    }
    const client = new Client({ name: BRAND.serverName, version: "1" }, { capabilities: {} });
    client.onclose = () => {
      if (e.client !== client) return;
      delete e.client; delete e.transport;
      if (!e.stopping) {
        e.restartedPending = true;
        e.state = { status: "stopped", since: this.core.clock.now(), last_error: this.core.redactor.redact(`the server exited${this.tail(e)}`) };
      }
    };
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => { this.emit("tools_changed", id); });
    try {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        client.connect(transport),
        new Promise((_r, reject) => { timer = setTimeout(() => reject(new Error(`no answer to initialize within ${START_TIMEOUT_MS / 1000} s`)), START_TIMEOUT_MS); }),
      ]).finally(() => clearTimeout(timer));
    } catch (err) {
      await client.close().catch(() => undefined);
      throw this.startError(id, def, e, err);
    }
    e.client = client; e.transport = transport; e.fails = [];
    e.state = { status: "running", since: this.core.clock.now(), ...(transport instanceof StdioClientTransport && transport.pid !== null ? { pid: transport.pid } : {}) };
    return client;
  }

  private startError(id: string, def: ConnectorDef, e: Entry, err: unknown): SonbalError {
    if (err instanceof UnauthorizedError) {   // not a failure to start: the user signs in first
      e.state = { status: "stopped", since: this.core.clock.now(), last_error: "waiting for the user's sign-in (oauth_connect)" };
      return McpOAuth.needsSignIn(id);
    }
    if (err instanceof SonbalError) { e.state = { status: "stopped", since: this.core.clock.now(), last_error: this.core.redactor.redact(err.message) }; return err; }
    const status = (err as { code?: unknown }).code;
    // A remote server's refusal (the SDK's StreamableHTTPError carries the HTTP status as code): say the status, since
    // its body is often empty (a firewall's 403, a 429).
    const raw = `${typeof status === "number" ? `HTTP ${status}: ` : ""}${err instanceof Error ? err.message : String(err)}`;
    const code = typeof status === "string" ? status : undefined;
    if (code === "ENOENT" || /ENOENT/.test(raw)) {
      e.state = { status: "stopped", since: this.core.clock.now(), last_error: `command not found: ${def.command}` };
      return new SonbalError("not_configured", `${id}: the command "${def.command}" was not found on this computer`, {
        next_steps: [`install ${def.command}, or set command to its full path in ${id}'s definition`],
      });
    }
    const now = this.core.clock.now();
    e.fails = [...e.fails.filter((t) => now - t < START_WINDOW_MS), now];
    const message = this.core.redactor.redact(`${id} did not start: ${raw}${this.tail(e)}`);
    if (e.fails.length >= START_FAILS) {
      e.state = { status: "backoff", since: now, last_error: message, retry_at: now + BACKOFF_MS };
      return new SonbalError("unreachable", `${message}. It failed to start ${START_FAILS} times within ${START_WINDOW_MS / 1000} s, so it is not started again for ${BACKOFF_MS / 60_000} minutes`,
        { retry_in_s: BACKOFF_MS / 1000, next_steps: whenDown(id, def) });
    }
    e.state = { status: "stopped", since: now, last_error: message };
    return new SonbalError("unreachable", message, { next_steps: whenDown(id, def) });
  }

  private callError(id: string, e: Entry, err: unknown, timeoutMs: number): unknown {
    if (err instanceof UnauthorizedError) return McpOAuth.needsSignIn(id);
    if (err instanceof McpError) {
      if (err.code === ErrorCode.RequestTimeout) return new McpCallTimeout(id, timeoutMs);
      if (err.code === ErrorCode.ConnectionClosed) {
        return new SonbalError("unreachable", this.core.redactor.redact(`${id} stopped during the call${this.tail(e)}`), { next_steps: [`${BRAND.cli} mcp logs ${id}`] });
      }
      return new SonbalError("upstream_error", this.core.redactor.redact(`${id}: ${err.message}`));
    }
    return err;
  }

  /** The last stderr lines (up to 5), for an error message. */
  private tail(e: Entry): string {
    const last = e.stderr.slice(-5).join(" | ").trim();
    return last ? ` (stderr: ${last.slice(0, 600)})` : "";
  }

  private addStderr(e: Entry, chunk: string): void {
    const lines = (e.partial + chunk).split(/\r?\n/);
    e.partial = lines.pop() ?? "";
    for (const l of lines) if (l.trim() !== "") e.stderr.push(l.slice(0, 2000));
    if (e.stderr.length > STDERR_LINES) e.stderr.splice(0, e.stderr.length - STDERR_LINES);
  }
}
