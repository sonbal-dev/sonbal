// How to start one external MCP server (design 7 section 4): its keys resolved from the vault (and registered with
// the redactor, so nothing the server echoes shows them), its environment without Sonbal's own variables, its
// working folder, and on Windows whether a .cmd/.bat command needs the shell.
import { existsSync, mkdirSync } from "node:fs";
import { delimiter, extname, isAbsolute, join } from "node:path";
import { BRAND } from "../brand.js";
import type { ConnectorDef } from "../connectors/schema.js";
import type { Redactor } from "../core/redact.js";
import type { SecretBroker } from "../core/secrets.js";
import { SonbalError, type SessionInfo } from "../core/types.js";

export type LaunchSpec =
  | { transport: "stdio"; command: string; args: string[]; cwd: string; env: Record<string, string>; shell: boolean }
  | { transport: "http"; url: string; headers: Record<string, string> };

export interface LaunchOptions {
  broker: SecretBroker; redactor: Redactor; session: SessionInfo; stateDir: string;
  baseEnv: NodeJS.ProcessEnv; platform: NodeJS.Platform;
}

const PLACEHOLDER = /\{\{\s*secret\.([A-Za-z0-9_-]+)(?:\.([A-Za-z0-9_-]+))?\s*\}\}/g;

/** The launch of `def`, keys in place. A missing key throws not_configured (the field and secret_request). */
export async function buildLaunch(def: ConnectorDef, o: LaunchOptions): Promise<LaunchSpec> {
  const origin = def.transport === "http" && def.url !== undefined ? def.url : `mcp:${def.id}`;
  const values = new Map<string, string>();
  const fill = async (text: string): Promise<string> => {
    for (const m of text.matchAll(PLACEHOLDER)) {
      if (values.has(m[0])) continue;
      const value = await o.broker.resolve(o.broker.compile(m[0], def.id), { connector: def.id, origin, session: o.session });
      o.redactor.register(value);
      values.set(m[0], value);
    }
    return text.replace(PLACEHOLDER, (m) => values.get(m) ?? m);
  };
  const fillMap = async (m: Record<string, string> | undefined): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(m ?? {})) out[k] = await fill(v);
    return out;
  };
  if (def.transport === "http") {
    const url = (await fill(def.url ?? "")).trim();
    if (!URL.canParse(url) || !/^https?:/i.test(url)) {
      throw new SonbalError("not_configured", `${def.id}: the address entered is not a web address (it starts with https:// or http://)`, {
        next_steps: [`secret_request("${def.id}") opens the page where the user enters it again`],
      });
    }
    return { transport: "http", url, headers: await fillMap(def.headers) };
  }

  const env: Record<string, string> = {};
  const own = `${BRAND.envPrefix}_`;
  for (const [k, v] of Object.entries(o.baseEnv)) if (v !== undefined && !k.toUpperCase().startsWith(own)) env[k] = v;
  Object.assign(env, await fillMap(def.env));
  const args: string[] = [];
  for (const a of def.args ?? []) args.push(await fill(a));
  const cwd = def.cwd ?? join(o.stateDir, "mcp", def.id);
  if (def.cwd === undefined) mkdirSync(cwd, { recursive: true });
  const command = def.command ?? "";
  const found = findCommand(command, env, cwd, o.platform);
  if (found === undefined) {
    throw new SonbalError("not_configured", `${def.id}: the command "${command}" was not found on this computer`, {
      next_steps: [`install ${command}, or set command to its full path in ${def.id}'s definition`],
    });
  }
  const ext = extname(found).toLowerCase();
  return { transport: "stdio", command, args, cwd, env, shell: o.platform === "win32" && (ext === ".cmd" || ext === ".bat") };
}

/**
 * Where `command` resolves, as the shell would find it (PATH, and on Windows PATHEXT), or undefined when it does not
 * exist. A command with a folder part resolves against the working folder.
 */
export function findCommand(command: string, env: Record<string, string>, cwd: string, platform: NodeJS.Platform): string | undefined {
  if (command === "") return undefined;
  const get = (name: string): string => Object.entries(env).find(([k]) => k.toUpperCase() === name)?.[1] ?? "";
  const win = platform === "win32";
  const exts = win ? ["", ...(get("PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)] : [""];
  const hasDir = isAbsolute(command) || command.includes("/") || (win && command.includes("\\"));
  const dirs = hasDir ? [isAbsolute(command) ? "" : cwd] : get("PATH").split(win ? ";" : delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const e of exts) {
      const file = dir === "" ? command + e : join(dir, command + e);
      if (existsSync(file) && (e !== "" || !win || extname(command) !== "")) return file;
    }
  }
  return undefined;
}
