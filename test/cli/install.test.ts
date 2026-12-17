import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { stuck } from "../helpers/stuck-state.js";
import { BRAND } from "../../src/brand.js";
import { claudeDesktopConfigPath, installClaudeCode, installClaudeDesktop, type CommandRunner } from "../../src/cli/install.js";
import { tmpHome } from "../helpers/tmp-home.js";

vi.mock("../../src/core/durable.js", async (l) => (await import("../helpers/stuck-state.js")).stuckDurable(await l()));

// Every test here uses a temporary config file and a fake command runner: the real Claude Desktop and Claude Code
// configuration is never read or written.
const cfgFile = (): string => join(tmpHome().home, "claude_desktop_config.json");

describe("installClaudeDesktop", () => {
  it("writes go through writeDurable and the first backup stays the user's original", () => {
    const f = cfgFile();
    writeFileSync(f, JSON.stringify({ theme: "x" }));
    stuck.writes.length = 0;
    installClaudeDesktop(f, "/usr/bin/node", "/a/shim.mjs");
    installClaudeDesktop(f, "/usr/bin/node", "/b/shim.mjs");
    expect(stuck.writes).toEqual([f, f]);
    expect(stuck.writes).not.toContain(`${f}.bak`);   // the backup is a plain copy, not a durable write of the new text
    expect(JSON.parse(readFileSync(`${f}.bak`, "utf8"))).toEqual({ theme: "x" });
    expect(JSON.parse(readFileSync(f, "utf8")).mcpServers[BRAND.serverName].args).toEqual(["/b/shim.mjs"]);
  });

  it("a damaged config is reported as not valid and kept, never overwritten", () => {
    const f = cfgFile();
    writeFileSync(f, Buffer.alloc(30));
    expect(() => installClaudeDesktop(f, "/usr/bin/node", "/a/shim.mjs")).toThrow(/not valid JSON/);
    expect(readFileSync(f)).toEqual(Buffer.alloc(30));
    expect(stuck.writes).not.toContain(f);
  });

  it("installs into Claude Desktop config without touching other servers", () => {
    const f = cfgFile();
    writeFileSync(f, JSON.stringify({ theme: "x", mcpServers: { other: { command: "x" } } }));
    const { backup } = installClaudeDesktop(f, "/usr/bin/node", "/opt/x/shim.mjs");
    const cfg = JSON.parse(readFileSync(f, "utf8"));
    expect(cfg.theme).toBe("x");
    expect(cfg.mcpServers.other).toEqual({ command: "x" });
    expect(cfg.mcpServers[BRAND.serverName]).toEqual({ command: "/usr/bin/node", args: ["/opt/x/shim.mjs"] });
    expect(existsSync(backup!)).toBe(true);
    expect(JSON.parse(readFileSync(backup!, "utf8")).mcpServers[BRAND.serverName]).toBeUndefined();
  });

  it("creates the file when there is none (no backup), and replaces only its own entry on a second run", () => {
    const f = cfgFile();
    expect(installClaudeDesktop(f, "/usr/bin/node", "/a/shim.mjs").backup).toBeUndefined();
    installClaudeDesktop(f, "/usr/bin/node", "/b/shim.mjs");
    expect(JSON.parse(readFileSync(f, "utf8")).mcpServers[BRAND.serverName].args).toEqual(["/b/shim.mjs"]);
  });

  it("refuses a config it cannot parse and leaves it as it was", () => {
    const f = cfgFile();
    writeFileSync(f, "{ not json");
    expect(() => installClaudeDesktop(f, "/usr/bin/node", "/a/shim.mjs")).toThrow(/not valid JSON/);
    expect(readFileSync(f, "utf8")).toBe("{ not json");
  });

  it("reads a config that starts with a BOM", () => {
    const f = cfgFile();
    writeFileSync(f, "\uFEFF" + JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    installClaudeDesktop(f, "/usr/bin/node", "/a/shim.mjs");
    expect(JSON.parse(readFileSync(f, "utf8")).mcpServers.other).toEqual({ command: "x" });
  });

  it("does not write or back up when the entry is already identical", () => {
    const f = cfgFile();
    installClaudeDesktop(f, "/usr/bin/node", "/a/shim.mjs");
    const before = statSync(f).mtimeMs;
    expect(installClaudeDesktop(f, "/usr/bin/node", "/a/shim.mjs")).toEqual({});
    expect(existsSync(`${f}.bak`)).toBe(false);
    expect(statSync(f).mtimeMs).toBe(before);
  });

  it("keeps the first backup (the user's original) on later changes", () => {
    const f = cfgFile();
    writeFileSync(f, JSON.stringify({ original: true }));
    installClaudeDesktop(f, "/usr/bin/node", "/a/shim.mjs");
    installClaudeDesktop(f, "/usr/bin/node", "/b/shim.mjs");
    expect(JSON.parse(readFileSync(`${f}.bak`, "utf8"))).toEqual({ original: true });
    expect(existsSync(`${f}.${process.pid}.tmp`)).toBe(false);
  });

  it("refuses an mcpServers that is not an object and says what to do, leaving the file alone", () => {
    const f = cfgFile();
    const text = JSON.stringify({ mcpServers: [] });
    writeFileSync(f, text);
    expect(() => installClaudeDesktop(f, "/usr/bin/node", "/a/shim.mjs")).toThrow(/"mcpServers" is not an object; fix it, then run the install again/);
    expect(readFileSync(f, "utf8")).toBe(text);
    expect(existsSync(`${f}.bak`)).toBe(false);
  });

  it("refuses when the config folder does not exist", () => {
    expect(() => installClaudeDesktop(join(tmpHome().home, "missing", "c.json"), "/usr/bin/node", "/a/shim.mjs")).toThrow(/not found/);
  });
});

describe("claudeDesktopConfigPath", () => {
  it("lets the environment override the platform default", () => {
    expect(claudeDesktopConfigPath({ [`${BRAND.envPrefix}_CLAUDE_DESKTOP_CONFIG`]: "/tmp/x.json" }, "win32")).toBe("/tmp/x.json");
  });
  it("follows a Windows build whose user data moved out of the roaming folder", () => {
    const root = tmpHome().home, roaming = join(root, "Roaming"), local = join(root, "Local");
    mkdirSync(join(roaming, "Claude"), { recursive: true });
    writeFileSync(join(roaming, "Claude", "claude_desktop_config.json"), "{}");
    const env = { APPDATA: roaming, LOCALAPPDATA: local, USERPROFILE: root };
    expect(claudeDesktopConfigPath(env, "win32")).toBe(join(roaming, "Claude", "claude_desktop_config.json"));
    writeFileSync(join(roaming, "Claude", ".user-data-left.Claude_abc123"), "{}");
    expect(claudeDesktopConfigPath(env, "win32")).toBe(join(roaming, "Claude", "claude_desktop_config.json"));   // target folder missing
    mkdirSync(join(local, "Claude-Data", "Claude_abc123"), { recursive: true });
    expect(claudeDesktopConfigPath(env, "win32")).toBe(join(local, "Claude-Data", "Claude_abc123", "claude_desktop_config.json"));
  });
  it("knows the macOS and Linux locations", () => {
    expect(claudeDesktopConfigPath({ HOME: "/h" }, "darwin")).toMatch(/Library[\\/]Application Support[\\/]Claude[\\/]claude_desktop_config\.json$/);
    expect(claudeDesktopConfigPath({ HOME: "/h" }, "linux")).toMatch(/\.config[\\/]Claude[\\/]claude_desktop_config\.json$/);
  });
});

describe("installClaudeCode", () => {
  const recorder = (outcomes: Array<{ ok: boolean; output?: string }>): { run: CommandRunner; calls: string[][] } => {
    const calls: string[][] = [];
    return { calls, run: (args) => { calls.push(args); return outcomes.shift() ?? { ok: true }; } };
  };

  it("runs `claude mcp add --scope user` through the injected runner", () => {
    const r = recorder([{ ok: true }, { ok: true }]);
    const out = installClaudeCode("/usr/bin/node", "/opt/x/shim.mjs", r.run);
    expect(out.ran).toBe(true);
    expect(r.calls).toEqual([["--version"], ["mcp", "add", "--scope", "user", BRAND.serverName, "--", "/usr/bin/node", "/opt/x/shim.mjs"]]);
    expect(out.manual).toContain(`claude mcp add --scope user ${BRAND.serverName} --`);
  });

  it("prints the manual command when claude is not installed, without adding anything", () => {
    const r = recorder([{ ok: false, output: "not found" }]);
    const out = installClaudeCode("/usr/bin/node", "/opt/x/shim.mjs", r.run);
    expect(out.ran).toBe(false);
    expect(out.error).toMatch(/not (found|installed)|could not run/i);
    expect(r.calls).toEqual([["--version"]]);
  });

  it("removes an earlier entry and adds again when the name is taken", () => {
    const r = recorder([{ ok: true }, { ok: false, output: "MCP server sonbal already exists in user config" }, { ok: true }, { ok: true }]);
    const out = installClaudeCode("/usr/bin/node", "/opt/x/shim.mjs", r.run);
    expect(out.ran).toBe(true);
    expect(r.calls[2]).toEqual(["mcp", "remove", "--scope", "user", BRAND.serverName]);
    expect(r.calls[3]![1]).toBe("add");
  });

  it("reports why adding failed and quotes paths with spaces in the manual command", () => {
    const r = recorder([{ ok: true }, { ok: false, output: "boom" }]);
    const out = installClaudeCode("C:\\Program Files\\nodejs\\node.exe", "C:\\a b\\shim.mjs", r.run);
    expect(out).toMatchObject({ ran: false, error: expect.stringContaining("boom") });
    expect(out.manual).toContain('"C:\\Program Files\\nodejs\\node.exe" "C:\\a b\\shim.mjs"');
  });
});
