// Starts the daemon in the background. Shim import set: node builtins, brand, core/paths, core/powershell.
//  - detached: a detached child process (outside Windows, and the fallback when cim fails).
//  - cim: Windows only (the default there); created through WMI (Win32_Process.Create), so it is not a member of the caller's job
//    object and survives an app that kills its whole process tree. A WMI-created process does not inherit the
//    caller's environment, and Win32_ProcessStartup.EnvironmentVariables REPLACES the environment rather than
//    adding to it (measured: with only a few variables set, node does not even run), so the caller's whole
//    environment is passed, with the home folder set explicitly.
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { BRAND } from "../brand.js";
import { homeDir, paths } from "../core/paths.js";
import { runPowerShell } from "../core/powershell.js";

const CIM_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$text = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()))",
  "$vars = [string[]]@($text -split [char]0 | Where-Object { $_ -ne '' })",
  "$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0; EnvironmentVariables = $vars }",
  "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:SB_CMD; ProcessStartupInformation = $si }",
  "if ($r.ReturnValue -ne 0) { throw \"Win32_Process.Create returned $($r.ReturnValue)\" }",
  "[Console]::Out.Write($r.ProcessId)",
].join("\n");

/** One Windows command-line argument in double quotes (backslashes before the closing quote doubled). */
function quote(arg: string): string {
  return `"${arg.replace(/(\\+)$/, "$1$1")}"`;
}

/** NAME=VALUE entries, one per name ignoring case (later wins), without the hidden "=C:"-style entries. */
function environmentBlock(env: NodeJS.ProcessEnv, home: string): string[] {
  const out = new Map<string, string>();
  const homeVar = `${BRAND.envPrefix}_HOME`;
  for (const [k, v] of Object.entries({ ...env, [homeVar]: home })) {
    if (!k || k.startsWith("=") || v === undefined) continue;
    out.set(k.toUpperCase(), `${k}=${v}`);
  }
  return [...out.values()];
}

/** How the start went. A started process can still fail later; callers confirm with the handshake. */
export interface SpawnOutcome { ok: boolean; mode: "detached" | "cim"; pid?: number; error?: string }

const CIM_TIMEOUT_MS = 30_000;

/** Appends a failed start to <home>/logs/spawn.log, where the shim and the CLI can show it. Never throws. */
function logFailure(env: NodeJS.ProcessEnv, o: SpawnOutcome): void {
  try {
    const logs = paths(homeDir(env)).logs;
    mkdirSync(logs, { recursive: true });
    appendFileSync(join(logs, "spawn.log"), `${new Date().toISOString()} ${o.mode} start failed: ${o.error ?? "unknown"}\n`, "utf8");
  } catch { /* the returned outcome still carries the cause */ }
}

/**
 * Starts `daemonPath` with the current node (or Electron-as-node) binary. Callers may ignore the result and
 * poll the handshake; a failure is also written to logs/spawn.log. `run` is replaceable for tests.
 * `auto` (default) is cim on Windows, falling back to detached when cim fails, and detached elsewhere. Measured
 * 2026-11-18: Claude Desktop ends a detached daemon when it quits (process tree / job), a cim one survives.
 */
export async function spawnDaemon(
  daemonPath: string, env: NodeJS.ProcessEnv, mode: "auto" | "detached" | "cim" = "auto", run: typeof runPowerShell = runPowerShell,
): Promise<SpawnOutcome> {
  // V8 keeps the compiled daemon (and its worker bundles) here, so a restart skips most of the parse and compile.
  if (env.NODE_COMPILE_CACHE === undefined) env = { ...env, NODE_COMPILE_CACHE: join(homeDir(env), "cache", "v8") };
  if (mode === "auto") {
    if (process.platform !== "win32") return spawnDaemon(daemonPath, env, "detached", run);
    const cim = await spawnDaemon(daemonPath, env, "cim", run);   // a cim failure is logged there
    return cim.ok ? cim : spawnDaemon(daemonPath, env, "detached", run);
  }
  let out: SpawnOutcome;
  if (mode === "cim" && process.platform === "win32") {
    const home = homeDir(env);
    const cmd = [process.execPath, daemonPath, "--home", home].map(quote).join(" ");
    const block = Buffer.from(environmentBlock(env, home).join("\0"), "utf8").toString("base64");
    // The environment goes over stdin (as base64, so the console code page cannot garble it): a single
    // variable could not hold a large environment.
    const r = await run(CIM_SCRIPT, { env: { SB_CMD: cmd }, stdin: block, timeoutMs: CIM_TIMEOUT_MS });
    const pid = Number(r.stdout.trim());
    out = r.code === 0 && Number.isInteger(pid) && pid > 0
      ? { ok: true, mode, pid }
      : { ok: false, mode, error: (r.stderr.trim() || (r.code === null ? "PowerShell timed out or could not run" : `PowerShell exited with ${r.code}`)).slice(0, 2000) };
  } else {
    out = await new Promise<SpawnOutcome>((resolve) => {
      try {
        const child = spawn(process.execPath, [daemonPath], { detached: true, stdio: "ignore", windowsHide: true, env });
        child.once("error", (e) => resolve({ ok: false, mode: "detached", error: e.message }));
        child.once("spawn", () => resolve({ ok: true, mode: "detached", ...(child.pid ? { pid: child.pid } : {}) }));
        child.unref();
      } catch (e) {
        resolve({ ok: false, mode: "detached", error: e instanceof Error ? e.message : String(e) });
      }
    });
  }
  if (!out.ok) logFailure(env, out);
  return out;
}
