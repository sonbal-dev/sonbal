import { createConnection, createServer as netServer, type Server, type Socket } from "node:net";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import type { Core } from "../../src/core/index.js";
import { handleConnection, MAX_LINE_CHARS } from "../../src/daemon/connection.js";
import { Lifecycle } from "../../src/daemon/lifecycle.js";
import { pipeAddress } from "../../src/daemon/pipe.js";
import { handshake, probeDaemon } from "../../src/daemon/probe.js";
import { writeState } from "../../src/daemon/state.js";
import type { CliCall, CliResult } from "../../src/daemon/wire.js";
import { Session } from "../../src/mcp/session.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { registerCoreTools, type AdminLinks, type DaemonInfo } from "../../src/mcp/tools/index.js";
import { PROTOCOL, VERSION } from "../../src/version.js";
import type { FetchLike } from "../../src/core/types.js";
import { fakeFetch, type Recorded } from "../helpers/fake-fetch.js";
import { ECHO, testCore } from "../helpers/test-core.js";
import { tmpHome } from "../helpers/tmp-home.js";
import { waitFor } from "../helpers/wait.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Line = any;
interface LineClient { send(obj: unknown): void; raw(text: string): void; next(): Promise<Line>; lines: Line[]; closed: Promise<void>; end(): void }

const servers: Server[] = [];
const cores: Core[] = [];
const accepted = new Set<Socket>();
afterEach(async () => {
  for (const s of accepted) s.destroy();
  accepted.clear();
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  for (const c of cores.splice(0)) await c.close();
});

/** A net server whose accepted sockets are destroyed after each test (server.close waits for them). */
function createServer(onConnection: (s: Socket) => void): Server {
  return netServer((s) => {
    accepted.add(s);
    s.on("close", () => accepted.delete(s));
    onConnection(s);
  });
}

function lineClient(addr: string): Promise<LineClient> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(addr);
    const lines: Line[] = [];
    const waiters: Array<(l: Line) => void> = [];
    let read = 0;
    let buf = "";
    let closedResolve!: () => void;
    const closed = new Promise<void>((r) => (closedResolve = r));
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        lines.push(line);
        const w = waiters.shift();
        if (w) { read++; w(line); }
      }
    });
    sock.on("close", () => closedResolve());
    sock.on("error", () => {});
    sock.once("connect", () => resolve({
      send: (obj) => sock.write(`${JSON.stringify(obj)}\n`),
      raw: (text) => sock.write(text),
      next: () => (read < lines.length ? Promise.resolve(lines[read++]) : new Promise((r) => waiters.push(r))),
      lines, closed, end: () => sock.end(),
    }));
    sock.once("error", reject);
  });
}

interface Served {
  core: Core & { requests: Recorded[] }; lifecycle: Lifecycle; sessions: Set<Session>; addr: string;
  stops(): number; open(): Promise<LineClient>;
}

async function serve(o: { cli?: (c: CliCall, s: Session) => Promise<CliResult>; fetch?: FetchLike; stopping?: () => boolean } = {}): Promise<Served> {
  const core = await testCore({
    user: { "echo.yaml": ECHO }, secrets: { "echo.default.token": "fakeEchoToken123456" }, ...(o.fetch ? { fetch: o.fetch } : {}),
  });
  cores.push(core);
  const toolset = new Toolset(core);
  const links: AdminLinks = { secretUrl: () => "fake", open: async () => false, adminUrl: () => "fake", approvalUrl: () => "fake" };
  const sessions = new Set<Session>();
  const daemon: DaemonInfo = { pid: process.pid, version: VERSION, started: 0, sessions: () => [...sessions] };
  registerCoreTools(toolset, core, links, daemon);
  const lifecycle = new Lifecycle({ idleMs: () => 60_000, alwaysOn: () => true, onIdle: () => {} });
  let stops = 0;
  const addr = pipeAddress(core.paths);
  const server = createServer((sock) => handleConnection(sock, {
    token: "good", core, toolset, lifecycle, daemon, sessions, onStop: () => { stops++; },
    ...(o.cli ? { cli: o.cli } : {}), ...(o.stopping ? { stopping: o.stopping } : {}),
  }));
  await new Promise<void>((r) => server.listen(addr, () => r()));
  servers.push(server);
  return { core, lifecycle, sessions, addr, stops: () => stops, open: () => lineClient(addr) };
}

const hello = (o: Record<string, unknown> = {}) => ({
  [BRAND.formatKey]: "hello", token: "good", shimVersion: VERSION, protocol: PROTOCOL, route: "local",
  node: process.version, execPath: process.execPath, ...o,
});
const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "t", version: "0" } } };
async function ready(c: LineClient): Promise<void> {
  c.send(init); await c.next(); c.send({ jsonrpc: "2.0", method: "notifications/initialized" });
}

describe("handleConnection", () => {
  it("rejects a wrong token", async () => {
    const c = await (await serve()).open(); c.send(hello({ token: "bad" })); await c.closed;
    expect(c.lines.some((l) => l.sonbal === "welcome")).toBe(false);
    expect(c.lines[0]).toMatchObject({ sonbal: "error" });
  });

  it("rejects a first line that is not a hello", async () => {
    const c = await (await serve()).open(); c.send(init); await c.closed;
    expect(c.lines.some((l) => l.sonbal === "welcome")).toBe(false);
  });

  it("welcomes, then speaks MCP over lines", async () => {
    const c = await (await serve()).open(); c.send(hello()); expect(await c.next()).toMatchObject({ sonbal: "welcome", compatible: true });
    c.send(init); expect((await c.next()).result.serverInfo.name).toBe(BRAND.serverName);
    c.send({ jsonrpc: "2.0", method: "notifications/initialized" }); c.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect((await c.next()).result.tools.map((t: Line) => t.name)).toContain("find");
  });

  it("MCP lines sent right behind the hello are not lost", async () => {
    const c = await (await serve()).open();
    c.send(hello()); c.send(init);
    expect((await c.next()).sonbal).toBe("welcome");
    expect((await c.next()).id).toBe(1);
  });

  it("old protocols get a clear message on every tool call", async () => {
    const c = await (await serve()).open(); c.send(hello({ protocol: 0 })); expect(await c.next()).toMatchObject({ compatible: false });
    await ready(c); c.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "find", arguments: { query: "x" } } });
    expect(JSON.stringify(await c.next())).toContain("reinstall");
  });

  it("a client newer than the daemon is told to restart the daemon", async () => {
    const c = await (await serve()).open(); c.send(hello({ protocol: PROTOCOL + 1 }));
    const w = await c.next(); expect(w).toMatchObject({ compatible: false });
    expect(w.message).toContain(`${BRAND.cli} stop`); expect(w.message).not.toContain("too old");
    await ready(c); c.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "find", arguments: { query: "x" } } });
    expect(JSON.stringify(await c.next())).toContain(`${BRAND.cli} stop`);
  });

  it("malformed control lines are dropped without taking the daemon down", async () => {
    const srv = await serve(); const c = await srv.open(); c.send(hello()); await c.next(); await ready(c);
    c.send({ sonbal: "resent" }); c.send({ sonbal: "resent", message: "x" }); c.send({ sonbal: "resent", message: [1] });
    c.send({ sonbal: "cli" }); c.send({ sonbal: "nope" });
    c.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    let got: Line;
    do got = await c.next(); while (got.id !== 2);
    expect(got.result.tools.length).toBeGreaterThan(0);
    expect(c.lines.find((l) => l.sonbal === "cli-result")).toMatchObject({ ok: false });   // the bare cli line got an answer
    const d = await srv.open(); d.send(hello()); expect((await d.next()).sonbal).toBe("welcome");
  });

  it("a line longer than the cap drops the connection", async () => {
    const srv = await serve(); const c = await srv.open(); c.send(hello()); await c.next();
    c.raw("x".repeat(MAX_LINE_CHARS + 10));
    await c.closed;
    await waitFor(() => srv.sessions.size === 0);
    const d = await srv.open(); d.send(hello()); expect((await d.next()).sonbal).toBe("welcome");
  });

  it("while the daemon stops, new tool calls are refused with a cause", async () => {
    const srv = await serve({ stopping: () => true }); const c = await srv.open(); c.send(hello()); await c.next(); await ready(c);
    c.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get", arguments: { connector: "echo", path: "/items" } } });
    const res = await c.next(); const env = JSON.parse(res.result.content[0].text);
    expect(env).toMatchObject({ ok: false, cause: "unreachable" }); expect(env.error).toContain("stopping");
    expect(srv.core.requests).toHaveLength(0);
  });

  it("resent writes are not executed", async () => {
    const srv = await serve(); const c = await srv.open(); c.send(hello()); await c.next(); await ready(c);   // echo key registered: not_configured cannot pre-empt
    c.send({ sonbal: "resent", message: { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "send", arguments: { connector: "echo", method: "POST", path: "/x" } } } });
    const res = await c.next(); expect(res.id).toBe(7); expect(JSON.stringify(res)).toContain("outcome_unknown"); expect(srv.core.requests).toHaveLength(0);
  });

  it("a write sent normally after a resent one with another id runs", async () => {
    const srv = await serve(); const c = await srv.open(); c.send(hello()); await c.next(); await ready(c);
    c.send({ sonbal: "resent", message: { jsonrpc: "2.0", id: 7, method: "tools/list" } });
    await c.next();
    c.send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "send", arguments: { connector: "echo", method: "POST", path: "/x" } } });
    const res = await c.next(); expect(res.id).toBe(7); expect(JSON.stringify(res)).not.toContain("outcome_unknown");
    expect(srv.core.requests).toHaveLength(1);
  });

  it("stop calls onStop; sessions and connections are counted", async () => {
    const srv = await serve(); const c = await srv.open(); c.send(hello()); await c.next();
    await waitFor(() => srv.sessions.size === 1);
    const [s] = [...srv.sessions];
    expect(s!.info).toMatchObject({ route: "local", shim: { version: VERSION, node: process.version, execPath: process.execPath } });
    c.send({ sonbal: "stop" });
    await waitFor(() => srv.stops() === 1);
    c.end(); await c.closed;
    await waitFor(() => srv.sessions.size === 0);
  });

  it("tool calls count as in-flight work until they finish, even after the client left", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fake = fakeFetch();
    const srv = await serve({ fetch: async (url, init) => { await gate; return fake.fetch(url, init); } });
    const c = await srv.open(); c.send(hello()); await c.next(); await ready(c);
    c.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get", arguments: { connector: "echo", path: "/items" } } });
    await waitFor(() => srv.lifecycle.inflight() === 1);
    c.end(); await c.closed;
    await waitFor(() => srv.sessions.size === 0);
    expect(srv.lifecycle.inflight()).toBe(1);
    release();
    await waitFor(() => srv.lifecycle.inflight() === 0);
  });

  it("cli calls run only on a cli connection", async () => {
    const srv = await serve({ cli: async (c) => ({ sonbal: "cli-result", id: c.id, ok: true, result: { echoed: c.command } }) as CliResult });
    const local = await srv.open(); local.send(hello()); await local.next();
    local.send({ sonbal: "cli", id: "a", command: "status", args: {} });
    expect(await local.next()).toMatchObject({ sonbal: "cli-result", id: "a", ok: false });
    const cli = await srv.open(); cli.send(hello({ route: "cli" })); await cli.next();
    cli.send({ sonbal: "cli", id: "b", command: "status", args: {} });
    expect(await cli.next()).toMatchObject({ sonbal: "cli-result", id: "b", ok: true, result: { echoed: "status" } });
  });
});

describe("handshake and probeDaemon", () => {
  it("find a daemon through daemon.json and hand over the socket after the welcome", async () => {
    const srv = await serve();
    expect(await probeDaemon(srv.core.paths)).toBe(false);   // no daemon.json yet
    writeState(srv.core.paths, { pid: process.pid, version: VERSION, protocol: PROTOCOL, pipe: srv.addr, httpPort: 0, token: "good", started: 0 });
    expect(await probeDaemon(srv.core.paths)).toBe(true);
    const h = await handshake(srv.core.paths, "local");
    expect(h?.welcome).toMatchObject({ sonbal: "welcome", compatible: true, daemonVersion: VERSION });
    const got = new Promise<string>((r) => h!.socket.once("data", (d) => r(String(d))));
    h!.socket.resume();
    h!.socket.write(`${JSON.stringify(init)}\n`);
    expect(JSON.parse(h!.rest + (await got)).id).toBe(1);
    h!.socket.destroy();
  });

  it("a wrong token, a dead pipe or no daemon.json is not a daemon", async () => {
    const srv = await serve();
    writeState(srv.core.paths, { pid: process.pid, version: VERSION, protocol: PROTOCOL, pipe: srv.addr, httpPort: 0, token: "bad", started: 0 });
    expect(await probeDaemon(srv.core.paths)).toBe(false);
    const p = tmpHome();
    writeState(p, { pid: process.pid, version: VERSION, protocol: PROTOCOL, pipe: pipeAddress(p), httpPort: 0, token: "good", started: 0 });
    expect(await probeDaemon(p)).toBe(false);
  });

  it("a silent listener times out", async () => {
    const p = tmpHome();
    const addr = pipeAddress(p);
    const silent = createServer(() => {});
    await new Promise<void>((r) => silent.listen(addr, () => r()));
    servers.push(silent);
    writeState(p, { pid: process.pid, version: VERSION, protocol: PROTOCOL, pipe: addr, httpPort: 0, token: "good", started: 0 });
    const t = Date.now();
    expect(await probeDaemon(p, 300)).toBe(false);
    expect(Date.now() - t).toBeLessThan(2000);
  });
});
