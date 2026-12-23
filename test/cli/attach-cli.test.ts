// The `attach` command line against a PC daemon hosted in the test (the real pipe and handshake) and an in-process hub:
// the code is asked for when --code is missing, the daemon is restarted at the end, and while attached `secret list`
// shows the hub's keys.
import { createServer, type Server, type Socket } from "node:net";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HUB_NS } from "../../src/attach/attach.js";
import { MIRROR_MARKER, mirrorFile } from "../../src/attach/mirror.js";
import { standaloneFile } from "../../src/attach/fallback.js";
import { fakeAutostart, fakeAutostartFile } from "../../src/attach/autostart.js";
import { runCli, type CliIo } from "../../src/cli/commands.js";
import type { Core } from "../../src/core/index.js";
import { cliCommands, pcCommands, serverCommands } from "../../src/daemon/cli-commands.js";
import { handleConnection } from "../../src/daemon/connection.js";
import { Lifecycle } from "../../src/daemon/lifecycle.js";
import { pipeAddress } from "../../src/daemon/pipe.js";
import { writeState } from "../../src/daemon/state.js";
import type { Session } from "../../src/mcp/session.js";
import { registerCoreTools, type AdminLinks, type DaemonInfo } from "../../src/mcp/tools/index.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { PROTOCOL, VERSION } from "../../src/version.js";
import { FRED_EXAMPLE } from "../helpers/fixtures.js";
import { nodeHub, type NodeHub } from "../helpers/node-hub.js";
import { testCore } from "../helpers/test-core.js";

const links: AdminLinks = { secretUrl: () => "fake", open: async () => false, adminUrl: () => "fake", approvalUrl: () => "fake" };
const PC_FRED = "fakePcFredKey987654";

let hub: NodeHub | undefined;
const cores: Core[] = [];
const servers: Server[] = [];
const sockets = new Set<Socket>();
afterEach(async () => {
  for (const s of sockets) s.destroy();
  sockets.clear();
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  for (const c of cores.splice(0)) await c.close();
  await hub?.close();
  hub = undefined;
});

/** A PC daemon in this process: the pipe server with the PC's CLI table, announced in daemon.json. */
type Cli = ReturnType<typeof cliCommands>;

async function pcDaemon(o: { wrap?: (cli: Cli) => Cli; config?: string; status?: () => unknown } = {}): Promise<Core> {
  const core = await testCore({ user: { "fred.yaml": FRED_EXAMPLE }, secrets: { "fred.default.api_key": PC_FRED }, ...(o.config ? { config: o.config } : {}) });
  cores.push(core);
  const toolset = new Toolset(core);
  const sessions = new Set<Session>();
  const daemon: DaemonInfo = { pid: process.pid, version: VERSION, started: 0, sessions: () => [...sessions] };
  registerCoreTools(toolset, core, links, daemon);
  const table = cliCommands(core, links, daemon, { ...serverCommands(undefined), ...pcCommands({ hubMode: false, port: () => 7662, autostart: (c) => fakeAutostart(c.paths), ...(o.status ? { status: o.status as never } : {}) }) });
  const cli = o.wrap ? o.wrap(table) : table;
  const lifecycle = new Lifecycle({ idleMs: () => 60_000, alwaysOn: () => true, onIdle: () => {} });
  const pipe = pipeAddress(core.paths);
  const server = createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    handleConnection(sock, { token: "good", core, toolset, lifecycle, daemon, sessions, onStop: () => {}, cli });
  });
  await new Promise<void>((r) => server.listen(pipe, () => r()));
  servers.push(server);
  writeState(core.paths, { pid: process.pid, version: VERSION, protocol: PROTOCOL, pipe, httpPort: 1, token: "good", started: 0 });
  return core;
}

function io(core: Core, o: { secret?: string } = {}) {
  const out: string[] = [], err: string[] = [], prompts: string[] = [];
  let restarts = 0;
  const value: CliIo = {
    paths: core.paths, env: {}, cwd: core.paths.home,
    out: (t) => { out.push(t); }, err: (t) => { err.push(t); },
    readSecret: async (prompt) => { prompts.push(prompt); if (o.secret === undefined) throw new Error("no secret expected"); return o.secret; },
    readText: async () => "", open: async () => false,
    daemonPath: "/opt/sonbal/daemon.mjs", shimPath: "/opt/sonbal/shim.mjs", nodePath: "/usr/bin/node",
    restartDaemon: async () => { restarts++; },
  };
  return { io: value, out, err, prompts, restarts: () => restarts };
}

describe("sonbal attach", () => {
  it("asks for the pairing code when --code is missing, attaches, registers autostart and restarts the daemon", async () => {
    hub = await nodeHub({ core: { user: { "fred.yaml": FRED_EXAMPLE } } });
    const pc = await pcDaemon();
    const code = hub.pairCode();
    const t = io(pc, { secret: code });
    const exit = await runCli(["attach", hub.base, "--name", "Desk PC", "--overwrite", "a.b.c", "--overwrite", "fred"], t.io);
    expect(t.err.join("")).toBe("");
    expect(exit).toBe(0);
    expect(t.prompts).toHaveLength(1);
    expect(t.prompts[0]).toMatch(/pairing code/i);
    const text = t.out.join("");
    expect(text).toContain(`Attached this PC to the hub at ${hub.base} as "Desk PC"`);
    expect(text).toContain("Keys sent to the hub (sealed): fred.default.api_key (deleted from this PC).");
    expect(text).toContain("Starts at logon: yes.");
    expect(text).not.toContain(code);
    expect(text).not.toContain(PC_FRED);
    expect(t.restarts()).toBe(1);
    expect(hub.core.vault.resolveField("fred", "default", "api_key")?.value).toBe(PC_FRED);
    expect(JSON.parse(readFileSync(fakeAutostartFile(pc.paths), "utf8"))).toEqual({ cmd: ["/usr/bin/node", "/opt/sonbal/daemon.mjs", "--attached", "--home", pc.paths.home] });
    expect(pc.config.get().hub.url).toBe(hub.base);

    // Attached: `secret list` is the hub's list.
    const list = io(pc);
    expect(await runCli(["secret", "list"], list.io)).toBe(0);
    expect(list.out.join("")).toContain(`Keys on the hub ${hub.base}`);
    expect(list.out.join("")).toContain("fred.default.api_key");
  });

  it("checks the hub's version before asking for the code, and takes --code without a prompt", async () => {
    hub = await nodeHub();
    const pc = await pcDaemon();
    const bad = io(pc, { secret: "unused" });
    expect(await runCli(["attach", "http://127.0.0.1:1"], bad.io)).toBe(1);
    expect(bad.prompts).toEqual([]);
    expect(bad.err.join("")).toMatch(/cannot be reached/);

    const t = io(pc);
    expect(await runCli(["attach", hub.base, "--code", hub.pairCode(), "--keys", "skip", "--json"], t.io)).toBe(0);
    const report = JSON.parse(t.out.join(""));
    expect(report).toMatchObject({ hub: hub.base, autostart: "registered", restarted: true, keys: { moved: [] } });
    expect(pc.vault.kvGet(HUB_NS, "node_id")?.value).toBe(report.node_id);
  });

  it("after a stop the daemon answered, a PC that was attached before is restarted (its earlier link comes back)", async () => {
    hub = await nodeHub();
    const pc = await pcDaemon({
      config: "hub:\n  url: http://127.0.0.1:9\n",
      wrap: (cli) => async (c, s) => (c.command === "attach-finish"
        ? { sonbal: "cli-result", id: c.id, ok: false, error: "Attaching stopped: test" } as never
        : cli(c, s)),
    });
    await pc.vault.kvSet(HUB_NS, "device_token", "fakeOldDeviceToken0123456789");
    const t = io(pc);
    expect(await runCli(["attach", hub.base, "--code", "ABCDEFGH"], t.io)).toBe(1);
    expect(t.err.join("")).toContain("Attaching stopped: test");
    expect(t.restarts()).toBe(1);
  });

  it("never restarts the daemon when the connection is lost while attach runs (it may still be running)", async () => {
    hub = await nodeHub();
    const pc = await pcDaemon({
      config: "hub:\n  url: http://127.0.0.1:9\n",
      wrap: (cli) => async (c, s) => {
        if (c.command !== "attach-finish") return cli(c, s);
        for (const sock of sockets) sock.destroy();   // the link drops; no answer ever comes
        return new Promise<never>(() => {});
      },
    });
    await pc.vault.kvSet(HUB_NS, "device_token", "fakeOldDeviceToken0123456789");
    const t = io(pc);
    expect(await runCli(["attach", hub.base, "--code", "ABCDEFGH"], t.io)).toBe(1);
    expect(t.err.join("")).toMatch(/closed the connection before it answered/);
    expect(t.restarts()).toBe(0);
  });

  it("refuses unknown --keys and --connectors values before anything runs", async () => {
    const pc = await pcDaemon();
    const t = io(pc);
    expect(await runCli(["attach", "https://hub.example.test", "--keys", "copy"], t.io)).toBe(1);
    expect(t.err.join("")).toMatch(/--keys must be keep, move or skip/);
    const u = io(pc);
    expect(await runCli(["attach", "https://hub.example.test", "--connectors", "keep"], u.io)).toBe(1);
    expect(u.err.join("")).toMatch(/--connectors must be move or skip/);
  });
});

/** Attaches `pc` to `hub` through the real command and leaves the daemon's restart counter for the next command. */
async function attached(pc: Core, h: NodeHub): Promise<void> {
  const t = io(pc);
  expect(await runCli(["attach", h.base, "--code", h.pairCode(), "--keys", "skip"], t.io)).toBe(0);
}

describe("sonbal detach", () => {
  it("tells the hub, removes the token, hub.url, mirror and standalone state, unregisters autostart and restarts the daemon", async () => {
    hub = await nodeHub();
    const pc = await pcDaemon();
    await attached(pc, hub);
    expect(hub.nodes.list()).toHaveLength(1);
    // A mirrored connector (stays), the PC's own one (stays), and state files of the hub (go).
    const dir = join(pc.paths.home, "connectors");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "hubfred.yaml"), `${MIRROR_MARKER}
sonbal: 1
id: hubfred
`);
    writeFileSync(standaloneFile(pc.paths), JSON.stringify({ since: 1 }));
    writeFileSync(mirrorFile(pc.paths), JSON.stringify({ at: 1 }));

    const t = io(pc);
    expect(await runCli(["detach"], t.io)).toBe(0);
    const text = t.out.join("");
    expect(text).toContain("Detached this PC from the hub");
    expect(text).toContain("The hub was told");
    expect(text).toContain("Mirrored connectors stay on this PC");
    expect(text).toContain("hubfred");
    expect(t.restarts()).toBe(1);

    expect(hub.nodes.list()).toEqual([]);
    for (const k of ["device_token", "node_id", "hub_key"]) expect(pc.vault.kvGet(HUB_NS, k)).toBeUndefined();
    expect(pc.config.get().hub.url).toBe("");
    expect(existsSync(mirrorFile(pc.paths))).toBe(false);
    expect(existsSync(standaloneFile(pc.paths))).toBe(false);
    expect(existsSync(fakeAutostartFile(pc.paths))).toBe(false);
    expect(readFileSync(join(dir, "hubfred.yaml"), "utf8")).toContain("id: hubfred");
    const audit = await hub.core.audit.query({ text: "detached" });
    expect(audit.some((a) => a.tool === "node_detach")).toBe(true);
  });

  it("completes within the timeout and leaves no token when the hub is unreachable (a hub that never answers)", async () => {
    hub = await nodeHub();
    const pc = await pcDaemon();
    await attached(pc, hub);
    // The hub now accepts connections but never answers.
    const silent = createServer((sock) => { sockets.add(sock); sock.on("error", () => {}); });
    servers.push(silent);
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", () => r()));
    const port = (silent.address() as { port: number }).port;
    writeFileSync(pc.paths.config, `hub:
  url: http://127.0.0.1:${port}
`);
    pc.config.reload();

    const t = io(pc);
    const started = Date.now();
    expect(await runCli(["detach"], t.io)).toBe(0);
    expect(Date.now() - started).toBeLessThan(8_000);
    const text = t.out.join("");
    expect(text).toContain("The hub could not be told");
    expect(text).toContain("disconnect this PC there");
    expect(pc.vault.kvGet(HUB_NS, "device_token")).toBeUndefined();
    expect(pc.config.get().hub.url).toBe("");
    expect(t.restarts()).toBe(1);
  }, 20_000);

  it("completes at once when the hub refuses the connection", async () => {
    hub = await nodeHub();
    const pc = await pcDaemon();
    await attached(pc, hub);
    await hub.kill();
    const t = io(pc);
    expect(await runCli(["detach", "--json"], t.io)).toBe(0);
    expect(JSON.parse(t.out.join(""))).toMatchObject({ hub_told: false, restarted: true });
    expect(pc.vault.kvGet(HUB_NS, "device_token")).toBeUndefined();
  });

  it("says so when this PC is not attached", async () => {
    const pc = await pcDaemon();
    const t = io(pc);
    expect(await runCli(["detach"], t.io)).toBe(1);
    expect(t.err.join("")).toMatch(/not attached/);
    expect(t.restarts()).toBe(0);
  });
});

describe("attach and detach reports", () => {
  const report = {
    hub: "https://hub.example.test", hub_version: VERSION, node_id: "n2", name: "Desk PC",
    keys: { moved: ["a.default.k", "b.default.k"], kept: ["b.default.k"], clashes: [], failed: [], not_deleted: ["b.default.k: EBUSY"] },
    connectors: { moved: [], clashes: [], failed: [] }, config_diff: [], autostart: "registered", restarted: false,
    previous: { hub: "https://old.example.test", node_id: "n1", told: false, note: "no answer within 3 s" },
  };
  const fake = (over: Record<string, unknown> = {}) => (cli: Cli): Cli => async (c, s) => {
    if (c.command === "attach-begin") return { sonbal: "cli-result", id: c.id, ok: true, result: { hub: report.hub, hub_version: VERSION } } as never;
    if (c.command === "attach-finish") return { sonbal: "cli-result", id: c.id, ok: true, result: { ...report, ...over } } as never;
    return cli(c, s);
  };

  it("--keys move names a copy whose deletion failed as still on this PC; an earlier attachment not ended names its node", async () => {
    const pc = await pcDaemon({ wrap: fake() });
    const t = io(pc);
    expect(await runCli(["attach", report.hub, "--code", "ABCDEFGH", "--keys", "move"], t.io)).toBe(0);
    const text = t.out.join("");
    expect(text).toContain("Keys sent to the hub (sealed): a.default.k, b.default.k (deleted from this PC: a.default.k; still on this PC: b.default.k).");
    expect(text).toContain("The earlier attachment to https://old.example.test (node n1) could not be ended there (no answer within 3 s)");
    expect(text).toContain("server nodes --revoke n1");
  });

  it("a restart that fails after attach still prints the report, with what to do", async () => {
    const pc = await pcDaemon({ wrap: fake({ previous: undefined }) });
    const t = io(pc);
    t.io.restartDaemon = async () => { throw new Error("the daemon did not stop within 10 s"); };
    expect(await runCli(["attach", report.hub, "--code", "ABCDEFGH"], t.io)).toBe(1);
    const text = t.out.join("");
    expect(text).toContain('Attached this PC to the hub at https://hub.example.test as "Desk PC" (node n2');
    expect(text).toContain("The daemon did not restart (the daemon did not stop within 10 s), so it does not run attached yet. Run `sonbal stop`");
  });

  it("a detach the daemon stopped after ending its link restarts the daemon; a failed restart after detach still prints the report", async () => {
    const stopped = await pcDaemon({
      wrap: (cli) => async (c, s) => (c.command === "detach"
        ? { sonbal: "cli-result", id: c.id, ok: false, error: "Removing the pairing from the vault failed: disk full", result: { restart: true } } as never
        : cli(c, s)),
    });
    const t = io(stopped);
    expect(await runCli(["detach"], t.io)).toBe(1);
    expect(t.restarts()).toBe(1);

    const done = await pcDaemon({
      wrap: (cli) => async (c, s) => (c.command === "detach"
        ? { sonbal: "cli-result", id: c.id, ok: true, result: { hub: "https://hub.example.test", node_id: "n1", hub_told: false, hub_note: "ECONNREFUSED", autostart: "removed", mirrored_connectors: [], restarted: false } } as never
        : cli(c, s)),
    });
    const u = io(done);
    u.io.restartDaemon = async () => { throw new Error("EPERM"); };
    expect(await runCli(["detach"], u.io)).toBe(1);
    expect(u.out.join("")).toContain("server nodes --revoke n1");
    expect(u.out.join("")).toContain("The daemon did not restart (EPERM), so it does not run detached yet.");
  });
});

describe("sonbal secret list / delete --local while attached", () => {
  it("the hub's list names the copies kept on this PC; --local is passed on and its answers say where", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const pc = await pcDaemon({
      wrap: (cli) => async (c, s) => {
        seen.push({ command: c.command, ...(c.args as Record<string, unknown>) });
        if (c.command === "secret-list") {
          const local = (c.args as { local?: boolean }).local === true;
          return { sonbal: "cli-result", id: c.id, ok: true, result: local
            ? { secrets: [{ id: "fred.default.api_key", secret: true, source: "manual", createdAt: "2026-11-20T00:00:00.000Z" }], vault: { state: "unlocked" }, local: true }
            : { secrets: [], vault: { state: "unlocked" }, hub: "https://hub.example.test", kept_on_this_pc: ["fred.default.api_key"] } } as never;
        }
        if (c.command === "secret-delete") return { sonbal: "cli-result", id: c.id, ok: true, result: { deleted: 1, local: true } } as never;
        return cli(c, s);
      },
    });
    const t = io(pc);
    expect(await runCli(["secret", "list"], t.io)).toBe(0);
    expect(t.out.join("")).toContain("Also kept on this PC: fred.default.api_key (`sonbal secret list --local` shows them");
    const u = io(pc);
    expect(await runCli(["secret", "list", "--local"], u.io)).toBe(0);
    expect(u.out.join("")).toContain("Keys kept on this PC itself");
    const v = io(pc);
    expect(await runCli(["secret", "delete", "fred", "api_key", "--local"], v.io)).toBe(0);
    expect(v.out.join("")).toContain("Deleted 1 key from this PC (the hub's copy stays).");
    expect(seen).toEqual([
      { command: "secret-list" }, { command: "secret-list", local: true }, { command: "secret-delete", connector: "fred", field: "api_key", local: true },
    ]);
  });
});

describe("sonbal hub status", () => {
  const sample = {
    state: "standalone", hub: "https://hub.example.test", link: "down", last_signal: "2026-11-20T01:00:00.000Z", relayed: 7,
    standalone_since: "2026-11-20T01:02:00.000Z", cause: "ECONNREFUSED",
  };

  it("prints the state, last signal, hub version, relayed count, standalone since and cause", async () => {
    const pc = await pcDaemon({ status: () => ({ ...sample, hub_version: "0.1.0" }) });
    const t = io(pc);
    expect(await runCli(["hub", "status"], t.io)).toBe(0);
    const text = t.out.join("");
    expect(text).toContain("standalone");
    expect(text).toContain("https://hub.example.test");
    expect(text).toContain("0.1.0");
    expect(text).toContain("7");
    expect(text).toContain("ECONNREFUSED");
    expect(text).toMatch(/standalone since/i);
    expect(text).toMatch(/last signal/i);
  });

  it("--json carries the fields", async () => {
    const pc = await pcDaemon({ status: () => ({ ...sample, hub_version: "0.1.0" }) });
    const t = io(pc);
    expect(await runCli(["hub", "status", "--json"], t.io)).toBe(0);
    expect(JSON.parse(t.out.join(""))).toMatchObject({ state: "standalone", relayed: 7, hub_version: "0.1.0", cause: "ECONNREFUSED" });
  });

  it("with hub.fallback fail it does not claim this PC answers on its own; open local sessions after the return are named", async () => {
    const pc = await pcDaemon({ status: () => ({ ...sample, fallback: "fail" }) });
    const t = io(pc);
    expect(await runCli(["hub", "status"], t.io)).toBe(0);
    expect(t.out.join("")).toContain("hub.fallback is fail");
    expect(t.out.join("")).not.toContain("answers on its own");
    const back = await pcDaemon({ status: () => ({ ...sample, state: "attached", link: "up", local_sessions: 2 }) });
    const u = io(back);
    expect(await runCli(["hub", "status"], u.io)).toBe(0);
    expect(u.out.join("")).toContain("Client sessions answered by this PC on its own: 2 (the hub is back: they go back to it at their next request)");
  });

  it("a daemon not attached although the settings say so tells why", async () => {
    const pc = await pcDaemon({ status: () => ({ state: "not attached", hub: "https://hub.example.test", relayed: 0, note: "attached in settings; restart the daemon" }) });
    const t = io(pc);
    expect(await runCli(["hub", "status"], t.io)).toBe(0);
    expect(t.out.join("")).toBe("This PC is not attached to the hub at https://hub.example.test: attached in settings; restart the daemon\n");
  });

  it("a PC that is not attached says so", async () => {
    const pc = await pcDaemon();
    const t = io(pc);
    expect(await runCli(["hub", "status"], t.io)).toBe(0);
    expect(t.out.join("")).toMatch(/not attached/);
  });
});

describe("remote on and off", () => {
  const wrap = (needed: boolean) => (cli: Cli): Cli => async (c, s) => {
    const data = c.command === "server-setup-needed" ? { needed } : c.command === "server-setup-code" ? { code: "FAKECODE" } : undefined;
    return data === undefined ? cli(c, s) : { sonbal: "cli-result", id: c.id, ok: true, result: data } as never;
  };

  it("on: writes the settings for this machine's tunnel only, registers the logon start, restarts, and shows the setup code", async () => {
    const core = await pcDaemon({ wrap: wrap(true) });
    const t = io(core);
    const rc = await runCli(["remote", "on", "https://My-PC.example.ts.net/mcp"], t.io); expect([rc, t.err.join("")]).toEqual([0, ""]);
    expect(core.config.get().server).toMatchObject({ enabled: true, public_url: "https://my-pc.example.ts.net" });
    expect(core.config.get().server.listen).toMatch(/^127\.0\.0\.1:\d+$/);
    expect(JSON.stringify(JSON.parse(readFileSync(fakeAutostartFile(core.paths), "utf8")))).toContain("/opt/sonbal/daemon.mjs");
    expect(t.restarts()).toBe(1);
    const text = t.out.join("\n");
    expect(text).toContain("https://my-pc.example.ts.net/mcp");
    expect(text).toContain("tailscale funnel --bg");
    expect(text).toContain("FAKECODE");
    expect(await runCli(["remote", "off"], t.io)).toBe(0);
    expect(core.config.get().server).toMatchObject({ enabled: false, public_url: "https://my-pc.example.ts.net" });
    expect(t.restarts()).toBe(2);
  });

  it("a listen address the user set stays, and an owner password already set needs no code", async () => {
    const core = await pcDaemon({ wrap: wrap(false), config: 'server:\n  listen: "127.0.0.1:47931"\n' });
    const t = io(core);
    expect(await runCli(["remote", "on", "https://pc.example.com"], t.io)).toBe(0);
    expect(core.config.get().server.listen).toBe("127.0.0.1:47931");
    expect(t.out.join("\n")).toContain("http://127.0.0.1:47931");
    expect(t.out.join("\n")).not.toContain("FAKECODE");
  });

  it("refuses a plain http address and a path, and changes nothing", async () => {
    const core = await pcDaemon();
    for (const bad of ["http://pc.example.com", "https://pc.example.com/x", "not an address"]) {
      const t = io(core);
      expect(await runCli(["remote", "on", bad], t.io)).not.toBe(0);
      expect(t.restarts()).toBe(0);
    }
    expect(core.config.get().server.enabled).toBe(false);
  });

  it("refuses a port another program holds", async () => {
    const other = createServer(); await new Promise<void>((r) => other.listen(0, "127.0.0.1", () => r())); servers.push(other);
    const port = (other.address() as { port: number }).port;
    const core = await pcDaemon({ config: `server:\n  listen: "127.0.0.1:${port}"\n` });
    const t = io(core);
    expect(await runCli(["remote", "on", "https://pc.example.com"], t.io)).not.toBe(0);
    expect(t.err.join("\n")).toContain(`Port ${port} is used`);
    expect(core.config.get().server.enabled).toBe(false);
  });
});
