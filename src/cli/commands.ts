// The command line: parses arguments, talks to the daemon over the pipe (route "cli"), and prints text or --json.
// Anything that writes the vault or the connector folder is a CliCall handled in the daemon (daemon/cli-commands.ts).
// Key values come only from `io.readSecret` (stdin), never from arguments, and are never printed.
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import type { AttachReport } from "../attach/attach.js";
import type { DetachReport } from "../attach/detach.js";
import type { HubStatus } from "../attach/status.js";
import type { RemoteReport } from "../server/remote.js";
import { PASSPHRASE_MIN } from "../core/vault-backup.js";
import { BRAND } from "../brand.js";
import { issueText, type IssueReport } from "../core/issues.js";
import { AuditLog, type AuditRecord } from "../core/audit.js";
import { DEFAULT_CONFIG } from "../core/config.js";
import { FILE_ACCESS_FACTS } from "../web/extension/wire.js";
import type { CdpStatus } from "../web/control/diagnose.js";
import type { Paths } from "../core/paths.js";
import { Redactor } from "../core/redact.js";
import { systemClock } from "../core/types.js";
import { connectDaemon, ensureDaemon, type DaemonLink } from "../shim/client.js";
import { controlKind, type CliCall, type CliResult } from "../daemon/wire.js";
import { readState } from "../daemon/state.js";
import { BUILD, VERSION } from "../version.js";
import { doctorChecks, type DaemonStatus } from "./doctor.js";
import { CLIENT_IDS, claudeDesktopConfigPath, claudeSkillsDir, installSkills, commandRunner, detectClients, installClaudeCode, installClaudeDesktop, installCodex, uninstallClaudeCode, uninstallClaudeDesktop, uninstallCodex, type ClientId, type CommandRunner } from "./install.js";
import { procedures } from "../mcp/procedures.js";
import { removeInstalledFiles } from "./uninstall.js";
import { timeOrSpan } from "../core/time.js";
import { errorText } from "../core/util.js";

/** What the commands need from the outside world; main.ts supplies the real one, tests may replace parts. */
export interface CliIo {
  paths: Paths;
  env: NodeJS.ProcessEnv;
  cwd: string;
  out(text: string): void;
  err(text: string): void;
  /** One secret value: typed with no echo on a terminal, read from standard input otherwise. Rejects with a Fail. */
  readSecret(prompt: string): Promise<string>;
  /** All of standard input as text (for `redaction-check`); rejects with a Fail when it is too large. */
  readText(): Promise<string>;
  /**
   * Asks a yes/no question on the terminal; true for yes. Absent (no terminal to ask on): a command that needs a
   * confirmation then asks for --yes instead.
   */
  confirm?(question: string): Promise<boolean>;
  /** Opens an address in the default browser; true when the opener started. */
  open(url: string): Promise<boolean>;
  /** Absolute path of daemon.mjs and shim.mjs (next to the CLI bundle). */
  daemonPath: string;
  shimPath: string;
  nodePath: string;
  claudeRunner?: CommandRunner;
  codexRunner?: CommandRunner;
  /** Restarts the daemon (after `attach`); default: stop it and start it again. Tests that host the daemon replace it. */
  restartDaemon?(): Promise<void>;
}

/** A failure that is printed as `error: …` with what to do next. */
export class Fail extends Error {
  /**
   * `answered`: the daemon itself refused the command (not a timeout or a closed connection); `detail`: the other fields
   * of its failure answer (e.g. `restart: true`).
   */
  constructor(message: string, readonly next: string[] = [], readonly answered = false, readonly detail: Record<string, unknown> = {}) { super(message); }
}

interface Outcome { data: unknown; text: string; code?: number }
interface Parsed { args: string[]; flags: Map<string, string | true>; lists: Map<string, string[]> }
type FlagKind = "value" | "bool" | "list";
interface Command {
  usage: string;
  /** "list": a value flag that may be given more than once. */
  flags?: Record<string, FlagKind>;
  args: [min: number, max: number];
  run(p: Parsed, io: CliIo): Promise<Outcome>;
}

/** Largest escaped text sent in one message; the daemon drops lines over 4 MiB. */
const MAX_CHECK_JSON_CHARS = 3_500_000;
const CALL_TIMEOUT_MS = 120_000;
const STOP_WAIT_MS = 15_000;
const LOG_TAIL_BYTES = 4 * 1024 * 1024;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const cli = BRAND.cli;

// ---- the daemon ------------------------------------------------------------------------------------------------

async function connect(io: CliIo): Promise<DaemonLink> {
  try {
    return await ensureDaemon(io.paths, "cli", io.daemonPath);
  } catch (e) {
    throw new Fail(errorText(e), [`${cli} doctor`, `${cli} logs`]);
  }
}

/** One command on an open link; resolves with its result, rejects with a Fail carrying the daemon's next steps. 0 ms: no time limit. */
function call(link: DaemonLink, command: string, args: Record<string, unknown>, timeoutMs = CALL_TIMEOUT_MS): Promise<unknown> {
  const id = randomUUID();
  const msg: CliCall = { [BRAND.formatKey]: "cli", id, command, args } as CliCall;
  const it = link.lines[Symbol.asyncIterator]();
  const pump = (async (): Promise<unknown> => {
    for (;;) {
      const n = await it.next();
      if (n.done) throw new Fail(`The ${BRAND.product} daemon closed the connection before it answered.`, [`${cli} logs`]);
      let m: unknown;
      try { m = JSON.parse(n.value); } catch { continue; }
      const kind = controlKind(m);
      if (kind === "error") throw new Fail(String((m as { message?: unknown }).message ?? "the daemon refused the connection"));
      if (kind !== "cli-result" || (m as CliResult).id !== id) continue;
      const r = m as CliResult;
      if (r.ok) return r.result;
      const detail = typeof r.result === "object" && r.result !== null && !Array.isArray(r.result) ? r.result as Record<string, unknown> : {};
      throw new Fail(r.error ?? "The command failed.", Array.isArray(detail.next) ? detail.next.map(String) : [], true, detail);
    }
  })();
  let timer: NodeJS.Timeout | undefined;
  const timeout = timeoutMs <= 0 ? new Promise<never>(() => {}) : new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Fail(`The daemon did not answer ${command} within ${timeoutMs / 1000} s.`, [`${cli} logs`])), timeoutMs);
  });
  link.write(msg);
  return Promise.race([pump, timeout]).finally(() => clearTimeout(timer));
}

/** Connects (starting the daemon if needed), runs one command and closes the link. */
async function viaDaemon(io: CliIo, command: string, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<unknown> {
  const link = await connect(io);
  try { return await call(link, command, args, timeoutMs); } finally { link.close(); }
}

/** Asks the daemon to stop and waits until it no longer answers; false when none was running. */
async function stopDaemon(io: CliIo): Promise<boolean> {
  const link = await connectDaemon(io.paths, "cli");
  if (!link) return false;
  link.write({ [BRAND.formatKey]: "stop" });
  link.close();
  const until = Date.now() + STOP_WAIT_MS;
  while (Date.now() < until) {
    await sleep(100);
    const again = await connectDaemon(io.paths, "cli", 500);
    if (!again) return true;
    again.close();
  }
  throw new Fail(`The daemon did not stop within ${STOP_WAIT_MS / 1000} s (it may be finishing a request).`, [`${cli} logs`, `${cli} stop`]);
}

/** Stop, then start (the daemon reads its mode when it starts). */
async function restartDaemon(io: CliIo): Promise<void> {
  if (io.restartDaemon) return io.restartDaemon();
  await stopDaemon(io);
  (await connect(io)).close();
}

// ---- argument parsing ------------------------------------------------------------------------------------------

function parseArgs(argv: string[], spec: Record<string, FlagKind>): Parsed {
  const flags = new Map<string, string | true>();
  const lists = new Map<string, string[]>();
  const args: string[] = [];
  const all: Record<string, FlagKind> = { json: "bool", ...spec };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") { args.push(...argv.slice(i + 1)); break; }
    if (!a.startsWith("--")) { args.push(a); continue; }
    const eq = a.indexOf("=");
    const name = a.slice(2, eq < 0 ? undefined : eq);
    const kind = Object.hasOwn(all, name) ? all[name] : undefined;
    if (!kind) throw new Fail(`Unknown option --${name}.`, [`${cli} help`]);
    if (kind === "bool") {
      if (eq >= 0) throw new Fail(`--${name} takes no value.`);
      flags.set(name, true);
    } else {
      const v = eq >= 0 ? a.slice(eq + 1) : argv[++i];
      if (v === undefined || v === "") throw new Fail(`--${name} needs a value.`);
      if (kind === "list") lists.set(name, [...(lists.get(name) ?? []), v]);
      else flags.set(name, v);
    }
  }
  return { args, flags, lists };
}

const flag = (p: Parsed, name: string): string | undefined => { const v = p.flags.get(name); return typeof v === "string" ? v : undefined; };

/** `~` and relative paths, made absolute against the caller's folder (the daemon runs elsewhere). */
const absolute = (io: Pick<CliIo, "cwd">, path: string): string => resolve(io.cwd, /^~(?=$|[\\/])/.test(path) ? join(homedir(), path.slice(1)) : path);

/**
 * A file argument made absolute. On Windows a path that starts with one backslash and does not exist is most likely a
 * network path (\\server\share\file) that Git Bash stripped: unquoted, `\\` becomes `\` and `\x` becomes `x`. That
 * fails here with how to type it, instead of a "not found" for a path the user never wrote.
 */
export function userFile(io: Pick<CliIo, "cwd">, raw: string, platform: NodeJS.Platform = process.platform, exists: (p: string) => boolean = existsSync): string {
  const path = absolute(io, raw);
  if (platform === "win32" && /^\\(?!\\)/.test(raw) && !exists(path)) {
    throw new Fail(`${raw} does not exist (read as ${path}). If this was a network path (\\\\server\\share\\file) typed in Git Bash, the shell removed its backslashes.`, [
      "Put the path in single quotes: '\\\\server\\share\\file'",
      "Or run the command from PowerShell or cmd, where backslashes stay as typed.",
    ]);
  }
  return path;
}

// ---- commands --------------------------------------------------------------------------------------------------

const when = (ts: string): string => ts.replace("T", " ").replace(/\.\d+Z$/, "Z");

/** The first `browser open` may download the browser module and launch the browser. */
const BROWSER_OPEN_TIMEOUT_MS = 300_000;

/** The browser extension part of `browser status` (absent from an older daemon). */
type ExtensionStatus =
  | { available: false; reason: string }
  | {
    available: true; dir: string; installed_build?: string; port: number;
    pairings: Array<{ id: string; name: string; browser: string; version: string; profile?: string; connected: boolean; last_seen: string; pinned: boolean; file_access?: boolean }>;
    pending: Array<{ n: number; browser: string; version: string; at: string }>;
    outcome?: string;
  };

interface BrowserStatus {
  browser: { path: string; kind: string } | null;
  config_path?: string;
  profile: { path: string; exists: boolean };
  running: "no" | "headless" | "visible";
  module: { name: string; state: "installed" | "missing" | "damaged"; download_mb: number };
  login_hosts: Array<{ domain: string; where: string; at: string }>;
  extension?: ExtensionStatus;
}

/** What `browser-extension-install` answers: see extensionCommands for `state`. */
type ExtensionInstall = {
  dir: string; build: string; copied: boolean; port: number; since: number; already: string[]; reloading: string[]; connected: string[];
  wait_ms: number;
} & (
  | { state: "connected" }
  | { state: "reloading" }
  | {
    state: "load"; browser: { kind: string; path: string } | null; page: string; opened: boolean; accept_until: string;
    guide: { profile: string; steps: string[]; permissions: string[]; fileAccess?: string; update?: string };
  }
);

const BROWSER_LABEL: Record<string, string> = { chrome: "Chrome", edge: "Edge", chromium: "Chromium" };
const browserName = (kind: string): string => BROWSER_LABEL[kind] ?? kind;

/** The extension section of `browser status`. */
export function extensionStatusText(e: ExtensionStatus | undefined): string[] {
  if (e === undefined) return [];
  if (!e.available) return ["", `Browser extension: none (${e.reason})`];
  const lines = ["", `Browser extension (your own browser): folder ${e.dir}${e.installed_build ? ` (build ${e.installed_build})` : " (not installed yet)"}, admin port ${e.port}`];
  if (e.pairings.length === 0) lines.push(`  Paired: none. Install it with \`${cli} browser extension install\`.`);
  for (const p of e.pairings) {
    lines.push(`  ${p.name}${p.pinned ? " (default)" : ""}  ${browserName(p.browser)} ${p.version}  profile ${p.profile ?? "unknown"}  ${p.connected ? "connected" : `last seen ${when(p.last_seen)}`}`);
    if (p.file_access) lines.push(`    Note: the browser's "Allow access to file URLs" is on for this extension. ${FILE_ACCESS_FACTS}`);
  }
  lines.push(`  Waiting to be accepted: ${e.pending.length || "none"}`);
  for (const p of e.pending) lines.push(`    ${p.n}. ${browserName(p.browser)} ${p.version}, asked ${when(p.at)}`);
  if (e.pending.length > 0) lines.push(`  Accept one with \`${cli} browser status --accept <n>\` or on the admin page.`);
  if (e.outcome) lines.push(`  Last wait: ${e.outcome}`);
  return lines;
}

/** `browser status --cdp`: the gate, then each session's tabs with the cause and the next steps. Never a secret. */
export function cdpStatusText(r: CdpStatus): string[] {
  const g = r.gate;
  const ago = (at: number): string => `${Math.max(0, Math.round((r.at - at) / 1000))} s`;
  const n = (c: number, w: string): string => `${c} ${w}${c === 1 ? "" : "s"}`;
  const lines = [
    g.port !== undefined
      ? `CDP gate: listening on 127.0.0.1:${g.port} (this computer only; a session's address holds its own secret and only \`${cli} browser cdp\` shows it)`
      : "CDP gate: not listening",
    `Browser: ${g.backend}`,
  ];
  const exts = new Map<string, NonNullable<CdpStatus["sessions"][number]["diagnosis"]["extension"]>>();
  for (const x of r.sessions) if (x.diagnosis.extension && !exts.has(x.diagnosis.extension.browser)) exts.set(x.diagnosis.extension.browser, x.diagnosis.extension);
  if (exts.size === 0) lines.push("Extension: no session works in a browser now");
  for (const e of exts.values()) lines.push(`Extension (${e.browser}): ${e.connected ? "connected" : "not connected"}, last signal ${ago(e.last_signal)} ago`);
  for (const w of g.warnings) lines.push(`Warning: ${w}`);
  for (const n of g.notes ?? []) lines.push(`Note: ${n}`);
  if (g.sessions.length === 0) lines.push("Sessions: none open");
  else lines.push(`Sessions (${g.sessions.length}):`);
  for (const s of g.sessions) {
    const d = r.sessions.find((x) => x.id === s.id)?.diagnosis;
    const call = s.running ? `running ${s.running.label ?? "a call"} (${ago(s.running.since)})` : "no call running";
    lines.push(`  ${s.name} (${s.client}): ${n(s.tabs, "tab")}, ${call}${s.paused ? ", paused by the user" : ""}`);
    for (const t of d?.tabs ?? []) {
      lines.push(`    tab ${t.tab}  ${t.state}  ${t.url}`);
      if (t.cause) lines.push(`      ${t.cause}`);
    }
    for (const e of d?.engines ?? []) lines.push(`    engine ${e.name}: ${e.alive ? "alive" : "not running"}${e.last_answer !== undefined ? `, last answer ${ago(e.last_answer)} ago` : ""}`);
  }
  const busy = g.lines.filter((l) => l.running || l.waiting > 0);
  lines.push(busy.length === 0 ? "Call lines: idle" : `Call lines: ${busy.map((l) => `${l.session} ${l.running ? `running ${l.running.label ?? "a call"}` : "idle"}, ${l.waiting} waiting`).join("; ")}`);
  lines.push(g.passes.running !== undefined || g.passes.waiting.length > 0
    ? `Warning passes: ${g.passes.running !== undefined ? `passing ${g.passes.running}` : "idle"}, ${g.passes.waiting.length} waiting${g.passes.waiting.length ? ` (${g.passes.waiting.join(", ")})` : ""}`
    : "Warning passes: idle");
  const un = Object.entries(g.unemulated);
  if (un.length > 0) lines.push(`Browser methods not emulated: ${un.map(([m, c]) => `${m} x${c}`).join(", ")}`);
  const refused = Object.entries(g.refused ?? {});
  if (refused.length > 0) lines.push(`Page-session methods refused: ${refused.map(([m, c]) => `${m} x${c}`).join(", ")}`);
  const pop = Object.entries(g.popups);
  if (pop.length > 0) lines.push(`Pop-ups allowed on: ${pop.map(([b, sites]) => `${sites.join(", ")} (browser ${b})`).join("; ")}`);
  const steps = [...new Set(r.sessions.flatMap((x) => x.diagnosis.next_steps))];
  if (steps.length > 0) lines.push("Next steps:", ...steps.map((x) => `  - ${x}`));
  return lines;
}

/** What `browser extension install` prints before it waits for the extension. */
export function extensionInstallText(r: ExtensionInstall): string {
  const files = r.copied ? `Copied the ${BRAND.product} extension (build ${r.build}) to ${r.dir}.` : `The extension files in ${r.dir} are up to date (build ${r.build}).`;
  if (r.state === "connected") {
    return [files, `Connected: ${r.connected.join(", ")}. Nothing to load.`, `To add it to another browser or profile, run \`${cli} browser extension install --wait\`.`].join("\n");
  }
  if (r.state === "reloading") {
    return [files, `Told the connected extension to load the new files; waiting up to ${Math.round(r.wait_ms / 60_000)} min for it to connect again.`].join("\n");
  }
  const where = r.browser ? browserName(r.browser.kind) : "your browser";
  return [
    files,
    r.opened ? `Opened ${r.page} in ${where}.` : `Open ${r.page} in your browser${r.browser ? "" : " (no Chrome or Edge was found where it is usually installed)"}.`,
    r.guide.profile,
    ...r.guide.steps.map((s, i) => `  ${i + 1}. ${s}`),
    "The browser lists what the extension may do:",
    ...r.guide.permissions.map((s) => `  - ${s}`),
    ...(r.guide.fileAccess !== undefined ? [r.guide.fileAccess] : []),
    ...(r.guide.update !== undefined ? [r.guide.update] : []),
    ...(r.connected.length ? [`Already connected: ${r.connected.join(", ")}.`] : []),
    `Until ${when(r.accept_until)} a new extension connects without asking. Waiting up to ${Math.round(r.wait_ms / 60_000)} min for it (Ctrl+C stops waiting; it still pairs).`,
  ].join("\n");
}

const MODULE_STATE: Record<BrowserStatus["module"]["state"], (mb: number) => string> = {
  installed: () => "installed",
  missing: (mb) => `missing (downloaded on the first browser read, ${mb} MB)`,
  damaged: () => "damaged (installed again on the next browser read)",
};

export function browserStatusText(s: BrowserStatus, accepted?: string): string {
  const where = (w: string): string => (w === "local" ? "this computer" : w);
  const browser = s.browser
    ? `${s.browser.kind} (${s.browser.path}${s.config_path ? ", from web.browser.path" : ""})`
    : s.config_path ? `not found at web.browser.path (${s.config_path})` : "not found: install Chrome or Edge, or set web.browser.path";
  const hosts = s.login_hosts;
  return [
    `Browser: ${browser}`,
    `Profile: ${s.profile.path} (${s.profile.exists ? "exists" : "not created yet"})`,
    `Running: ${s.running === "no" ? "no" : s.running === "visible" ? "yes, as a visible window" : "yes, headless"}`,
    `Browser module: ${MODULE_STATE[s.module.state](s.module.download_mb)}`,
    `Signed-in sites: ${hosts.length || "none"}`,
    ...hosts.map((h) => `  ${h.domain}  ${where(h.where)}  ${when(h.at)}`),
    ...extensionStatusText(s.extension),
    ...(accepted !== undefined ? ["", `Accepted: ${accepted}`] : []),
  ].join("\n");
}

export function statusText(s: DaemonStatus, port?: number): string {
  const d = s.daemon;
  const lines = [
    `${BRAND.product} ${d.version}${d.build ? ` (build ${d.build})` : ""} is running (pid ${d.pid}, up ${d.uptime_s} s, Node ${d.node})`,
    `vault: ${s.vault.state}${s.vault.protection ? ` (${s.vault.protection})` : ""}${s.vault.locked_reason ? ` - ${s.vault.locked_reason}` : ""}`,
    `connectors: ${s.connectors.usable} usable of ${s.connectors.total}`,
    `clients connected: ${d.sessions.length}`,
    ...(port ? [`admin page: http://127.0.0.1:${port}/ (\`${cli} open\` opens it signed in)`] : []),
  ];
  const u = s.updates;
  if (u?.newer) lines.push(`a newer release: ${u.latest} (this one is ${u.current})${u.url ? ` ${u.url}` : ""}`);
  if (u?.older_pcs?.length) lines.push(`PCs older than this hub: ${u.older_pcs.map((x) => `${x.name} ${x.version}`).join(", ")}`);
  const locked = Object.keys(s.locks ?? {});
  if (locked.length) lines.push(`locked settings: ${locked.join(", ")}`);
  for (const e of s.config_errors) lines.push(`config ${e.severity === "warning" ? "warning" : "problem"}${e.line !== undefined ? ` (line ${e.line})` : ""}: ${e.message}`);
  for (const e of s.connector_errors) lines.push(`connector problem: ${e.message}`);
  if (s.vault.state !== "unlocked" || s.config_errors.length || s.connector_errors.length) lines.push(`Run \`${cli} doctor\` for what to do.`);
  return lines.join("\n");
}

const COMMANDS: Record<string, Command> = {
  start: {
    usage: "start", args: [0, 0],
    async run(_p, io) {
      const already = await connectDaemon(io.paths, "cli");
      already?.close();
      const link = already ? undefined : await connect(io);
      link?.close();
      const s = readState(io.paths);
      if (!s) throw new Fail("The daemon answered but left no state file.", [`${cli} doctor`]);
      return {
        data: { pid: s.pid, version: s.version, http_port: s.httpPort, already_running: Boolean(already) },
        text: `${BRAND.product} ${already ? "was already running" : "started"} (pid ${s.pid}, admin page port ${s.httpPort}).`,
      };
    },
  },

  stop: {
    usage: "stop", args: [0, 0],
    async run(_p, io) {
      return (await stopDaemon(io))
        ? { data: { stopped: true }, text: `${BRAND.product} stopped.` }
        : { data: { stopped: false, running: false }, text: `${BRAND.product} is not running.` };
    },
  },

  status: {
    usage: "status", args: [0, 0],
    async run(_p, io) {
      const link = await connectDaemon(io.paths, "cli");
      if (!link) {
        return { data: { running: false, next: [`${cli} start`] }, text: `${BRAND.product} is not running. \`${cli} start\` starts it (it also starts on the first agent call).`, code: 1 };
      }
      try {
        const s = (await call(link, "status", {})) as DaemonStatus;
        const port = readState(io.paths)?.httpPort;
        return { data: { running: true, ...s, admin: { port } }, text: statusText(s, port) };
      } finally { link.close(); }
    },
  },

  open: {
    usage: "open [connector | allow] [--account <profile>] [--no-open]", flags: { account: "value", "no-open": "bool" }, args: [0, 1],
    async run(p, io) {
      const r = (await viaDaemon(io, "admin-link", { ...(p.args[0] ? { connector: p.args[0] } : {}), ...(flag(p, "account") ? { account: flag(p, "account") } : {}) })) as { url: string };
      if (p.flags.has("json") || p.flags.has("no-open")) {
        return { data: { url: r.url, opened: false }, text: `${r.url}\n(single use; it expires soon)` };
      }
      const opened = await io.open(r.url);
      if (opened) return { data: { url: r.url, opened: true }, text: "Opened the admin page in your browser." };
      return { data: { url: r.url, opened: false }, text: `Could not start a browser. Open this address yourself (single use, expires soon):\n${r.url}`, code: 1 };
    },
  },

  doctor: {
    usage: "doctor", args: [0, 0],
    async run(_p, io) {
      let daemon: Parameters<typeof doctorChecks>[0]["daemon"];
      try {
        const link = await ensureDaemon(io.paths, "cli", io.daemonPath);
        try {
          const status = (await call(link, "status", {})) as DaemonStatus;
          const httpPort = readState(io.paths)?.httpPort;
          daemon = { status, ...(httpPort ? { httpPort } : {}) };
        } finally { link.close(); }
      } catch (e) {
        daemon = { error: errorText(e) };
      }
      const checks = await doctorChecks({ paths: io.paths, daemon });
      const bad = checks.filter((c) => !c.ok);
      const text = checks.map((c) => `${c.ok ? "ok  " : "fix "} ${c.name}: ${c.detail}${c.fix ? `\n       -> ${c.fix}` : ""}`).join("\n");
      return { data: { ok: bad.length === 0, checks }, text, ...(bad.length ? { code: 1 } : {}) };
    },
  },

  "secret set": {
    usage: "secret set <connector> <field> [--account <profile>]   |   secret set site <name> <field>   (the value is read from standard input)", flags: { account: "value" }, args: [2, 3],
    async run(p, io) {
      // A site sign-in: `secret set site <name> <field>`; the name is the account.
      const site = p.args[0] === "site" && p.args.length === 3;
      if (p.args.length === 3 && !site) throw new Fail(`Too many arguments: secret set <connector> <field>. A site sign-in is: secret set site <name> <field>.`);
      const [connector, field] = (site ? [p.args[0], p.args[2]] : p.args) as [string, string];
      if (site && flag(p, "account") !== undefined) throw new Fail("The site form names the sign-in itself (secret set site <name> <field>); do not pass --account.");
      const account = site ? p.args[1] : flag(p, "account");
      const target = { connector, field, ...(account ? { account } : {}) };
      const link = await connect(io);
      let r: { stored: string; usable: boolean; hub?: string };
      try {
        // Fails on a wrong connector, field or account before asking for the value (on the hub while attached).
        const check = (await call(link, "secret-check", target)) as { hub?: string };
        const value = await io.readSecret(`Value for ${connector}.${account ?? "default"}.${field}${check.hub ? ` (stored on the hub ${check.hub})` : ""}: `);
        r = (await call(link, "secret-set", { ...target, value })) as { stored: string; usable: boolean; hub?: string };
      } finally { link.close(); }
      return {
        data: r,
        text: `Stored ${r.stored}${onHub(r)}.${r.usable ? "" : `\n${connector} still needs other keys before it works: \`${cli} secret list ${connector}\` shows what is stored.`}`,
      };
    },
  },

  "secret list": {
    usage: "secret list [connector] [--local]   (attached: the hub's keys; --local lists this PC's own copies)", flags: { local: "bool" }, args: [0, 1],
    async run(p, io) {
      const r = (await viaDaemon(io, "secret-list", { ...(p.args[0] ? { connector: p.args[0] } : {}), ...(p.flags.has("local") ? { local: true } : {}) })) as {
        secrets: Array<{ id: string; secret: boolean; source: string; createdAt: string }>; vault: { state: string; locked_reason?: string }; hub?: string;
        kept_on_this_pc?: string[]; local?: boolean;
      };
      const rows = r.secrets.map((s) => `${s.id}  ${s.secret ? "secret" : "plain "}  ${s.source}  ${when(s.createdAt)}`);
      const kept = r.kept_on_this_pc ?? [];
      const head = [
        ...(r.hub ? [`Keys on the hub ${r.hub} (this PC is attached to it):`] : []),
        ...(r.local ? ["Keys kept on this PC itself (it is attached to a hub; it uses them only while it answers on its own):"] : []),
        ...(r.vault.state === "unlocked" ? [] : [`The ${r.hub ? "hub's " : ""}vault is ${r.vault.state}${r.vault.locked_reason ? `: ${r.vault.locked_reason}` : ""}. Run \`${cli} doctor\`${r.hub ? " on the hub" : ""}.`]),
      ];
      const tail = kept.length
        ? [`Also kept on this PC: ${kept.join(", ")} (\`${cli} secret list --local\` shows them, \`${cli} secret delete <connector> [field] --local\` deletes one).`]
        : [];
      return {
        data: r,
        text: [...head, ...(rows.length ? rows : [`No keys stored. Add one with \`${cli} secret set <connector> <field>\`.`]), ...tail].join("\n"),
      };
    },
  },

  "secret delete": {
    usage: "secret delete <connector> [field] [--account <profile>] [--local]   (attached: on the hub; --local deletes this PC's own copy)",
    flags: { account: "value", local: "bool" }, args: [1, 2],
    async run(p, io) {
      const r = (await viaDaemon(io, "secret-delete", {
        connector: p.args[0], ...(p.args[1] ? { field: p.args[1] } : {}), ...(flag(p, "account") ? { account: flag(p, "account") } : {}),
        ...(p.flags.has("local") ? { local: true } : {}),
      })) as { deleted: number; hub?: string; local?: boolean };
      return { data: r, text: `Deleted ${r.deleted} key${r.deleted === 1 ? "" : "s"}${r.local ? " from this PC (the hub's copy stays)" : onHub(r)}.` };
    },
  },

  "secret expiry": {
    usage: "secret expiry <connector> [--account <profile>]   (asks the provider for the keys' end date and stores it; upbit, bithumb)",
    flags: { account: "value" }, args: [1, 1],
    async run(p, io) {
      const r = (await viaDaemon(io, "secret-expiry", { connector: p.args[0], ...(flag(p, "account") ? { account: flag(p, "account") } : {}) })) as { connector: string; profile: string; key_expires: string; stored: boolean; hub?: string };
      return { data: r, text: `The keys of ${r.connector}.${r.profile} work until ${r.key_expires} (the provider's list)${r.stored ? "; stored as key_expires" : "; already stored"}${onHub(r)}.` };
    },
  },

  "secret backup": {
    usage: "secret backup <file>   (every key, encrypted with a passphrase read from standard input; not on an attached PC)", args: [1, 1],
    async run(p, io) {
      const target = p.args[0]!;
      if (existsSync(target)) throw new Fail(`${target} already exists; choose a new file name.`);
      const passphrase = await io.readSecret(`Backup passphrase (at least ${PASSPHRASE_MIN} characters): `);
      if (await io.readSecret("The same passphrase again: ") !== passphrase) throw new Fail("The two passphrases differ; nothing was written.");
      const r = (await viaDaemon(io, "secret-backup", { passphrase })) as { count: number; file: string };
      writeFileSync(target, r.file, { encoding: "utf8", flag: "wx", mode: 0o600 });
      return { data: { count: r.count, file: target }, text: `Wrote ${r.count} key entr${r.count === 1 ? "y" : "ies"} to ${target}, encrypted with the passphrase. Keep the file and the passphrase apart.` };
    },
  },

  "secret restore": {
    usage: "secret restore <file> [--replace]   (keys from a backup file; the passphrase is read from standard input. Keys already stored stay unless --replace)",
    flags: { replace: "bool" }, args: [1, 1],
    async run(p, io) {
      const fileText = readFileSync(p.args[0]!, "utf8");
      const passphrase = await io.readSecret("Backup passphrase: ");
      const r = (await viaDaemon(io, "secret-restore", { file_text: fileText, passphrase, replace: p.flags.get("replace") === true })) as { added: number; replaced: number; kept: number; created_at: string };
      return { data: r, text: `Restored the backup made ${r.created_at || "(no date)"}: ${r.added} added, ${r.replaced} replaced, ${r.kept} kept as they were${r.kept && p.flags.get("replace") !== true ? " (--replace overwrites them)" : ""}.` };
    },
  },

  "secret import": {
    usage: "secret import <file>   (a NAME=VALUE file; only the path is sent, the daemon reads it)", args: [1, 1],
    async run(p, io) {
      const r = (await viaDaemon(io, "secret-import", { file: userFile(io, p.args[0]!) })) as { stored: string[]; skipped: string[]; hub?: string };
      const lines = [r.stored.length ? `Imported ${r.stored.length}${onHub(r)}: ${r.stored.join(", ")}` : `Imported nothing${onHub(r)}.`];
      if (r.skipped.length) lines.push(`Skipped ${r.skipped.length} (no connector field matches, empty, or a preferred name for the same key was used): ${r.skipped.join(", ")}`);
      if (!r.stored.length) lines.push(`Names that match: a connector's declared env names, or ${BRAND.envPrefix}_SECRET_<CONNECTOR>_<FIELD>.`);
      return { data: r, text: lines.join("\n") };
    },
  },

  "redaction-check": {
    usage: "redaction-check   (text on standard input; prints only how many times a stored secret value appears in it)",
    args: [0, 0],
    async run(_p, io) {
      const text = await io.readText();
      if (JSON.stringify(text).length > MAX_CHECK_JSON_CHARS) throw new Fail("The text is too large to send to the daemon once escaped; check it in parts.");
      const r = (await viaDaemon(io, "redaction-check", { text })) as { count: number };
      return { data: r, text: String(r.count) };
    },
  },

  "connector list": {
    usage: "connector list", args: [0, 0],
    async run(_p, io) {
      const r = (await viaDaemon(io, "connector-list")) as {
        connectors: Array<{ id: string; title: string; builtin: boolean; usable: boolean; profiles: string[] }>; disabled: string[]; errors: Array<{ message: string }>; hub?: string;
      };
      const rows = r.connectors.map((c) => `${c.id}  ${c.builtin ? "built-in" : "user    "}  ${c.usable ? "keys ok " : "needs keys"}  ${c.title}`);
      const extra = [...(r.disabled.length ? [`disabled in config: ${r.disabled.join(", ")}`] : []), ...r.errors.map((e) => `problem: ${e.message}`)];
      const head = r.hub ? [`Connectors on the hub ${r.hub} (this PC is attached to it):`] : [];
      return { data: r, text: [...head, ...rows, ...extra].join("\n") || "No connectors." };
    },
  },

  "connector test": {
    usage: "connector test <id> [--account <profile>]", flags: { account: "value" }, args: [1, 1],
    async run(p, io) {
      const r = (await viaDaemon(io, "connector-test", { id: p.args[0], ...(flag(p, "account") ? { account: flag(p, "account") } : {}) })) as {
        connector: string; usable: boolean; ok?: boolean; error?: string; health?: string; next_steps?: string[];
      };
      if (r.health) return { data: r, text: `${r.connector}: ${r.health}` };
      const text = r.ok ? `${r.connector}: ok` : `${r.connector}: failed - ${r.error ?? "unknown error"}${r.next_steps?.length ? `\n${r.next_steps.map((s) => `  next: ${s}`).join("\n")}` : ""}`;
      return { data: r, text, ...(r.ok ? {} : { code: 1 }) };
    },
  },

  "connector add": {
    usage: "connector add <path>", args: [1, 1],
    async run(p, io) {
      const r = (await viaDaemon(io, "connector-add", { path: userFile(io, p.args[0]!) })) as { id: string; source: string; tools: string[]; warnings: string[]; hub?: string };
      return { data: r, text: [`Added connector ${r.id}${onHub(r)} (${r.tools.length} tool${r.tools.length === 1 ? "" : "s"}).`, ...r.warnings.map((w) => `note: ${w}`)].join("\n") };
    },
  },

  "connector remove": {
    usage: "connector remove <id>", args: [1, 1],
    async run(p, io) {
      const r = (await viaDaemon(io, "connector-remove", { id: p.args[0] })) as { message: string; hub?: string };
      return { data: r, text: r.hub ? `${r.message} (on the hub ${r.hub})` : r.message };
    },
  },

  "plugin add": {
    usage: "plugin add <folder> [--replace] | plugin add <id> --bundled [--replace]   (a renderer plugin: a folder with plugin.yaml; --bundled: one this build carries, on the hub when attached)", flags: { replace: "bool", bundled: "bool" }, args: [1, 1],
    async run(p, io) {
      const replace = p.flags.has("replace") ? { replace: true } : {};
      const r = (p.flags.has("bundled")
        ? await viaDaemon(io, "plugin-add-bundled", { id: p.args[0], ...replace })
        : await viaDaemon(io, "plugin-add", { path: userFile(io, p.args[0]!), ...replace })) as
        { id: string; label: string; replaced: boolean; confirm_needed: boolean; keys_needed: string[]; note?: string; hub?: string };
      return {
        data: r,
        text: [
          `${r.replaced ? "Replaced" : "Installed"} plugin ${r.id} (${r.label})${onHub(r)}; read_url tries it after the built-in renderers, or alone with via "plugin:${r.id}".`,
          ...(r.keys_needed.length ? [`It needs keys (${r.keys_needed.join(", ")}): ${cli} secret set plugin-${r.id} <field>, or enter them on the admin page.`] : []),
          ...(r.confirm_needed ? [`policy.extensions is confirm: confirm it on the admin page (To do) before it is used.`] : []),
          ...(r.note && !r.hub ? [`note: ${r.note}`] : []),
        ].join("\n"),
      };
    },
  },

  "mcp list": {
    usage: "mcp list   (external MCP servers: id, state, tools, listed)", args: [0, 0],
    async run(_p, io) {
      const r = (await viaDaemon(io, "mcp-list", {})) as { servers: Array<{ id: string; state: string; tools: number; listed: number; error?: string; waits_confirmation?: true }> };
      const rows = r.servers.map((x) => `${x.id}  ${x.waits_confirmation ? "waits for confirmation" : x.state}  ${x.tools} tools  ${x.listed} listed${x.error ? `  last error: ${x.error}` : ""}`);
      return { data: r, text: rows.length ? rows.join("\n") : `No external MCP servers (${cli} mcp import, or connector_add with kind: mcp).` };
    },
  },

  "mcp restart": {
    usage: "mcp restart <id>", args: [1, 1],
    async run(p, io) {
      const r = (await viaDaemon(io, "mcp-restart", { id: p.args[0] })) as { server?: { id: string; state: string; tools: number; error?: string } };
      return { data: r, text: r.server ? `${r.server.id}: ${r.server.state}, ${r.server.tools} tools${r.server.error ? ` (last error: ${r.server.error})` : ""}` : "Restarted." };
    },
  },

  "mcp logs": {
    usage: "mcp logs <id>   (the server's recent stderr, keys masked)", args: [1, 1],
    async run(p, io) {
      const r = (await viaDaemon(io, "mcp-logs", { id: p.args[0] })) as { id: string; lines: string[] };
      return { data: r, text: r.lines.length ? r.lines.join("\n") : `${r.id} has written nothing to stderr.` };
    },
  },

  "mcp import": {
    usage: "mcp import [--from claude|desktop|codex]... [--file <path>] [--only <id>]... [--secret <NAME>]... [--apply]   (preview unless --apply)",
    flags: { from: "list", file: "value", only: "list", secret: "list", apply: "bool" }, args: [0, 0],
    async run(p, io) {
      const file = flag(p, "file");
      const split = (k: string): string[] | undefined => { const v = p.lists.get(k)?.flatMap((x) => x.split(",")).map((x) => x.trim()).filter(Boolean); return v?.length ? v : undefined; };
      const req = { ...(split("from") ? { from: split("from") } : {}), ...(split("only") ? { only: split("only") } : {}), ...(split("secret") ? { secret: split("secret") } : {}),
        ...(file !== undefined ? { file: userFile(io, file) } : {}), ...(p.flags.has("apply") ? { apply: true } : {}) };
      const r = (await viaDaemon(io, "mcp-import", req)) as {
        plan: { items: Array<{ id: string; sources: string[]; secrets: Array<{ field: string; from: string }>; maybe_secrets: string[]; conflict?: string; notes: string[] }>; skipped: Array<{ name: string; reason: string }> };
        results?: Array<{ id: string; ok: boolean; tools: number; error?: string; skipped?: string; trade_hints: string[] }>;
      };
      const lines: string[] = [];
      if (!r.results) {
        for (const i of r.plan.items) {
          lines.push(`${i.id}${i.conflict === "exists" ? "  (exists: skipped)" : i.conflict === "renamed" ? "  (renamed)" : ""}  from ${i.sources.join(", ")}`);
          if (i.secrets.length) lines.push(`  keys to the vault: ${i.secrets.map((s) => `${s.field} (${s.from})`).join(", ")}`);
          if (i.maybe_secrets.length) lines.push(`  may be keys, left in place: ${i.maybe_secrets.join(", ")} (move with --secret NAME)`);
          for (const n of i.notes) lines.push(`  note: ${n}`);
        }
        for (const s of r.plan.skipped) lines.push(`skipped ${s.name}: ${s.reason}`);
        lines.push(r.plan.items.length ? `Preview only. Run ${cli} mcp import --apply to import.` : "No MCP servers found.");
      } else {
        for (const x of r.results) {
          lines.push(x.skipped ? `${x.id}: ${x.skipped}` : x.ok ? `${x.id}: imported, ${x.tools} tools` : `${x.id}: imported, but its tools did not load: ${x.error}`);
          if (x.trade_hints.length) lines.push(`  ${x.trade_hints.join(", ")} may place orders or move money: mark them effect: trade in its definition.`);
        }
      }
      return { data: r, text: lines.join("\n") };
    },
  },

  "plugin list": {
    usage: "plugin list", args: [0, 0],
    async run(_p, io) {
      const r = (await viaDaemon(io, "plugin-list", {})) as { plugins: Array<{ id: string; label: string; network: string; state: string; keys: Array<{ name: string; required: boolean; set: boolean }> }>; broken: Array<{ id: string; error: string }>; order: string[] };
      const rows = r.plugins.map((x) => `${x.id}  ${x.label}  ${x.state}  network ${x.network}${x.keys.length ? `  keys: ${x.keys.map((k) => `${k.name}${k.set ? "" : k.required ? " (missing)" : " (optional, not set)"}`).join(", ")}` : ""}`);
      const bad = r.broken.map((b) => `${b.id}  not loaded: ${b.error}`);
      return { data: r, text: rows.length || bad.length ? [...rows, ...bad].join("\n") : `No plugins installed (${cli} plugin add <folder>).` };
    },
  },

  "plugin remove": {
    usage: "plugin remove <id>", args: [1, 1],
    async run(p, io) {
      const r = (await viaDaemon(io, "plugin-remove", { id: p.args[0] })) as { message: string };
      return { data: r, text: r.message };
    },
  },

  attach: {
    usage: "attach <hub address> [--code <code>] [--name <pc name>] [--keys keep|move|skip] [--connectors move|skip] [--overwrite <id>]...   (the pairing code is asked for when not given)",
    flags: { code: "value", name: "value", keys: "value", connectors: "value", overwrite: "list" }, args: [1, 1],
    async run(p, io) {
      const keys = flag(p, "keys") ?? "move", connectors = flag(p, "connectors") ?? "move";
      if (!["keep", "move", "skip"].includes(keys)) throw new Fail("--keys must be keep, move or skip.", [`${cli} help`]);
      if (!["move", "skip"].includes(connectors)) throw new Fail("--connectors must be move or skip.", [`${cli} help`]);
      const link = await connect(io);
      let begin: { hub: string; hub_version: string; previous?: string };
      let report: AttachReport;
      try {
        // The address, this PC and the hub's version are checked before the code is asked for.
        begin = (await call(link, "attach-begin", { url: p.args[0] })) as typeof begin;
        // Asked for (hidden on a terminal) rather than taken from an argument, so it does not land in the shell history.
        const code = flag(p, "code") ?? await io.readSecret(`Pairing code from the hub (\`${cli} server pair-code\` on the hub): `);
        try {
          // No time limit: the migration may take a while, and the daemon must never be restarted in the middle of it.
          report = (await call(link, "attach-finish", {
            url: begin.hub, code, name: flag(p, "name") ?? defaultPcName(), keys, connectors, overwrite: p.lists.get("overwrite") ?? [],
            autostart: [io.nodePath, io.daemonPath, "--attached", "--home", io.paths.home],
          }, 0)) as AttachReport;
        } catch (e) {
          // The daemon answered that the attach stopped (it put the earlier pairing back) after ending its link to the
          // earlier hub: a restart brings that link back. Never after a lost connection: the attach may still be running.
          if (begin.previous && e instanceof Fail && e.answered) { link.close(); await restartDaemon(io).catch(() => undefined); }
          throw e;
        }
      } finally { link.close(); }
      // Step 9: the daemon reads its mode when it starts. A failed restart still shows the report (the node id, the keys).
      const restart = await restartAfter(io, "attached");
      report.restarted = restart.ok;
      return { data: report, text: [attachText(report, keys), ...restart.lines].join("\n"), ...(restart.ok ? {} : { code: 1 }) };
    },
  },

  "remote on": {
    usage: "remote on <https address>   (lets apps outside reach this computer at that address: writes the settings, starts at logon, restarts; the tunnel to it stays yours)", args: [1, 1],
    async run(p, io) {
      const r = (await viaDaemon(io, "remote-on", { address: p.args[0], autostart: [io.nodePath, io.daemonPath, "--home", io.paths.home] })) as RemoteReport;
      const restart = await restartAfter(io, "with remote access");
      const lines = [
        `Remote access is on: ${r.mcp}`,
        ...(r.autostart === "registered" ? [] : [`Start at logon: ${r.autostart}`]),
        r.tunnel ? `Send the address to this computer: ${r.tunnel}` : `Point the tunnel of ${r.address} to http://127.0.0.1:${r.port} on this computer.`,
        ...restart.lines,
      ];
      let code: { code: string } | undefined;
      if (restart.ok) {
        const s = (await viaDaemon(io, "server-setup-needed")) as { needed: boolean };
        if (s.needed) {
          code = (await viaDaemon(io, "server-setup-code")) as { code: string };
          lines.push(`Then open ${r.address}/setup and choose the owner password with this code: ${code.code} (single use; \`${cli} server setup-code\` prints a new one).`);
        }
        lines.push(`An app connects to ${r.mcp}, by signing in or with a token from ${r.address}/remote.`);
      }
      return { data: { ...r, restarted: restart.ok, ...(code ? { setup_code: code.code } : {}) }, text: lines.join("\n"), ...(restart.ok ? {} : { code: 1 }) };
    },
  },

  "remote off": {
    usage: "remote off   (closes the outside address: this computer's own apps keep working; the owner password and connected apps are kept for the next `remote on`)", args: [0, 0],
    async run(_p, io) {
      const r = (await viaDaemon(io, "remote-off")) as RemoteReport;
      const restart = await restartAfter(io, "without remote access");
      return {
        data: { ...r, restarted: restart.ok },
        text: ["Remote access is off. A tunnel you started keeps running until you stop it.", ...(r.autostart === "removed" ? [] : [`Start at logon: ${r.autostart}`]), ...restart.lines].join("\n"),
        ...(restart.ok ? {} : { code: 1 }),
      };
    },
  },

  "remote status": {
    usage: "remote status   (whether apps outside can reach this computer, and at which address)", args: [0, 0],
    async run(_p, io) {
      const r = (await viaDaemon(io, "remote-status")) as RemoteReport;
      return { data: r, text: r.on ? `Remote access is on: ${r.mcp ?? "no address is set (server.public_url)"}, listening on ${r.listen}.` : "Remote access is off." };
    },
  },

  detach: {
    usage: "detach   (this PC leaves its hub: the hub is told, the pairing and the logon start are removed, and the daemon restarts on its own)", args: [0, 0],
    async run(_p, io) {
      let report: DetachReport;
      try {
        report = (await viaDaemon(io, "detach")) as DetachReport;
      } catch (e) {
        // The daemon answered that the detach stopped after it ended its link to the hub: a restart puts it back in the
        // mode its settings say (still attached, or detached if the pairing was already gone). Not after a lost connection.
        if (e instanceof Fail && e.answered && e.detail.restart === true) await restartDaemon(io).catch(() => undefined);
        throw e;
      }
      const restart = await restartAfter(io, "detached");   // the daemon reads its mode when it starts
      report.restarted = restart.ok;
      return { data: report, text: [detachText(report), ...restart.lines].join("\n"), ...(restart.ok ? {} : { code: 1 }) };
    },
  },

  "hub status": {
    usage: "hub status   (this PC's link to its hub: state, last signal, hub version, relayed calls, standalone since and cause)", args: [0, 0],
    async run(_p, io) {
      const r = (await viaDaemon(io, "hub-status")) as HubStatus;
      return { data: r, text: hubStatusText(r) };
    },
  },

  "server setup-code": {
    usage: "server setup-code   (hub only: prints a new single-use code for the owner setup page)", args: [0, 0],
    async run(_p, io) {
      const r = (await viaDaemon(io, "server-setup-code")) as { code: string; expires_in_s: number; replaces_password: boolean };
      const lines = [
        `Setup code: ${r.code} (single use, valid ${Math.round(r.expires_in_s / 60)} minutes)`,
        "Open the admin page's setup screen (/setup) and enter it with the new owner password.",
        ...(r.replaces_password ? ["Using it replaces the current owner password and signs out every browser."] : []),
      ];
      return { data: r, text: lines.join("\n") };
    },
  },

  "server pair-code": {
    usage: "server pair-code   (hub only: prints a single-use code to attach a PC with `attach`)", args: [0, 0],
    async run(_p, io) {
      const r = (await viaDaemon(io, "server-pair-code")) as { code: string; expires_in_s: number };
      return {
        data: r,
        text: [`Pairing code: ${r.code} (single use, valid ${Math.round(r.expires_in_s / 60)} minutes)`, `On the PC, run \`${cli} attach <hub address>\` and enter it.`].join("\n"),
      };
    },
  },

  "server nodes": {
    usage: "server nodes [--revoke <id>]   (hub only: lists attached PCs; --revoke detaches one)",
    flags: { revoke: "value" }, args: [0, 0],
    async run(p, io) {
      const revoke = flag(p, "revoke");
      if (revoke !== undefined) {
        const r = (await viaDaemon(io, "server-nodes", { revoke })) as { revoked: { id: string; name: string } };
        return { data: r, text: `Detached ${r.revoked.name} (${r.revoked.id}). Its token no longer works; it attaches again only with a new pairing code.` };
      }
      const r = (await viaDaemon(io, "server-nodes")) as {
        nodes: Array<{ id: string; name: string; version: string; capabilities: string[]; paired: string; last_seen?: string; connected: boolean }>;
      };
      const rows = r.nodes.map((n) => `${n.id}  ${n.name}  ${n.connected ? "connected" : "not connected"}  ${n.last_seen ? `last seen ${when(n.last_seen)}` : "never seen"}  version ${n.version}`);
      return { data: r, text: (rows.length ? [...rows, `Detach one with \`${cli} server nodes --revoke <id>\`.`] : [`No PC is attached. Make a code with \`${cli} server pair-code\`.`]).join("\n") };
    },
  },

  "server set-password": {
    usage: "server set-password   (hub only: the new owner password is read from standard input; works while sign-in is locked)", args: [0, 0],
    async run(_p, io) {
      const link = await connect(io);
      try {
        const password = await io.readSecret("New owner password: ");
        await call(link, "server-set-password", { password });
      } finally { link.close(); }
      return { data: { set: true }, text: "Owner password set. The sign-in lock is cleared and every browser was signed out; sign in with the new password." };
    },
  },

  "server tokens": {
    usage: "server tokens [--new <name> [--days N] [--allow '<rule>; <rule>' | --allow-file <file> | --deny '<rule>; <rule>'] [--per-minute N] | --edit <grant> [--name X] [--days N] [--allow ... | --allow-file ... | --deny ... | --no-scope] [--per-minute N] | --revoke <grant> | --revoke-all]   (lists connected apps, also from an attached PC; on the hub: --new issues a personal token for an app without OAuth, --edit renames one, sets a new expiry from today or changes what it may use (that also for an app that signed in), --revoke ends one, --revoke-all every one)",
    flags: { revoke: "value", "revoke-all": "bool", new: "value", days: "value", edit: "value", name: "value", allow: "value", "allow-file": "value", deny: "value", "per-minute": "value", "no-scope": "bool" }, args: [0, 0],
    async run(p, io) {
      const revoke = flag(p, "revoke");
      const all = p.flags.has("revoke-all");
      const name = flag(p, "new");
      const editId = flag(p, "edit");
      if ([revoke !== undefined, all, name !== undefined, editId !== undefined].filter(Boolean).length > 1) throw new Fail("Give one of --new <name>, --edit <grant>, --revoke <grant> or --revoke-all.", [`${cli} help`]);
      // A scope (design 2026-12-20-token-scope): rules separated by ; or new lines, or a file of them, one a line.
      const allowText = flag(p, "allow"), allowFile = flag(p, "allow-file"), perMinute = flag(p, "per-minute"), denyText = flag(p, "deny");
      if (allowText !== undefined && allowFile !== undefined) throw new Fail("Give --allow or --allow-file, not both.", [`${cli} help`]);
      if (denyText !== undefined && (allowText !== undefined || allowFile !== undefined)) throw new Fail("Give what the token may use (--allow) or what it may not (--deny), not both.", [`${cli} help`]);
      if (p.flags.has("no-scope") && (denyText !== undefined || allowText !== undefined || allowFile !== undefined || perMinute !== undefined)) throw new Fail("--no-scope removes the scope; give it alone.", [`${cli} help`]);
      const allow = allowFile !== undefined ? readFileSync(allowFile, "utf8") : allowText?.split(";").join("\n");
      const scope = {
        ...(allow === undefined ? {} : { allow }), ...(denyText === undefined ? {} : { deny: denyText.split(";").join("\n") }), ...(perMinute === undefined ? {} : { per_minute: Number(perMinute) }),
        ...(p.flags.has("no-scope") ? { allow: "" } : {}),
      };
      if (editId !== undefined) {
        const newName = flag(p, "name");
        const days = flag(p, "days");
        const r = (await viaDaemon(io, "server-tokens", { edit: editId, ...(newName === undefined ? {} : { name: newName }), ...(days === undefined ? {} : { days: Number(days) }), ...scope })) as {
          id: string; client: string; expires: string;
        };
        return { data: r, text: `Changed ${r.client} (connection ${r.id})${r.expires === undefined ? "; it holds from the app's next call" : `; valid until ${when(r.expires)}. The token itself is unchanged`}.` };
      }
      if (name !== undefined) {
        const days = flag(p, "days");
        const r = (await viaDaemon(io, "server-tokens", { new: name, ...(days === undefined ? {} : { days: Number(days) }), ...scope })) as {
          token: string; id: string; client: string; expires: string; mcp_url?: string;
        };
        return {
          data: r,
          text: [`Personal token for ${r.client} (connection ${r.id}), valid until ${when(r.expires)}:`, r.token,
            "It is shown only now. The app sends it as `Authorization: Bearer <token>`" + (r.mcp_url ? ` to ${r.mcp_url}.` : " to <public_url>/mcp."),
            `End it with \`${cli} server tokens --revoke ${r.id}\`.`].join("\n"),
        };
      }
      if (revoke !== undefined || all) {
        const r = (await viaDaemon(io, "server-tokens", all ? { all: true } : { revoke })) as { ended: Array<{ id: string; client: string }> };
        const lines = r.ended.length
          ? [...r.ended.map((g) => `Disconnected ${g.client} (grant ${g.id}).`), "Its next request is refused; it reconnects only by signing in and being approved again."]
          : ["No app was connected."];
        return { data: r, text: lines.join("\n") };
      }
      const r = (await viaDaemon(io, "server-tokens")) as {
        grants: Array<{ id: string; client: string; scope: string; created: string; last_used: string; personal?: boolean; expires?: string; limits?: { allow: string[]; deny?: string[]; per_minute?: number } }>;
        mcp_url?: string; hub?: string;
      };
      const rows = r.grants.map((g) => `${g.id}  ${g.client}${g.personal && g.expires ? `  personal token, expires ${when(g.expires)}` : ""}`
        + (g.limits ? `  ${g.limits.deny ? `${g.limits.deny.length} deny rules` : `scope ${g.limits.allow.length} rules`}${g.limits.per_minute !== undefined ? `, ${g.limits.per_minute}/min` : ""}` : "")
        + `  last used ${when(g.last_used)}  connected ${when(g.created)}`);
      if (r.hub !== undefined && rows.length) {
        return { data: r, text: [...rows, `These are the hub's connections. Issue, edit or end them on ${r.hub}/remote.`].join("\n") };
      }
      const empty = [`No connected apps.${r.mcp_url ? ` Add the connector in an app with the address ${r.mcp_url}` : " Set server.public_url first, then add the connector in an app with <public_url>/mcp."}`];
      return { data: r, text: (rows.length ? [...rows, `End one with \`${cli} server tokens --revoke <grant>\`.`] : empty).join("\n") };
    },
  },

  "browser open": {
    usage: "browser open <url|file>   (shows the address to sign in or pass a bot check: in your own browser when its extension is connected, else in the dedicated window; a file of this computer, such as a PDF, opens in a new tab of your browser)", args: [1, 1],
    async run(p, io) {
      const r = (await viaDaemon(io, "browser-open", { url: p.args[0] }, BROWSER_OPEN_TIMEOUT_MS)) as { opened: string; window?: string; browser?: string; downloads: string };
      if ((r as { file?: string }).file !== undefined) return { data: r, text: `Opened ${(r as { file?: string }).file} in a new tab of ${r.browser ?? "your browser"}.` };
      if (r.window === "your browser") {
        return { data: r, text: `Opened ${r.opened} in a new tab of your ${r.browser ?? "browser"}.\nSign in or pass the check there; the sign-in stays in that browser, which reads use.` };
      }
      return {
        data: r,
        text: `Opened ${r.opened} in the dedicated browser window.\nSign in or pass the check there, then close the tab or window: the sites signed in to are recorded then.\nWhen signing in, choose "keep me signed in" (or similar): sign-ins that end when the browser closes are not kept.\nFiles you download there are copied to ${r.downloads}.`,
      };
    },
  },

  "browser status": {
    usage: "browser status [--accept <n>] [--cdp]   (the dedicated browser, its signed-in sites and the browser extension; --accept pairs waiting extension n; --cdp: the CDP gate, each browser session's tabs, why one is stuck and what to do)",
    flags: { accept: "value", cdp: "bool" }, args: [0, 0],
    async run(p, io) {
      if (p.flags.has("cdp")) {
        const r = (await viaDaemon(io, "browser-cdp-status")) as CdpStatus;
        return { data: r, text: cdpStatusText(r).join("\n") };
      }
      let accepted: string | undefined;
      const n = p.flags.get("accept");
      if (n !== undefined) {
        if (n === true || !/^[1-9]\d*$/.test(n)) throw new Fail("--accept needs the number of a waiting extension (as `browser status` lists them).", [`${cli} browser status`]);
        accepted = ((await viaDaemon(io, "browser-extension-accept", { n: Number(n) })) as { accepted: string }).accepted;
      }
      const r = (await viaDaemon(io, "browser-status")) as BrowserStatus;
      return { data: accepted !== undefined ? { ...r, accepted } : r, text: browserStatusText(r, accepted) };
    },
  },

  "browser extension": {
    usage: "browser extension install [--browser chrome|edge] [--wait] | browser extension reset [--yes]   (your own browser's extension: install or update it (--wait: add it to another browser or profile), or remove every pairing)",
    flags: { yes: "bool", browser: "value", wait: "bool" }, args: [1, 1],
    async run(p, io) {
      const sub = p.args[0];
      if (sub === "install") {
        const b = p.flags.get("browser");
        if (b === true) throw new Fail("--browser needs chrome, edge or chromium.");
        const r = (await viaDaemon(io, "browser-extension-install", { ...(b !== undefined ? { browser: b } : {}), ...(p.flags.has("wait") ? { wait: true } : {}) })) as ExtensionInstall;
        if (r.state === "connected") return { data: r, text: extensionInstallText(r) };
        io.out(`${extensionInstallText(r)}\n`);
        const w = (await viaDaemon(io, "browser-extension-wait", { since: r.since, already: r.already, reloading: r.reloading, ms: r.wait_ms }, r.wait_ms + 30_000)) as { connected: string | null };
        if (w.connected === null) {
          const mins = Math.round(r.wait_ms / 60_000);
          return {
            data: { ...r, connected: null }, code: 1,
            text: r.state === "reloading"
              ? `The extension did not connect again within ${mins} min. Reload it on the browser's extensions page; \`${cli} browser status\` shows whether it is connected.`
              : `No extension connected within ${mins} min. Once it is loaded, \`${cli} browser status\` shows it; a new one then waits for you to accept it there or on the admin page.`,
          };
        }
        return { data: { ...r, connected: w.connected }, text: `connected: ${w.connected}` };
      }
      if (sub === "reset") {
        if (!p.flags.has("yes")) {
          if (!io.confirm) throw new Fail("Nothing was removed: there is no terminal to confirm on.", [`${cli} browser extension reset --yes`]);
          const ok = await io.confirm(`Remove every browser extension pairing? Reads stop using your own browser until an extension pairs again: when you accept it (admin page or ${cli} browser status --accept) or after ${cli} browser extension install. [y/N] `);
          if (!ok) return { data: { reset: false }, text: "Nothing was removed.", code: 1 };
        }
        const r = (await viaDaemon(io, "browser-extension-reset")) as { removed: number };
        return { data: { reset: true, ...r }, text: `Removed ${r.removed} browser extension pairing${r.removed === 1 ? "" : "s"}. An extension pairs again when you accept it (admin page or \`${cli} browser status --accept <n>\`) or after \`${cli} browser extension install\`.` };
      }
      throw new Fail(`Usage: ${cli} browser extension install | reset`);
    },
  },

  "browser reset": {
    usage: "browser reset [--yes]   (closes the dedicated browser, deletes its profile with its sign-ins, and forgets the signed-in sites)",
    flags: { yes: "bool" }, args: [0, 0],
    async run(p, io) {
      if (!p.flags.has("yes")) {
        if (!io.confirm) throw new Fail("Nothing was deleted: there is no terminal to confirm on.", [`${cli} browser reset --yes`]);
        const s = (await viaDaemon(io, "browser-status")) as BrowserStatus;
        const n = s.login_hosts.length;
        const ok = await io.confirm(`Delete the dedicated browser profile ${s.profile.path} (its cookies and sign-ins) and the ${n} signed-in site${n === 1 ? "" : "s"}? [y/N] `);
        if (!ok) return { data: { reset: false }, text: "Nothing was deleted.", code: 1 };
      }
      const r = (await viaDaemon(io, "browser-reset")) as { closed: boolean; profile: string; profile_deleted: boolean; login_hosts_cleared: number };
      const n = r.login_hosts_cleared;
      const lines = [
        ...(r.closed ? ["Closed the dedicated browser."] : []),
        r.profile_deleted ? `Deleted the browser profile ${r.profile}.` : `There was no browser profile yet (${r.profile}).`,
        `Cleared ${n} signed-in site${n === 1 ? "" : "s"}.`,
      ];
      return { data: { reset: true, ...r }, text: lines.join("\n") };
    },
  },

  "browser restart": {
    usage: "browser restart [--relay|--extension] [--force]   (closes the CDP gate's clients (the default: sessions, secrets and tabs stay), or reloads the browser extension (every tab of that browser loses its debugger attach, other sessions' tabs too; they are attached again when it connects); refused while a session's call runs unless --force)",
    flags: { relay: "bool", extension: "bool", force: "bool" }, args: [0, 0],
    async run(p, io) {
      const r = (await viaDaemon(io, "browser-restart", {
        ...(p.flags.has("relay") ? { relay: true } : {}), ...(p.flags.has("extension") ? { extension: true } : {}), ...(p.flags.has("force") ? { force: true } : {}),
      }, 60_000)) as { relay?: { clients: number }; extension?: { told: number; reconnected: number }; sessions: number };
      const lines: string[] = [];
      if (r.relay) lines.push(`Closed ${r.relay.clients} gate client${r.relay.clients === 1 ? "" : "s"}. The ${r.sessions} session${r.sessions === 1 ? "" : "s"}, their addresses and tabs are kept: clients connect to the same address again.`);
      if (r.extension) {
        const e = r.extension;
        lines.push(e.told === 0
          ? "No session works in a browser whose extension could be told to reload."
          : e.reconnected === e.told
            ? `The browser extension was told to reload and connected again; ${r.sessions} session${r.sessions === 1 ? "" : "s"} checked their tabs and own them again.`
            : `The browser extension was told to reload; ${e.told - e.reconnected} of ${e.told} did not connect again yet. Sessions check their tabs when it does (\`${cli} browser status\` shows whether it is connected).`);
      }
      return { data: r, text: lines.join("\n") };
    },
  },

  "browser cdp": {
    usage: "browser cdp [--session <name>]   (prints the CDP address of this command line's own browser session (opened when there is none), for Playwright's connectOverCDP or any CDP client; it holds a secret: keep it on this computer)",
    flags: { session: "value" }, args: [0, 0],
    async run(p, io) {
      const name = flag(p, "session");
      const r = (await viaDaemon(io, "browser-cdp", name !== undefined ? { session: name } : {}, BROWSER_OPEN_TIMEOUT_MS)) as { session: string; endpoint: string; http: string; notes?: string[] };
      // The address alone goes to standard output (scripts read it); a note (J7: the window opened in front) to standard error.
      if (!p.flags.has("json")) for (const n of r.notes ?? []) io.err(`${n}\n`);
      return { data: r, text: r.endpoint };
    },
  },

  "browser events": {
    usage: "browser events [--session <name>] [--since <seq>]   (the event log of this command line's own browser session: new windows, dialogs and how they were answered, blocked pop-ups, warnings passed; --since: only events after that seq)",
    flags: { session: "value", since: "value" }, args: [0, 0],
    async run(p, io) {
      const name = flag(p, "session");
      const since = flag(p, "since");
      if (since !== undefined && !/^\d+$/.test(since)) throw new Fail("--since needs the seq of an event (a whole number).", [`${cli} browser events`]);
      const r = (await viaDaemon(io, "browser-cdp-events", { ...(name !== undefined ? { session: name } : {}), ...(since !== undefined ? { since: Number(since) } : {}) })) as { session: string; last: number; events: Array<Record<string, unknown> & { seq: number; kind: string; tab?: number }> };
      const lines = r.events.map((e) => {
        const { seq, t: _t, kind, tab, ...rest } = e;
        const fields = Object.keys(rest).length ? ` ${JSON.stringify(rest)}` : "";
        return `${seq}  ${kind}${tab !== undefined ? ` (tab ${tab})` : ""}${fields}`;
      });
      return { data: r, text: lines.length ? lines.join("\n") : `No events in the browser session "${r.session}"${since !== undefined ? ` after ${since}` : ""}.` };
    },
  },

  "browser popups": {
    usage: "browser popups reset   (gives the pop-up permission browser control gave the sites its sessions worked on back to the browser's own setting; your own settings stay)",
    args: [1, 1],
    async run(p, io) {
      if (p.args[0] !== "reset") throw new Fail(`Usage: ${cli} browser popups reset`);
      const r = (await viaDaemon(io, "browser-popups-reset")) as { cleared: number; browsers_now: number; browsers_pending: number };
      const browsers = (n: number): string => `${n} browser${n === 1 ? "" : "s"}`;
      const lines = [`Cleared pop-up permission for ${r.cleared} site${r.cleared === 1 ? "" : "s"}.`];
      if (r.browsers_now + r.browsers_pending > 0) {
        lines.push(`Cleared now in ${browsers(r.browsers_now)}; ${browsers(r.browsers_pending)} that ${r.browsers_pending === 1 ? "is" : "are"} not connected ${r.browsers_pending === 1 ? "is" : "are"} cleared when ${r.browsers_pending === 1 ? "it next connects" : "they next connect"}.`);
      }
      return { data: r, text: lines.join("\n") };
    },
  },

  "web rests": {
    usage: "web rests [clear [<host>]]   (hosts that blocked this network and get no request until their rest ends; clear ends one host's rests, or all)",
    args: [0, 2],
    async run(p, io) {
      const [sub, host] = p.args;
      if (sub === undefined) {
        if (host !== undefined) throw new Fail(`Usage: ${cli} web rests [clear [<host>]]`);
        const r = (await viaDaemon(io, "web-rests")) as { rests: Array<{ host: string; network: string; until: string; why: string }> };
        const where = (n: string): string => (n === "self" ? "this network" : n.startsWith("pc:") ? `PC ${n.slice(3)}` : n);
        const rows = r.rests.map((x) => `${x.host}  ${where(x.network)}  until ${x.until}  ${x.why}`);
        return {
          data: r,
          text: rows.length
            ? [...rows, `A host gets no request from that network until then. End a rest with \`${cli} web rests clear <host>\` once the site no longer blocks it.`].join("\n")
            : "No site rests: no host has blocked this network lately.",
        };
      }
      if (sub !== "clear") throw new Fail(`Usage: ${cli} web rests [clear [<host>]]`);
      const r = (await viaDaemon(io, "web-rests-clear", host !== undefined ? { host } : {})) as { cleared: number; host?: string; hub?: boolean };
      const n = `${r.cleared} rest${r.cleared === 1 ? "" : "s"}`;
      const lines = [r.host !== undefined ? `Cleared ${n} on ${r.host}.` : `Cleared ${n}.`];
      if (r.hub) lines.push(`Rests that attached PCs hold on their own networks are cleared on those PCs (\`${cli} web rests clear\` there).`);
      return { data: r, text: lines.join("\n") };
    },
  },

  "install claude-code": {
    usage: "install claude-code", args: [0, 0],
    async run(_p, io) {
      requireShim(io);
      const r = installClaudeCode(io.nodePath, io.shimPath, io.claudeRunner);
      if (r.ran) return { data: r, text: `Registered ${BRAND.product} with Claude Code (user scope). Start a new Claude Code session to use it.` };
      return { data: r, text: `Could not register it automatically: ${r.error}\nRun this yourself:\n  ${r.manual}`, code: 1 };
    },
  },

  "install skills": {
    usage: "install skills [--force]   (copies the research procedures into Claude Code's skills folder; a skill you changed is kept unless --force)",
    flags: { force: "bool" }, args: [0, 0],
    async run(p, io) {
      const list = procedures();
      if (list.length === 0) throw new Fail("No procedures were found next to the program.", [`Reinstall ${BRAND.product}, or run it from its repository.`]);
      const r = installSkills(list, claudeSkillsDir(io.env), p.flags.has("force"));
      const lines = [`Skills folder: ${r.dir}`];
      if (r.installed.length) lines.push(`Installed: ${r.installed.join(", ")}`);
      if (r.same.length) lines.push(`Already up to date: ${r.same.join(", ")}`);
      if (r.kept.length) lines.push(`Kept (they differ from this version; --force replaces them): ${r.kept.join(", ")}`);
      if (r.installed.length) lines.push("Start a new Claude Code session to load them.");
      return { data: r, text: lines.join("\n") };
    },
  },

  "install codex": {
    usage: "install codex", args: [0, 0],
    async run(_p, io) {
      requireShim(io);
      const r = installCodex(io.nodePath, io.shimPath, io.codexRunner);
      if (r.ran) return { data: r, text: `Registered ${BRAND.product} with Codex. Start a new Codex session to use it.` };
      return { data: r, text: `Could not register it automatically: ${r.error}\nRun this yourself:\n  ${r.manual}`, code: 1 };
    },
  },

  setup: {
    usage: "setup [--client claude-desktop|claude-code|codex]...   (registers the MCP clients found here, or the ones named, starts the daemon, checks it and makes a first read)",
    flags: { client: "list" }, args: [0, 0],
    async run(p, io) {
      requireShim(io);
      const lines: string[] = [];
      let failed = false;
      const ok = (step: string, detail: string): void => { lines.push(`ok   ${step}: ${detail}`); };
      const bad = (step: string, cause: string, fix: string): void => { failed = true; lines.push(`fail ${step}: ${cause} -> ${fix}`); };
      const runners = { claude: io.claudeRunner ?? commandRunner("claude"), codex: io.codexRunner ?? commandRunner("codex") };
      const desktop = claudeDesktopConfigPath(io.env);
      const named = p.lists.get("client");
      for (const c of named ?? []) if (!(CLIENT_IDS as readonly string[]).includes(c)) throw new Fail(`Unknown client "${c}".`, [`Use one of: ${CLIENT_IDS.join(", ")}.`]);
      const clients = (named as ClientId[] | undefined) ?? detectClients(desktop, runners);
      const registered: string[] = [];
      if (clients.length === 0) bad("clients", "no Claude Desktop, Claude Code or Codex was found", `install one of them, then run \`${cli} setup\` again (or add ${BRAND.product} by hand: llms-install.md)`);
      for (const c of clients) {
        if (c === "claude-desktop") {
          try { installClaudeDesktop(desktop, io.nodePath, io.shimPath); registered.push(c); ok("claude-desktop", `added to ${desktop}; quit and start Claude Desktop again to load it`); } catch (e) { bad("claude-desktop", errorText(e), "fix the config file named, then run setup again"); }
        } else {
          const r = c === "claude-code" ? installClaudeCode(io.nodePath, io.shimPath, runners.claude) : installCodex(io.nodePath, io.shimPath, runners.codex);
          if (r.ran) { registered.push(c); ok(c, "registered; start a new session to use it"); } else bad(c, r.error ?? "registration failed", `run this yourself: ${r.manual}`);
        }
      }
      let daemonUp = false;
      try {
        const link = await connect(io);
        link.close();
        daemonUp = true;
        ok("daemon", `running (admin page port ${readState(io.paths)?.httpPort ?? "?"})`);
      } catch (e) { bad("daemon", errorText(e), `${cli} doctor`); }
      if (daemonUp) {
        let status: DaemonStatus | undefined;
        try { const link = await ensureDaemon(io.paths, "cli", io.daemonPath); try { status = (await call(link, "status", {})) as DaemonStatus; } finally { link.close(); } } catch { /* the checks report it */ }
        const httpPort = readState(io.paths)?.httpPort;
        const checks = await doctorChecks({ paths: io.paths, daemon: status ? { status, ...(httpPort ? { httpPort } : {}) } : { error: "no status" } });
        const fixes = checks.filter((c) => !c.ok);
        if (fixes.length === 0) ok("checks", `${checks.length} passed`);
        else for (const c of fixes) bad(`check ${c.name}`, c.detail, c.fix ?? `${cli} doctor`);
        try {
          const r = (await viaDaemon(io, "connector-test", { id: "upbit" })) as { ok?: boolean; error?: string; health?: string };
          if (r.ok || r.health) ok("first read", "Upbit's public ticker answered (no key needed)");
          else bad("first read", r.error ?? "no answer", "check the network, then run setup again");
        } catch (e) { bad("first read", errorText(e), "check the network, then run setup again"); }
      }
      lines.push("", "next:",
        `  keys: ask your AI to use secret_request(<connector>), or run \`${cli} open\` and add them on the admin page`,
        `  your own browser (optional, for pages that need your sign-ins): \`${cli} browser extension install\``,
        `  uninstall: \`${cli} uninstall\``);
      return { data: { ok: !failed, clients: registered, lines }, text: lines.join("\n"), ...(failed ? { code: 1 } : {}) };
    },
  },

  uninstall: {
    usage: "uninstall [--purge --yes]   (unregisters the MCP clients, stops the daemon and removes the installed program; keys, settings and the audit log stay unless --purge --yes)",
    flags: { purge: "bool", yes: "bool" }, args: [0, 0],
    async run(p, io) {
      const purge = p.flags.has("purge");
      if (purge && !p.flags.has("yes")) {
        const sure = io.confirm ? await io.confirm(`Delete ${io.paths.home} with every stored key, setting and the audit log? This cannot be undone.`) : false;
        if (!sure) throw new Fail("--purge deletes every stored key, setting and the audit log.", [`Run \`${cli} uninstall --purge --yes\` to confirm, or \`${cli} uninstall\` to keep them.`]);
      }
      const lines: string[] = [];
      const note = (s: string): void => { lines.push(s); };
      try { note(uninstallClaudeDesktop(claudeDesktopConfigPath(io.env)).removed ? "removed from Claude Desktop" : "Claude Desktop: no entry"); } catch (e) { note(`Claude Desktop: ${errorText(e)}`); }
      const cc = uninstallClaudeCode(io.claudeRunner ?? commandRunner("claude"));
      note(cc.removed ? "removed from Claude Code" : "Claude Code: no entry or not installed");
      const cx = uninstallCodex(io.codexRunner ?? commandRunner("codex"));
      note(cx.removed ? "removed from Codex" : "Codex: no entry or not installed");
      note((await stopDaemon(io)) ? "daemon stopped" : "daemon was not running");
      const files = removeInstalledFiles(io.paths.home, io.env, purge);
      for (const f of files.lines) note(f);
      if (!purge) note(`kept ${io.paths.home} (keys, settings, audit log); \`${cli} uninstall --purge --yes\` deletes it`);
      return { data: { lines }, text: lines.join("\n") };
    },
  },

  "install claude-desktop": {
    usage: "install claude-desktop", args: [0, 0],
    async run(_p, io) {
      requireShim(io);
      const file = claudeDesktopConfigPath(io.env);
      let r: { backup?: string };
      try { r = installClaudeDesktop(file, io.nodePath, io.shimPath); } catch (e) { throw new Fail(errorText(e), ["Fix or remove the config file named above (quit Claude Desktop first if it may be holding it), then run the command again."]); }
      return {
        data: { config: file, ...r },
        text: `Added ${BRAND.product} to ${file}${r.backup ? ` (previous file saved as ${r.backup})` : ""}.\nQuit and start Claude Desktop again to load it.`,
      };
    },
  },

  logs: {
    usage: "logs [--lines <n>]", flags: { lines: "value" }, args: [0, 0],
    async run(p, io) {
      const n = flag(p, "lines") === undefined ? 50 : Number(flag(p, "lines"));
      if (!Number.isInteger(n) || n < 1) throw new Fail("--lines must be a whole number of at least 1.");
      const lines = tailLines(join(io.paths.logs, "daemon.log"), n);
      return { data: { lines }, text: lines.length ? lines.join("\n") : `No log yet (${join(io.paths.logs, "daemon.log")}). \`${cli} start\` creates it.` };
    },
  },

  audit: {
    usage: "audit [--since <time|1h|2d>] [--connector <id>] [--effect read|write|trade|admin] [--text <words>] [--limit <n>]",
    flags: { since: "value", connector: "value", effect: "value", text: "value", limit: "value" }, args: [0, 0],
    async run(p, io) {
      const since = sinceOf(flag(p, "since"));
      const limit = flag(p, "limit") === undefined ? 50 : Number(flag(p, "limit"));
      if (!Number.isInteger(limit) || limit < 1) throw new Fail("--limit must be a whole number of at least 1.");
      // Reading the day files needs no daemon, and the stored records are already masked.
      const log = new AuditLog(io.paths, () => DEFAULT_CONFIG, new Redactor(), systemClock);
      const rows = await log.query({
        ...(since ? { since } : {}), ...(flag(p, "connector") ? { connector: flag(p, "connector")! } : {}),
        ...(flag(p, "effect") ? { effect: flag(p, "effect")! } : {}), ...(flag(p, "text") ? { text: flag(p, "text")! } : {}), limit,
      });
      return { data: rows, text: rows.length ? rows.map(auditLine).join("\n") : "No matching audit records." };
    },
  },

  issues: {
    usage: "issues [--since <time|1h|7d>] [--connector <id>] [--local]   (failures by who has to act, slow calls, open feedback; on an attached PC from the hub, which also holds this PC's records)",
    flags: { since: "value", connector: "value", local: "bool" }, args: [0, 0],
    async run(p, io) {
      const since = sinceOf(flag(p, "since") ?? "7d")!;
      const connector = flag(p, "connector");
      const report = (await viaDaemon(io, "issues", { since, ...(connector ? { connector } : {}), ...(p.flags.has("local") ? { local: true } : {}) })) as IssueReport;
      return { data: report, text: issueText(report) };
    },
  },

  "issues resolve": {
    usage: "issues resolve <id> [--status fixed|wontfix|duplicate] [--note <text>]   (marks a feedback record, or the failure group of an example record, as handled; failures after that show again)",
    flags: { status: "value", note: "value", local: "bool" }, args: [1, 1],
    async run(p, io) {
      const status = flag(p, "status") ?? "fixed";
      const note = flag(p, "note");
      const r = (await viaDaemon(io, "issues-resolve", { id: p.args[0], status, ...(note ? { note } : {}), ...(p.flags.has("local") ? { local: true } : {}) })) as { resolved: string; status: string; what: string };
      return { data: r, text: `${r.resolved} (${r.what}) marked ${r.status}.` };
    },
  },
};

/** This PC's name on the hub when --name is not given: the host name, cut to the 64 characters a hub takes. */
export function defaultPcName(): string {
  return (hostname().replace(/[\x00-\x1f\x7f]/g, "").trim() || "PC").slice(0, 64);
}

/** Restarts the daemon after attach or detach; a failure is told with what to do, never instead of the report. */
async function restartAfter(io: CliIo, mode: string): Promise<{ ok: boolean; lines: string[] }> {
  try {
    await restartDaemon(io);
    return { ok: true, lines: [] };
  } catch (e) {
    return {
      ok: false,
      lines: [`The daemon did not restart (${errorText(e)}), so it does not run ${mode} yet. Run \`${cli} stop\`, then \`${cli} start\` (or any command) to start it ${mode}.`],
    };
  }
}

/** " on the hub <address>" for an answer the hub gave (this PC is attached), else "". */
const onHub = (r: { hub?: string }): string => (r.hub ? ` on the hub ${r.hub}` : "");

function attachText(r: AttachReport, keys: string): string {
  const list = (ids: string[]): string => ids.join(", ");
  const p = r.previous;
  const node = p?.node_id ? ` (node ${p.node_id})` : "";
  const lines = [
    `Attached this PC to the hub at ${r.hub} as "${r.name}" (node ${r.node_id}, hub version ${r.hub_version}).`,
    ...(p === undefined ? [] : p.told
      ? [`The earlier attachment to ${p.hub}${node} was ended there: its token no longer works.`]
      : [`The earlier attachment to ${p.hub}${node} could not be ended there (${p.note ?? "no reason given"}); disconnect it on that hub's admin page (Settings, Apps and PCs)${p.node_id ? ` or with \`${cli} server nodes --revoke ${p.node_id}\` there` : ""}.`]),
  ];
  if (keys === "skip") lines.push("Keys: none sent (--keys skip).");
  else if (r.keys.moved.length) {
    // With --keys move, a copy whose deletion failed is still on this PC (listed in not_deleted and kept).
    const stayed = r.keys.moved.filter((id) => r.keys.kept.includes(id));
    const gone = r.keys.moved.filter((id) => !stayed.includes(id));
    const where = keys !== "move" ? " (also kept on this PC)"
      : stayed.length === 0 ? " (deleted from this PC)"
      : `${gone.length ? ` (deleted from this PC: ${list(gone)};` : " ("} still on this PC: ${list(stayed)})`;
    lines.push(`Keys sent to the hub (sealed): ${list(r.keys.moved)}${where}.`);
  } else lines.push("Keys: none sent.");
  if (r.keys.clashes.length) lines.push(`Keys the hub already had (its copy was kept; \`--overwrite <id>\` replaces it): ${list(r.keys.clashes)}.`);
  for (const f of r.keys.failed) lines.push(`Key not sent: ${f}`);
  for (const f of r.keys.not_deleted) lines.push(`Key on the hub, but this PC's copy could not be deleted: ${f}`);
  if (r.connectors.moved.length) lines.push(`Connectors sent to the hub: ${list(r.connectors.moved)}.`);
  if (r.connectors.clashes.length) lines.push(`Connectors the hub already had (its version was kept; \`--overwrite <id>\` replaces it): ${list(r.connectors.clashes)}.`);
  for (const f of r.connectors.failed) lines.push(`Connector not sent: ${f}`);
  if (r.config_diff.length) lines.push("Settings that differ (the hub's apply from now on; this PC's config.yaml follows it):", ...r.config_diff.map((d) => `  ${d}`));
  lines.push(r.autostart === "registered" ? `Starts at logon: yes.` : `Starts at logon: no, ${r.autostart}. Start it with \`${cli} start\` after logon.`);
  lines.push(`The daemon restarted attached: Claude clients on this PC are now served by the hub.`);
  return lines.join("\n");
}

function detachText(r: DetachReport): string {
  const lines = [`Detached this PC from the hub at ${r.hub}.`];
  if (r.hub_told) lines.push("The hub was told: it revoked this PC's token and closed its link.");
  else {
    lines.push(`The hub could not be told (${r.hub_note ?? "no reason given"}); this PC is detached here anyway.`
      + ` To finish on the hub, disconnect this PC there: its admin page (Settings, Apps and PCs)${r.node_id ? ` or \`${cli} server nodes --revoke ${r.node_id}\`` : ""}.`);
  }
  lines.push(r.autostart === "removed" ? "Starts at logon: no longer." : `Logon start: ${r.autostart}.`);
  if (r.mirrored_connectors.length) {
    lines.push(`Mirrored connectors stay on this PC (they are the hub's settings this PC used): ${r.mirrored_connectors.join(", ")}.`
      + " Remove them from the connectors folder if you do not want them.");
  }
  lines.push("The daemon restarted: this PC answers on its own now.");
  return lines.join("\n");
}

function hubStatusText(r: HubStatus): string {
  if (r.state === "not attached") {
    return r.note ? `This PC is not attached to the hub at ${r.hub}: ${r.note}` : `This PC is not attached to a hub. Attach it with \`${cli} attach <hub address>\`.`;
  }
  const standaloneHow = r.fallback === "fail" ? " (hub.fallback is fail: tool calls fail with the cause until the hub is back)" : " (this PC answers on its own)";
  const lines = [
    `State: ${r.state}${r.state === "standalone" ? standaloneHow : ""}`,
    `Hub: ${r.hub}${r.hub_version ? ` (version ${r.hub_version}${r.hub_build ? `, build ${r.hub_build}` : ""})` : r.hub_version_note ? ` (version unknown: ${r.hub_version_note})` : ""}`,
    ...(r.node_id ? [`Node: ${r.node_id}`] : []),
    `Link: ${r.link ?? "unknown"}; last signal ${r.last_signal ? when(r.last_signal) : "none yet"}`,
    ...(r.way === undefined || r.way === "off" ? [] : [r.way === "up" ? `Way: home network, encrypted (${r.home_address})`
      : `Way: the hub's address${r.way === "no address" ? " (the hub names no home address in server.lan_hosts, or it is older than this PC)" : " (the home network does not reach it now)"}`]),
    `Tool calls relayed to the hub since this daemon started: ${r.relayed}`,
  ];
  if (r.state === "standalone") lines.push(`Standalone since ${r.standalone_since ? when(r.standalone_since) : "unknown"}; cause: ${r.cause ?? "unknown"}`);
  if ((r.local_sessions ?? 0) > 0) {
    lines.push(`Client sessions answered by this PC on its own: ${r.local_sessions}${r.state === "standalone" ? "" : " (the hub is back: they go back to it at their next request)"}`);
  }
  return lines.join("\n");
}

function requireShim(io: CliIo): void {
  if (!existsSync(io.shimPath)) throw new Fail(`The connection program was not found at ${io.shimPath}.`, ["Reinstall, or run `npm run build` in a source checkout."]);
}

/** The last `n` lines of a text file, reading at most its last few megabytes. */
function tailLines(file: string, n: number): string[] {
  let fd: number;
  try { fd = openSync(file, "r"); } catch { return []; }
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, LOG_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString("utf8").split(/\r?\n/);
    if (size > len) lines.shift();   // the first line is cut
    return lines.filter((l) => l !== "").slice(-n);
  } finally { closeSync(fd); }
}

/** An ISO date/time, or a span back from now: 30m, 2h, 7d. */
function sinceOf(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  const t = timeOrSpan(v, Date.now());
  if (t === undefined) throw new Fail(`--since "${v}" is not a time. Use 2026-11-18T09:00:00+09:00 or a span like 30m, 2h, 7d.`);
  return new Date(t).toISOString();
}

function auditLine(r: AuditRecord): string {
  const res = r.result;
  const outcome = res ? (res.ok ? `ok${res.http_status ? ` ${res.http_status}` : ""}` : `failed${res.cause ? ` ${res.cause}` : ""}`) : "";
  const what = r.request ? `${r.request.method} ${r.request.url}` : r.note ?? "";
  return [when(r.ts), r.effect, r.connector ?? "-", r.tool ?? "-", outcome, what].filter((x) => x !== "").join("  ");
}

const HELP = `${BRAND.product} ${VERSION}: lets AI agents call APIs with your own keys.

Usage: ${cli} <command> [options]   (every command takes --json)

${Object.values(COMMANDS).map((c) => `  ${cli} ${c.usage}`).join("\n")}
  ${cli} help | --version

Keys are read from standard input (hidden on a terminal), never from arguments.`;

/** Runs one command line and returns the exit code: 0 ok, 1 failed, 2 misused. */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const wantJson = argv.includes("--json");
  const [first, second] = argv;
  if (first === undefined || first === "help" || first === "--help" || first === "-h") { io.out(`${HELP}\n`); return first === undefined ? 2 : 0; }
  if (first === "--version" || first === "-v") { io.out(`${VERSION} (build ${BUILD})\n`); return 0; }
  const key = second !== undefined && !second.startsWith("-") && Object.hasOwn(COMMANDS, `${first} ${second}`) ? `${first} ${second}` : first;
  const rest = argv.slice(key === first ? 1 : 2);
  const command = Object.hasOwn(COMMANDS, key) ? COMMANDS[key] : undefined;
  const fail = (e: Fail, code: number): number => {
    if (wantJson) io.out(`${JSON.stringify({ ok: false, error: e.message, next: e.next })}\n`);
    else io.err(`error: ${e.message}\n${e.next.map((n) => `next: ${n}`).join("\n")}${e.next.length ? "\n" : ""}`);
    return code;
  };
  if (!command) {
    const subs = Object.keys(COMMANDS).filter((k) => k.startsWith(`${first} `)).map((k) => k.slice(first.length + 1));
    if (subs.length > 0 && rest.some((x) => x === "--help" || x === "-h")) { io.out(`${subs.map((k) => `Usage: ${cli} ${COMMANDS[`${first} ${k}`]!.usage}`).join("\n")}\n`); return 0; }
    return fail(new Fail(subs.length ? `${first} needs one of: ${subs.join(", ")}.` : `Unknown command "${first}".`, [`${cli} help`]), 2);
  }
  // `sonbal issues --help`, `sonbal secret --help`: what that command takes, not an unknown option.
  if (rest.some((x) => x === "--help" || x === "-h")) { io.out(`Usage: ${cli} ${command.usage}\n`); return 0; }
  try {
    const parsed = parseArgs(rest, command.flags ?? {});
    const [min, max] = command.args;
    if (parsed.args.length < min || parsed.args.length > max) throw new Fail(`Usage: ${cli} ${command.usage}`);
    const o = await command.run(parsed, io);
    io.out(`${wantJson ? JSON.stringify(o.data, null, 2) : o.text}\n`);
    return o.code ?? 0;
  } catch (e) {
    if (e instanceof Fail) return fail(e, e.message.startsWith("Usage:") || e.message.startsWith("Unknown option") ? 2 : 1);
    return fail(new Fail(`${errorText(e)}`, [`${cli} doctor`]), 1);
  }
}
