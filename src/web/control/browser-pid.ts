// The process id of the user's browser behind a paired extension (B5, B3's `browserPid`): Chrome's own UI (the account
// picker, the save-password bubble) is driven through UI Automation on a window of that process, which the dedicated
// window knows from its launch but the extension backend does not. On Windows the extension's loopback connection to the
// daemon is owned by the browser's network service; its parent chain leads to the main browser process.
import { runPowerShell, type PowerShellRunner } from "../../core/powershell.js";

/** The executables that can be the browser's main process. */
const BROWSER_EXES: readonly string[] = ["chrome.exe", "msedge.exe"];
/** How many parents the walk goes up (the network service is a child or grandchild of the main process). */
const MAX_HOPS = 6;
const STEP_TIMEOUT_MS = 8_000;

interface Proc { pid: number; ppid: number; name: string; cmd: string }

async function ownerOf(run: PowerShellRunner, port: number): Promise<number | undefined> {
  const script = `$c = Get-NetTCPConnection -LocalPort ${port} -State Established -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { $c.OwningProcess }`;
  const r = await run(script, { timeoutMs: STEP_TIMEOUT_MS });
  const pid = Number.parseInt(r.stdout.trim().split(/\s+/)[0] ?? "", 10);
  return r.code === 0 && Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

async function procOf(run: PowerShellRunner, pid: number): Promise<Proc | undefined> {
  const script = `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress`;
  const r = await run(script, { timeoutMs: STEP_TIMEOUT_MS });
  if (r.code !== 0 || r.stdout.trim() === "") return undefined;
  try {
    const j = JSON.parse(r.stdout) as Record<string, unknown>;
    if (typeof j.ProcessId !== "number" || typeof j.ParentProcessId !== "number" || typeof j.Name !== "string") return undefined;
    return { pid: j.ProcessId, ppid: j.ParentProcessId, name: j.Name.toLowerCase(), cmd: typeof j.CommandLine === "string" ? j.CommandLine : "" };
  } catch { return undefined; }
}

/**
 * The browser's main process id, from the local port of the extension's connection to the daemon (the peer's port of the
 * socket the daemon accepted). Windows only; elsewhere, for a port that is none, an unowned port or a chain that holds
 * no browser, undefined (the account picker then stays the user's).
 */
export async function findBrowserPid(remotePort: number, o: { run?: PowerShellRunner; platform?: NodeJS.Platform } = {}): Promise<number | undefined> {
  if ((o.platform ?? process.platform) !== "win32") return undefined;
  if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) return undefined;
  const run = o.run ?? runPowerShell;
  try {
    let pid = await ownerOf(run, remotePort);
    for (let hop = 0; pid !== undefined && hop < MAX_HOPS; hop++) {
      const p = await procOf(run, pid);
      if (p === undefined) return undefined;
      if (BROWSER_EXES.includes(p.name) && !/(^|\s)--type=/.test(p.cmd)) return p.pid;
      pid = p.ppid > 0 ? p.ppid : undefined;
    }
  } catch { /* a lookup that failed leaves the picker to the user */ }
  return undefined;
}
