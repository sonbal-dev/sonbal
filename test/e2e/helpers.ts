// End-to-end helpers: real dist/shim.mjs processes speaking line JSON-RPC, temporary homes, and a fake upstream
// on 127.0.0.1. Fake keys only; nothing here talks to a real API.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BRAND } from "../../src/brand.js";
import { ensureDirs, paths } from "../../src/core/paths.js";

export { sleep };
export { waitFor } from "../helpers/wait.js";

/** A fake 32-byte master key (base64): the vault never asks the OS key store in these tests. */
export const FAKE_MASTER_KEY = Buffer.alloc(32, 0x5a).toString("base64");
export const SHIM = "dist/shim.mjs";
export const CLI = resolve("dist/cli.mjs");

// ---- fake upstream ----------------------------------------------------------------------------------------

type Recorded = { method: string; path: string; headers: IncomingHttpHeaders };
const recorded: Recorded[] = [];
/** Paths starting with this answer 1.5 s late, so a request can be caught in flight. */
const SLOW_PREFIX = "/slow";
const SLOW_MS = 1500;
/** Paths starting with this answer 4 s late: longer than a handshake may take, so a stopping daemon stays busy past it. */
const DRAIN_PREFIX = "/drain";
const DRAIN_MS = 4000;

const server = createServer((req, res) => {
  const path = (req.url ?? "/").split("?")[0]!;
  recorded.push({ method: req.method ?? "", path, headers: req.headers });
  req.resume();
  const answer = (): void => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, method: req.method, path }));
  };
  if (path.startsWith(SLOW_PREFIX)) setTimeout(answer, SLOW_MS);
  else if (path.startsWith(DRAIN_PREFIX)) setTimeout(answer, DRAIN_MS);
  else answer();
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;

export const upstream = {
  port,
  requests: recorded,
  count: (method: string, path: string): number => recorded.filter((r) => r.method === method && r.path === path).length,
  close: (): Promise<void> => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
};

/** A user connector pointing at the fake upstream: key `token` as a bearer header, one read tool `ping`. */
const ECHO_YAML = `${BRAND.formatKey}: 1
id: echo
kind: http
title: Echo
category: demo
hosts:
  default: http://127.0.0.1:${port}
credentials:
  token: { label: Token, required: true }
auth:
  - { in: header, name: authorization, value: "Bearer {{secret.token}}" }
tools:
  - name: ping
    description: Ping the echo service.
    request: { path: /ping }
`;

// ---- homes and daemons ------------------------------------------------------------------------------------

const homes: string[] = [];

/** A new temporary home with echo.yaml in its connectors folder (and config.yaml when given). */
/** <PREFIX>_E2E_REMOTE=1: every home without server settings of its own has remote access on, so a run shows that it takes nothing away. */
const REMOTE = process.env[`${BRAND.envPrefix}_E2E_REMOTE`] === "1";
function withRemote(config: string | undefined): string | undefined {
  if (!REMOTE || /^server:/m.test(config ?? "")) return config;
  const port = /^admin:\n  port: (\d+)/m.exec(config ?? "")?.[1] ?? 20_000 + randomInt(20_000);
  return `${config ?? ""}server:\n  enabled: true\n  listen: "127.0.0.1:${port}"\n  public_url: "http://127.0.0.1:${port}"\n`;
}

export function freshHome(o: { config?: string } = {}): string {
  const home = mkdtempSync(join(tmpdir(), `${BRAND.cli}-e2e-`));
  const p = paths(home);
  ensureDirs(p);
  writeFileSync(join(p.connectors, "echo.yaml"), ECHO_YAML, "utf8");
  const config = withRemote(o.config);
  if (config !== undefined) writeFileSync(p.config, config, "utf8");
  homes.push(home);
  return home;
}

export const sharedHome = freshHome();

/** The pid in a home's state/daemon.json. */
export function daemonPid(home: string = sharedHome): number {
  return (JSON.parse(readFileSync(paths(home).daemonJson, "utf8")) as { pid: number }).pid;
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A pipe (or socket) address in the daemon's style that nothing listens on. */
export function unusedPipe(): string {
  const hex = randomBytes(8).toString("hex");
  return process.platform === "win32" ? `\\\\.\\pipe\\${BRAND.pipePrefix}-${hex}` : join(tmpdir(), `${BRAND.pipePrefix}-${hex}.sock`);
}

/** A port that was free a moment ago. */
export async function freePort(): Promise<number> {
  const s = createNetServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

/** Runs `node dist/cli.mjs ...args` against `home` with the fake master key; stdin is the given text (then closed). */
export function runCli(home: string, args: string[], stdin = "", env: NodeJS.ProcessEnv = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const full = { ...process.env, [`${BRAND.envPrefix}_HOME`]: home, [`${BRAND.envPrefix}_MASTER_KEY`]: FAKE_MASTER_KEY, ...env };
  return new Promise((done) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: full, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => { stdout += d; });
    child.stderr.setEncoding("utf8").on("data", (d: string) => { stderr += d; });
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
    child.on("close", (code) => done({ code: code ?? -1, stdout, stderr }));
  });
}

// ---- clients ----------------------------------------------------------------------------------------------

const clients = new Set<Client>();

export interface Client {
  name: string;
  child: ChildProcess;
  /** Every stdout line, as received. */
  raw: string[];
  /** Methods of the notifications the shim relayed. */
  notifications: string[];
  stderr: string[];
  request(method: string, params?: unknown): Promise<any>;
  notify(method: string, params?: unknown): void;
  /** Writes one raw message line (no id bookkeeping). */
  send(m: unknown): void;
  init(): Promise<any>;
  /** tools/call, returning the parsed envelope. */
  tool(name: string, args?: Record<string, unknown>): Promise<any>;
  /** Closes stdin and waits for the shim to exit. */
  close(): Promise<void>;
}

/** Starts dist/shim.mjs (or another copy of it) for `home` and speaks line JSON-RPC to it; `extra` is added to its environment. */
export function client(name: string, home: string = sharedHome, shim: string = SHIM, extra: NodeJS.ProcessEnv = {}): Client {
  const env = { ...process.env, [`${BRAND.envPrefix}_HOME`]: home, [`${BRAND.envPrefix}_MASTER_KEY`]: FAKE_MASTER_KEY, ...extra };
  const child = spawn(process.execPath, [shim], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const waiting = new Map<string, (m: any) => void>();
  const raw: string[] = [];
  const notifications: string[] = [];
  const stderr: string[] = [];
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  let buf = "";
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    buf += chunk;
    const lines = buf.split("\n");
    buf = lines.pop()!;
    for (const line of lines) {
      if (!line.trim()) continue;
      raw.push(line);
      const m = JSON.parse(line);
      if (m.id !== undefined && m.method === undefined) {
        const key = JSON.stringify(m.id);
        waiting.get(key)?.(m);
        waiting.delete(key);
      } else if (m.method !== undefined && m.id === undefined) {
        notifications.push(m.method);
      }
    }
  });
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => { stderr.push(chunk); });
  let next = 1;
  const write = (m: unknown): void => { child.stdin!.write(`${JSON.stringify(m)}\n`); };
  const c: Client = {
    name, child, raw, notifications, stderr,
    request(method, params) {
      const id = next++;
      return new Promise((resolve) => {
        waiting.set(JSON.stringify(id), resolve);
        write({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
      });
    },
    send: write,
    notify(method, params) {
      write({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
    },
    async init() {
      const r = await c.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: `e2e-${name}`, version: "0" } });
      if (r.error) throw new Error(`${name} initialize: ${JSON.stringify(r.error)}`);
      c.notify("notifications/initialized");
      return r.result;
    },
    async tool(toolName, args = {}) {
      const r = await c.request("tools/call", { name: toolName, arguments: args });
      if (r.error) throw new Error(`${name} ${toolName}: ${JSON.stringify(r.error)}`);
      return JSON.parse(r.result.content[0].text);
    },
    async close() {
      child.stdin!.end();
      await exited;
      clients.delete(c);
    },
  };
  clients.add(c);
  return c;
}

/** Ends every shim still open, stops every daemon these tests started, closes the upstream and removes the homes. */
export async function cleanup(): Promise<void> {
  for (const c of [...clients]) {
    c.child.stdin!.end();
    c.child.kill();
  }
  clients.clear();
  for (const home of homes) {
    try {
      const pid = daemonPid(home);
      if (pid !== process.pid && alive(pid)) process.kill(pid);
    } catch { /* no daemon ran there */ }
  }
  await upstream.close();
  await sleep(300);   // let killed daemons release their files before removing the folders
  for (const home of homes) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** The ids of browser processes started on `profile` (by their --user-data-dir), so none is left running. */
export function browsersOn(profile: string): number[] {
  if (process.platform === "win32") {
    const script = "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe' or Name='msedge.exe' or Name='chromium.exe'\" | "
      + "Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:E2E_PROFILE) } | ForEach-Object { $_.ProcessId }";
    const out = execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, env: { ...process.env, E2E_PROFILE: profile } });
    return out.split(/\s+/).filter(Boolean).map(Number);
  }
  const out = execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" });
  return out.split("\n").filter((l) => l.includes(`--user-data-dir=${profile}`)).map((l) => Number(l.trim().split(/\s+/)[0]));
}
