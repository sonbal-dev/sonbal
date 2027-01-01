// A hub on loopback for the attach tests: a test core, the admin server with /mcp (OAuth) and /node/* (device tokens,
// /node/mcp included) sharing one MCP session pool. `restartMcp` closes the pool and makes a new one (the hub's
// sessions are gone, as after a restart); `kill` closes the listener.
import { HubMcp } from "../../src/server/mcp-remote.js";
import type { Server } from "node:http";
import { createAdmin } from "../../src/admin/server.js";
import type { ConnectorModule } from "../../src/connectors/api.js";
import { cliCommands, pcCommands, serverCommands } from "../../src/daemon/cli-commands.js";
import { startHttp } from "../../src/daemon/http.js";
import type { Session } from "../../src/mcp/session.js";
import { registerCoreTools } from "../../src/mcp/tools/index.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { JobHub } from "../../src/server/jobs.js";
import { createMcpSessions, createRemoteMcp, nodeMcp, type McpSessions, type RemoteMcp } from "../../src/server/mcp-http.js";
import { createNodeRoutes } from "../../src/server/node-routes.js";
import { NodeStore } from "../../src/server/nodes.js";
import { OAuthStore } from "../../src/server/oauth/store.js";
import { OwnerAccount } from "../../src/server/owner.js";
import { TransportKey } from "../../src/server/transport-key.js";
import { VERSION } from "../../src/version.js";
import { fakeClock } from "./clock.js";
import { ECHO2, testCore, type TestCoreOptions } from "./test-core.js";

export const PUBLIC = "https://sonbal.example.com";

export const BROKER_DEF = `sonbal: 1
id: broker
kind: http
title: Broker
hosts: { live: https://live.broker.test }
money: true
`;
export const broker: ConnectorModule = {
  prepare: async (req) => ({
    method: req.method, host: "live", path: req.path, query: [], headers: { "content-type": "application/json" },
    body: JSON.stringify(req.body ?? {}), shown: { symbol: "BTCUSDT" }, meta: {},
  }),
  describeTrade: async () => ({ kind: "order", summary: "BUY 1 BTCUSDT", amount: { currency: "USDT", value: 100 } }),
};
export const ORDER = { connector: "broker", method: "POST", path: "/v1/order", body: { symbol: "BTCUSDT", side: "BUY", qty: 1 } };
/** A core that can trade through the fake broker, with time for an in-chat question. */
export const TRADING: TestCoreOptions = { builtin: { "broker.yaml": BROKER_DEF }, builtinModules: { broker }, approvalWaitMs: 90_000, config: "timezone: Asia/Seoul\n" };

export type HubCore = Awaited<ReturnType<typeof testCore>>;

export interface NodeHub {
  core: HubCore; nodes: NodeStore; oauth: OAuthStore; sessions: Set<Session>; jobs: JobHub; owner: OwnerAccount;
  /** The admin HTTP server. */
  server: Server;
  /** http://127.0.0.1:<port> (the PC's hub.url). */
  base: string;
  /** Pairs a PC directly in the store. */
  pair(name?: string): { node_id: string; device_token: string };
  /** A new pairing code (as `server pair-code` makes). */
  pairCode(): string;
  /** An access token of a newly registered OAuth client. */
  oauthToken(): string;
  restartMcp(): Promise<void>;
  kill(): Promise<void>;
  close(): Promise<void>;
}

export async function nodeHub(o: { core?: TestCoreOptions } = {}): Promise<NodeHub> {
  const clock = fakeClock();
  const core = await testCore({ clock, user: { "echo2.yaml": ECHO2 }, ...o.core });
  const toolset = new Toolset(core);
  registerCoreTools(toolset, core,
    { secretUrl: () => `${PUBLIC}/?t=keys`, open: async () => true, adminUrl: () => `${PUBLIC}/?t=admin`, approvalUrl: () => `${PUBLIC}/?t=approvals` },
    { pid: 1, version: VERSION, started: 0, sessions: () => [] });
  core.approvalUi = { url: (id) => `${PUBLIC}/approvals#${id}`, open: async () => true };
  const oauth = await OAuthStore.open(core.paths, core.vault, core.redactor, clock, { access_s: 3600, refresh_days: 30 });
  const nodes = await NodeStore.open(core.paths, core.vault, core.redactor, clock);
  const owner = new OwnerAccount(core.paths, clock, core.log);
  const sessions = new Set<Session>();
  const jobs = new JobHub({ clock });
  core.hubMcp = new HubMcp(core, jobs, nodes);
  const every = (): (() => void) => () => {};
  let pool: McpSessions;
  let remote: RemoteMcp;
  let serveNode: ReturnType<typeof nodeMcp>;
  const startMcp = (): void => {
    pool = createMcpSessions({ core, toolset, sessions, track: (p) => p, every });
    remote = createRemoteMcp({ core, toolset, sessions, track: (p) => p, every, store: oauth, base: () => PUBLIC, pool });
    serveNode = nodeMcp(pool, (id) => nodes.list().some((n) => n.id === id), (id, program, called) => nodes.used(id, program, called));
  };
  startMcp();
  const transportKey = (): Promise<TransportKey> => TransportKey.open(core.vault, core.redactor);
  // The hub's own CLI table, as the daemon builds it (what /node/cli runs for an attached PC).
  const cli = cliCommands(core,
    { secretUrl: () => `${PUBLIC}/?t=keys`, open: async () => true, adminUrl: () => `${PUBLIC}/?t=admin`, approvalUrl: () => `${PUBLIC}/?t=approvals` },
    undefined, { ...serverCommands(owner, { store: oauth, publicBase: PUBLIC }, { store: nodes, jobs, transportKey }), ...pcCommands({ hubMode: true }) });
  const node = createNodeRoutes({
    core, jobs, store: nodes, transportKey, cli, publicBase: PUBLIC,
    mcp: (req, res, n) => serveNode(req, res, n),
  });
  let port = 0;
  const admin = createAdmin(core, toolset, {
    port: () => port,
    server: {
      publicBase: PUBLIC, lanHosts: [], owner,
      oauth: { store: oauth, fetch: async () => { throw new Error("no fetch"); } },
      mcp: { handle: (req, res) => remote.handle(req, res), closeAll: () => remote.closeAll() },
      node, nodes: { store: nodes, jobs },
    },
  });
  const started = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: false }, admin.handler);
  const server: Server = started.server;
  port = started.port;
  let listening = true;
  const kill = async (): Promise<void> => {
    if (!listening) return;
    listening = false;
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  };
  return {
    core, nodes, oauth, sessions, jobs, owner, server, base: `http://127.0.0.1:${port}`,
    pair(name = "Desk PC") {
      const { code } = nodes.pairCode();
      return nodes.pair(code, { name, version: VERSION, capabilities: ["notify"] });
    },
    pairCode: () => nodes.pairCode().code,
    oauthToken() {
      const c = oauth.registerClient({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], kind: "dcr" });
      return oauth.issue(c.client_id, "sonbal").access_token;
    },
    async restartMcp() {
      await pool.closeAll();
      startMcp();
    },
    kill,
    async close() {
      await pool.closeAll();
      await kill();
      await core.close();
    },
  };
}
