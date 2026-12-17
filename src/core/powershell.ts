import { spawn, type ChildProcess } from "node:child_process";

/**
 * Ends a child and waits for its `exit` event, so whatever the caller does next cannot overlap it. SIGTERM (TerminateProcess on
 * Windows); on POSIX a program that ignores it gets SIGKILL after `graceMs`. The wait is bounded: it ends after the grace and
 * the same time again even when no exit is seen.
 */
export async function terminate(child: Pick<ChildProcess, "kill" | "once" | "exitCode" | "signalCode">, o: { graceMs?: number; platform?: NodeJS.Platform } = {}): Promise<void> {
  const grace = o.graceMs ?? 2_000;
  const gone = (): boolean => child.exitCode !== null || child.signalCode !== null;
  if (gone()) return;
  const waitExit = (ms: number): Promise<boolean> => new Promise((resolve) => {
    if (gone()) { resolve(true); return; }
    const timer = setTimeout(() => resolve(false), ms);
    timer.unref();
    child.once("exit", () => { clearTimeout(timer); resolve(true); });
  });
  try { child.kill("SIGTERM"); } catch { return; }
  if (await waitExit(grace)) return;
  if ((o.platform ?? process.platform) === "win32") return;
  try { child.kill("SIGKILL"); } catch { return; }
  await waitExit(grace);
}

export interface PowerShellResult { code: number | null; stdout: string; stderr: string }

/**
 * Runs a script with `powershell.exe -NoProfile -NonInteractive -EncodedCommand <UTF-16LE base64>`.
 * Output is decoded as UTF-8 but PowerShell writes in the console code page, so callers should keep output ASCII (e.g. base64).
 * Environment is process.env plus `o.env`; `o.stdin` is written and stdin closed. On timeout the
 * process is killed and the result has code null. Never rejects.
 */
export function runPowerShell(
  script: string,
  o: { env?: Record<string, string>; stdin?: string; timeoutMs?: number } = {},
): Promise<PowerShellResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    try {
      const encoded = Buffer.from(script, "utf16le").toString("base64");
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
        env: { ...process.env, ...o.env },
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.stdout.setEncoding("utf8").on("data", (d: string) => { stdout += d; });
      child.stderr.setEncoding("utf8").on("data", (d: string) => { stderr += d; });
      child.on("error", (e) => { stderr += String(e.message); finish(null); });
      child.on("close", (code) => finish(code));
      child.stdin.on("error", () => { /* child exited before reading stdin */ });
      child.stdin.end(o.stdin ?? "");
      if (o.timeoutMs) {
        timer = setTimeout(() => { void terminate(child).then(() => finish(null)); }, o.timeoutMs);
      }
    } catch (e) {
      stderr += e instanceof Error ? e.message : String(e);
      finish(null);
    }
  });
}

/** A runner of PowerShell scripts: runPowerShell, or a fake in tests. */
export type PowerShellRunner = typeof runPowerShell;
