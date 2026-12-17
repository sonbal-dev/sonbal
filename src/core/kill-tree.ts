// Ends a child process and everything it started. On Windows kill() ends the direct child only (a server started
// through npx or cmd would leave its real process running), so the whole tree goes with taskkill /T.
import { type ChildProcess, execFile } from "node:child_process";

/** Stops `c` and its descendants; resolves once it has exited (at most 5 s). */
export function killTree(c: ChildProcess): Promise<void> {
  if (c.exitCode !== null || c.signalCode !== null) return Promise.resolve();
  const gone = new Promise<void>((resolve) => {
    const t = setTimeout(resolve, 5_000);
    c.once("exit", () => { clearTimeout(t); resolve(); });
  });
  if (process.platform === "win32" && c.pid !== undefined) {
    execFile("taskkill", ["/pid", String(c.pid), "/T", "/F"], { windowsHide: true }, () => { if (c.exitCode === null) c.kill(); });
  } else c.kill();
  return gone;
}

/** Ends the process `pid` and its descendants (Windows: taskkill /T); resolves when the kill command has run. */
export function killPidTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => resolve());
      return;
    }
    try { process.kill(pid); } catch { /* already gone */ }
    resolve();
  });
}
