// Shared MCP test helper: a full test core behind a real SDK Server, reached by an SDK Client over an
// in-memory linked transport pair. Task 19 reuses it for the core tools.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema, type CallToolResult, type ClientCapabilities, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { Core } from "../../src/core/index.js";
import type { SessionInfo } from "../../src/core/types.js";
import { createMcpServer } from "../../src/mcp/server.js";
import { Session } from "../../src/mcp/session.js";
import { Toolset } from "../../src/mcp/toolset.js";
import type { Recorded } from "./fake-fetch.js";
import { ECHO, ECHO2, testCore } from "./test-core.js";

export interface ConnectOptions {
  core?: Parameters<typeof testCore>[0];
  register?: (toolset: Toolset, core: Core) => void;
  client?: { name?: string; capabilities?: ClientCapabilities };
  route?: SessionInfo["route"];
}

export interface Connected {
  client: Client;
  core: Core & { requests: Recorded[] };
  toolset: Toolset;
  session: Session;
  notifications: string[];                 // method of every notification the client received, in order
  received: Array<{ method: string; id: string | number }>;   // every request the server sent the client, in order
  call(name: string, args?: Record<string, unknown>): Promise<CallToolResult>;
}

export async function connect(o: ConnectOptions = {}): Promise<Connected> {
  const core = await testCore(o.core ?? { user: { "echo.yaml": ECHO, "echo2.yaml": ECHO2 } });
  const toolset = new Toolset(core);
  o.register?.(toolset, core);
  const session = new Session({ id: "s1", client: "", route: o.route ?? "local", capabilities: {} });
  const server = createMcpServer(core, toolset, session);
  // Resolves once the server has handled notifications/initialized (session info is filled in by then).
  const ready = new Promise<void>((resolve) => {
    const prev = server.oninitialized;
    server.oninitialized = () => { prev?.(); resolve(); };
  });
  const client = new Client({ name: o.client?.name ?? "test", version: "0.0.0" }, { capabilities: o.client?.capabilities ?? {} });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  // Every request the server sends, from the first one on (a ping at initialized may go out before connect returns).
  const received: Array<{ method: string; id: string | number }> = [];
  const sendFromServer = serverSide.send.bind(serverSide);
  serverSide.send = (m, opts) => {
    if ("method" in m && "id" in m) received.push({ method: m.method, id: m.id });
    return sendFromServer(m, opts);
  };
  await server.connect(serverSide);
  await client.connect(clientSide);
  // Record every notification before the client's own handling sees it.
  const notifications: string[] = [];
  const handle = clientSide.onmessage;
  clientSide.onmessage = (m: JSONRPCMessage, extra?: Parameters<NonNullable<typeof handle>>[1]) => {
    if ("method" in m && !("id" in m)) notifications.push(m.method);
    handle?.(m, extra);
  };
  await ready;
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> =>
    (await client.callTool({ name, arguments: args }, CallToolResultSchema)) as CallToolResult;
  return { client, core, toolset, session, notifications, received, call };
}

/** The text of the first content block. */
export function text(r: CallToolResult): string {
  const first = r.content[0];
  if (!first || first.type !== "text") throw new Error("the result has no text content");
  return first.text;
}

/** The parsed envelope's data. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function data(r: CallToolResult): any {
  return JSON.parse(text(r)).data;
}
