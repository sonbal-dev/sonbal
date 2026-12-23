// Starting the daemon at logon while this PC is attached to a hub (plan ruling 8), so the hub can reach the PC without
// waiting for a client to start it:
//   - Windows: a Task Scheduler task with a logon trigger for the current user (Register-ScheduledTask via runPowerShell),
//     running the daemon through `conhost.exe --headless` so no console window shows (closing one would end the daemon);
//   - macOS: a LaunchAgent, ~/Library/LaunchAgents/<product>.plist (RunAtLoad), read at the next logon;
//   - Linux: a systemd user unit, ~/.config/systemd/user/<cli>.service, enabled for default.target.
// Every implementation sits behind AutostartRunner, so tests never touch the real Task Scheduler, LaunchAgents or
// systemd: they inject a runner, or set <ENVPREFIX>_AUTOSTART=fake (test-only, see fakeAutostart).
import { execFile } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { BRAND } from "../brand.js";
import type { Paths } from "../core/paths.js";
import { runPowerShell } from "../core/powershell.js";

export interface AutostartRunner {
  /** Registers `cmd` (program and arguments) to run at logon, replacing an earlier registration. Rejects with the cause. */
  register(cmd: string[]): Promise<void>;
  /** Removes the registration; nothing to remove is not an error. */
  unregister(): Promise<void>;
}

/** The environment variable that selects the fake runner. Test-only: the attach e2e reads what it recorded. */
export const AUTOSTART_ENV = `${BRAND.envPrefix}_AUTOSTART`;
/** Where the fake runner records the registered command (under the home's state folder). */
export const fakeAutostartFile = (p: Paths): string => join(p.state, "autostart-fake.json");

const TIMEOUT_MS = 30_000;
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64");

/**
 * Test-only runner (selected by AUTOSTART_ENV=fake): records `{cmd}` in state/autostart-fake.json and deletes it on
 * unregister. It never touches the operating system's launchers.
 */
export function fakeAutostart(p: Paths): AutostartRunner {
  const file = fakeAutostartFile(p);
  return {
    async register(cmd) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify({ cmd })}\n`, "utf8");
    },
    async unregister() { rmSync(file, { force: true }); },
  };
}

/** One Windows command-line argument, quoted when it needs it (backslashes before a quote doubled, as CommandLineToArgvW reads them). */
export function windowsArg(arg: string): string {
  if (arg !== "" && !/[\s"]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/** The Task Scheduler task's name. */
export const WINDOWS_TASK = BRAND.product;
/** What the Windows logon task runs: the console host, headless (no window), with the daemon command after the flag. */
export const WINDOWS_HOST = "conhost.exe";
const WINDOWS_HOST_FLAG = "--headless";

// The values travel as base64 environment variables, so no quoting of the script text is involved.
const REGISTER_PS = [
  "$ErrorActionPreference = 'Stop'",
  "function Get-Arg($v) { [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($v)) }",
  "$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name",
  "$action = New-ScheduledTaskAction -Execute (Get-Arg $env:SB_EXE) -Argument (Get-Arg $env:SB_ARGS)",
  "$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user",
  "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew",
  "Register-ScheduledTask -TaskName (Get-Arg $env:SB_TASK) -Action $action -Trigger $trigger -Settings $settings -Description (Get-Arg $env:SB_DESC) -Force | Out-Null",
].join("\n");
const UNREGISTER_PS = [
  "$ErrorActionPreference = 'Stop'",
  "$name = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:SB_TASK))",
  "if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $name -Confirm:$false }",
].join("\n");

/** Windows: a logon task for the current user (no password stored: it runs only while the user is signed in). */
export function windowsAutostart(run: typeof runPowerShell = runPowerShell): AutostartRunner {
  const check = (r: Awaited<ReturnType<typeof runPowerShell>>, what: string): void => {
    if (r.code !== 0) throw new Error(`${what} failed: ${(r.stderr.trim() || (r.code === null ? "PowerShell timed out or could not run" : `PowerShell exited with ${r.code}`)).slice(0, 500)}`);
  };
  return {
    async register(cmd) {
      if (cmd.length === 0) throw new Error("no command to register");
      // Task Scheduler expands %NAME% in a task's program and arguments: such a path would start something else.
      const pct = cmd.find((a) => a.includes("%"));
      if (pct !== undefined) throw new Error(`${pct} holds "%", which Task Scheduler would read as an environment variable; use a folder without "%"`);
      // A console program started by Task Scheduler gets a console window, and closing it would end the daemon: it runs
      // through the console host in headless mode (Windows 10 1809 and later) instead. Not as S4U ("run whether the user
      // is logged on or not"): that logon has no DPAPI user key, so the vault could not open. (Ruling R21; to be
      // confirmed in the field test.)
      const r = await run(REGISTER_PS, {
        env: {
          SB_EXE: b64(WINDOWS_HOST), SB_ARGS: b64([WINDOWS_HOST_FLAG, ...cmd.map(windowsArg)].join(" ")), SB_TASK: b64(WINDOWS_TASK),
          SB_DESC: b64(`Starts ${BRAND.product} at logon: this PC is attached to a hub, or is reached from outside.`),
        },
        timeoutMs: TIMEOUT_MS,
      });
      check(r, "Register-ScheduledTask");
    },
    async unregister() {
      check(await run(UNREGISTER_PS, { env: { SB_TASK: b64(WINDOWS_TASK) }, timeoutMs: TIMEOUT_MS }), "Unregister-ScheduledTask");
    },
  };
}

const xml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** macOS: ~/Library/LaunchAgents/<product>.plist (launchd reads it at the next logon). */
export function macAutostart(home: string = homedir()): AutostartRunner {
  const file = join(home, "Library", "LaunchAgents", `${BRAND.product}.plist`);
  return {
    async register(cmd) {
      const args = cmd.map((a) => `    <string>${xml(a)}</string>`).join("\n");
      const text = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(BRAND.product)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
`;
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text, "utf8");
    },
    async unregister() { rmSync(file, { force: true }); },
  };
}

export type CommandExec = (file: string, args: string[]) => Promise<{ code: number | null; stderr: string }>;

const realExec: CommandExec = (file, args) => new Promise((resolve) => {
  execFile(file, args, { timeout: TIMEOUT_MS, windowsHide: true }, (e, _stdout, stderr) => {
    const code = e ? (typeof (e as { code?: unknown }).code === "number" ? (e as { code: number }).code : null) : 0;
    resolve({ code, stderr: String(stderr || (e ? errorText(e) : "")) });
  });
});

/**
 * One systemd ExecStart word: quoted, with backslashes, quotes, `%` (a unit specifier) and `$` (variable expansion)
 * escaped. A control character (a line break would end the ExecStart= line) is refused.
 */
function systemdArg(a: string): string {
  if (/[\x00-\x1f\x7f]/.test(a)) throw new Error(`the argument ${JSON.stringify(a)} holds a control character, which a systemd unit line cannot carry`);
  return `"${a.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
}

/** Linux: a systemd user unit, ~/.config/systemd/user/<cli>.service, enabled for the user's default target. */
export function linuxAutostart(home: string = homedir(), exec: CommandExec = realExec): AutostartRunner {
  const unit = `${BRAND.cli}.service`;
  const file = join(home, ".config", "systemd", "user", unit);
  const systemctl = async (...args: string[]): Promise<void> => {
    const r = await exec("systemctl", ["--user", ...args]);
    if (r.code !== 0) throw new Error(`systemctl --user ${args.join(" ")} failed: ${(r.stderr.trim() || `exit ${r.code}`).slice(0, 500)}`);
  };
  return {
    async register(cmd) {
      const execStart = cmd.map(systemdArg).join(" ");   // refuses before anything is written
      const text = `[Unit]
Description=${BRAND.product} (attached to a hub)

[Service]
Type=simple
ExecStart=${execStart}
Restart=on-failure

[Install]
WantedBy=default.target
`;
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text, "utf8");
      try {
        await systemctl("daemon-reload");
        await systemctl("enable", unit);
      } catch (e) {
        throw new Error(`${file} was written, but enabling it failed (${errorText(e)})`);
      }
    },
    async unregister() {
      await systemctl("disable", unit).catch(() => undefined);   // not enabled, or no systemd: the file is what counts
      rmSync(file, { force: true });
      await systemctl("daemon-reload").catch(() => undefined);
    },
  };
}

/** The runner for this platform; AUTOSTART_ENV=fake (test-only) selects the fake one, which records under the home. */
export function autostartRunner(p: Paths, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): AutostartRunner {
  if (env[AUTOSTART_ENV] === "fake") return fakeAutostart(p);
  if (platform === "win32") return windowsAutostart();
  if (platform === "darwin") return macAutostart();
  return linuxAutostart();
}
