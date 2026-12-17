// `setup`, `uninstall` and `install codex` against a PC daemon hosted in the test, with fake `claude` and `codex` commands and
// a temporary Claude Desktop config: the real client configuration is never read or written.
import { createServer, type Server, type Socket } from "node:net";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import { runCli, type CliIo } from "../../src/cli/commands.js";
import { detectClients, installCodex, uninstallClaudeDesktop, uninstallCodex, type CommandRunner } from "../../src/cli/install.js";
import { removeInstalledFiles } from "../../src/cli/uninstall.js";
import type { Core } from "../../src/core/index.js";
import { cliCommands, pcCommands, serverCommands } from "../../src/daemon/cli-commands.js";
import { handleConnection } from "../../src/daemon/connection.js";
import { Lifecycle } from "../../src/daemon/lifecycle.js";
import { pipeAddress } from "../../src/daemon/pipe.js";
import { writeState } from "../../src/daemon/state.js";
import { fakeAutostart } from "../../src/attach/autostart.js";
import type { Session } from "../../src/mcp/session.js";
import { registerCoreTools, type AdminLinks, type DaemonInfo } from "../../src/mcp/tools/index.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { PROTOCOL, VERSION } from "../../src/version.js";
import { paths as pathsOf } from "../../src/core/paths.js";
import { testCore } from "../helpers/test-core.js";
import { tmpHome } from "../helpers/tmp-home.js";

const links: AdminLinks = { secretUrl: () => "fake", open: async () => false, adminUrl: () => "fake", approvalUrl: () => "fake" };
const cores: Core[] = [];
const servers: Server[] = [];
const sockets = new Set<Socket>();
afterEach(async () => {
  for (const s of sockets) s.destroy();
  sockets.clear();
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  for (const c of cores.splice(0)) await c.close();
});

async function pcDaemon(): Promise<Core> {
  const core = await testCore({});
  cores.push(core);
  const toolset = new Toolset(core);
  const sessions = new Set<Session>();
  const daemon: DaemonInfo = { pid: process.pid, version: VERSION, started: 0, sessions: () => [...sessions] };
  registerCoreTools(toolset, core, links, daemon);
  const cli = cliCommands(core, links, daemon, { ...serverCommands(undefined), ...pcCommands({ hubMode: false, autostart: (c) => fakeAutostart(c.paths) }) });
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

/** A fake command: `--version` answers when `present`; every other call is recorded and answered by `answer`. */
function fakeCmd(present: boolean, answer: (args: string[]) => { ok: boolean; output?: string } = () => ({ ok: true })) {
  const calls: string[][] = [];
  const run: CommandRunner = (args) => {
    if (args[0] === "--version") return { ok: present };
    calls.push(args);
    return answer(args);
  };
  return { run, calls };
}

function io(core: Core | { paths: Core["paths"] }, desktopConfig: string, claude: CommandRunner, codex: CommandRunner) {
  const out: string[] = [];
  const shim = join(core.paths.home, "shim.mjs");
  if (!existsSync(shim)) { mkdirSync(core.paths.home, { recursive: true }); writeFileSync(shim, ""); }
  const value: CliIo = {
    paths: core.paths, env: { [`${BRAND.envPrefix}_CLAUDE_DESKTOP_CONFIG`]: desktopConfig }, cwd: core.paths.home,
    out: (t) => { out.push(t); }, err: (t) => { out.push(t); },
    readSecret: async () => "", readText: async () => "", open: async () => false,
    daemonPath: join(core.paths.home, "daemon.mjs"), shimPath: shim, nodePath: "/usr/bin/node",
    claudeRunner: claude, codexRunner: codex,
  };
  return { io: value, out };
}

describe("client helpers", () => {
  it("detectClients finds Claude Desktop by its config folder and the others by their commands", () => {
    const dir = join(tmpHome().home, "Claude");
    const cfg = join(dir, "claude_desktop_config.json");
    expect(detectClients(cfg, { claude: fakeCmd(false).run, codex: fakeCmd(true).run })).toEqual(["codex"]);
    mkdirSync(dir, { recursive: true });
    expect(detectClients(cfg, { claude: fakeCmd(true).run, codex: fakeCmd(false).run })).toEqual(["claude-desktop", "claude-code"]);
  });

  it("installCodex adds the entry, replaces an existing one, and gives the manual command when codex is missing", () => {
    const c = fakeCmd(true, (a) => (a[1] === "add" && c.calls.filter((x) => x[1] === "add").length === 1 ? { ok: false, output: "already exists" } : { ok: true }));
    expect(installCodex("/usr/bin/node", "/opt/s/shim.mjs", c.run)).toMatchObject({ ran: true });
    expect(c.calls).toEqual([["mcp", "add", BRAND.serverName, "--", "/usr/bin/node", "/opt/s/shim.mjs"], ["mcp", "remove", BRAND.serverName], ["mcp", "add", BRAND.serverName, "--", "/usr/bin/node", "/opt/s/shim.mjs"]]);
    expect(installCodex("/usr/bin/node", "/opt/s/shim.mjs", fakeCmd(false).run)).toMatchObject({ ran: false, manual: `codex mcp add ${BRAND.serverName} -- /usr/bin/node /opt/s/shim.mjs` });
    expect(uninstallCodex(fakeCmd(false).run).removed).toBe(false);
  });

  it("uninstallClaudeDesktop removes only its own entry", () => {
    const f = join(tmpHome().home, "c.json");
    expect(uninstallClaudeDesktop(f).removed).toBe(false);
    writeFileSync(f, JSON.stringify({ theme: "x", mcpServers: { other: { command: "o" }, [BRAND.serverName]: { command: "n" } } }));
    expect(uninstallClaudeDesktop(f).removed).toBe(true);
    expect(JSON.parse(readFileSync(f, "utf8"))).toEqual({ theme: "x", mcpServers: { other: { command: "o" } } });
    expect(uninstallClaudeDesktop(f).removed).toBe(false);
  });

  it("removeInstalledFiles removes app, bin and node and keeps the rest; purge removes the home", () => {
    const home = join(tmpHome().home, "sb");
    for (const d of ["app", "bin", "node", "secrets"]) mkdirSync(join(home, d), { recursive: true });
    const r = removeInstalledFiles(home, { HOME: home }, false, "linux");
    expect(r.lines.filter((l) => l.startsWith("removed"))).toHaveLength(3);
    expect(existsSync(join(home, "app"))).toBe(false);
    expect(existsSync(join(home, "secrets"))).toBe(true);
    expect(removeInstalledFiles(home, { HOME: home }, false, "linux").lines).toEqual(["no installed program files (not installed by the install script)"]);
    removeInstalledFiles(home, { HOME: home }, true, "linux");
    expect(existsSync(home)).toBe(false);
  });
});

describe("setup and uninstall", () => {
  it("setup registers the clients found, reports each step and says what to do next", async () => {
    const core = await pcDaemon();
    const desktopDir = join(core.paths.home, "Claude");
    mkdirSync(desktopDir, { recursive: true });
    const cfg = join(desktopDir, "claude_desktop_config.json");
    const claude = fakeCmd(true), codex = fakeCmd(false);
    const t = io(core, cfg, claude.run, codex.run);
    await runCli(["setup"], t.io);
    const text = t.out.join("");
    expect(text).toMatch(/^ok {3}claude-desktop: added to /m);
    expect(text).toMatch(/^ok {3}claude-code: registered/m);
    expect(text).not.toMatch(/codex/);
    expect(text).toMatch(/^ok {3}daemon: running/m);
    expect(text).toMatch(/^(ok {3}first read|fail first read)/m);
    expect(text).toMatch(/^next:/m);
    const shim = join(core.paths.home, "shim.mjs");
    expect(JSON.parse(readFileSync(cfg, "utf8")).mcpServers[BRAND.serverName]).toEqual({ command: "/usr/bin/node", args: [shim] });
    expect(claude.calls[0]).toEqual(["mcp", "add", "--scope", "user", BRAND.serverName, "--", "/usr/bin/node", shim]);
  });

  it("setup --client limits it and refuses an unknown name; no client found is a failure with a next step", async () => {
    const core = await pcDaemon();
    const cfg = join(core.paths.home, "none", "claude_desktop_config.json");
    const claude = fakeCmd(true), codex = fakeCmd(true);
    const t = io(core, cfg, claude.run, codex.run);
    expect(await runCli(["setup", "--client", "codex"], t.io)).toBeGreaterThanOrEqual(0);
    expect(t.out.join("")).toMatch(/^ok {3}codex: registered/m);
    expect(claude.calls).toEqual([]);
    expect(await runCli(["setup", "--client", "vim"], io(core, cfg, claude.run, codex.run).io)).toBe(1);
    const none = io(core, cfg, fakeCmd(false).run, fakeCmd(false).run);
    expect(await runCli(["setup"], none.io)).toBe(1);
    expect(none.out.join("")).toMatch(/^fail clients: no Claude Desktop, Claude Code or Codex was found/m);
  });

  it("uninstall unregisters every client and keeps the home unless --purge --yes", async () => {
    const core = { paths: pathsOf(join(tmpHome().home, "sb")) };   // no daemon running
    mkdirSync(core.paths.home, { recursive: true });
    const cfg = join(core.paths.home, "c.json");
    writeFileSync(cfg, JSON.stringify({ mcpServers: { [BRAND.serverName]: { command: "n" } } }));
    const claude = fakeCmd(true), codex = fakeCmd(true);
    const t = io(core, cfg, claude.run, codex.run);
    const purgeNoYes = io(core, cfg, claude.run, codex.run);
    expect(await runCli(["uninstall", "--purge"], purgeNoYes.io)).toBe(1);
    expect(await runCli(["uninstall"], t.io)).toBe(0);
    const text = t.out.join("");
    expect(text).toContain("removed from Claude Desktop");
    expect(text).toContain("removed from Claude Code");
    expect(text).toContain("removed from Codex");
    expect(text).toContain(`kept ${core.paths.home}`);
    expect(existsSync(core.paths.home)).toBe(true);
    expect(claude.calls).toContainEqual(["mcp", "remove", "--scope", "user", BRAND.serverName]);
  });
});
