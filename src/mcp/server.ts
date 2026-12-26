// One low-level MCP Server per session: tools/list and tools/call go to the toolset, and the client hears
// tools/list_changed only when the tools it can see (names or definitions) really changed.
import { ICON_48_PNG } from "../admin/icons.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { BRAND } from "../brand.js";
import type { Core } from "../core/index.js";
import type { SessionInfo } from "../core/types.js";
import { RESENT_META } from "../node-link.js";
import { VERSION } from "../version.js";
import { EventsError } from "../rooms/wake.js";
import { RoomError, type Member } from "../rooms/store.js";
import { z } from "zod";
import { currentHandle } from "./calls/tracker.js";
import { instructionsFor } from "./instructions.js";
import type { Session } from "./session.js";
import type { Toolset } from "./toolset.js";

/** A value with object keys sorted at every level, so equal definitions give equal JSON whatever their key order. */
function stable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stable);
  if (typeof v !== "object" || v === null) return v;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v).sort()) out[k] = stable((v as Record<string, unknown>)[k]);
  return out;
}

/** A short digest of one definition, kept with the object: sessions share definitions, and each keeps its own fingerprint. */
const digests = new WeakMap<object, string>();
function digestOf(tool: object): string {
  let d = digests.get(tool);
  if (d === undefined) digests.set(tool, d = createHash("sha256").update(JSON.stringify(stable(tool))).digest("base64"));
  return d;
}

/**
 * The id of the tools/call request running in this async context. An in-chat question asked during that call goes out
 * on the call's own response stream (over Streamable HTTP, a client need not keep a separate stream open to hear it).
 */
const currentCall = new AsyncLocalStorage<string | number>();


/** The form a trade approval asks for in the chat (design 6.7 step 3); a fresh object per question. */
const approvalForm = () => ({
  type: "object" as const,
  properties: { decision: { type: "string" as const, enum: ["approve", "reject"], title: "Decision" } },
  required: ["decision"],
});

/**
 * Asks the session's client to show the approval form. accept + approve is approve; accept + reject, or decline, is
 * reject; cancel, an error, a timeout and anything else (no content, an unknown value) are unavailable, never approve.
 */
function elicitVia(core: Core, server: Server): NonNullable<SessionInfo["elicit"]> {
  return async (message, signal) => {
    if (signal.aborted) return "unavailable";
    // A call that already answered still_running has no chat to ask in (the client stopped waiting for it): the
    // approval waits in the admin page instead.
    if (currentHandle.getStore()?.answered === true) return "unavailable";
    try {
      // The caller's signal ends the question; the SDK's own timeout (60 s by default) must not cut the budget short.
      const relatedRequestId = currentCall.getStore();
      const r = await server.elicitInput({ message, requestedSchema: approvalForm() }, {
        signal, timeout: Math.max(1, core.approvalWaitMs), ...(relatedRequestId !== undefined ? { relatedRequestId } : {}),
      });
      if (r.action === "decline") return "reject";
      if (r.action !== "accept") return "unavailable";
      const decision = r.content?.decision;
      return decision === "approve" || decision === "reject" ? decision : "unavailable";
    } catch (e) {
      core.log.info(`in-chat approval not answered: ${e instanceof Error ? e.message : String(e)}`);
      return "unavailable";
    }
  };
}

/**
 * A scoped personal token's instructions (design 2026-12-20-token-scope): what it may call, in place of the full guide,
 * whose connectors and tools it mostly may not reach.
 */
function scopedInstructions(session: Session): string | undefined {
  const scope = session.scope?.get();
  if (scope === undefined) return undefined;
  if (scope.deny !== undefined) return undefined;
  const rules = [...scope.tools].filter((t) => t !== "get").sort()
    .concat([...scope.paths].flatMap(([c, ps]) => ps.map((p) => `get ${c} ${p}`)));
  return `${BRAND.product} calls web APIs with its owner's keys. This token has a scope: it only reads, and only this: `
    + `${rules.join("; ")}${scope.per_minute !== undefined ? `; at most ${scope.per_minute} calls a minute` : ""}. `
    + "batch({calls: [{tool, args}]}) runs up to 20 of these at once; use(name, {args}) runs one by name. Any other call answers "
    + "ok: false with cause token_scope (rate_limited with retry_in_s over the limit). Answers carry source, endpoint and retrieved_at; "
    + "a long answer comes in parts: call again with offset = page.next_offset.";
}

/** What a personal token with a deny list is told after the usual guide: the rules, so it does not try them. */
function deniedNote(session: Session): string {
  const rules = session.scope?.get()?.denied;
  if (rules === undefined || rules.length === 0) return "";
  const text = rules.join("; ");
  return `\nThis token may not use: ${text.length > 600 ? `${text.slice(0, 600)}...` : text}. Such a call answers ok: false with cause token_scope; do not look for another way around it.`;
}

/** `keysOnHub`: this PC answers a session of its hub's on its own (the hub is out of reach); the keys are on the hub. */
export function createMcpServer(core: Core, toolset: Toolset, session: Session, opts: { keysOnHub?: boolean } = {}): Server {
  // MCP Events (https://modelcontextprotocol.io/extensions/events): an app that signed in may ask to be told of its posts in the rooms.
  const others = core.rooms.othersLine(session.info);
  const offersEvents = core.rooms.enabled() && session.info.route === "remote";
  const server = new Server(
    { name: BRAND.serverName, title: BRAND.product, version: VERSION, icons: [{ src: `data:image/png;base64,${ICON_48_PNG}`, mimeType: "image/png", sizes: ["48x48"] }] },
    { capabilities: { tools: { listChanged: true }, ...(offersEvents ? { events: {} } : {}) }, instructions: scopedInstructions(session) ?? `${instructionsFor(core, { ...opts, ...(others !== undefined ? { extra: others } : {}) })}${deniedNote(session)}` },
  );
  session.server = server;

  // Client name and capabilities are known once initialize has been handled. A remote session keeps the name of the
  // OAuth client the owner approved (what the audit shows), not the name the client announces. A session relayed by an
  // attached PC is "<client> via <PC name>": the PC is what the owner approved, the client says which app on it.
  const learn = (): void => {
    const name = server.getClientVersion()?.name;
    if (name !== undefined && session.info.route === "attached") {
      if (session.info.pc !== undefined) session.info.client = `${name} via ${session.info.pc}`;
    } else if (name !== undefined && session.info.route !== "remote") session.info.client = name;
    const caps = server.getClientCapabilities();
    if (caps === undefined) return;
    session.info.capabilities = { ...session.info.capabilities, elicitation: !!caps.elicitation };
    // In-chat approval for a local or remote session whose client can show a form (an empty elicitation capability
    // means form; design 2 decision 20); any other session approves in the admin page.
    const canAsk = session.info.route === "local" || session.info.route === "remote" || session.info.route === "attached";
    if (caps.elicitation?.form !== undefined && canAsk) session.info.elicit ??= elicitVia(core, server);
    else delete session.info.elicit;
  };

  // What the client sees of the tools: names and whole definitions (a tool that gains arguments under the same name,
  // e.g. all and max_pages after connector_add adds paginate, must be listed again too).
  const fingerprint = (tools: ReturnType<Toolset["list"]>): string =>
    [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map(digestOf).join();
  const current = (): string => fingerprint(toolset.list(session));
  let shown = current();         // the tools the client last saw (or would see on its first list)
  let initialized = false;
  let connected = false;       // set once connect() finished; a later missing transport means closed

  server.oninitialized = () => {
    learn();
    initialized = true;
    // The SDK client ignores a cancellation of request id 0, the first request a server sends. A client that may be
    // asked in the chat gets one ping first, so a withdrawn question (id 1 or later) is really withdrawn there.
    if (session.info.elicit !== undefined) {
      server.ping().catch((e: unknown) => core.log.info(`ping after initialize not answered: ${e instanceof Error ? e.message : String(e)}`));
    }
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    learn();
    const tools = toolset.list(session);
    shown = fingerprint(tools);
    return { tools };
  });

  if (offersEvents) {
    const events = (method: string, f: (m: Member, params: unknown) => unknown): void => server.setRequestHandler(z.object({ method: z.literal(method), params: z.unknown().optional() }), async (req): Promise<Record<string, unknown>> => {
      const m = core.rooms.memberOf(session.info, true);
      try {
        if (m?.on !== true || !core.rooms.enabled()) throw new EventsError(-32600, `the user has not let this app into the rooms: they switch it on on ${BRAND.product}'s admin page, Chat, AI settings`);
        return await f(m, (req as { params?: unknown }).params) as Record<string, unknown>;
      } catch (e) {
        if (e instanceof EventsError) throw new McpError(e.code, e.message, e.data);
        if (e instanceof RoomError) throw new McpError(-32602, e.message);
        throw e;
      }
    });
    const { waking } = core.rooms;
    // The list is the same for everybody, let in or not: what may be asked for is no secret.
    server.setRequestHandler(z.object({ method: z.literal("events/list"), params: z.unknown().optional() }), async () => waking!.listEvents() as Record<string, unknown>);
    events("events/subscribe", (m, p) => waking!.subscribe(m, p));
    events("events/unsubscribe", (m, p) => waking!.unsubscribe(m, p));
  }

  server.setRequestHandler(CallToolRequestSchema, async (req, extra): Promise<CallToolResult> => {
    learn();
    const id = extra.requestId;
    // A client that asked for progress hears about the running call every 5 s, so its request timeout (reset on
    // progress) does not cut the wait short. The toolset hands this sender to the call tracker, the only one that sends.
    const token = req.params._meta?.progressToken;
    const progress = token === undefined ? undefined : (p: { progress: number; total?: number; message: string }): void => {
      extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, ...p } })
        .catch((e: unknown) => core.log.info(`progress not sent: ${e instanceof Error ? e.message : String(e)}`));
    };
    try {
      // A PC relays a request its shim sent again after a reconnect with the RESENT_META mark (it cannot reach this
      // session's resent set): a write among them is not executed again either.
      const resent = session.resent.has(id) || (session.info.route === "attached" && req.params._meta?.[RESENT_META] === true);
      // The request's _meta goes to the tool as it came (a conversation id names a browser session); it is never audited.
      const meta = req.params._meta as Record<string, unknown> | undefined;
      return await currentCall.run(id, () => toolset.call(req.params.name, req.params.arguments ?? {}, {
        session, requestId: id, resent, ...(progress !== undefined ? { progress } : {}), ...(meta !== undefined ? { meta } : {}),
      }));
    } finally {
      session.resent.delete(id);
    }
  });

  const onChanged = (): void => {
    // A closed session stops listening even if someone replaced server.onclose below (initialized or not).
    if (connected && server.transport === undefined) { toolset.off("changed", onChanged); return; }
    let now: string;
    try { now = current(); } catch (e) {
      core.log.error(`listing tools failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (now === shown) return;
    shown = now;
    if (!initialized) return;   // the client lists after initializing anyway
    server.sendToolListChanged().catch((e: unknown) => core.log.warn(`tools/list_changed not sent: ${e instanceof Error ? e.message : String(e)}`));
  };
  toolset.on("changed", onChanged);
  const connect = server.connect.bind(server);
  server.connect = async (transport) => {
    await connect(transport);
    connected = true;
  };
  const prevClose = server.onclose;
  server.onclose = () => {
    toolset.off("changed", onChanged);
    toolset.calls.sessionEnded(session.info.id);
    core.mcpTurns.end(session.info.id);
    prevClose?.();
  };
  return server;
}
