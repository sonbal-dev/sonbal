// `doctor`: checks the things that make the tool fail, each answered ok or fix (with what to do). The daemon-side
// facts arrive as input, so this file never starts or talks to the daemon itself.
import type { UpdateInfo } from "../core/updates.js";
import { randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BRAND } from "../brand.js";
import { runPowerShell } from "../core/powershell.js";
import type { Paths } from "../core/paths.js";

export interface Check { name: string; ok: boolean; detail: string; fix?: string }

/** The `status` answer of a running daemon (only the parts doctor reads), or why none could be reached. */
export interface DoctorInput {
  paths: Paths;
  daemon: { status: DaemonStatus; httpPort?: number } | { error: string };
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  run?: typeof runPowerShell;
  fetchImpl?: typeof fetch;
}
export interface DaemonStatus {
  daemon: { pid: number; version: string; build?: string; node: string; uptime_s: number; sessions: unknown[] };
  /** The new version notice (a hub or a standalone PC). */
  updates?: UpdateInfo;
  vault: { state: string; protection?: string; locked_reason?: string };
  connectors: { usable: number; total: number };
  config_errors: Array<{ line?: number; message: string; severity?: "warning" }>;
  connector_errors: Array<{ source: string; line?: number; message: string }>;
  /** Settings the owner locked on the admin page (key -> strict value). */
  locks?: Record<string, string>;
}

const MIN_NODE = 22;
const DPAPI_SCRIPT = [
  "Add-Type -AssemblyName System.Security",
  "$b = [byte[]](1..16)",
  "$p = [Security.Cryptography.ProtectedData]::Protect($b, $null, 'CurrentUser')",
  "$u = [Security.Cryptography.ProtectedData]::Unprotect($p, $null, 'CurrentUser')",
  "if ((Compare-Object $b $u).Count -eq 0) { [Console]::Out.Write('ok') } else { throw 'round trip mismatch' }",
].join("; ");

const where = (e: { source?: string; line?: number }): string => `${e.source ? `${e.source}` : ""}${e.line !== undefined ? ` line ${e.line}` : ""}`.trim();

export async function doctorChecks(i: DoctorInput): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string, fix?: string): void => { checks.push({ name, ok, detail, ...(!ok && fix ? { fix } : {}) }); };

  const major = Number((i.nodeVersion ?? process.versions.node).split(".")[0]);
  add("node", major >= MIN_NODE, `Node ${i.nodeVersion ?? process.versions.node}`, `Install Node ${MIN_NODE} or newer (https://nodejs.org); ${BRAND.product} needs it.`);

  const probe = join(i.paths.home, `.write-test-${randomBytes(4).toString("hex")}`);
  try {
    writeFileSync(probe, "x");
    rmSync(probe, { force: true });
    add("home folder", true, `${i.paths.home} is writable`);
  } catch (e) {
    add("home folder", false, `${i.paths.home}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`,
      `Make the folder writable, or point ${BRAND.envPrefix}_HOME at another folder.`);
  }

  if ("error" in i.daemon) {
    add("daemon", false, i.daemon.error, `Run \`${BRAND.cli} start\`; the daemon's own log is \`${BRAND.cli} logs\`.`);
    return checks;
  }
  const { status, httpPort } = i.daemon;
  add("daemon", true, `running (pid ${status.daemon.pid}, version ${status.daemon.version})`);

  const v = status.vault;
  add("vault", v.state === "unlocked", `${v.state}${v.protection ? `, protected by ${v.protection}` : ""}${v.locked_reason ? `: ${v.locked_reason}` : ""}`,
    "The vault could not be opened, so no key works. Restore the master key it was created with; if it is lost, move the vault folder aside "
    + `(stored keys are lost) and add the keys again with \`${BRAND.cli} secret set\`.`);

  if ((i.platform ?? process.platform) === "win32") {
    const r = await (i.run ?? runPowerShell)(DPAPI_SCRIPT, { timeoutMs: 30_000 });
    const ok = r.code === 0 && r.stdout.trim() === "ok";
    add("windows data protection", ok, ok ? "protect and unprotect round trip works" : (r.stderr.trim() || `PowerShell exited with ${r.code}`).slice(0, 300),
      `Run ${BRAND.product} as the same Windows user that created the vault, or set ${BRAND.envPrefix}_MASTER_KEY.`);
  }

  const cfg = status.config_errors;
  const onlyWarnings = cfg.length > 0 && cfg.every((e) => e.severity === "warning");
  add("config", cfg.length === 0 || onlyWarnings, cfg.length ? cfg.map((e) => `${e.line !== undefined ? `line ${e.line}: ` : ""}${e.severity === "warning" ? "warning: " : ""}${e.message}`).join("; ") : "no problems",
    `Fix ${i.paths.config}; the last valid settings stay active until you do.`);
  const con = status.connector_errors;
  add("connectors", con.length === 0, con.length ? con.map((e) => `${where(e)}: ${e.message}`).join("; ") : "no problems",
    `Fix the named connector file, or remove it with \`${BRAND.cli} connector remove <id>\`.`);

  if (httpPort) {
    try {
      const res = await (i.fetchImpl ?? fetch)(`http://127.0.0.1:${httpPort}/health`, { signal: AbortSignal.timeout(3000) });
      add("admin page", res.ok, `port ${httpPort} answers`, `Run \`${BRAND.cli} stop\`, then \`${BRAND.cli} start\`.`);
    } catch (e) {
      add("admin page", false, `port ${httpPort} does not answer: ${(e as Error).message}`, `Run \`${BRAND.cli} stop\`, then \`${BRAND.cli} start\`.`);
    }
  } else {
    add("admin page", false, "the daemon announced no admin port", `Run \`${BRAND.cli} stop\`, then \`${BRAND.cli} start\`.`);
  }
  return checks;
}
