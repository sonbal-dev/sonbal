// Registers the shim with MCP clients: Claude Desktop (edits its JSON config) and Claude Code (`claude mcp add`).
// Only this product's own entry is ever written; other servers and settings are kept as they are.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { BRAND } from "../brand.js";
import { writeDurable } from "../core/durable.js";

/** Runs `claude <args>`; replaceable so tests never start the real command. */
export type CommandRunner = (args: string[]) => { ok: boolean; output?: string };

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Where Claude Desktop keeps its config; `<ENVPREFIX>_CLAUDE_DESKTOP_CONFIG` overrides it (used by tests). */
export function claudeDesktopConfigPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const override = env[`${BRAND.envPrefix}_CLAUDE_DESKTOP_CONFIG`];
  if (override) return override;
  const file = "claude_desktop_config.json";
  const home = env.HOME || env.USERPROFILE || homedir();
  if (platform === "darwin") return join(home, "Library", "Application Support", "Claude", file);
  if (platform === "win32") {
    const roaming = env.APPDATA || join(home, "AppData", "Roaming");
    const plain = join(roaming, "Claude");
    // Newer Windows builds move their user data to %LOCALAPPDATA%\Claude-Data\<package> and leave a
    // ".user-data-left.<package>" marker in the roaming folder; the config then lives in the new folder.
    if (env.LOCALAPPDATA) {
      try {
        for (const n of readdirSync(plain)) {
          const m = /^\.user-data-left\.(.+)$/.exec(n);
          const dir = m ? join(env.LOCALAPPDATA, "Claude-Data", m[1]!) : undefined;
          if (dir !== undefined && existsSync(dir)) return join(dir, file);
        }
      } catch { /* no roaming folder: try the other locations */ }
    }
    // The Microsoft Store build keeps its config in a package-private copy of the roaming folder.
    if (!existsSync(plain) && env.LOCALAPPDATA) {
      try {
        const pkgs = join(env.LOCALAPPDATA, "Packages");
        for (const n of readdirSync(pkgs)) {
          const dir = join(pkgs, n, "LocalCache", "Roaming", "Claude");
          if (/^Claude_/i.test(n) && existsSync(dir)) return join(dir, file);
        }
      } catch { /* no packages folder: use the plain path */ }
    }
    return join(plain, file);
  }
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "Claude", file);
}

/**
 * Sets mcpServers[BRAND.serverName] in Claude Desktop's config, keeping everything else. An existing file is copied
 * to `<file>.bak` first (unless the entry is already identical); a file that is not valid JSON is never overwritten.
 */
export function installClaudeDesktop(configPath: string, command: string, shimPath: string): { backup?: string } {
  const entry = { command, args: [shimPath] };
  let cfg: Record<string, unknown> = {};
  let existed = false;
  if (existsSync(configPath)) {
    existed = true;
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(configPath, "utf8").replace(/^\uFEFF/, "")); } catch {
      throw new Error(`${configPath} is not valid JSON; fix or remove it, then run the install again.`);
    }
    if (!isPlain(parsed)) throw new Error(`${configPath} is not a JSON object; fix or remove it, then run the install again.`);
    cfg = parsed;
  } else if (!existsSync(dirname(configPath))) {
    throw new Error(`Claude Desktop's config folder was not found (${dirname(configPath)}); is Claude Desktop installed and started once?`);
  }
  if (cfg.mcpServers !== undefined && !isPlain(cfg.mcpServers)) throw new Error(`${configPath}: "mcpServers" is not an object; fix it, then run the install again.`);
  const servers = (cfg.mcpServers ?? {}) as Record<string, unknown>;
  if (JSON.stringify(servers[BRAND.serverName]) === JSON.stringify(entry)) return {};   // nothing to change
  let backup: string | undefined;
  if (existed) {
    backup = `${configPath}.bak`;
    if (!existsSync(backup)) copyFileSync(configPath, backup);   // the first backup is the user's original: keep it
  }
  const next = { ...cfg, mcpServers: { ...servers, [BRAND.serverName]: entry } };
  try {
    // No .bak from the write itself: `<file>.bak` is the user's original, copied once above.
    writeDurable(configPath, `${JSON.stringify(next, null, 2)}\n`);
  } catch (e) {
    throw new Error(`Could not write ${configPath}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }
  return backup ? { backup } : {};
}

/** One command-line word, double-quoted when it has spaces (the manual command is for people to paste). */
const word = (s: string): string => (/[\s"]/.test(s) ? `"${s}"` : s);

/** A runner for the real `<cmd>` command. On Windows it may be a .cmd file, which only a shell can start. */
export function commandRunner(cmd: string): CommandRunner {
  return (args) => {
    const r = process.platform === "win32"
      ? spawnSync([cmd, ...args.map((a) => (/[^\w./:=-]/.test(a) ? `"${a}"` : a))].join(" "), { shell: true, encoding: "utf8", windowsHide: true, timeout: 60_000 })
      : spawnSync(cmd, args, { encoding: "utf8", timeout: 60_000 });
    const output = `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? r.error.message : ""}`.trim();
    return { ok: r.status === 0 && !r.error, output };
  };
}

/** The real `claude` command. */
const realRunner: CommandRunner = commandRunner("claude");

/**
 * `claude mcp add --scope user <name> -- <node> <shim>`. `ran` is false when `claude` is missing or the command failed;
 * `manual` is the command to run by hand either way, and `error` says what went wrong.
 */
export function installClaudeCode(command: string, shimPath: string, run: CommandRunner = realRunner): { ran: boolean; manual: string; error?: string } {
  const add = ["mcp", "add", "--scope", "user", BRAND.serverName, "--", command, shimPath];
  const manual = `claude ${add.map(word).join(" ")}`;
  if (!run(["--version"]).ok) return { ran: false, manual, error: "the claude command was not found or could not run" };
  let r = run(add);
  if (!r.ok && /already exists/i.test(r.output ?? "")) {
    // Reinstalling after the node or install location changed: replace our own entry only.
    run(["mcp", "remove", "--scope", "user", BRAND.serverName]);
    r = run(add);
  }
  return r.ok ? { ran: true, manual } : { ran: false, manual, error: (r.output ?? "claude mcp add failed").slice(0, 500) };
}

/** Removes this product's entry from Claude Desktop's config; `removed` is false when there was none (or no file). */
export function uninstallClaudeDesktop(configPath: string): { removed: boolean } {
  if (!existsSync(configPath)) return { removed: false };
  let cfg: unknown;
  try { cfg = JSON.parse(readFileSync(configPath, "utf8").replace(/^\uFEFF/, "")); } catch {
    throw new Error(`${configPath} is not valid JSON; remove the "${BRAND.serverName}" entry by hand.`);
  }
  if (!isPlain(cfg) || !isPlain(cfg.mcpServers) || !(BRAND.serverName in cfg.mcpServers)) return { removed: false };
  const { [BRAND.serverName]: _gone, ...rest } = cfg.mcpServers;
  writeDurable(configPath, `${JSON.stringify({ ...cfg, mcpServers: rest }, null, 2)}\n`);
  return { removed: true };
}

/** `claude mcp remove --scope user <name>`; `removed` is false when claude is missing or had no such entry. */
export function uninstallClaudeCode(run: CommandRunner = realRunner): { removed: boolean; error?: string } {
  if (!run(["--version"]).ok) return { removed: false, error: "the claude command was not found or could not run" };
  const r = run(["mcp", "remove", "--scope", "user", BRAND.serverName]);
  return r.ok ? { removed: true } : { removed: false, error: (r.output ?? "").slice(0, 300) };
}

/**
 * `codex mcp add <name> -- <node> <shim>` (Codex keeps it in ~/.codex/config.toml). Like installClaudeCode: an entry that
 * already exists is replaced, `manual` is the command to run by hand.
 */
export function installCodex(command: string, shimPath: string, run: CommandRunner = commandRunner("codex")): { ran: boolean; manual: string; error?: string } {
  const add = ["mcp", "add", BRAND.serverName, "--", command, shimPath];
  const manual = `codex ${add.map(word).join(" ")}`;
  if (!run(["--version"]).ok) return { ran: false, manual, error: "the codex command was not found or could not run" };
  let r = run(add);
  if (!r.ok && /already exists/i.test(r.output ?? "")) {
    run(["mcp", "remove", BRAND.serverName]);
    r = run(add);
  }
  return r.ok ? { ran: true, manual } : { ran: false, manual, error: (r.output ?? "codex mcp add failed").slice(0, 500) };
}

/** `codex mcp remove <name>`. */
export function uninstallCodex(run: CommandRunner = commandRunner("codex")): { removed: boolean; error?: string } {
  if (!run(["--version"]).ok) return { removed: false, error: "the codex command was not found or could not run" };
  const r = run(["mcp", "remove", BRAND.serverName]);
  return r.ok ? { removed: true } : { removed: false, error: (r.output ?? "").slice(0, 300) };
}

export type ClientId = "claude-desktop" | "claude-code" | "codex";
export const CLIENT_IDS: readonly ClientId[] = ["claude-desktop", "claude-code", "codex"];

/** The MCP clients found on this computer: Claude Desktop by its config folder, Claude Code and Codex by their commands. */
export function detectClients(desktopConfig: string, runners: { claude: CommandRunner; codex: CommandRunner }): ClientId[] {
  const found: ClientId[] = [];
  if (existsSync(dirname(desktopConfig))) found.push("claude-desktop");
  if (runners.claude(["--version"]).ok) found.push("claude-code");
  if (runners.codex(["--version"]).ok) found.push("codex");
  return found;
}

/** Where Claude Code looks for personal skills: $CLAUDE_CONFIG_DIR/skills, else ~/.claude/skills. */
export function claudeSkillsDir(env: NodeJS.ProcessEnv): string {
  if (env.CLAUDE_CONFIG_DIR) return join(env.CLAUDE_CONFIG_DIR, "skills");
  return join(env.USERPROFILE || env.HOME || homedir(), ".claude", "skills");
}

export interface SkillsResult { dir: string; installed: string[]; same: string[]; kept: string[] }

/**
 * Copies each procedure's SKILL.md to `<dir>/<skill>/SKILL.md`. A file that is already there and differs (the user may
 * have edited it) is kept unless `force`; an identical one is left as is.
 */
export function installSkills(list: ReadonlyArray<{ skill: string; file: string }>, dir: string, force: boolean): SkillsResult {
  const r: SkillsResult = { dir, installed: [], same: [], kept: [] };
  for (const p of list) {
    const text = readFileSync(p.file, "utf8");
    const target = join(dir, p.skill, "SKILL.md");
    if (existsSync(target)) {
      const now = readFileSync(target, "utf8");
      if (now === text) { r.same.push(p.skill); continue; }
      if (!force) { r.kept.push(p.skill); continue; }
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
    r.installed.push(p.skill);
  }
  return r;
}
